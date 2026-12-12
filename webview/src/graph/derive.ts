// From a document and the UI state to the graph a view shows (WP20): the filters, the focus mode,
// the changed-nodes filter and the collapsing of large graphs, in that order. The result names the
// nodes to draw, the collapsed groups, and the edges between drawn nodes, where edges into a
// collapsed group end at the group and parallel ones merge. The view builders (elk/*.ts) turn it
// into ELK input; toReactFlow.ts turns the laid-out graph into React Flow nodes and edges.
import type {
  ChangeStatus,
  Confidence,
  Edge,
  EdgeKind,
  GraphDocument,
  Node,
  ViewKind,
} from '../../../src/shared/generated/graph';
import type { ViewFilters } from '../state/viewState';
import { collapseGroups, drawnEnds, hidingGroups } from './collapse';
import { CONFIDENCE_RANK, DocumentIndex, changeOf, isChanged } from './documentIndex';
import { MODULE_GRAPH_LINE_BUDGET } from './elk/options';
import { changedNeighborhood, filterEdges, filterNodes } from './filters';
import { focusNeighborhood, withAncestors } from './focus';
import { inheritedCounts, inheritedMembers, type InheritedMember } from './inherited';

export interface DeriveInput {
  readonly document: GraphDocument;
  readonly filters: ViewFilters;
  /** k of the focus mode and of the changed-nodes filter (hopsOf()). */
  readonly hops: number;
  /** The node of the focus mode, while it is on. */
  readonly focus?: string | undefined;
  /** The user's collapse choices: true collapsed, false expanded. */
  readonly collapsed: Readonly<Record<string, boolean>>;
  /** hearback.graph.maxNodes. */
  readonly maxNodes: number;
  /**
   * The symbol the view was opened for (the panel target's node, else GraphDocument.focus): the
   * filters never hide it, and its group stays open.
   */
  readonly anchor?: string | undefined;
}

/** An edge between two drawn nodes; it stands for one document edge or several merged ones. */
export interface DerivedEdge {
  /** The document edge's id, or for merged and rerouted edges a new id that starts with '#'. */
  readonly id: string;
  readonly kind: EdgeKind;
  readonly source: string;
  readonly target: string;
  /** The surest confidence of the edges it stands for. */
  readonly confidence: Confidence;
  readonly change?: ChangeStatus;
  /** The document edges it stands for, in document order. */
  readonly edges: readonly Edge[];
}

/** How many nodes the view has and shows (the large-graph warning, P1-110). */
export interface GraphSize {
  /**
   * Visible GraphDocument nodes before collapsing, member rows included, plus the inherited rows of
   * the class cards.
   */
  readonly total: number;
  /** Nodes and inherited rows shown after collapsing; a collapsed group counts once. */
  readonly shown: number;
  readonly maxNodes: number;
  /**
   * More than maxNodes nodes are visible, or the line budget collapsed packages: groups were
   * collapsed, or could not be collapsed enough.
   */
  readonly warning: boolean;
  /**
   * The module graph's line budget (D12, owner decision of 2026-12-06): the lines drawn after
   * collapsing, the budget, and how many packages it collapsed. Absent in the other views.
   */
  readonly lines?: {
    readonly drawn: number;
    readonly limit: number;
    readonly collapsed: number;
  };
}

export interface DerivedGraph {
  readonly view: ViewKind;
  readonly index: DocumentIndex;
  /** The filters the graph was derived with (the toggles show them). */
  readonly filters: ViewFilters;
  /**
   * k of the focus mode and of the changed-nodes filter (hopsOf()); the call graph's hop control
   * shows it and asks the host for a call graph with as many levels (WP22).
   */
  readonly hops: number;
  /** The nodes to draw, in document order: everything visible outside collapsed groups. */
  readonly nodes: readonly Node[];
  readonly edges: readonly DerivedEdge[];
  /** For every visible node: itself when it is drawn, else the collapsed group that shows it. */
  readonly shownAs: ReadonlyMap<string, string>;
  /**
   * The drawn groups that are collapsed, with the number of visible nodes (and inherited rows) each
   * one hides.
   */
  readonly collapsed: ReadonlyMap<string, number>;
  /**
   * The collapsed groups that hide added, modified or deleted nodes, with their number: a group's
   * own status counts only its own statements (D06), so without it collapsing would hide changes
   * (P1-046). Groups that hide no change are left out.
   */
  readonly changedInside: ReadonlyMap<string, number>;
  /**
   * The inherited rows of the drawn class cards that are not collapsed, in the views with class
   * cards (inherited.ts). The size policy counts the rows of every visible class, but only these
   * cards list them.
   */
  readonly inherited: ReadonlyMap<string, readonly InheritedMember[]>;
  /** The groups the size policy collapsed. */
  readonly autoCollapsed: ReadonlySet<string>;
  /** The user's collapse choices, which also decide whether an external package is expanded. */
  readonly choices: Readonly<Record<string, boolean>>;
  /** The node of the focus mode when it applies. */
  readonly focus: string | undefined;
  /** The symbol the view was opened for, when it is in the document. */
  readonly anchor: string | undefined;
  /** Whether the changed-nodes filter applied (it needs a compared document). */
  readonly changedOnly: boolean;
  readonly size: GraphSize;
}

/** Ids of merged or rerouted edges start with this; ids of the document never do. */
const DERIVED_EDGE_PREFIX = '#';

/** The graph a view shows for a document and the UI state. */
export function deriveGraph(input: DeriveInput): DerivedGraph {
  const index = new DocumentIndex(input.document);
  const anchor = input.anchor !== undefined && index.has(input.anchor) ? input.anchor : index.focus;
  const focus = input.focus !== undefined && index.has(input.focus) ? input.focus : undefined;
  const pinned = withAncestors(
    index,
    [anchor, focus].filter((id): id is string => id !== undefined),
  );

  let visible = filterNodes(index, input.filters, pinned);
  let edges = filterEdges(index.edges, input.filters, visible);
  let changedOnly = false;
  if (input.filters.changedOnly) {
    const changed = changedNeighborhood(index, visible, edges, input.hops);
    if (changed !== undefined) {
      changedOnly = true;
      visible = intersect(visible, withAncestors(index, [...changed, ...pinned]));
      edges = filterEdges(edges, input.filters, visible);
    }
  }
  const focusApplies = focus !== undefined && visible.has(focus);
  if (focusApplies) {
    visible = intersect(
      visible,
      withAncestors(index, [...focusNeighborhood(index, focus, input.hops, edges), ...pinned]),
    );
    edges = filterEdges(edges, input.filters, visible);
  }

  const attached = attachedPlaceholders(index, visible, edges);
  const collapse = collapseGroups(index, visible, {
    maxNodes: input.maxNodes,
    choices: input.collapsed,
    keepOpen: pinned,
    extraRows: inheritedCounts(index, visible),
    attached,
    ...(index.view === 'moduleGraph' ? { lines: { edges, limit: MODULE_GRAPH_LINE_BUDGET } } : {}),
  });
  const shownAs = new Map<string, string>();
  const changedInside = new Map<string, number>();
  for (const node of index.nodes) {
    if (!visible.has(node.id)) {
      continue;
    }
    // The outermost collapsed group around the node shows it.
    let shownBy = node.id;
    for (const group of hidingGroups(index, node.id, attached)) {
      if (collapse.collapsed.has(group)) {
        shownBy = group;
      }
    }
    shownAs.set(node.id, shownBy);
    if (shownBy !== node.id && isChanged(node)) {
      changedInside.set(shownBy, (changedInside.get(shownBy) ?? 0) + 1);
    }
  }
  const nodes = index.nodes.filter((node) => shownAs.get(node.id) === node.id);
  // Only the open cards list their inherited rows.
  const inherited = inheritedMembers(
    index,
    nodes.filter((node) => !collapse.collapsed.has(node.id)).map((node) => node.id),
    visible,
  );

  return {
    view: index.view,
    index,
    filters: input.filters,
    hops: input.hops,
    nodes,
    edges: mergeEdges(edges, shownAs, new Set(index.nodes.map((node) => node.id))),
    shownAs,
    collapsed: collapse.collapsed,
    changedInside,
    inherited,
    autoCollapsed: collapse.automatic,
    choices: input.collapsed,
    focus: focusApplies ? focus : undefined,
    anchor,
    changedOnly,
    size: {
      total: collapse.total,
      shown: collapse.shown,
      maxNodes: input.maxNodes,
      warning: collapse.total > input.maxNodes || (collapse.lines?.collapsed.size ?? 0) > 0,
      ...(collapse.lines === undefined
        ? {}
        : {
            lines: {
              drawn: collapse.lines.drawn,
              limit: MODULE_GRAPH_LINE_BUDGET,
              collapsed: collapse.lines.collapsed.size,
            },
          }),
    },
  };
}

/**
 * In the views with class cards, the parentless placeholders that only the members of one card
 * reach, by node id: that card. The class anatomy draws one placeholder per member and expression
 * (`self.tk` is never assigned, once for each of 177 methods), so the size policy must be able to
 * hide them with the card; while the card is open they stay boxes of their own.
 */
function attachedPlaceholders(
  index: DocumentIndex,
  visible: ReadonlySet<string>,
  edges: readonly Edge[],
): Map<string, string> {
  const attached = new Map<string, string>();
  if (index.view !== 'classAnatomy' && index.view !== 'stateMatrix') {
    return attached;
  }
  const cardOf = (id: string): string | undefined => {
    const card = [id, ...index.ancestors(id)].at(-1);
    return card !== undefined && index.node(card)?.kind === 'class' ? card : undefined;
  };
  const owners = new Map<string, string | null>();
  for (const edge of edges) {
    const target = index.node(edge.target);
    if (
      target?.kind !== 'unresolved' ||
      index.parentOf(target.id) !== undefined ||
      !visible.has(target.id)
    ) {
      continue;
    }
    const card = cardOf(edge.source);
    const owner = owners.get(target.id);
    owners.set(
      target.id,
      card === undefined || (owner !== undefined && owner !== card) ? null : card,
    );
  }
  for (const [id, owner] of owners) {
    if (owner !== null) {
      attached.set(id, owner);
    }
  }
  return attached;
}

function intersect(a: ReadonlySet<string>, b: ReadonlySet<string>): Set<string> {
  return new Set([...a].filter((id) => b.has(id)));
}

/** The merged change status: the one all merged edges share, else modified. */
export function mergedChange(edges: readonly Edge[]): ChangeStatus | undefined {
  const changes = new Set(
    edges.map((edge) => changeOf(edge)).filter((change) => change !== undefined),
  );
  if (changes.size <= 1) {
    return [...changes][0];
  }
  return 'modified';
}

/**
 * The edges between drawn nodes: an end inside a collapsed group moves to the group, an edge
 * inside one group disappears, and edges of one kind between the same two drawn nodes merge.
 */
function mergeEdges(
  edges: readonly Edge[],
  shownAs: ReadonlyMap<string, string>,
  nodeIds: ReadonlySet<string>,
): DerivedEdge[] {
  const buckets = new Map<string, { source: string; target: string; edges: Edge[] }>();
  for (const edge of edges) {
    // A genuine self-loop stays (a recursive call); one that collapsing made does not.
    const ends = drawnEnds(edge, shownAs);
    if (ends === undefined) {
      continue;
    }
    const [source, target] = ends;
    const key = JSON.stringify([edge.kind, source, target]);
    const bucket = buckets.get(key);
    if (bucket === undefined) {
      buckets.set(key, { source, target, edges: [edge] });
    } else {
      bucket.edges.push(edge);
    }
  }
  const taken = new Set<string>(nodeIds);
  for (const edge of edges) {
    taken.add(edge.id);
  }
  const result: DerivedEdge[] = [];
  for (const { source, target, edges: merged } of buckets.values()) {
    const [first] = merged;
    if (first === undefined) {
      continue;
    }
    const rerouted = first.source !== source || first.target !== target;
    let id = first.id;
    if (merged.length > 1 || rerouted) {
      const base = `${DERIVED_EDGE_PREFIX}${first.kind}:${source}->${target}`;
      id = base;
      for (let suffix = 2; taken.has(id); suffix++) {
        id = `${base}#${String(suffix)}`;
      }
      taken.add(id);
    }
    const confidence = merged.reduce<Confidence>(
      (surest, edge) =>
        CONFIDENCE_RANK[edge.confidence] > CONFIDENCE_RANK[surest] ? edge.confidence : surest,
      first.confidence,
    );
    const change = mergedChange(merged);
    result.push({
      id,
      kind: first.kind,
      source,
      target,
      confidence,
      ...(change === undefined ? {} : { change }),
      edges: merged,
    });
  }
  return result;
}
