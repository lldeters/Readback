// Focus mode (P1-107): the focused symbol, everything within k hops of it, and the containers that
// show them. The same neighborhood serves the changed-nodes filter (filters.ts).
import type { Edge } from '../../../src/shared/generated/graph';
import type { DocumentIndex } from './documentIndex';

/**
 * The seeds and every node within `hops` edges of them, in either direction, over `edges` only
 * (breadth first, so a large graph costs one pass per hop).
 */
export function withinHops(
  seeds: Iterable<string>,
  hops: number,
  edges: readonly Edge[],
): Set<string> {
  const neighbors = new Map<string, string[]>();
  const link = (from: string, to: string): void => {
    const list = neighbors.get(from);
    if (list === undefined) {
      neighbors.set(from, [to]);
    } else {
      list.push(to);
    }
  };
  for (const edge of edges) {
    link(edge.source, edge.target);
    link(edge.target, edge.source);
  }
  const reached = new Set(seeds);
  let frontier = [...reached];
  for (let hop = 0; hop < hops && frontier.length > 0; hop++) {
    const next: string[] = [];
    for (const id of frontier) {
      for (const neighbor of neighbors.get(id) ?? []) {
        if (!reached.has(neighbor)) {
          reached.add(neighbor);
          next.push(neighbor);
        }
      }
    }
    frontier = next;
  }
  return reached;
}

/** The nodes plus all their ancestors: a member is shown inside its class card or package. */
export function withAncestors(index: DocumentIndex, ids: Iterable<string>): Set<string> {
  const result = new Set<string>();
  for (const id of ids) {
    result.add(id);
    for (const ancestor of index.ancestors(id)) {
      if (result.has(ancestor)) {
        break;
      }
      result.add(ancestor);
    }
  }
  return result;
}

/**
 * Focus mode: the focused node with its descendants (a focused class keeps its members), every
 * node within `hops` of them over `edges`, and the containers of all of them.
 */
export function focusNeighborhood(
  index: DocumentIndex,
  focus: string,
  hops: number,
  edges: readonly Edge[],
): Set<string> {
  const seeds = [focus, ...index.descendants(focus).map((node) => node.id)];
  return withAncestors(index, withinHops(seeds, hops, edges));
}
