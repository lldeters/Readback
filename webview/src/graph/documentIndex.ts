// The one place in the webview that reads Node.props and Edge.props (an ESLint rule bans `.props`
// everywhere else): propsOf() types them by the node's or edge's kind through the schema's
// NodePropsByKind and EdgePropsByKind, so reading a key the contract lacks fails the typecheck.
// DocumentIndex checks the engine's output, which the host passes on unchanged except for `view`
// (the state matrix shows a class anatomy document as view stateMatrix, ADR 018), and indexes it
// for the graph model (derive.ts): nodes by id, parents and children, edges by node. It also
// escapes the bidirectional control characters in every text it hands on (labels, reasons and the
// texts in props), so that no view shows a label of analyzed code reordered (Trojan Source); ids,
// which the page sends back to the host, stay as they are.
import type {
  ChangeStatus,
  Confidence,
  Edge,
  EdgeKind,
  EdgePropsByKind,
  GraphDocument,
  Node,
  NodeKind,
  NodePropsByKind,
} from '../../../src/shared/generated/graph';
import { escapeBidi, hasBidiControl } from '../text';

/** A node whose kind is known to be K, e.g. after hasKind(). */
export type NodeOfKind<K extends NodeKind> = Node & { readonly kind: K };

/** An edge whose kind is known to be K, e.g. after edgeHasKind(). */
export type EdgeOfKind<K extends EdgeKind> = Edge & { readonly kind: K };

type UnknownRecord = Readonly<Record<string, unknown>>;

/** Props keys whose values are node ids (or lists or tables of them), never escaped. */
const ID_KEYS: ReadonlySet<string> = new Set([
  'mro',
  'matrix',
  'components',
  'owner',
  'target',
  'via',
]);

/** `value` with the bidirectional controls of its texts escaped; the same object if it has none. */
function displaySafe(value: unknown): unknown {
  if (typeof value === 'string') {
    return hasBidiControl(value) ? escapeBidi(value) : value;
  }
  if (Array.isArray(value)) {
    const items: unknown[] = value;
    const safe = items.map(displaySafe);
    return safe.some((item, position) => item !== items[position]) ? safe : value;
  }
  if (isRecord(value)) {
    let changed = false;
    const safe: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      safe[key] = ID_KEYS.has(key) ? item : displaySafe(item);
      changed ||= safe[key] !== item;
    }
    return changed ? safe : value;
  }
  return value;
}

/** A node or edge with its label, reason and props display-safe; the same object if unchanged. */
function withSafeTexts(candidate: UnknownRecord): UnknownRecord {
  const label = displaySafe(candidate.label);
  const reason = displaySafe(candidate.reason);
  const props = displaySafe(candidate.props);
  if (label === candidate.label && reason === candidate.reason && props === candidate.props) {
    return candidate;
  }
  return {
    ...candidate,
    ...(label === undefined ? {} : { label }),
    ...(reason === undefined ? {} : { reason }),
    ...(props === undefined ? {} : { props }),
  };
}

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The props of a node as its kind defines them (NodePropsByKind), or undefined when the node has
 * none. Narrow the node with hasKind() first: for a node of any kind the result is the union of
 * every props def, which has no keys in common.
 */
export function propsOf<K extends NodeKind>(
  node: NodeOfKind<K>,
): Readonly<NodePropsByKind[K]> | undefined {
  const props: unknown = node.props;
  return isRecord(props) ? (props as unknown as NodePropsByKind[K]) : undefined;
}

/** The props of an edge as its kind defines them (EdgePropsByKind), or undefined. */
export function edgePropsOf<K extends EdgeKind>(
  edge: EdgeOfKind<K>,
): Readonly<EdgePropsByKind[K]> | undefined {
  const props: unknown = edge.props;
  // Every edge props def has optional keys only, so any record fits the type.
  return isRecord(props) ? props : undefined;
}

/** Whether the node has one of the kinds; narrows it for propsOf(). */
export function hasKind<K extends NodeKind>(
  node: Node,
  ...kinds: readonly K[]
): node is NodeOfKind<K> {
  return (kinds as readonly NodeKind[]).includes(node.kind);
}

/** Whether the edge has one of the kinds; narrows it for edgePropsOf(). */
export function edgeHasKind<K extends EdgeKind>(
  edge: Edge,
  ...kinds: readonly K[]
): edge is EdgeOfKind<K> {
  return (kinds as readonly EdgeKind[]).includes(edge.kind);
}

const NODE_KINDS: Readonly<Record<NodeKind, true>> = {
  package: true,
  module: true,
  class: true,
  function: true,
  method: true,
  attribute: true,
  property: true,
  parameter: true,
  variable: true,
  statement: true,
  query: true,
  subquery: true,
  cte: true,
  table: true,
  view: true,
  column: true,
  model: true,
  source: true,
  seed: true,
  snapshot: true,
  entry: true,
  exit: true,
  block: true,
  condition: true,
  loop: true,
  try: true,
  handler: true,
  finally: true,
  with: true,
  match: true,
  case: true,
  return: true,
  raise: true,
  break: true,
  continue: true,
  external: true,
  unresolved: true,
};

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

/** Confidence from weakest to surest; the filters and the merging of edges compare ranks. */
export const CONFIDENCE_RANK: Readonly<Record<Confidence, number>> = {
  unresolved: 0,
  inferred: 1,
  certain: 2,
};

const CHANGE_STATUSES: Readonly<Record<ChangeStatus, true>> = {
  added: true,
  modified: true,
  deleted: true,
  unchanged: true,
};

/** Whether the value is a key of the table, e.g. a known enum value of engine output. */
export function isOneOf<T extends string>(
  table: Readonly<Record<T, unknown>>,
  value: unknown,
): value is T {
  return typeof value === 'string' && Object.hasOwn(table, value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/** The change status of a node or edge, or undefined when it is absent or not one of the schema's. */
export function changeOf(
  item: Pick<Node, 'change'> | Pick<Edge, 'change'>,
): ChangeStatus | undefined {
  return isOneOf(CHANGE_STATUSES, item.change) ? item.change : undefined;
}

/** Added, modified or deleted. */
export function isChanged(item: Pick<Node, 'change'> | Pick<Edge, 'change'>): boolean {
  const change = changeOf(item);
  return change !== undefined && change !== 'unchanged';
}

/**
 * The checked, indexed nodes and edges of a document. Engine output arrives unchecked, so nodes
 * without a valid id or kind, duplicate ids, edges to unknown nodes, edge ids that clash with node
 * ids, and edges of an unknown kind or confidence are left out instead of failing the whole view.
 * A parent that is unknown, the node itself or part of a cycle is ignored.
 */
export class DocumentIndex {
  /** The checked nodes, in document order. */
  readonly nodes: readonly Node[];
  /** The checked edges, in document order. */
  readonly edges: readonly Edge[];
  /** The node the document is focused on (GraphDocument.focus), when it is one of the nodes. */
  readonly focus: string | undefined;
  /** Nodes without a (valid) parent, in document order. */
  readonly roots: readonly Node[];

  private readonly byId = new Map<string, Node>();
  private readonly order = new Map<string, number>();
  private readonly parents = new Map<string, string>();
  private readonly childrenOf = new Map<string, Node[]>();
  private readonly outgoingOf = new Map<string, Edge[]>();
  private readonly incomingOf = new Map<string, Edge[]>();

  constructor(readonly document: GraphDocument) {
    const nodes: Node[] = [];
    for (const candidate of document.nodes as readonly unknown[]) {
      if (
        !isRecord(candidate) ||
        !isId(candidate.id) ||
        !isOneOf(NODE_KINDS, candidate.kind) ||
        this.byId.has(candidate.id)
      ) {
        continue;
      }
      const node = withSafeTexts(
        typeof candidate.label === 'string' ? candidate : { ...candidate, label: candidate.id },
      ) as unknown as Node;
      this.order.set(node.id, nodes.length);
      this.byId.set(node.id, node);
      nodes.push(node);
    }
    this.nodes = nodes;
    this.linkParents();
    const roots: Node[] = [];
    for (const node of nodes) {
      const parent = this.parents.get(node.id);
      if (parent === undefined) {
        roots.push(node);
      } else {
        let children = this.childrenOf.get(parent);
        if (children === undefined) {
          children = [];
          this.childrenOf.set(parent, children);
        }
        children.push(node);
      }
    }
    this.roots = roots;

    const edges: Edge[] = [];
    const edgeIds = new Set<string>();
    for (const candidate of document.edges as readonly unknown[]) {
      if (
        !isRecord(candidate) ||
        !isId(candidate.id) ||
        edgeIds.has(candidate.id) ||
        this.byId.has(candidate.id) ||
        !isOneOf(EDGE_KINDS, candidate.kind) ||
        !isOneOf(CONFIDENCE_RANK, candidate.confidence) ||
        !isId(candidate.source) ||
        !isId(candidate.target) ||
        !this.byId.has(candidate.source) ||
        !this.byId.has(candidate.target)
      ) {
        continue;
      }
      const edge = withSafeTexts(candidate) as unknown as Edge;
      edgeIds.add(edge.id);
      edges.push(edge);
      this.push(this.outgoingOf, edge.source, edge);
      this.push(this.incomingOf, edge.target, edge);
    }
    this.edges = edges;
    this.focus =
      typeof document.focus === 'string' && this.byId.has(document.focus)
        ? document.focus
        : undefined;
  }

  get view(): GraphDocument['view'] {
    return this.document.view;
  }

  node(id: string): Node | undefined {
    return this.byId.get(id);
  }

  has(id: string): boolean {
    return this.byId.has(id);
  }

  /** The position of the node in the document; comparing them keeps every result in document order. */
  orderOf(id: string): number {
    return this.order.get(id) ?? Number.MAX_SAFE_INTEGER;
  }

  parentOf(id: string): string | undefined {
    return this.parents.get(id);
  }

  children(id: string): readonly Node[] {
    return this.childrenOf.get(id) ?? [];
  }

  /** The ancestors of a node, nearest first. */
  ancestors(id: string): string[] {
    const result: string[] = [];
    for (
      let parent = this.parents.get(id);
      parent !== undefined;
      parent = this.parents.get(parent)
    ) {
      result.push(parent);
    }
    return result;
  }

  /** The number of ancestors. */
  depth(id: string): number {
    return this.ancestors(id).length;
  }

  /** Every descendant of a node, in document order (iteratively, so deep nesting cannot overflow). */
  descendants(id: string): Node[] {
    const result: Node[] = [];
    const pending = [...this.children(id)].reverse();
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      result.push(node);
      const children = this.children(node.id);
      for (let index = children.length - 1; index >= 0; index--) {
        const child = children[index];
        if (child !== undefined) {
          pending.push(child);
        }
      }
    }
    return result;
  }

  outgoing(id: string): readonly Edge[] {
    return this.outgoingOf.get(id) ?? [];
  }

  incoming(id: string): readonly Edge[] {
    return this.incomingOf.get(id) ?? [];
  }

  /** Whether the document was compared with a base, so that change statuses mean something. */
  get compared(): boolean {
    return (
      typeof this.document.meta.baseRevision === 'string' ||
      this.nodes.some((node) => changeOf(node) !== undefined)
    );
  }

  private push(map: Map<string, Edge[]>, key: string, edge: Edge): void {
    const list = map.get(key);
    if (list === undefined) {
      map.set(key, [edge]);
    } else {
      list.push(edge);
    }
  }

  /** Accepts each node's parent unless it is unknown, the node itself or closes a cycle. */
  private linkParents(): void {
    const candidate = new Map<string, string>();
    for (const node of this.nodes) {
      const parent: unknown = node.parent;
      if (isId(parent) && parent !== node.id && this.byId.has(parent)) {
        candidate.set(node.id, parent);
      }
    }
    // 1: on the current walk, 2: done. A walk that meets its own node cuts the closing link.
    const state = new Map<string, 1 | 2>();
    for (const node of this.nodes) {
      const walk: string[] = [];
      let current: string | undefined = node.id;
      while (current !== undefined && state.get(current) === undefined) {
        state.set(current, 1);
        walk.push(current);
        const next = candidate.get(current);
        if (next !== undefined && state.get(next) === 1) {
          candidate.delete(current);
          break;
        }
        current = next;
      }
      for (const id of walk) {
        state.set(id, 2);
      }
    }
    for (const [child, parent] of candidate) {
      this.parents.set(child, parent);
    }
  }
}
