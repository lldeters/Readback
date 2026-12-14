// Cursor sync (WP17, ADR 017, D22): the node whose range holds the editor's cursor is highlighted
// in the graph, without the engine. The host looks the cursor up in its copy of the shown
// document: the innermost node whose range contains it, in the same file (pathKey). A node's range
// starts at its first decorator (D22), so a cursor on a decorator line highlights its definition.
// Ranges with a revision (ghosts, the base version's evidence) refer to another text and never
// take part. vscode-free; the panel controller owns one EditorSync, src/views/graphPanel.ts feeds
// it the editors' selection changes.
//
// - Throttled: at most one lookup per 120 ms, the first at once and the last one always.
// - Our own reveal (openNode, openDiagnostic) selects a range, and VS Code reports that as a
//   cursor move; that echo is ignored for 500 ms, so a click on a node never moves the highlight
//   to its container or to the call around an unresolved node's evidence.
// - A newly shown document highlights the node at the current cursor at once.
import type { GraphDocument, Node, Position, Range } from '../shared/generated/graph';
import { pathKey } from '../shared/pathKey';
import type { SourceLocation } from './navigation';

/** At most one lookup per this many milliseconds while the cursor moves. */
export const SYNC_INTERVAL_MS = 120;
/** A cursor move to the range of our own reveal within this time is its echo. */
export const ECHO_MS = 500;

/** The cursor of a text editor that shows a file on disk (the file scheme). */
export interface EditorCursor {
  /** Uri.fsPath of the document. */
  readonly file: string;
  /** The primary selection; equal start and end without a selection. */
  readonly selection: { readonly start: Position; readonly end: Position };
  /** Where the cursor is: the selection's active end. */
  readonly active: Position;
}

export interface EditorSyncPorts {
  /** The document the page lays out (not a newer unparsed one, P1-025). */
  document(): GraphDocument | null;
  /** Highlights a node of that document, or nothing (the controller dedupes and posts). */
  highlight(nodeId: string | null): void;
  /** The cursor of the editor the user works in, for a newly shown document. */
  cursor(): EditorCursor | undefined;
  readonly platform: string;
  readonly now?: () => number;
  readonly setTimeout?: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

type Ranged = Node & { readonly range: Range };

function before(first: Position, second: Position): boolean {
  return (
    first.line < second.line || (first.line === second.line && first.character < second.character)
  );
}

function samePosition(first: Position, second: Position): boolean {
  return first.line === second.line && first.character === second.character;
}

/** Whether a range holds a position, its end included (a cursor right after the last character). */
function contains(range: Range, position: Position): boolean {
  return !before(position, range.start) && !before(range.end, position);
}

/**
 * Whether candidate lies inside best: it starts later or ends earlier; with the same range, it is
 * a descendant of best (its parent chain reaches best).
 */
function inner(candidate: Ranged, best: Ranged, byId: ReadonlyMap<string, Node>): boolean {
  const a = candidate.range;
  const b = best.range;
  if (!samePosition(a.start, b.start)) {
    return before(b.start, a.start);
  }
  if (!samePosition(a.end, b.end)) {
    return before(a.end, b.end);
  }
  const seen = new Set<string>();
  let parent = candidate.parent;
  while (parent !== undefined && !seen.has(parent)) {
    if (parent === best.id) {
      return true;
    }
    seen.add(parent);
    parent = byId.get(parent)?.parent;
  }
  return false;
}

/** A document's nodes with a working range, by the key of their file. */
interface FileIndex {
  readonly document: GraphDocument;
  readonly byFile: ReadonlyMap<string, readonly Ranged[]>;
  readonly byId: ReadonlyMap<string, Node>;
}

function indexOf(document: GraphDocument, platform: string): FileIndex {
  const byFile = new Map<string, Ranged[]>();
  for (const node of document.nodes) {
    const range = node.range;
    if (range === undefined || range.revision !== undefined) {
      continue;
    }
    const key = pathKey(range.file, platform);
    const list = byFile.get(key) ?? [];
    list.push({ ...node, range });
    byFile.set(key, list);
  }
  return { document, byFile, byId: new Map(document.nodes.map((node) => [node.id, node])) };
}

function innermost(index: FileIndex, file: string, position: Position, platform: string) {
  let best: Ranged | undefined;
  for (const node of index.byFile.get(pathKey(file, platform)) ?? []) {
    if (contains(node.range, position) && (best === undefined || inner(node, best, index.byId))) {
      best = node;
    }
  }
  return best?.id;
}

/**
 * The innermost node of the document whose working range contains the position in the file;
 * undefined when none does.
 */
export function nodeAt(
  document: GraphDocument | null,
  file: string,
  position: Position,
  platform: string,
): string | undefined {
  return document === null
    ? undefined
    : innermost(indexOf(document, platform), file, position, platform);
}

export class EditorSync {
  private readonly now: () => number;
  private readonly setTimer: (callback: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;
  private index: FileIndex | undefined;
  private pending: EditorCursor | undefined;
  private timer: unknown;
  private last = Number.NEGATIVE_INFINITY;
  private echo:
    | { readonly key: string; readonly range: SourceLocation['range']; readonly at: number }
    | undefined;

  constructor(private readonly ports: EditorSyncPorts) {
    this.now = ports.now ?? (() => Date.now());
    this.setTimer = ports.setTimeout ?? ((callback, ms) => setTimeout(callback, ms));
    this.clearTimer =
      ports.clearTimeout ??
      ((handle: unknown) => {
        clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
      });
  }

  /** The cursor moved in an editor of a file: highlight its node, at most every 120 ms. */
  cursorMoved(cursor: EditorCursor): void {
    if (this.isEcho(cursor)) {
      return;
    }
    this.pending = cursor;
    if (this.timer !== undefined) {
      return;
    }
    const wait = this.last + SYNC_INTERVAL_MS - this.now();
    if (wait <= 0) {
      this.flush();
      return;
    }
    this.timer = this.setTimer(() => {
      this.timer = undefined;
      this.flush();
    }, wait);
  }

  /** Our own reveal selects this location: its echo must not move the highlight. */
  revealed(location: SourceLocation): void {
    // A base version opens as a git: document, whose cursor never syncs.
    if (location.revision !== undefined) {
      return;
    }
    this.echo = {
      key: pathKey(location.file, this.ports.platform),
      range: location.range,
      at: this.now(),
    };
  }

  /** The page got a new document: highlight the node at the current cursor at once. */
  documentShown(): void {
    const cursor = this.ports.cursor();
    if (cursor !== undefined && this.isEcho(cursor)) {
      return;
    }
    this.sync(cursor);
  }

  /** The panel closed: forget the cursor, the echo and any waiting lookup. */
  reset(): void {
    if (this.timer !== undefined) {
      this.clearTimer(this.timer);
      this.timer = undefined;
    }
    this.pending = undefined;
    this.echo = undefined;
    this.index = undefined;
    this.last = Number.NEGATIVE_INFINITY;
  }

  private isEcho(cursor: EditorCursor): boolean {
    const echo = this.echo;
    return (
      echo !== undefined &&
      this.now() - echo.at <= ECHO_MS &&
      pathKey(cursor.file, this.ports.platform) === echo.key &&
      samePosition(cursor.selection.start, echo.range.start) &&
      samePosition(cursor.selection.end, echo.range.end)
    );
  }

  private flush(): void {
    const cursor = this.pending;
    this.pending = undefined;
    this.last = this.now();
    this.sync(cursor);
  }

  private sync(cursor: EditorCursor | undefined): void {
    const document = this.ports.document();
    if (document === null || cursor === undefined) {
      this.ports.highlight(null);
      return;
    }
    if (this.index?.document !== document) {
      this.index = indexOf(document, this.ports.platform);
    }
    const nodeId = innermost(this.index, cursor.file, cursor.active, this.ports.platform);
    this.ports.highlight(nodeId ?? null);
  }
}
