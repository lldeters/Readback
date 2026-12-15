// Contract between the extension host (src/views) and the webview app (webview/src), version 2
// (ADR 018). Pure types plus runtime guards: no 'vscode' or DOM imports, so both sides can use it.
// Messages are closed: a guard rejects unknown types, unknown keys and oversized values.
import type { Confidence, EdgeKind, GraphDocument, ViewKind } from './generated/graph';

/** Id of the <meta> element whose data-boot attribute carries the WebviewBootData. */
export const BOOT_ELEMENT_ID = 'hearback-boot';

/** Id of the element the webview app renders into. */
export const ROOT_ELEMENT_ID = 'root';

/** Longest text a message carries in a text field, in UTF-16 code units. */
export const MAX_TEXT_LENGTH = 2000;

/**
 * Longest SVG, Mermaid or JSON text that exportFile carries: 32 Mi UTF-16 code units, which the
 * host writes as UTF-8 (a file of at most 96 MiB; ADR 019).
 */
export const MAX_EXPORT_TEXT_LENGTH = 32 * 1024 * 1024;

/** Largest PNG that exportFile carries (64 MiB). */
export const MAX_EXPORT_PNG_BYTES = 64 * 1024 * 1024;

/** Longest text that copyText carries (1 Mi UTF-16 code units). */
export const MAX_COPY_TEXT_LENGTH = 1024 * 1024;

/** At most this many long-task durations travel in one layoutDone message. */
export const MAX_LONG_TASKS = 100;

/**
 * The range of hearback.graph.defaultHops and of a requested hop count. The settings' limits and
 * defaults live here once: the host's settings use them, and test/repo/manifest.test.ts compares
 * them with package.json and the engine protocol.
 */
export const MIN_HOPS = 1;
export const MAX_HOPS = 10;

/** The range of hearback.graph.maxNodes. */
export const MIN_MAX_NODES = 50;
export const MAX_MAX_NODES = 5000;

/** The graph schema version this webview reads (shared/graph-schema.json). */
export const GRAPH_SCHEMA_VERSION: GraphDocument['schemaVersion'] = 2;

/** Data the host embeds in the webview HTML (data-boot attribute of #hearback-boot, HTML-escaped JSON). */
export interface WebviewBootData {
  /** Which kind of page this is; there is only the graph panel. */
  readonly view: 'graph';
  /** vscode.env.language, e.g. 'en' or 'de'. */
  readonly locale: string;
  /** vscode.l10n.bundle (undefined for English): passed to l10n.config({ contents }) in the webview. */
  readonly l10nBundle: Record<string, string> | undefined;
  /** asWebviewUri of dist/webview/layout.worker.js, Hearback's part of the layout worker. */
  readonly workerUri: string;
  /**
   * asWebviewUri of dist/webview/elkjs/elk.bundled.js, the unmodified elkjs file. The page fetches
   * it and the worker script and starts one classic worker from both, joined into one blob.
   */
  readonly elkUri: string;
  /** True only when the extension runs in ExtensionMode.Test: the page then honors 'test' messages. */
  readonly testMode: boolean;
}

// ---------------------------------------------------------------------------------------------
// Shared parts

/** Views the panel can show and the page can request (spec 6.1). */
export type PanelView = Extract<
  ViewKind,
  'classAnatomy' | 'stateMatrix' | 'callGraph' | 'controlFlow' | 'moduleGraph'
>;

const PANEL_VIEWS: Readonly<Record<PanelView, true>> = {
  classAnatomy: true,
  stateMatrix: true,
  callGraph: true,
  controlFlow: true,
  moduleGraph: true,
};

const VIEW_KINDS: Readonly<Record<ViewKind, true>> = {
  ...PANEL_VIEWS,
  queryAnatomy: true,
  columnLineage: true,
  tableLineage: true,
  dbtModelGraph: true,
  tableAccess: true,
};

/** What the panel shows: a workspace folder and, within it, the focused symbol. */
export interface ViewTarget {
  /** Absolute path of the workspace folder; empty for a file outside every folder. */
  readonly root: string;
  /** The node the view is focused on, usually GraphDocument.focus. */
  readonly nodeId?: string;
}

/**
 * hearback.diff.base: HEAD compares with the last commit, mergeBase with the merge base of HEAD and
 * the main branch. The host's settings (src/engine/settings.ts) use this type too.
 */
export type DiffBase = 'HEAD' | 'mergeBase';

/** The base a document was compared with (spec 5.4). */
export interface CompareInfo {
  readonly base: DiffBase;
  /** Commit SHA of the base, the same as GraphDocument.meta.baseRevision. */
  readonly revision: string;
}

/** The settings the page applies itself (hearback.graph.*). */
export interface WebviewSettings {
  /** hearback.graph.maxNodes: visible GraphDocument nodes, member rows included. */
  readonly maxNodes: number;
  /** hearback.graph.defaultHops */
  readonly defaultHops: number;
}

/** The defaults of hearback.graph.maxNodes and hearback.graph.defaultHops. */
export const DEFAULT_WEBVIEW_SETTINGS: WebviewSettings = Object.freeze({
  maxNodes: 300,
  defaultHops: 2,
});

/**
 * Why an analysis gave no result; src/engine/analysis/failureState.ts classifies the failures with
 * this type. noInterpreter: no usable Python (also an interpreter that cannot run the engine).
 * crashed: the engine died during the request or its start. crashLoop: it crashed repeatedly,
 * automatic starts are paused. timeout: no answer within hearback.engine.timeoutMs. engineError:
 * the engine rejected the request or cannot run in this installation, or the request was too
 * large to send. cancelled: the request was cancelled without being replaced. There is no
 * confirmation state: background starts skip the confirmation of workspace interpreters and fall
 * back to PATH (ADR 011).
 */
export type AnalysisFailureKind =
  'noInterpreter' | 'crashed' | 'crashLoop' | 'timeout' | 'engineError' | 'cancelled';

const ANALYSIS_FAILURE_KINDS: Readonly<Record<AnalysisFailureKind, true>> = {
  noInterpreter: true,
  crashed: true,
  crashLoop: true,
  timeout: true,
  engineError: true,
  cancelled: true,
};

/**
 * The failure banner, which the host builds with failureBanner() (failureState.ts). The page
 * localizes it by kind and keeps the last graph visible below it.
 */
export interface FailureBanner {
  readonly kind: AnalysisFailureKind;
  /** rerun: request again; restartEngine: restart the engine first (clears the crash history). */
  readonly retry: 'rerun' | 'restartEngine';
  /** Whether the banner offers Select Interpreter… */
  readonly selectInterpreter: boolean;
}

export type ExportFormat = 'svg' | 'png' | 'mermaid' | 'json';

const EXPORT_FORMATS: Readonly<Record<ExportFormat, true>> = {
  svg: true,
  png: true,
  mermaid: true,
  json: true,
};

/** A Content Security Policy violation observed in the webview (securitypolicyviolation event). */
export interface CspViolation {
  readonly directive: string;
  readonly blockedUri: string;
}

// ---------------------------------------------------------------------------------------------
// Messages from the host to the page

/** Replaces the displayed graph; a null document shows the empty state. */
export interface SetGraphMessage {
  readonly type: 'setGraph';
  readonly document: GraphDocument | null;
  /** null exactly when the document is null: a document always comes with its target. */
  readonly target: ViewTarget | null;
  /** null when the document was not compared with a base. */
  readonly compare: CompareInfo | null;
  readonly settings: WebviewSettings;
  /**
   * The host's number for the document it shows, which the page's layoutDone repeats: a page
   * may lay out an earlier document, or the same one again after a reload, while the host
   * already shows the next.
   */
  readonly serial?: number;
}

/** An analysis is running (or finished); busy also starts the layout worker early. */
export interface SetBusyMessage {
  readonly type: 'setBusy';
  readonly busy: boolean;
  /** Workspace indexing: files done out of total. */
  readonly progress?: { readonly done: number; readonly total: number };
}

/** Shows or clears the failure banner. */
export interface SetBannerMessage {
  readonly type: 'setBanner';
  readonly banner: FailureBanner | null;
}

/** Cursor sync: highlights the node at the editor's cursor, or nothing. */
export interface HighlightMessage {
  readonly type: 'highlight';
  readonly nodeId: string | null;
}

/** Selects a node and moves the viewport to it. */
export interface FocusNodeMessage {
  readonly type: 'focusNode';
  readonly nodeId: string;
}

/** The hearback.graph.* settings changed. */
export interface SettingsMessage {
  readonly type: 'settings';
  readonly settings: WebviewSettings;
}

/** Moves the keyboard focus into the graph search (hearback.focusGraphSearch). */
export interface FocusSearchMessage {
  readonly type: 'focusSearch';
}

/** How an exportFile or copyText request ended. */
export interface ExportDoneMessage {
  readonly type: 'exportDone';
  readonly format: ExportFormat;
  readonly outcome: 'saved' | 'copied' | 'cancelled' | 'failed';
}

/** Does what a click (or, with focusEditor, a double-click) on the node does. */
export interface ClickNodeAction {
  readonly kind: 'clickNode';
  readonly nodeId: string;
  readonly focusEditor: boolean;
}

/**
 * The filters of the page's view state (webview/src/state/viewState.ts), as a test sets them and
 * the page reports them.
 */
export interface TestFilters {
  readonly showPrivate: boolean;
  readonly showDunder: boolean;
  readonly hiddenEdgeKinds: readonly EdgeKind[];
  readonly minConfidence: Confidence;
  readonly changedOnly: boolean;
}

/** The viewport of the canvas: its pan and zoom. */
export interface TestViewport {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

/** Sets the filters the way the filter menu does. */
export interface SetFiltersAction {
  readonly kind: 'setFilters';
  readonly filters: TestFilters;
}

/** Moves the canvas the way panning and zooming do. */
export interface SetViewportAction {
  readonly kind: 'setViewport';
  readonly viewport: TestViewport;
}

/** Actions the integration tests drive through the hidden test commands. */
export type TestAction = ClickNodeAction | SetFiltersAction | SetViewportAction | ExportTestAction;

/** Test hooks: the page honors them only when the boot data has testMode. */
export interface TestMessage {
  readonly type: 'test';
  readonly action: TestAction;
}

/** Messages from the host to the webview. Validate with isHostToWebviewMessage. */
export type HostToWebviewMessage =
  | SetGraphMessage
  | SetBusyMessage
  | SetBannerMessage
  | HighlightMessage
  | FocusNodeMessage
  | SettingsMessage
  | FocusSearchMessage
  | ExportDoneMessage
  | TestMessage
  | LanguageServerMessage;

/** What the host sends while it has no graph, also in reply to 'ready'. */
export const EMPTY_GRAPH_MESSAGE: SetGraphMessage = Object.freeze({
  type: 'setGraph',
  document: null,
  target: null,
  compare: null,
  settings: DEFAULT_WEBVIEW_SETTINGS,
});

// ---------------------------------------------------------------------------------------------
// Messages from the page to the host (untrusted input)

/** A layout finished: from the worker, or from the page's layout cache. */
export interface LayoutDoneMessage {
  readonly type: 'layoutDone';
  /** Time ELK spent inside the worker; 0 for a cached layout. */
  readonly layoutMs: number;
  /** Whether the layout came from the page's layout cache instead of the worker. */
  readonly cached: boolean;
  /**
   * Only for the first graph a page shows: time from receiving the document until the frame that
   * shows the layout has been drawn, the worker start included.
   */
  readonly firstViewMs?: number;
  /**
   * Durations of the main-thread long tasks from receiving the document until that frame was
   * drawn, the receiving task and the frame's rendering included; at most MAX_LONG_TASKS.
   */
  readonly longTasks?: readonly number[];
  /** The serial of the setGraph message whose document was laid out, if it had one. */
  readonly serial?: number;
}

/**
 * Text formats carry a string, PNG carries bytes (a Uint8Array arrives as one on the host).
 * suggestedName is a file name without a directory part: no '/', '\' or control characters,
 * and not '.' or '..'. The host still makes it a valid file name on its platform.
 */
export type ExportFileMessage =
  | {
      readonly type: 'exportFile';
      readonly format: Exclude<ExportFormat, 'png'>;
      readonly suggestedName: string;
      readonly data: string;
    }
  | {
      readonly type: 'exportFile';
      readonly format: 'png';
      readonly suggestedName: string;
      readonly data: Uint8Array;
    };

/** Messages from the webview to the host. Always validate with isWebviewToHostMessage. */
export type WebviewToHostMessage =
  | { readonly type: 'ready' }
  | { readonly type: 'workerReady'; readonly roundTripMs: number }
  | { readonly type: 'workerError'; readonly message: string }
  | ({ readonly type: 'cspViolation' } & CspViolation)
  | { readonly type: 'error'; readonly message: string }
  /** The page sends node ids only; the host resolves locations from its copy of the document. */
  | { readonly type: 'openNode'; readonly nodeId: string; readonly focusEditor: boolean }
  | {
      readonly type: 'requestView';
      readonly view: PanelView;
      readonly nodeId?: string;
      readonly hops?: number;
    }
  | { readonly type: 'navigate'; readonly direction: 'back' | 'forward' }
  | { readonly type: 'retry' }
  | { readonly type: 'selectInterpreter' }
  /** Index into the current document's diagnostics. */
  | { readonly type: 'openDiagnostic'; readonly index: number }
  | ExportFileMessage
  | { readonly type: 'copyText'; readonly text: string }
  | { readonly type: 'compareWithLanguageServer' }
  | LayoutDoneMessage
  | ViewStateMessage
  | BannersShownMessage
  | OpenDiffMessage;

/**
 * Test mode only: the page's filters and viewport, after every change of its view state and after
 * it loaded, so that a test can check that they survive hiding and showing the panel (P1-117).
 */
export interface ViewStateMessage {
  readonly type: 'viewState';
  readonly filters: TestFilters;
  /** null while the page has not moved or fitted the canvas yet. */
  readonly viewport: TestViewport | null;
}

export type WebviewToHostType = WebviewToHostMessage['type'];

// ---------------------------------------------------------------------------------------------
// Guards

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Whether the record has no keys beyond the allowed ones. */
function hasOnlyKeys(value: UnknownRecord, allowed: readonly string[]): boolean {
  return Object.keys(value).every((key) => allowed.includes(key));
}

function isText(value: unknown, max = MAX_TEXT_LENGTH): value is string {
  return typeof value === 'string' && value.length <= max;
}

function isNodeId(value: unknown): value is string {
  return isText(value) && value !== '';
}

/** Path separators and control characters (C0, DEL and C1). */
const NOT_IN_FILE_NAMES = /[/\\\p{Cc}]/u;

/** A file name without a directory part (see ExportFileMessage). */
function isFileName(value: unknown): value is string {
  return (
    isText(value) &&
    value !== '' &&
    value !== '.' &&
    value !== '..' &&
    !NOT_IN_FILE_NAMES.test(value)
  );
}

function isDuration(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return Number.isSafeInteger(value) && (value as number) >= min && (value as number) <= max;
}

function isSerial(value: unknown): value is number {
  return isIntegerIn(value, 0, Number.MAX_SAFE_INTEGER);
}

function isOneOf<T extends string>(table: Readonly<Record<T, true>>, value: unknown): value is T {
  return typeof value === 'string' && Object.hasOwn(table, value);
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

function isTestFilters(value: unknown): value is TestFilters {
  if (
    !isRecord(value) ||
    !hasOnlyKeys(value, [
      'showPrivate',
      'showDunder',
      'hiddenEdgeKinds',
      'minConfidence',
      'changedOnly',
    ])
  ) {
    return false;
  }
  const { showPrivate, showDunder, hiddenEdgeKinds, minConfidence, changedOnly } = value;
  return (
    typeof showPrivate === 'boolean' &&
    typeof showDunder === 'boolean' &&
    Array.isArray(hiddenEdgeKinds) &&
    hiddenEdgeKinds.length <= Object.keys(EDGE_KINDS).length &&
    hiddenEdgeKinds.every((kind) => isOneOf(EDGE_KINDS, kind)) &&
    isOneOf(CONFIDENCES, minConfidence) &&
    typeof changedOnly === 'boolean'
  );
}

function isTestViewport(value: unknown): value is TestViewport {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['x', 'y', 'zoom']) &&
    typeof value.x === 'number' &&
    Number.isFinite(value.x) &&
    typeof value.y === 'number' &&
    Number.isFinite(value.y) &&
    typeof value.zoom === 'number' &&
    Number.isFinite(value.zoom) &&
    value.zoom > 0
  );
}

/** Whether value is a ViewKind of the graph schema. */
export function isViewKind(value: unknown): value is ViewKind {
  return isOneOf(VIEW_KINDS, value);
}

/** Whether value is a view the panel can show. */
export function isPanelView(value: unknown): value is PanelView {
  return isOneOf(PANEL_VIEWS, value);
}

/**
 * The top level of a GraphDocument: schema version, view and the arrays. Code that reads nodes
 * and edges still checks each element, because the host passes engine output on unchanged.
 */
export function isGraphDocument(value: unknown): value is GraphDocument {
  return (
    isRecord(value) &&
    value.schemaVersion === GRAPH_SCHEMA_VERSION &&
    isViewKind(value.view) &&
    (value.focus === undefined || typeof value.focus === 'string') &&
    Array.isArray(value.nodes) &&
    Array.isArray(value.edges) &&
    Array.isArray(value.diagnostics) &&
    isRecord(value.meta)
  );
}

function isLayoutDone(value: UnknownRecord): boolean {
  const { layoutMs, cached, firstViewMs, longTasks, serial } = value;
  return (
    hasOnlyKeys(value, ['type', 'layoutMs', 'cached', 'firstViewMs', 'longTasks', 'serial']) &&
    isDuration(layoutMs) &&
    typeof cached === 'boolean' &&
    (serial === undefined || isSerial(serial)) &&
    (firstViewMs === undefined || isDuration(firstViewMs)) &&
    (longTasks === undefined ||
      (Array.isArray(longTasks) &&
        longTasks.length <= MAX_LONG_TASKS &&
        longTasks.every((duration) => isDuration(duration))))
  );
}

function isExportFile(value: UnknownRecord): boolean {
  const { format, suggestedName, data } = value;
  if (
    !hasOnlyKeys(value, ['type', 'format', 'suggestedName', 'data']) ||
    !isOneOf(EXPORT_FORMATS, format) ||
    !isFileName(suggestedName)
  ) {
    return false;
  }
  return format === 'png'
    ? data instanceof Uint8Array && data.byteLength <= MAX_EXPORT_PNG_BYTES
    : isText(data, MAX_EXPORT_TEXT_LENGTH);
}

const NO_FIELDS = ['type'] as const;

/** Runtime guard for messages arriving from the webview (untrusted input). */
export function isWebviewToHostMessage(value: unknown): value is WebviewToHostMessage {
  if (!isRecord(value) || typeof value.type !== 'string') {
    return false;
  }
  switch (value.type) {
    case 'ready':
    case 'retry':
    case 'selectInterpreter':
    case 'compareWithLanguageServer':
      return hasOnlyKeys(value, NO_FIELDS);
    case 'workerReady':
      return hasOnlyKeys(value, ['type', 'roundTripMs']) && isDuration(value.roundTripMs);
    case 'workerError':
    case 'error':
      return hasOnlyKeys(value, ['type', 'message']) && isText(value.message);
    case 'cspViolation':
      return (
        hasOnlyKeys(value, ['type', 'directive', 'blockedUri']) &&
        isText(value.directive) &&
        isText(value.blockedUri)
      );
    case 'openNode':
      return (
        hasOnlyKeys(value, ['type', 'nodeId', 'focusEditor']) &&
        isNodeId(value.nodeId) &&
        typeof value.focusEditor === 'boolean'
      );
    case 'requestView':
      return (
        hasOnlyKeys(value, ['type', 'view', 'nodeId', 'hops']) &&
        isPanelView(value.view) &&
        (value.nodeId === undefined || isNodeId(value.nodeId)) &&
        (value.hops === undefined || isIntegerIn(value.hops, MIN_HOPS, MAX_HOPS))
      );
    case 'navigate':
      return (
        hasOnlyKeys(value, ['type', 'direction']) &&
        (value.direction === 'back' || value.direction === 'forward')
      );
    case 'openDiagnostic':
      return (
        hasOnlyKeys(value, ['type', 'index']) &&
        isIntegerIn(value.index, 0, Number.MAX_SAFE_INTEGER)
      );
    case 'exportFile':
      return isExportFile(value);
    case 'copyText':
      return hasOnlyKeys(value, ['type', 'text']) && isText(value.text, MAX_COPY_TEXT_LENGTH);
    case 'layoutDone':
      return isLayoutDone(value);
    case 'viewState':
      return (
        hasOnlyKeys(value, ['type', 'filters', 'viewport']) &&
        isTestFilters(value.filters) &&
        (value.viewport === null || isTestViewport(value.viewport))
      );
    case 'banners':
      return isBannersShown(value);
    case 'openDiff':
      return isOpenDiff(value);
    default:
      return false;
  }
}

function isViewTarget(value: unknown): value is ViewTarget {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['root', 'nodeId']) &&
    typeof value.root === 'string' &&
    (value.nodeId === undefined || isNodeId(value.nodeId))
  );
}

function isCompareInfo(value: unknown): value is CompareInfo {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['base', 'revision']) &&
    (value.base === 'HEAD' || value.base === 'mergeBase') &&
    isNodeId(value.revision)
  );
}

/** Whether value is a valid WebviewSettings object. */
export function isWebviewSettings(value: unknown): value is WebviewSettings {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['maxNodes', 'defaultHops']) &&
    isIntegerIn(value.maxNodes, MIN_MAX_NODES, MAX_MAX_NODES) &&
    isIntegerIn(value.defaultHops, MIN_HOPS, MAX_HOPS)
  );
}

function isFailureBanner(value: unknown): value is FailureBanner {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['kind', 'retry', 'selectInterpreter']) &&
    isOneOf(ANALYSIS_FAILURE_KINDS, value.kind) &&
    (value.retry === 'rerun' || value.retry === 'restartEngine') &&
    typeof value.selectInterpreter === 'boolean'
  );
}

function isProgress(value: unknown): boolean {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['done', 'total']) &&
    isIntegerIn(value.total, 0, Number.MAX_SAFE_INTEGER) &&
    isIntegerIn(value.done, 0, value.total)
  );
}

function isTestAction(value: unknown): value is TestAction {
  if (!isRecord(value)) {
    return false;
  }
  switch (value.kind) {
    case 'clickNode':
      return (
        hasOnlyKeys(value, ['kind', 'nodeId', 'focusEditor']) &&
        isNodeId(value.nodeId) &&
        typeof value.focusEditor === 'boolean'
      );
    case 'setFilters':
      return hasOnlyKeys(value, ['kind', 'filters']) && isTestFilters(value.filters);
    case 'setViewport':
      return hasOnlyKeys(value, ['kind', 'viewport']) && isTestViewport(value.viewport);
    case 'export':
      return isExportTestAction(value);
    default:
      return false;
  }
}

function isSetGraph(value: UnknownRecord): boolean {
  const { document, target, compare, settings, serial } = value;
  return (
    hasOnlyKeys(value, ['type', 'document', 'target', 'compare', 'settings', 'serial']) &&
    (serial === undefined || isSerial(serial)) &&
    (document === null || isGraphDocument(document)) &&
    (target === null || isViewTarget(target)) &&
    // A document always comes with its target, the empty state without one.
    (document === null) === (target === null) &&
    (compare === null || isCompareInfo(compare)) &&
    isWebviewSettings(settings)
  );
}

/** Runtime guard for messages arriving from the host. */
export function isHostToWebviewMessage(value: unknown): value is HostToWebviewMessage {
  if (!isRecord(value) || typeof value.type !== 'string') {
    return false;
  }
  switch (value.type) {
    case 'setGraph':
      return isSetGraph(value);
    case 'setBusy':
      return (
        hasOnlyKeys(value, ['type', 'busy', 'progress']) &&
        typeof value.busy === 'boolean' &&
        (value.progress === undefined || isProgress(value.progress))
      );
    case 'setBanner':
      return (
        hasOnlyKeys(value, ['type', 'banner']) &&
        (value.banner === null || isFailureBanner(value.banner))
      );
    case 'highlight':
      return (
        hasOnlyKeys(value, ['type', 'nodeId']) && (value.nodeId === null || isNodeId(value.nodeId))
      );
    case 'focusNode':
      return hasOnlyKeys(value, ['type', 'nodeId']) && isNodeId(value.nodeId);
    case 'settings':
      return hasOnlyKeys(value, ['type', 'settings']) && isWebviewSettings(value.settings);
    case 'focusSearch':
      return hasOnlyKeys(value, NO_FIELDS);
    case 'exportDone':
      return (
        hasOnlyKeys(value, ['type', 'format', 'outcome']) &&
        isOneOf(EXPORT_FORMATS, value.format) &&
        (value.outcome === 'saved' ||
          value.outcome === 'copied' ||
          value.outcome === 'cancelled' ||
          value.outcome === 'failed')
      );
    case 'test':
      return hasOnlyKeys(value, ['type', 'action']) && isTestAction(value.action);
    case 'languageServer':
      return isLanguageServerMessage(value);
    default:
      return false;
  }
}

// ---------------------------------------------------------------------------------------------
// Export (WP25, ADR 019). The page sends exportFile and copyText (above) and the host answers with
// exportDone; this block adds the test action behind hearback._test.exportTo.

/**
 * Test mode: exports the shown graph in a format, as the export menu does; the host then writes
 * the exportFile it receives to the path the test gave, without a save dialog.
 */
export interface ExportTestAction {
  readonly kind: 'export';
  readonly format: ExportFormat;
}

function isExportTestAction(value: UnknownRecord): boolean {
  return hasOnlyKeys(value, ['kind', 'format']) && isOneOf(EXPORT_FORMATS, value.format);
}

// ---------------------------------------------------------------------------------------------
// Boot data

export type BootDataResult =
  | { readonly ok: true; readonly data: WebviewBootData }
  | { readonly ok: false; readonly reason: string };

function isStringRecord(value: unknown): value is Record<string, string> {
  return isRecord(value) && Object.values(value).every((entry) => typeof entry === 'string');
}

/**
 * Validates parsed boot data. The attribute is the only input the page gets before it can talk to
 * the host, so it is checked like a message.
 */
export function parseWebviewBootData(value: unknown): BootDataResult {
  const invalid = (reason: string): BootDataResult => ({ ok: false, reason });
  if (!isRecord(value)) {
    return invalid('the boot data is not an object');
  }
  const { view, locale, l10nBundle, workerUri, elkUri, testMode } = value;
  if (view !== 'graph') {
    return invalid('the view is not "graph"');
  }
  if (typeof locale !== 'string') {
    return invalid('the locale is not a string');
  }
  // JSON has no undefined: an English page has no l10nBundle property at all.
  if (l10nBundle !== undefined && l10nBundle !== null && !isStringRecord(l10nBundle)) {
    return invalid('the l10n bundle is not a map of strings');
  }
  if (typeof workerUri !== 'string' || workerUri === '') {
    return invalid('the worker URI is missing');
  }
  if (typeof elkUri !== 'string' || elkUri === '') {
    return invalid('the elkjs URI is missing');
  }
  if (testMode !== undefined && typeof testMode !== 'boolean') {
    return invalid('testMode is not a boolean');
  }
  return {
    ok: true,
    data: {
      view,
      locale,
      l10nBundle: l10nBundle ?? undefined,
      workerUri,
      elkUri,
      testMode: testMode ?? false,
    },
  };
}

// ---------------------------------------------------------------------------------------------
// Host-side state for the integration tests

/** The last layoutDone report of the page. */
export interface LayoutReport {
  readonly layoutMs: number;
  readonly cached: boolean;
  readonly firstViewMs?: number;
  readonly longTasks?: readonly number[];
  /** The serial of the document the page laid out (SetGraphMessage.serial). */
  readonly serial?: number;
}

/** State the host records per graph panel; exposed to integration tests via a hidden command. */
export interface GraphPanelState {
  readonly open: boolean;
  /** The page reported 'ready' and has not been destroyed since (a hidden panel loses its page). */
  readonly ready: boolean;
  readonly workerReady: boolean;
  readonly workerRoundTripMs: number | undefined;
  readonly cspViolations: readonly CspViolation[];
  readonly errors: readonly string[];
  /** layoutDone messages since the panel opened; reloads of its page do not reset the count. */
  readonly layouts: number;
  /** The last layoutDone of the current page. */
  readonly lastLayout: LayoutReport | undefined;
  /**
   * The first layoutDone for the document the host shows (the serial of its setGraph), on any
   * page: later layouts of it (a reloaded page, new filters) and late ones of earlier documents
   * do not replace it.
   */
  readonly shownLayout: LayoutReport | undefined;
  /** Test mode: the filters and viewport the current page reported last (viewState). */
  readonly viewState: Omit<ViewStateMessage, 'type'> | undefined;
  /** Test mode: the banners the current page reported last (BannersShownMessage). */
  readonly banners: readonly string[] | undefined;
}

// ---------------------------------------------------------------------------------------------
// The graph panel controller (WP16, ADR 017): the page's report of its banners in test mode.

/** At most this many banners travel in one BannersShownMessage. */
export const MAX_REPORTED_BANNERS = 50;

/** Longest entry of a BannersShownMessage. */
const MAX_BANNER_KEY_LENGTH = 100;

/**
 * Test mode only: the banners the page shows, after it loaded and after each change, so that a
 * test can see a banner that the host cannot (P1-025: an edit that breaks the file shows its
 * syntax error over the last graph). One entry per shown banner, in order: 'failure:<kind>',
 * 'progress', 'languageServer:<outcome>', 'size', and 'diagnostic:<code>' for a diagnostic of the
 * document; then 'more:<N>' when 'Show N more messages' hides N diagnostics, which are not listed.
 */
export interface BannersShownMessage {
  readonly type: 'banners';
  readonly banners: readonly string[];
}

function isBannersShown(value: UnknownRecord): boolean {
  const { banners } = value;
  return (
    hasOnlyKeys(value, ['type', 'banners']) &&
    Array.isArray(banners) &&
    banners.length <= MAX_REPORTED_BANNERS &&
    banners.every((banner) => isText(banner, MAX_BANNER_KEY_LENGTH) && banner !== '')
  );
}

// ---------------------------------------------------------------------------------------------
// Editor sync and navigation (WP17, ADR 017): the details pane compares a ghost with the working
// tree.

/**
 * The details pane's "Compare with Working Tree" on a ghost (a node whose range has a revision):
 * the host opens VS Code's diff of the base version with the working file. Like openNode, the page
 * sends the node id only; the host resolves both sides from its copy of the document.
 */
export interface OpenDiffMessage {
  readonly type: 'openDiff';
  readonly nodeId: string;
}

function isOpenDiff(value: UnknownRecord): boolean {
  return hasOnlyKeys(value, ['type', 'nodeId']) && isNodeId(value.nodeId);
}

// ---------------------------------------------------------------------------------------------
// The language-server comparison (WP24, ADR 017): the page's compareWithLanguageServer (above)
// and the host's answer. The host sends the merged call graph with setGraph, then this message;
// the page shows it as a banner until the next setGraph.

/**
 * How a comparison of the shown call graph with the language server ended. compared: the host
 * merged what the language server reported (the document's edges carry the results). unavailable:
 * the language server reported no call hierarchy at the call graph's function (VS Code answers
 * the same when no installed language server provides one). baseOnly: the function exists only in
 * the base version, which the language server does not know. failed: asking failed. graphChanged:
 * a re-analysis showed a newer call graph of the same view before the answer arrived, so nothing
 * was merged.
 */
export type LanguageServerOutcome =
  'compared' | 'unavailable' | 'baseOnly' | 'failed' | 'graphChanged';

const LANGUAGE_SERVER_OUTCOMES: Readonly<Record<LanguageServerOutcome, true>> = {
  compared: true,
  unavailable: true,
  baseOnly: true,
  failed: true,
  graphChanged: true,
};

/** The result of a comparison, with the number of edges it judged and added. */
export interface LanguageServerComparison {
  readonly outcome: LanguageServerOutcome;
  /**
   * compared: false when the language server did not answer every call within the call graph's
   * hops in time, or reported more than the graph can hold.
   */
  readonly complete: boolean;
  /** Engine edges the language server reports too (CallEdgeProps.languageServer). */
  readonly confirmed: number;
  /** Engine edges it was asked about and does not report. */
  readonly notReported: number;
  /** Engine edges into unresolved targets that it resolved. */
  readonly resolved: number;
  /** Edges only it reports (resolvedBy 'languageServer'). */
  readonly added: number;
}

/** The end of a comparison of the shown call graph with the language server. */
export interface LanguageServerMessage {
  readonly type: 'languageServer';
  readonly comparison: LanguageServerComparison;
}

function isCount(value: unknown): value is number {
  return isIntegerIn(value, 0, Number.MAX_SAFE_INTEGER);
}

/** Whether value is a valid LanguageServerComparison. */
export function isLanguageServerComparison(value: unknown): value is LanguageServerComparison {
  return (
    isRecord(value) &&
    hasOnlyKeys(value, ['outcome', 'complete', 'confirmed', 'notReported', 'resolved', 'added']) &&
    isOneOf(LANGUAGE_SERVER_OUTCOMES, value.outcome) &&
    typeof value.complete === 'boolean' &&
    isCount(value.confirmed) &&
    isCount(value.notReported) &&
    isCount(value.resolved) &&
    isCount(value.added)
  );
}

function isLanguageServerMessage(value: UnknownRecord): boolean {
  return hasOnlyKeys(value, ['type', 'comparison']) && isLanguageServerComparison(value.comparison);
}
