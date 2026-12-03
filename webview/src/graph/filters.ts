// The view filters (P1-105, P1-106, P1-109): private and dunder members, edge kinds, the lowest
// confidence shown, and only the changed nodes plus their neighbors within k hops. Pure functions
// of the indexed document and the filters of the view state.
import type { Confidence, Edge, Node, Visibility } from '../../../src/shared/generated/graph';
import type { ViewFilters } from '../state/viewState';
import { CONFIDENCE_RANK, DocumentIndex, hasKind, isChanged, propsOf } from './documentIndex';
import { withAncestors, withinHops } from './focus';

const VISIBILITIES: Readonly<Record<Visibility, true>> = {
  public: true,
  private: true,
  dunder: true,
};

/**
 * The visibility of a Python name, as the schema defines it: dunder for __name__, private for any
 * other leading underscore (name-mangled __name included), public otherwise.
 */
export function nameVisibility(name: string): Visibility {
  if (name.length > 4 && name.startsWith('__') && name.endsWith('__')) {
    return 'dunder';
  }
  return name.startsWith('_') ? 'private' : 'public';
}

/**
 * The visibility of a member (function, method, attribute or property): FunctionProps.visibility
 * when the engine sent it, else from its name, the last dotted part of the label. Undefined for
 * every other kind, which the private and dunder filters leave alone.
 */
export function visibilityOf(node: Node): Visibility | undefined {
  if (hasKind(node, 'function', 'method')) {
    const visibility: unknown = propsOf(node)?.visibility;
    if (typeof visibility === 'string' && Object.hasOwn(VISIBILITIES, visibility)) {
      return visibility as Visibility;
    }
  }
  if (hasKind(node, 'function', 'method', 'attribute', 'property')) {
    return nameVisibility(node.label.split('.').at(-1) ?? node.label);
  }
  return undefined;
}

/** Whether a confidence is at least the lowest one the filters show. */
export function meetsConfidence(confidence: Confidence, lowest: Confidence): boolean {
  return CONFIDENCE_RANK[confidence] >= CONFIDENCE_RANK[lowest];
}

/** Whether the filters show the node itself, regardless of its containers. */
export function showsNode(node: Node, filters: ViewFilters): boolean {
  switch (visibilityOf(node)) {
    case 'private':
      if (!filters.showPrivate) {
        return false;
      }
      break;
    case 'dunder':
      if (!filters.showDunder) {
        return false;
      }
      break;
    default:
      break;
  }
  // An unresolved placeholder exists only for its unresolved edges ('certain only' hides them).
  return node.kind !== 'unresolved' || meetsConfidence('unresolved', filters.minConfidence);
}

/** Whether the filters show the edge itself, regardless of its ends. */
export function showsEdge(edge: Edge, filters: ViewFilters): boolean {
  return (
    !filters.hiddenEdgeKinds.includes(edge.kind) &&
    meetsConfidence(edge.confidence, filters.minConfidence)
  );
}

/**
 * The nodes the private, dunder and confidence filters leave. A hidden node hides its descendants;
 * the nodes in `keep` (the requested symbol and its containers) always stay, so that a filter
 * never hides what the user asked for.
 */
export function filterNodes(
  index: DocumentIndex,
  filters: ViewFilters,
  keep: ReadonlySet<string> = new Set(),
): Set<string> {
  const shown = new Set<string>();
  // Containers before their members, whatever the document order.
  const pending: Node[] = [...index.roots].reverse();
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    const parent = index.parentOf(node.id);
    if (
      keep.has(node.id) ||
      ((parent === undefined || shown.has(parent)) && showsNode(node, filters))
    ) {
      shown.add(node.id);
    }
    pending.push(...[...index.children(node.id)].reverse());
  }
  return shown;
}

/** The edges the filters show between nodes of `nodes`. */
export function filterEdges(
  edges: readonly Edge[],
  filters: ViewFilters,
  nodes: ReadonlySet<string>,
): Edge[] {
  return edges.filter(
    (edge) => nodes.has(edge.source) && nodes.has(edge.target) && showsEdge(edge, filters),
  );
}

/**
 * The changed nodes (added, modified or deleted) of `nodes`, their neighbors within `hops` over
 * `edges`, and the containers of both (P1-106). Undefined when the document was not compared, so
 * there are no changes to show and the filter does not apply.
 */
export function changedNeighborhood(
  index: DocumentIndex,
  nodes: ReadonlySet<string>,
  edges: readonly Edge[],
  hops: number,
): Set<string> | undefined {
  if (!index.compared) {
    return undefined;
  }
  const seeds = index.nodes.filter((node) => nodes.has(node.id) && isChanged(node));
  return withAncestors(
    index,
    withinHops(
      seeds.map((node) => node.id),
      hops,
      edges,
    ),
  );
}
