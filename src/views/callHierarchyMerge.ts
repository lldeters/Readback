// The language-server comparison of a call graph (WP24, ADR 017): resolution step 4 of D05 as an
// explicit action. callHierarchyCompare.ts asks the language server for the calls within the call
// graph's hops; this module merges what it reported into the engine's document. vscode-free.
//
// - Items of the language server map to the document's nodes by file (pathKey) and range
//   containment: a node whose name contains the item's name position, or whose range contains it
//   while the item's range contains the node's name (one definition, measured from a decorator by
//   the engine and from 'def' by the language server). The innermost such node wins.
// - A call whose caller and callee are nodes with an engine edge between them confirms that edge.
//   Otherwise its call sites (the caller-side ranges) are matched against the evidence of the
//   caller's engine edges, the innermost evidence first: an edge into an unresolved node becomes
//   'resolved' and the language server's target gets an edge of its own; an edge into another
//   node is confirmed when the language server names the same target in a form the document does
//   not have: a class around the engine's __init__, or code outside the scope for an external
//   node (a stub of the standard library).
// - A call that only the language server reports becomes an inferred edge with resolvedBy
//   'languageServer'. An end that is no node of the document becomes a node of its own (id
//   'ls:…', no change status). Callees outside the graph's scope (the workspace folder) that match
//   no engine call site are not drawn: builtins are not call targets (D05), and the host cannot
//   name the external package the engine would collapse them into. Callers outside the scope are
//   not drawn either.
// - An engine edge whose caller's outgoing calls or whose callee's incoming calls the language
//   server answered, and which it did not report, is 'notReported': a disagreement. Edges into
//   unresolved nodes stay unmarked unless resolved (neither side names a target), and ghosts of a
//   compared document take no part (the language server knows the working tree only). An empty
//   answer where the engine has a certain call is no answer: VS Code also answers [] when the
//   provider throws, so such an item judges nothing and the comparison is incomplete. Each
//   direction counts by its own answers: a caller named only in an incoming answer (a recursive
//   function's self-call) has not answered its outgoing calls.
import type {
  Edge,
  GraphDocument,
  LanguageServerCheck,
  Node,
  Position,
  Range,
} from '../shared/generated/graph';
import { pathKey } from '../shared/pathKey';
import { escapeBidi } from '../shared/text';

/** Ids of the nodes the comparison adds start with this; engine ids never do (ADR 013). */
export const LANGUAGE_SERVER_NODE_PREFIX = 'ls:';
/** Ids of the edges the comparison adds start with this; engine edge ids start with 'e:'. */
export const LANGUAGE_SERVER_EDGE_PREFIX = 'ls:calls:';
/** Longest label of a node the comparison adds, as the engine shortens labels (graph.py). */
export const MAX_LANGUAGE_SERVER_LABEL = 120;

/** A zero-based span in UTF-16 code units, as vscode.Range and the graph's Position count. */
export interface Span {
  readonly start: Position;
  readonly end: Position;
}

/** What a language server's item is, by vscode.SymbolKind (callHierarchyCommands.ts). */
export type HierarchyKind = 'module' | 'class' | 'method' | 'function';

/** A definition the language server names (vscode.CallHierarchyItem). */
export interface HierarchyItem {
  /** Absolute file system path (Uri.fsPath). */
  readonly file: string;
  readonly name: string;
  readonly kind: HierarchyKind;
  /** The whole definition. */
  readonly range: Span;
  /** Its name, inside range. */
  readonly selectionRange: Span;
}

/** A call the language server reports: the call sites lie in the caller's file. */
export interface HierarchyCall {
  readonly from: HierarchyItem;
  readonly to: HierarchyItem;
  readonly sites: readonly Span[];
}

/** What the language server answered in one direction. */
export interface HierarchyAnswers {
  /** The items whose calls in this direction arrived. */
  readonly asked: readonly HierarchyItem[];
  /**
   * The calls they answered with: outgoing calls have an asked item as `from`, incoming calls as
   * `to`.
   */
  readonly calls: readonly HierarchyCall[];
}

/**
 * What the language server answered within the call graph's hops (callHierarchyCompare.ts), per
 * direction, so that each direction is judged by its own answers: a recursive function's
 * self-call in its incoming answer is no answer of its outgoing calls.
 */
export interface HierarchyExploration {
  readonly outgoing: HierarchyAnswers;
  readonly incoming: HierarchyAnswers;
}

export interface MergeOptions {
  /** Whether a file belongs to the call graph's scope: its workspace folder, or the file alone. */
  readonly inScope: (file: string) => boolean;
  readonly platform: string;
  /** The merged document has at most this many nodes (the engine's cap for call graphs). */
  readonly maxNodes: number;
}

/** How many edges the comparison judged, and how many it added. */
export interface ComparisonCounts {
  readonly confirmed: number;
  readonly notReported: number;
  readonly resolved: number;
  /** Edges only the language server reports (resolvedBy 'languageServer'). */
  readonly added: number;
}

export interface MergeResult {
  readonly document: GraphDocument;
  readonly counts: ComparisonCounts;
  /**
   * False when calls were left out because the document reached maxNodes, or when an answer was
   * empty where the engine has a certain call (silent).
   */
  readonly complete: boolean;
  /** Calls not drawn: callees or callers outside the scope (builtins among them). */
  readonly notDrawn: number;
  /**
   * Answers that judged nothing: an item whose calls in one direction came back empty although the
   * engine has a certain call there, as when the provider throws (VS Code answers [] then).
   */
  readonly silent: number;
}

function before(a: Position, b: Position): boolean {
  return a.line < b.line || (a.line === b.line && a.character < b.character);
}

function notAfter(a: Position, b: Position): boolean {
  return !before(b, a);
}

/** Whether a position lies in a span, both ends included. */
function contains(span: Span, position: Position): boolean {
  return notAfter(span.start, position) && notAfter(position, span.end);
}

function isEmpty(span: Span): boolean {
  return !before(span.start, span.end);
}

/** Whether two spans share a character; an empty span counts as the point where it lies. */
export function overlaps(a: Span, b: Span): boolean {
  if (isEmpty(a)) {
    return contains(b, a.start);
  }
  if (isEmpty(b)) {
    return contains(a, b.start);
  }
  return before(a.start, b.end) && before(b.start, a.end);
}

/** A comparable size of a span: lines first, then characters. */
function extent(span: Span): number {
  const lines = span.end.line - span.start.line;
  return lines * 1_000_000 + (span.end.character - (lines === 0 ? span.start.character : 0));
}

/** A range of the working tree (no revision), checked: engine output arrives unchecked. */
function workingRange(range: Range | undefined): Range | undefined {
  return range !== undefined && range.revision === undefined && typeof range.file === 'string'
    ? range
    : undefined;
}

/** Nodes an item can map to: definitions of the working tree. */
const MAPPABLE_KINDS: ReadonlySet<string> = new Set(['module', 'class', 'function', 'method']);

/**
 * A document without what an earlier comparison added: its nodes and edges, and the marks on the
 * engine's edges. Comparing twice therefore merges into the engine's document each time.
 */
export function withoutComparison(document: GraphDocument): GraphDocument {
  const marked = document.edges.some(
    (edge) =>
      edge.id.startsWith(LANGUAGE_SERVER_EDGE_PREFIX) ||
      callProps(edge)?.languageServer !== undefined,
  );
  if (!marked && !document.nodes.some((node) => node.id.startsWith(LANGUAGE_SERVER_NODE_PREFIX))) {
    return document;
  }
  return {
    ...document,
    nodes: document.nodes.filter((node) => !node.id.startsWith(LANGUAGE_SERVER_NODE_PREFIX)),
    edges: document.edges
      .filter((edge) => !edge.id.startsWith(LANGUAGE_SERVER_EDGE_PREFIX))
      .map((edge) => {
        const props = callProps(edge);
        if (props?.languageServer === undefined) {
          return edge;
        }
        const { languageServer: _dropped, ...rest } = props;
        const { props: _props, ...plain } = edge;
        return Object.keys(rest).length === 0 ? plain : { ...plain, props: rest };
      }),
  };
}

/** The props of a calls edge. */
function callProps(
  edge: Edge,
): { readonly resolvedBy?: string; readonly languageServer?: string } | undefined {
  if (edge.kind !== 'calls' || edge.props === undefined) {
    return undefined;
  }
  return edge.props as { readonly resolvedBy?: string; readonly languageServer?: string };
}

/** Whether an engine edge takes part: a call of the working tree. */
function comparable(edge: Edge): boolean {
  return (
    edge.kind === 'calls' &&
    edge.change !== 'deleted' &&
    !(edge.evidence ?? []).some((range) => range.revision !== undefined)
  );
}

interface LanguageServerEdge {
  readonly source: string;
  readonly target: string;
  readonly file: string;
  readonly sites: Span[];
}

/** Merges what the language server reported into a call graph; see the module comment. */
export function mergeCallHierarchy(
  engineDocument: GraphDocument,
  exploration: HierarchyExploration,
  options: MergeOptions,
): MergeResult {
  const document = withoutComparison(engineDocument);
  const { platform, inScope } = options;
  const key = (file: string) => pathKey(file, platform);
  const byId = new Map(document.nodes.map((node) => [node.id, node]));
  const taken = new Set<string>([
    ...document.nodes.map((node) => node.id),
    ...document.edges.map((edge) => edge.id),
  ]);
  const unique = (base: string): string => {
    let id = base;
    for (let suffix = 2; taken.has(id); suffix++) {
      id = `${base}#${String(suffix)}`;
    }
    taken.add(id);
    return id;
  };

  // The definitions items can map to, by file.
  const candidates = new Map<string, { node: Node; range: Range; name: Range | undefined }[]>();
  for (const node of document.nodes) {
    const range = workingRange(node.range);
    if (!MAPPABLE_KINDS.has(node.kind) || node.change === 'deleted' || range === undefined) {
      continue;
    }
    const list = candidates.get(key(range.file)) ?? [];
    list.push({ node, range, name: workingRange(node.selectionRange) });
    candidates.set(key(range.file), list);
  }
  const mapped = new Map<string, string | undefined>();
  const itemKey = (item: HierarchyItem) =>
    JSON.stringify([
      key(item.file),
      item.selectionRange.start.line,
      item.selectionRange.start.character,
    ]);
  /** The node of the document an item names, if any. */
  const nodeOf = (item: HierarchyItem): string | undefined => {
    const id = itemKey(item);
    if (mapped.has(id)) {
      return mapped.get(id);
    }
    const at = item.selectionRange.start;
    let best: { node: Node; range: Range } | undefined;
    for (const candidate of candidates.get(key(item.file)) ?? []) {
      const named = candidate.name !== undefined && contains(candidate.name, at);
      const same =
        contains(candidate.range, at) &&
        contains(item.range, (candidate.name ?? candidate.range).start);
      if ((named || same) && (best === undefined || extent(candidate.range) < extent(best.range))) {
        best = candidate;
      }
    }
    mapped.set(id, best?.node.id);
    return best?.node.id;
  };

  const added: Node[] = [];
  let complete = true;
  /** The node of an item, made when the document has none; undefined at the cap. */
  const ensureNode = (item: HierarchyItem): string | undefined => {
    const existing = nodeOf(item);
    if (existing !== undefined) {
      return existing;
    }
    if (document.nodes.length + added.length >= options.maxNodes) {
      complete = false;
      return undefined;
    }
    const at = item.selectionRange.start;
    const node: Node = {
      id: unique(
        `${LANGUAGE_SERVER_NODE_PREFIX}${item.file}:${String(at.line)}:${String(at.character)}`,
      ),
      kind: item.kind,
      label: shorten(escapeBidi(item.name === '' ? '?' : item.name)),
      range: { file: item.file, start: item.range.start, end: item.range.end },
      selectionRange: {
        file: item.file,
        start: item.selectionRange.start,
        end: item.selectionRange.end,
      },
    };
    added.push(node);
    byId.set(node.id, node);
    mapped.set(itemKey(item), node.id);
    return node.id;
  };

  // The engine's calls by caller.
  const callsFrom = new Map<string, Edge[]>();
  const engineEdge = new Map<string, Edge>();
  for (const edge of document.edges) {
    if (!comparable(edge)) {
      continue;
    }
    const list = callsFrom.get(edge.source) ?? [];
    list.push(edge);
    callsFrom.set(edge.source, list);
    engineEdge.set(JSON.stringify([edge.source, edge.target]), edge);
  }

  const checks = new Map<string, LanguageServerCheck>();
  const mark = (edge: Edge, check: LanguageServerCheck) => {
    // 'resolved' says more than 'confirmed' about the same edge.
    if (checks.get(edge.id) !== 'resolved') {
      checks.set(edge.id, check);
    }
  };
  const lsEdges = new Map<string, LanguageServerEdge>();
  const addEdge = (source: string, target: string, call: HierarchyCall) => {
    const id = JSON.stringify([source, target]);
    const entry = lsEdges.get(id) ?? { source, target, file: call.from.file, sites: [] };
    for (const site of call.sites) {
      if (!entry.sites.some((known) => sameSpan(known, site))) {
        entry.sites.push(site);
      }
    }
    lsEdges.set(id, entry);
  };
  let notDrawn = 0;

  for (const call of [...exploration.outgoing.calls, ...exploration.incoming.calls]) {
    const source = nodeOf(call.from);
    const target = nodeOf(call.to);
    if (source !== undefined && target !== undefined) {
      const direct = engineEdge.get(JSON.stringify([source, target]));
      if (direct !== undefined) {
        mark(direct, 'confirmed');
        continue;
      }
    }
    const matched = source === undefined ? undefined : siteMatch(callsFrom.get(source), call, key);
    if (matched !== undefined) {
      const end = byId.get(matched.target);
      if (end?.kind === 'unresolved') {
        // Resolved only together with the edge that shows the target (not at the cap).
        const resolvedTarget = target ?? ensureNode(call.to);
        if (source !== undefined && resolvedTarget !== undefined) {
          mark(matched, 'resolved');
          addEdge(source, resolvedTarget, call);
        }
        continue;
      }
      if (target === undefined && sameTarget(end, call.to, inScope, key)) {
        // The same call site and target, which the document names otherwise.
        mark(matched, 'confirmed');
        continue;
      }
      // Another target at the engine's call site: a disagreement, drawn below.
    }
    if (target === undefined && !inScope(call.to.file)) {
      notDrawn += 1;
      continue;
    }
    if (source === undefined && !inScope(call.from.file)) {
      notDrawn += 1;
      continue;
    }
    const from = source ?? ensureNode(call.from);
    const to = target ?? ensureNode(call.to);
    if (from !== undefined && to !== undefined) {
      addEdge(from, to, call);
    }
  }

  // An empty answer where the engine has a certain call counts as no answer: VS Code answers []
  // also when the provider throws or is not ready, and judging the engine's calls by it would flag
  // them all. The comparison is then incomplete.
  const certainFrom = new Set<string>();
  const certainTo = new Set<string>();
  for (const edge of engineEdge.values()) {
    if (edge.confidence === 'certain' && byId.get(edge.target)?.kind !== 'unresolved') {
      certainFrom.add(edge.source);
      certainTo.add(edge.target);
    }
  }
  // Each direction by its own answers: an item that is only the caller in an incoming answer (a
  // recursive function's self-call) did not answer its outgoing calls.
  const reportedFrom = new Set(exploration.outgoing.calls.map((call) => itemKey(call.from)));
  const reportedTo = new Set(exploration.incoming.calls.map((call) => itemKey(call.to)));
  let silent = 0;
  const answered = (
    items: readonly HierarchyItem[],
    reported: ReadonlySet<string>,
    certain: ReadonlySet<string>,
  ): string[] => {
    const ids: string[] = [];
    for (const item of items) {
      const id = nodeOf(item);
      if (id === undefined) {
        continue;
      }
      if (!reported.has(itemKey(item)) && certain.has(id)) {
        complete = false;
        silent += 1;
        continue;
      }
      ids.push(id);
    }
    return ids;
  };
  // Disagreements: engine calls the language server was asked about and did not report.
  const askedFrom = new Set(answered(exploration.outgoing.asked, reportedFrom, certainFrom));
  const askedTo = new Set(answered(exploration.incoming.asked, reportedTo, certainTo));
  for (const edge of engineEdge.values()) {
    if (checks.has(edge.id) || byId.get(edge.target)?.kind === 'unresolved') {
      continue;
    }
    if (askedFrom.has(edge.source) || askedTo.has(edge.target)) {
      checks.set(edge.id, 'notReported');
    }
  }

  const edges: Edge[] = document.edges.map((edge) => {
    const check = checks.get(edge.id);
    return check === undefined
      ? edge
      : { ...edge, props: { ...(callProps(edge) ?? {}), languageServer: check } };
  });
  for (const { source, target, file, sites } of lsEdges.values()) {
    edges.push({
      id: unique(`${LANGUAGE_SERVER_EDGE_PREFIX}${source}->${target}`),
      kind: 'calls',
      source,
      target,
      confidence: 'inferred',
      ...(sites.length === 0
        ? {}
        : { evidence: sites.map((site) => ({ file, start: site.start, end: site.end })) }),
      props: { resolvedBy: 'languageServer' },
    });
  }
  const counts = { confirmed: 0, notReported: 0, resolved: 0, added: lsEdges.size };
  for (const check of checks.values()) {
    counts[check] += 1;
  }
  return {
    document: { ...document, nodes: [...document.nodes, ...added], edges },
    counts,
    complete,
    notDrawn,
    silent,
  };
}

/**
 * Whether the language server's callee, which is no node of the document, is the engine's target
 * at the same call site: code outside the scope that the engine names by its package (a stub for
 * an external node), or a definition around the engine's target (a class for its __init__).
 */
function sameTarget(
  engineTarget: Node | undefined,
  callee: HierarchyItem,
  inScope: (file: string) => boolean,
  key: (file: string) => string,
): boolean {
  if (!inScope(callee.file)) {
    return engineTarget?.kind === 'external';
  }
  const range = workingRange(engineTarget?.range);
  return (
    range !== undefined &&
    key(range.file) === key(callee.file) &&
    contains(callee.range, range.start) &&
    contains(callee.range, range.end)
  );
}

function sameSpan(a: Span, b: Span): boolean {
  return (
    a.start.line === b.start.line &&
    a.start.character === b.start.character &&
    a.end.line === b.end.line &&
    a.end.character === b.end.character
  );
}

/**
 * The engine edge of a caller whose evidence holds one of the call's sites: the one with the
 * smallest such evidence, so that the inner call of f(g(x)) matches g.
 */
function siteMatch(
  edges: readonly Edge[] | undefined,
  call: HierarchyCall,
  key: (file: string) => string,
): Edge | undefined {
  const file = key(call.from.file);
  let best: { edge: Edge; size: number } | undefined;
  for (const edge of edges ?? []) {
    for (const evidence of edge.evidence ?? []) {
      if (key(evidence.file) !== file || !call.sites.some((site) => overlaps(evidence, site))) {
        continue;
      }
      const size = extent(evidence);
      if (best === undefined || size < best.size) {
        best = { edge, size };
      }
    }
  }
  return best?.edge;
}

function shorten(text: string): string {
  return text.length <= MAX_LANGUAGE_SERVER_LABEL
    ? text
    : `${text.slice(0, MAX_LANGUAGE_SERVER_LABEL - 1)}…`;
}
