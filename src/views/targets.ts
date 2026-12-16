// What the graph panel shows (ADR 017): a view of a file, a symbol in it or a workspace folder,
// and how the Show commands, the Explorer, the Changes tree and the page's view switcher turn into
// one. vscode-free; src/views/commands.ts reads the editor, the Explorer selection and the Quick
// Picks and passes plain paths and positions in.
//
// Multi-root: every target carries its workspace folder (root). History entries are told apart by
// view, folder, file, symbol or position, hops and scopes (sameTarget()), the paths compared like
// the file system compares them (pathKey); what the panel shows reports the folder and the focused
// node ({root, nodeId}), which the page keys its view state by. A file outside every workspace
// folder has the root '' and is analyzed on its own: its module is named by its stem, and the
// module graph, which needs a folder, is unavailable.
import type { TextPosition } from '../shared/generated/engineProtocol';
import type { GraphDocument, Node, NodeKind } from '../shared/generated/graph';
import { pathKey } from '../shared/pathKey';
import type { PanelView } from '../shared/webviewProtocol';
import {
  definitionAt,
  type PythonDefinition,
  type PythonDefinitionKind,
} from './pythonDefinitions';

/** What the panel shows; an entry of its back and forward history (graphSession.ts). */
export interface GraphTarget {
  readonly view: PanelView;
  /** Absolute path of the workspace folder; '' for a file outside every folder. */
  readonly root: string;
  /**
   * Absolute path of the analyzed file; the module graph's focus file. Absent only for a module
   * graph of a folder.
   */
  readonly file?: string;
  /** The node id the view is for: a class, function, method, property or attribute, once known. */
  readonly symbol?: string;
  /** The position the view is for when no symbol is known, or as a fallback: the cursor. */
  readonly position?: TextPosition;
  /**
   * The symbol the engine focused when the panel last showed this entry as its own (GraphDocument
   * .focus, a control flow's function): later requests of the entry name it before the symbol it
   * was opened for, so that the view stays on its symbol while edits move it. A function the panel
   * shows by position alone does not replace it (GraphController's inPlaceOf()). Not part of what
   * makes two entries the same.
   */
  readonly focus?: string;
  /**
   * Where the focus's name was in the working text when the panel last showed this entry: later
   * requests fall back to it when the focus is gone, so that a renamed function stays in view.
   * Not part of what makes two entries the same.
   */
  readonly focusAt?: TextPosition;
  /**
   * The id the base version has for the focus, where the entry knows it: the id the engine says
   * it was renamed from, or its own where the base has it (GraphController's baseIdOf()). When the
   * focus is gone, a function at its position with that base id is the same function, renamed
   * again or renamed back, and the view follows it silently. Not part of what makes two entries
   * the same.
   */
  readonly focusBase?: string;
  /** Call graph: the levels the page asked for; undefined follows hearback.graph.defaultHops. */
  readonly hops?: number;
  /** Module graph: the folders and files selected in the Explorer; none means the whole folder. */
  readonly scopes?: readonly string[];
}

/** The views whose engine request needs a function: position or symbol (ADR 012). */
export const FUNCTION_VIEWS: ReadonlySet<PanelView> = new Set(['callGraph', 'controlFlow']);

/**
 * The definitions each view can be shown for, as the engine looks them up at a position: the call
 * graph finds the innermost function or method (call_graph.py), the control flow also a property's
 * accessor (control_flow.py FUNCTION_KINDS).
 */
export const DEFINITION_KINDS: Readonly<
  Record<'callGraph' | 'controlFlow', ReadonlySet<PythonDefinitionKind>>
> = {
  callGraph: new Set(['function', 'method']),
  controlFlow: new Set(['function', 'method', 'property']),
};

/** Longest qualified name a Quick Pick item shows, in UTF-16 code units. */
export const MAX_PICK_LABEL = 200;

/** Node kinds that are symbols of the analyzed code: a request can name them (params.symbol). */
const SYMBOL_KINDS: ReadonlySet<NodeKind> = new Set([
  'class',
  'function',
  'method',
  'property',
  'attribute',
]);

/** The suffix of a control flow's entry node, whose id is the function's id plus it (ADR 013). */
const ENTRY_SUFFIX = '@entry';

function separatorOf(platform: NodeJS.Platform): string {
  return platform === 'win32' ? '\\' : '/';
}

/** Whether path is folder or lies below it, compared like the platform's file system (pathKey). */
export function isInside(
  folder: string,
  path: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (folder === '') {
    return false;
  }
  const base = pathKey(folder, platform);
  const key = pathKey(path, platform);
  if (key === base) {
    return true;
  }
  // On Windows both separators occur in paths; the folder's own spelling decides.
  const keys = platform === 'win32' ? [key, key.replaceAll('/', '\\')] : [key];
  const prefix = base.endsWith(separatorOf(platform)) ? base : base + separatorOf(platform);
  return keys.some((candidate) => candidate.startsWith(prefix));
}

/** The innermost workspace folder that holds path, or '' when none does. */
export function rootOf(
  path: string,
  folders: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string {
  let best = '';
  for (const folder of folders) {
    if (isInside(folder, path, platform) && folder.length > best.length) {
      best = folder;
    }
  }
  return best;
}

/** Two targets are the same history entry: the same view of the same thing (position aside). */
export function sameTarget(
  a: GraphTarget,
  b: GraphTarget,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return entryKey(a, platform) === entryKey(b, platform);
}

function entryKey(target: GraphTarget, platform: NodeJS.Platform): string {
  const key = (path: string | undefined) => (path === undefined ? null : pathKey(path, platform));
  return JSON.stringify([
    target.view,
    key(target.root),
    key(target.file),
    target.symbol ?? (target.position ? [target.position.line, target.position.character] : null),
    target.hops ?? null,
    (target.scopes ?? []).map((scope) => key(scope)),
  ]);
}

/**
 * Whether a file is a stub file (.pyi, in any case): VS Code opens it as Python, but 0.1.0 shows
 * none (D20, owner decision of 2026-12-15). The workspace analyses read .py files only.
 */
export function isStubFile(file: string): boolean {
  return /\.pyi$/i.test(file);
}

/** A symbol from the Changes tree (WP19) or another caller of the Show commands. */
export interface SymbolReference {
  /** Absolute path of the file that defines the symbol; for a ghost, its working path. */
  readonly file: string;
  /** The symbol's node id, as diff/compare reports it. */
  readonly nodeId: string;
}

/** Whether a command argument names a symbol: an object with a file and a node id. */
export function isSymbolReference(value: unknown): value is SymbolReference {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { file, nodeId } = value as Record<string, unknown>;
  return typeof file === 'string' && file !== '' && typeof nodeId === 'string' && nodeId !== '';
}

/** The Explorer selection inside root: the scopes of a module graph (an empty list: the folder). */
export function scopesIn(
  root: string,
  selection: readonly string[],
  platform: NodeJS.Platform = process.platform,
): string[] {
  const seen = new Set<string>();
  const scopes: string[] = [];
  for (const path of selection) {
    const key = pathKey(path, platform);
    if (key === pathKey(root, platform)) {
      // The folder itself: the whole folder.
      return [];
    }
    if (isInside(root, path, platform) && !seen.has(key)) {
      seen.add(key);
      scopes.push(path);
    }
  }
  return scopes;
}

/** A Quick Pick choice of a definition: its qualified name only (ADR 017). */
export interface DefinitionChoice {
  readonly label: string;
  readonly definition: PythonDefinition;
}

/**
 * The definitions a function view can be shown for, as Quick Pick choices in source order: the
 * qualified name only, never a signature (Quick Picks render $(icon) syntax, and Python names
 * cannot contain '$'), cut at MAX_PICK_LABEL, each name once (a property's accessors and
 * redefinitions share it).
 */
export function definitionChoices(
  definitions: readonly PythonDefinition[],
  kinds: ReadonlySet<PythonDefinitionKind>,
): DefinitionChoice[] {
  const seen = new Set<string>();
  const choices: DefinitionChoice[] = [];
  for (const definition of definitions) {
    if (!kinds.has(definition.kind) || seen.has(definition.qualname)) {
      continue;
    }
    seen.add(definition.qualname);
    const label =
      definition.qualname.length > MAX_PICK_LABEL
        ? `${definition.qualname.slice(0, MAX_PICK_LABEL - 1)}…`
        : definition.qualname;
    choices.push({ label, definition });
  }
  return choices;
}

/** The definition a function view would show at a position, as the engine would find it. */
export function functionAt(
  definitions: readonly PythonDefinition[],
  position: TextPosition,
  view: 'callGraph' | 'controlFlow',
): PythonDefinition | undefined {
  return definitionAt(definitions, position, DEFINITION_KINDS[view]);
}

/** What the page asks for with requestView. */
export interface ViewRequest {
  readonly view: PanelView;
  readonly nodeId?: string;
  readonly hops?: number;
}

/** A node's position in the working text: its name, else its start; none in a base revision. */
export function workingPosition(node: Node): TextPosition | undefined {
  const selection = node.selectionRange;
  if (selection !== undefined && selection.revision === undefined) {
    return selection.start;
  }
  const range = node.range;
  return range !== undefined && range.revision === undefined ? range.start : undefined;
}

/**
 * The target of the page's view switcher or hop choice (requestView): the requested view of the
 * node the page names, which the host looks up in its copy of the shown document; an id the
 * document does not have names nothing, and the view keeps the current file and symbol (P1-101).
 * The node decides the file and what the request names:
 * - a class, function, method, property or attribute: its id (a ghost's id too, which the engine
 *   looks up in the base version), with its name's position as the fallback;
 * - a control flow's entry: its function's id (the entry's id is that id plus '@entry');
 * - a module: its file, no symbol;
 * - another node with a working range (a control flow's statement): its position;
 * - a node without a working file (external package, unresolved call): the current file and
 *   symbol.
 * A view that needs a function and gets neither symbol nor position asks at the file's start; the
 * engine then reports that it found none. The module graph keeps the file as its focus file.
 */
export function retarget(
  current: GraphTarget,
  request: ViewRequest,
  document: GraphDocument | undefined,
  platform: NodeJS.Platform = process.platform,
): GraphTarget {
  const node =
    request.nodeId === undefined
      ? undefined
      : document?.nodes.find((candidate) => candidate.id === request.nodeId);
  let { file } = current;
  let position = current.focusAt ?? current.position;
  let symbol = current.focus ?? current.symbol;
  if (node !== undefined) {
    const range = node.range;
    const working = range !== undefined && range.revision === undefined ? range : undefined;
    // A ghost of another file names the base path of a deleted file: analyze that file.
    const ghostFile =
      range?.revision !== undefined &&
      (file === undefined || pathKey(range.file, platform) !== pathKey(file, platform))
        ? range.file
        : undefined;
    if (node.kind === 'entry' && node.id.endsWith(ENTRY_SUFFIX)) {
      symbol = node.id.slice(0, -ENTRY_SUFFIX.length);
      position = workingPosition(node);
      file = working?.file ?? file;
    } else if (SYMBOL_KINDS.has(node.kind)) {
      symbol = node.id;
      position = workingPosition(node);
      file = working?.file ?? ghostFile ?? file;
    } else if (node.kind === 'module') {
      symbol = undefined;
      position = undefined;
      file = working?.file ?? ghostFile ?? file;
    } else if (working !== undefined) {
      symbol = undefined;
      position = workingPosition(node);
      file = working.file;
    }
  }
  const { view } = request;
  if (view === 'moduleGraph') {
    return {
      view,
      root: current.root,
      ...(file === undefined ? {} : { file }),
      ...(current.view === 'moduleGraph' && current.scopes !== undefined
        ? { scopes: current.scopes }
        : {}),
    };
  }
  if (FUNCTION_VIEWS.has(view) && symbol === undefined && position === undefined) {
    position = { line: 0, character: 0 };
  }
  const hops =
    view === 'callGraph'
      ? (request.hops ?? (current.view === 'callGraph' ? current.hops : undefined))
      : undefined;
  return {
    view,
    root: current.root,
    ...(file === undefined ? {} : { file }),
    ...(symbol === undefined ? {} : { symbol }),
    ...(position === undefined ? {} : { position }),
    ...(hops === undefined ? {} : { hops }),
  };
}
