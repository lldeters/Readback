// The engine's caps on a result (node_cap() and truncate() in engine/hearback_engine/graph.py,
// ADR 018), which the page assumes when it tells whether a lower hearback.graph.maxNodes would
// give a smaller graph (graphLayoutController.ts). test/repo/limits.test.ts reads each one from
// the engine's source.
import type { ViewKind } from '../../../src/shared/generated/graph';

/** The engine keeps at most ENGINE_NODE_FACTOR × maxNodes nodes (`_CAP_FACTOR`). */
export const ENGINE_NODE_FACTOR = 10;
/** The engine keeps at most ENGINE_EDGE_FACTOR × its node cap edges (`EDGE_FACTOR`). */
export const ENGINE_EDGE_FACTOR = 4;
/** The most nodes of any result (`MAX_RESULT_NODES`). */
export const ENGINE_MAX_RESULT_NODES = 10_000;
/**
 * The most nodes of a result of the views with few groups to collapse, whatever maxNodes says
 * (`MAX_CHAIN_VIEW_NODES` and `CHAIN_VIEWS`; owner decision of 2026-12-04).
 */
export const ENGINE_MAX_CHAIN_VIEW_NODES = 3_000;
export const ENGINE_CHAIN_VIEWS: readonly ViewKind[] = ['callGraph', 'controlFlow'];

/** The most nodes the engine keeps in a result of `view` for hearback.graph.maxNodes (node_cap()). */
export function engineNodeCap(maxNodes: number, view: ViewKind): number {
  const ceiling = ENGINE_CHAIN_VIEWS.includes(view)
    ? ENGINE_MAX_CHAIN_VIEW_NODES
    : ENGINE_MAX_RESULT_NODES;
  return Math.min(ENGINE_NODE_FACTOR * maxNodes, ceiling);
}
