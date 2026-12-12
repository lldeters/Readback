// Where a node of the shown graph lies in the code (WP17, ADR 017, D22). The page sends node ids
// only; the host looks them up in its own copy of the document it sent, so a page can never name a
// location the engine did not report. vscode-free; src/views/graphPanel.ts opens the result.
//
// - A node with a range: its name (selectionRange), else the start of its range. A ghost's range
//   carries the base revision (Range.revision), whose text the positions refer to: it opens that
//   revision, read-only.
// - An unresolved node (no range): the evidence of an edge into it, the call site or base
//   expression it stands for; working-tree evidence before evidence of the base version.
// - An external node (no range): a package or symbol outside the workspace, which has no file the
//   host could show; the user gets the reason instead.
// - Anything else without a range (a control flow's exit, a module graph's package directory):
//   nothing.
import type { Diagnostic, GraphDocument, Node, Range } from '../shared/generated/graph';
import { escapeBidi } from '../shared/text';

/** Where a node or diagnostic lies: a file, a range, and the revision of a base version. */
export interface SourceLocation {
  readonly file: string;
  readonly range: Pick<Range, 'start' | 'end'>;
  /** The Git revision whose text the range refers to (a ghost, Range.revision). */
  readonly revision?: string;
}

/** What a node of the shown document leads to. */
export type NodeNavigation =
  | { readonly kind: 'location'; readonly location: SourceLocation }
  /** Outside the workspace: name is the node's label, safe to show (externalName). */
  | { readonly kind: 'external'; readonly name: string }
  /** unknown: the document has no such node (P1-101); noLocation: the node has none. */
  | { readonly kind: 'none'; readonly reason: 'unknown' | 'noLocation' };

/** A ghost and the working file to compare its base version with. */
export interface GhostDiff {
  /** The ghost's location in its base revision. */
  readonly base: SourceLocation & { readonly revision: string };
  /**
   * The working file that holds the ghost's container: the file of its nearest container that the
   * working tree still has; undefined when none of them is in the document.
   */
  readonly working: string | undefined;
}

/** Longest name an explanation shows. */
const MAX_NAME_LENGTH = 200;

function locationOf(range: Range, selection: Pick<Range, 'start' | 'end'>): SourceLocation {
  return {
    file: range.file,
    range: { start: selection.start, end: selection.end },
    ...(range.revision === undefined ? {} : { revision: range.revision }),
  };
}

/** A node's own location: its name, else the start of its range. */
function nodeLocation(node: Node & { readonly range: Range }): SourceLocation {
  const { range, selectionRange } = node;
  // The name only where it lies in the same text as the range.
  const named = selectionRange?.file === range.file && selectionRange.revision === range.revision;
  return locationOf(range, named ? selectionRange : { start: range.start, end: range.start });
}

/** The evidence of the edges into a node: the working tree's first, then the base version's. */
function evidenceOf(document: GraphDocument, nodeId: string): Range | undefined {
  const ranges = document.edges
    .filter((edge) => edge.target === nodeId)
    .flatMap((edge) => edge.evidence ?? []);
  return ranges.find((range) => range.revision === undefined) ?? ranges[0];
}

/**
 * A node's name for a message: bidirectional controls escaped (src/shared/text.ts), '$(' escaped
 * so that VS Code does not render it as an icon, and cut at 200 characters.
 */
export function displayName(name: string): string {
  const cut = name.length > MAX_NAME_LENGTH ? `${name.slice(0, MAX_NAME_LENGTH - 1)}…` : name;
  return escapeBidi(cut).replaceAll('$(', '\\$(');
}

/** Where a node of the document leads (openNode). */
export function nodeNavigation(document: GraphDocument | null, nodeId: string): NodeNavigation {
  const node = document?.nodes.find((candidate) => candidate.id === nodeId);
  if (document === null || node === undefined) {
    return { kind: 'none', reason: 'unknown' };
  }
  if (node.range !== undefined) {
    return { kind: 'location', location: nodeLocation({ ...node, range: node.range }) };
  }
  switch (node.kind) {
    case 'unresolved': {
      const evidence = evidenceOf(document, node.id);
      return evidence === undefined
        ? { kind: 'none', reason: 'noLocation' }
        : { kind: 'location', location: locationOf(evidence, evidence) };
    }
    case 'external':
      return { kind: 'external', name: displayName(node.label) };
    default:
      return { kind: 'none', reason: 'noLocation' };
  }
}

/**
 * Where a diagnostic of the document points (openDiagnostic): its range, else the start of its
 * file; undefined for an index the document does not have or a diagnostic without either.
 */
export function diagnosticLocation(
  document: GraphDocument | null,
  index: number,
): SourceLocation | undefined {
  const diagnostic: Diagnostic | undefined = document?.diagnostics[index];
  if (diagnostic === undefined) {
    return undefined;
  }
  if (diagnostic.range !== undefined) {
    return locationOf(diagnostic.range, diagnostic.range);
  }
  if (diagnostic.file !== undefined) {
    const start = { line: 0, character: 0 };
    return { file: diagnostic.file, range: { start, end: start } };
  }
  return undefined;
}

/**
 * The base version of a ghost and the working file to compare it with (the details pane's
 * comparison); undefined for any other node.
 */
export function ghostDiff(document: GraphDocument | null, nodeId: string): GhostDiff | undefined {
  const byId = new Map(document?.nodes.map((node) => [node.id, node]));
  const node = byId.get(nodeId);
  const revision = node?.range?.revision;
  if (node?.range === undefined || revision === undefined) {
    return undefined;
  }
  const base = { ...nodeLocation({ ...node, range: node.range }), revision };
  // The nearest container with a working range: a renamed file's ghost names the old path, while
  // its class or module in the working tree names the new one.
  const seen = new Set<string>([node.id]);
  let parent = node.parent === undefined ? undefined : byId.get(node.parent);
  while (parent !== undefined && !seen.has(parent.id)) {
    seen.add(parent.id);
    if (parent.range !== undefined && parent.range.revision === undefined) {
      return { base, working: parent.range.file };
    }
    parent = parent.parent === undefined ? undefined : byId.get(parent.parent);
  }
  return { base, working: undefined };
}
