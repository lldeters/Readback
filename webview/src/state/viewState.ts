// View state of the graph panel (spec 5.5, P1-117): what the user chose (view, target, filters,
// hops, focus, collapsed groups, viewport, nested package boxes, the details pane) plus a cache of
// finished layouts. VS Code destroys the
// page of a hidden panel (no retainContextWhenHidden), so the page saves both with setState and
// reads them back with getState when the panel is shown again (ADR 018).
import type { ElkNode } from 'elkjs/lib/elk-api';
import type { Confidence, EdgeKind, ViewKind } from '../../../src/shared/generated/graph';
import {
  MAX_HOPS,
  MIN_HOPS,
  isViewKind,
  type WebviewSettings,
} from '../../../src/shared/webviewProtocol';
import type { HostApi } from '../hostApi';

/** setState is called at most this often. */
export const SAVE_INTERVAL_MS = 500;

/** A pending save of a new layout waits at most this long for the page to become idle. */
export const SAVE_IDLE_TIMEOUT_MS = 1000;

/** Upper bound of the serialized layout cache, in UTF-16 code units (512 KB of ASCII JSON). */
export const MAX_LAYOUT_CACHE_LENGTH = 512 * 1024;

/** At most this many collapse choices are kept. */
export const MAX_COLLAPSE_CHOICES = 2000;

/** Version of the saved state; a page finding another version starts from the defaults. */
export const SAVED_STATE_VERSION = 1;

export interface Viewport {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface ViewFilters {
  /** Show private members (a leading underscore). */
  readonly showPrivate: boolean;
  /** Show dunder members (__name__). */
  readonly showDunder: boolean;
  /** Edge kinds the user turned off. */
  readonly hiddenEdgeKinds: readonly EdgeKind[];
  /** Lowest confidence shown: 'unresolved' shows every edge, 'certain' only certain ones. */
  readonly minConfidence: Confidence;
  /** Only changed nodes plus their neighbors within `hops`. */
  readonly changedOnly: boolean;
}

export interface ViewState {
  readonly view: ViewKind | undefined;
  /** The target the state belongs to, from targetKey(root, nodeId). */
  readonly target: string | undefined;
  readonly filters: ViewFilters;
  /**
   * k of the focus mode and of the changed-neighbors filter, once the user has chosen one;
   * undefined follows hearback.graph.defaultHops, also when the setting changes (see hopsOf).
   */
  readonly hops: number | undefined;
  /** The node of the focus mode, while it is on. */
  readonly focus: string | undefined;
  /** Groups the user collapsed (true) or expanded (false), overriding the automatic choice. */
  readonly collapsed: Readonly<Record<string, boolean>>;
  /** undefined: fit the graph into the view. */
  readonly viewport: Viewport | undefined;
  /** The module graph draws packages as boxes around their modules (up to MAX_NESTED_BOXES). */
  readonly nested: boolean;
  /** The details pane beside the canvas is open. */
  readonly showDetails: boolean;
}

export const DEFAULT_FILTERS: ViewFilters = Object.freeze({
  showPrivate: true,
  showDunder: true,
  hiddenEdgeKinds: Object.freeze([]),
  minConfidence: 'unresolved',
  changedOnly: false,
});

export const DEFAULT_VIEW_STATE: ViewState = Object.freeze({
  view: undefined,
  target: undefined,
  filters: DEFAULT_FILTERS,
  hops: undefined,
  focus: undefined,
  collapsed: Object.freeze({}),
  viewport: undefined,
  nested: false,
  showDetails: true,
});

/** The k a view uses: the user's choice, else hearback.graph.defaultHops (P1-123). */
export function hopsOf(
  state: Pick<ViewState, 'hops'>,
  settings: Pick<WebviewSettings, 'defaultHops'>,
): number {
  return state.hops ?? settings.defaultHops;
}

/** The key of a panel target (spec: history and caches are keyed by root and node id). */
export function targetKey(root: string, nodeId: string | undefined): string {
  return JSON.stringify([root, nodeId ?? null]);
}

/**
 * A cache key for an ELK input graph, its layout options included: a 53-bit hash plus the length
 * of its JSON text. Equal inputs give equal layouts, because ELK is deterministic.
 */
export function layoutCacheKey(graph: ElkNode): string {
  const text = JSON.stringify(graph);
  return `${hash53(text).toString(36)}:${text.length.toString(36)}`;
}

// cyrb53 (public domain): a fast string hash with 53 usable bits.
function hash53(text: string): number {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 2654435761);
    h2 = Math.imul(h2 ^ code, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

/** What the page saves with setState. The layout cache stays a string between layouts. */
interface SavedState {
  readonly version: typeof SAVED_STATE_VERSION;
  readonly view: ViewState;
  /** JSON of CacheEntry[], most recently used first. */
  readonly layouts: string;
}

interface CacheEntry {
  readonly key: string;
  readonly layout: ElkNode;
}

/** Timers the store uses; tests pass fakes. */
export interface SaveScheduler {
  readonly now: () => number;
  /** Runs the callback after `ms`; returns a function that cancels it. */
  readonly delay: (callback: () => void, ms: number) => () => void;
  /** Runs the callback when the page is idle, at the latest after `timeoutMs`. */
  readonly whenIdle: (callback: () => void, timeoutMs: number) => () => void;
}

export const browserSaveScheduler: SaveScheduler = {
  now: () => performance.now(),
  delay: (callback, ms) => {
    const handle = setTimeout(callback, ms);
    return () => {
      clearTimeout(handle);
    };
  },
  whenIdle: (callback, timeoutMs) => {
    // jsdom and older engines have no requestIdleCallback.
    if (typeof requestIdleCallback !== 'function') {
      const handle = setTimeout(callback, 0);
      return () => {
        clearTimeout(handle);
      };
    }
    const handle = requestIdleCallback(callback, { timeout: timeoutMs });
    return () => {
      cancelIdleCallback(handle);
    };
  },
};

/**
 * Holds the view state and the layout cache of one page and saves them through the host API, at
 * most every SAVE_INTERVAL_MS: a change of the view state (what the user chose) as soon as the
 * interval allows, a new layout when the page is idle as well. The save that the page attempts
 * when it is hidden does not reach VS Code 1.149, so a choice must not wait for idle time, which
 * a webview may grant only at the idle timeout. The page serializes the cache only when a layout
 * is added and passes the unchanged string with every other save; VS Code's setState still
 * stringifies the whole state, that string included, 1.1 to 3.2 ms for 173,000 to 520,000
 * characters in VS Code 1.149 (ADR 018).
 */
export class ViewStateStore {
  private current: ViewState;
  private entries: CacheEntry[];
  private serializedLayouts: string;
  private dirty = false;
  private lastSaveAt = Number.NEGATIVE_INFINITY;
  private cancelPending: (() => void) | undefined;
  /** Whether the pending save waits for the interval only, not for idle time. */
  private pendingPrompt = false;

  constructor(
    private readonly host: Pick<HostApi, 'getState' | 'setState'>,
    private readonly scheduler: SaveScheduler = browserSaveScheduler,
  ) {
    const saved = readSavedState(host.getState());
    this.current = saved.view;
    this.entries = saved.layouts;
    this.serializedLayouts = JSON.stringify(this.entries);
  }

  get state(): ViewState {
    return this.current;
  }

  /**
   * Switches to the view and target the host shows. The saved state applies when both match;
   * otherwise focus, collapse choices and viewport start over, while filters and hops stay.
   */
  select(view: ViewKind, target: string): ViewState {
    if (this.current.view === view && this.current.target === target) {
      return this.current;
    }
    return this.update({
      view,
      target,
      focus: undefined,
      collapsed: {},
      viewport: undefined,
    });
  }

  /** Changes part of the view state and schedules a save as soon as the interval allows. */
  update(change: Partial<ViewState>): ViewState {
    this.current = sanitizeViewState({ ...this.current, ...change });
    this.markDirty(true);
    return this.current;
  }

  /** The cached layout for the key, if any. */
  layout(key: string): ElkNode | undefined {
    const index = this.entries.findIndex((entry) => entry.key === key);
    const entry = this.entries[index];
    if (entry === undefined) {
      return undefined;
    }
    // Most recently used first; the order is saved with the next layout.
    this.entries = [entry, ...this.entries.slice(0, index), ...this.entries.slice(index + 1)];
    return entry.layout;
  }

  /**
   * Adds a finished layout. The least recently used entries make room; a layout that alone
   * exceeds MAX_LAYOUT_CACHE_LENGTH is not cached.
   */
  putLayout(key: string, layout: ElkNode): void {
    const serialized = fitCache(
      { key, layout },
      this.entries.filter((entry) => entry.key !== key),
    );
    if (serialized === undefined) {
      return;
    }
    this.entries = serialized.entries;
    this.serializedLayouts = serialized.text;
    this.markDirty(false);
  }

  /** Saves now if anything changed, for example when the page is about to be hidden. */
  flush(): void {
    this.cancelPending?.();
    this.cancelPending = undefined;
    if (this.dirty) {
      this.save();
    }
  }

  /** Cancels a pending save without saving. */
  dispose(): void {
    this.cancelPending?.();
    this.cancelPending = undefined;
  }

  /** Schedules a save; a prompt one waits for the interval only, the others for idle time too. */
  private markDirty(prompt: boolean): void {
    this.dirty = true;
    if (this.cancelPending !== undefined && (this.pendingPrompt || !prompt)) {
      return;
    }
    // A choice of the user does not wait for the idle time a pending layout save waits for.
    this.cancelPending?.();
    this.pendingPrompt = prompt;
    const wait = Math.max(0, this.lastSaveAt + SAVE_INTERVAL_MS - this.scheduler.now());
    if (prompt) {
      this.cancelPending = this.scheduler.delay(() => {
        this.cancelPending = undefined;
        this.save();
      }, wait);
      return;
    }
    let cancelIdle: (() => void) | undefined;
    const cancelDelay = this.scheduler.delay(() => {
      cancelIdle = this.scheduler.whenIdle(() => {
        this.cancelPending = undefined;
        this.save();
      }, SAVE_IDLE_TIMEOUT_MS);
    }, wait);
    this.cancelPending = () => {
      cancelDelay();
      cancelIdle?.();
    };
  }

  private save(): void {
    const saved: SavedState = {
      version: SAVED_STATE_VERSION,
      view: this.current,
      layouts: this.serializedLayouts,
    };
    this.dirty = false;
    this.lastSaveAt = this.scheduler.now();
    this.host.setState(saved);
  }
}

/**
 * The new entry followed by as many of the others (most recently used first) as fit, and their
 * JSON text; undefined if the new entry alone does not fit. Each entry is serialized once: a new
 * layout arrives on the main thread, so trying shorter and shorter lists would block it.
 */
function fitCache(
  added: CacheEntry,
  others: readonly CacheEntry[],
): { entries: CacheEntry[]; text: string } | undefined {
  const first = JSON.stringify(added);
  // The brackets around the list, and a comma before every further entry.
  let length = first.length + 2;
  if (length > MAX_LAYOUT_CACHE_LENGTH) {
    return undefined;
  }
  const entries = [added];
  const parts = [first];
  for (const entry of others) {
    const part = JSON.stringify(entry);
    if (length + 1 + part.length > MAX_LAYOUT_CACHE_LENGTH) {
      break;
    }
    length += 1 + part.length;
    entries.push(entry);
    parts.push(part);
  }
  // The same text as JSON.stringify(entries).
  return { entries, text: `[${parts.join(',')}]` };
}

// ---------------------------------------------------------------------------------------------
// Reading the saved state: the page wrote it, but a page of another Hearback version may have,
// so every field is checked and anything unexpected falls back to the default.

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const EDGE_KINDS: Readonly<Record<EdgeKind, true>> = {
  calls: true,
  reads: true,
  writes: true,
  mutates: true,
  inherits: true,
  overrides: true,
  imports: true,
  depends_on: true,
  lineage: true,
  joins: true,
  raises: true,
  catches: true,
  flow: true,
};

const CONFIDENCES: Readonly<Record<Confidence, true>> = {
  certain: true,
  inferred: true,
  unresolved: true,
};

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function sanitizeFilters(value: unknown): ViewFilters {
  if (!isRecord(value)) {
    return DEFAULT_FILTERS;
  }
  const hidden = Array.isArray(value.hiddenEdgeKinds) ? value.hiddenEdgeKinds : [];
  return {
    showPrivate:
      typeof value.showPrivate === 'boolean' ? value.showPrivate : DEFAULT_FILTERS.showPrivate,
    showDunder:
      typeof value.showDunder === 'boolean' ? value.showDunder : DEFAULT_FILTERS.showDunder,
    hiddenEdgeKinds: [
      ...new Set(
        hidden.filter(
          (kind): kind is EdgeKind => typeof kind === 'string' && Object.hasOwn(EDGE_KINDS, kind),
        ),
      ),
    ],
    minConfidence:
      typeof value.minConfidence === 'string' && Object.hasOwn(CONFIDENCES, value.minConfidence)
        ? (value.minConfidence as Confidence)
        : DEFAULT_FILTERS.minConfidence,
    changedOnly:
      typeof value.changedOnly === 'boolean' ? value.changedOnly : DEFAULT_FILTERS.changedOnly,
  };
}

function sanitizeViewport(value: unknown): Viewport | undefined {
  if (
    isRecord(value) &&
    isFiniteNumber(value.x) &&
    isFiniteNumber(value.y) &&
    isFiniteNumber(value.zoom) &&
    value.zoom > 0
  ) {
    return { x: value.x, y: value.y, zoom: value.zoom };
  }
  return undefined;
}

function sanitizeCollapsed(value: unknown): Readonly<Record<string, boolean>> {
  if (!isRecord(value)) {
    return {};
  }
  const choices = Object.entries(value)
    .filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean')
    .slice(0, MAX_COLLAPSE_CHOICES);
  // A record without a prototype: ids such as "__proto__" stay ordinary keys.
  return Object.assign(Object.create(null) as Record<string, boolean>, Object.fromEntries(choices));
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

/** A complete, valid ViewState from whatever was saved or passed in. */
export function sanitizeViewState(value: unknown): ViewState {
  if (!isRecord(value)) {
    return DEFAULT_VIEW_STATE;
  }
  return {
    view: isViewKind(value.view) ? value.view : undefined,
    target: optionalString(value.target),
    filters: sanitizeFilters(value.filters),
    hops:
      Number.isSafeInteger(value.hops) &&
      (value.hops as number) >= MIN_HOPS &&
      (value.hops as number) <= MAX_HOPS
        ? (value.hops as number)
        : undefined,
    focus: optionalString(value.focus),
    collapsed: sanitizeCollapsed(value.collapsed),
    viewport: sanitizeViewport(value.viewport),
    nested: typeof value.nested === 'boolean' ? value.nested : DEFAULT_VIEW_STATE.nested,
    showDetails:
      typeof value.showDetails === 'boolean' ? value.showDetails : DEFAULT_VIEW_STATE.showDetails,
  };
}

function readLayouts(text: unknown): CacheEntry[] {
  if (typeof text !== 'string' || text.length > MAX_LAYOUT_CACHE_LENGTH) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.filter(
    (entry): entry is CacheEntry =>
      isRecord(entry) &&
      typeof entry.key === 'string' &&
      isRecord(entry.layout) &&
      typeof entry.layout.id === 'string',
  );
}

function readSavedState(value: unknown): { view: ViewState; layouts: CacheEntry[] } {
  if (!isRecord(value) || value.version !== SAVED_STATE_VERSION) {
    return { view: DEFAULT_VIEW_STATE, layouts: [] };
  }
  return { view: sanitizeViewState(value.view), layouts: readLayouts(value.layouts) };
}
