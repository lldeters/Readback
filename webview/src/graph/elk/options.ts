// ELK layered options for Hearback's graphs (ADR 018, D12): one base, additions per view, and a
// fast variant that applies when an estimate of the layout cost is high. The view builders
// (build*.ts) put the result on the root of the ELK graph, so every option here must be one that
// ELK reads from a parent (options.test.ts checks that).
import type { ElkNode, LayoutOptions } from 'elkjs/lib/elk-api';
import type { ViewKind } from '../../../../src/shared/generated/graph';

/**
 * Every layout: layered with orthogonal edges, 24 px between nodes and 48 px between layers.
 * Node placement stays BRANDES_KOEPF, ELK's default: NETWORK_SIMPLEX node placement took
 * 3.1–3.9 s instead of about 0.7 s on 300-node call graphs and control flows. Layering keeps
 * ELK's default, network simplex layering, which those times include.
 */
export const BASE_LAYOUT_OPTIONS: Readonly<LayoutOptions> = Object.freeze({
  'elk.algorithm': 'layered',
  'elk.edgeRouting': 'ORTHOGONAL',
  'elk.spacing.nodeNode': '24',
  'elk.layered.spacing.nodeNodeBetweenLayers': '48',
  'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
});

/**
 * What each view adds. Class anatomy: base classes on top (inherits edges point up). An edge
 * between two rows of one card runs between their fixed ports, so no self-loop option applies:
 * ELK reads selfLoopDistribution from each node, not from the root, and only for free ports.
 * Control flow: top to bottom, with loops broken depth first. The model order of the input, which
 * the builders make deterministic, applies in the default variant only
 * (DEFAULT_VARIANT_VIEW_OPTIONS).
 */
export const VIEW_LAYOUT_OPTIONS: Readonly<Record<ViewKind, Readonly<LayoutOptions>>> =
  Object.freeze({
    classAnatomy: { 'elk.direction': 'UP' },
    stateMatrix: { 'elk.direction': 'UP' },
    callGraph: { 'elk.direction': 'RIGHT' },
    controlFlow: {
      'elk.direction': 'DOWN',
      'elk.layered.cycleBreaking.strategy': 'DEPTH_FIRST',
    },
    moduleGraph: { 'elk.direction': 'RIGHT' },
    // SQL and dbt views arrive in Phase 2; until then they lay out like a module graph.
    queryAnatomy: { 'elk.direction': 'RIGHT' },
    columnLineage: { 'elk.direction': 'RIGHT' },
    tableLineage: { 'elk.direction': 'RIGHT' },
    dbtModelGraph: { 'elk.direction': 'RIGHT' },
    tableAccess: { 'elk.direction': 'RIGHT' },
  });

/**
 * Nested package boxes in the module graph: ELK must route the edges between packages itself
 * (SEPARATE_CHILDREN left 444 of 454 such edges unrouted), and ROOT coordinates spare the
 * renderer the relative ones.
 */
export const NESTED_LAYOUT_OPTIONS: Readonly<LayoutOptions> = Object.freeze({
  'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
  'elk.json.shapeCoords': 'ROOT',
  'elk.json.edgeCoords': 'ROOT',
});

/** Nested package boxes only up to this many boxes; above, the module graph stays flat (D12). */
export const MAX_NESTED_BOXES = 100;

/**
 * The module graph's line budget (D12, owner decision of 2026-12-06, ADR 018): while it draws more
 * edges than this, the size policy collapses packages, those that bring the most drawn lines first
 * (collapse.ts). ELK's time grows with the edges more than with the boxes: a module graph of 208
 * boxes and 2,232 edges took 5.8 s, one of 1,187 edges 2.8 s.
 */
export const MODULE_GRAPH_LINE_BUDGET = 800;

/** The fast variant: one crossing-minimization pass and no greedy switch. */
export const FAST_VARIANT_OPTIONS: Readonly<LayoutOptions> = Object.freeze({
  'elk.layered.thoroughness': '1',
  'elk.layered.crossingMinimization.greedySwitch.type': 'OFF',
});

/**
 * What a view adds in the default variant only: the model order (NODES_AND_EDGES) of the class
 * anatomy, the state matrix, the call graph and the control flow. In the fast variant it made a
 * wide layer or long edges across many layers take seconds, against 0.1 to 1.2 s without it
 * (Node, the real builders, ADR 018): 600 callers of one function 31 s, an if/elif chain of 150
 * branches 16.6 s, a match statement of 600 cases 9 s and 300 subclasses of one class 7.2 s, past
 * the layout timeout or close to it. ELK's other model-order strategies were as slow. Up to the
 * default variant's limits a layer has at most 100 boxes; an if/elif chain of 48 branches, the
 * longest there, takes about 0.4 s.
 */
export const DEFAULT_VARIANT_VIEW_OPTIONS: Readonly<
  Partial<Record<ViewKind, Readonly<LayoutOptions>>>
> = Object.freeze({
  classAnatomy: { 'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES' },
  stateMatrix: { 'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES' },
  callGraph: { 'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES' },
  controlFlow: { 'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES' },
});

/** Above any of these counts the fast variant applies (D12). */
export const FAST_VARIANT_LIMITS: Readonly<LayoutCost> = Object.freeze({
  boxes: 100,
  ports: 150,
  edges: 300,
});

/** What drives ELK's layout time. */
export interface LayoutCost {
  /** Every node below the root, compound nodes included. */
  readonly boxes: number;
  readonly ports: number;
  /** Edges at every level of the hierarchy. */
  readonly edges: number;
}

export type LayoutVariant = 'default' | 'fast';

/** Counts boxes, ports and edges of an ELK graph (iteratively, so deep nesting cannot overflow). */
export function estimateLayoutCost(graph: ElkNode): LayoutCost {
  let boxes = 0;
  let ports = 0;
  let edges = 0;
  const pending: ElkNode[] = [graph];
  for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
    if (node !== graph) {
      boxes += 1;
    }
    ports += node.ports?.length ?? 0;
    edges += node.edges?.length ?? 0;
    pending.push(...(node.children ?? []));
  }
  return { boxes, ports, edges };
}

/** The fast variant applies when a single count is above its limit. */
export function layoutVariantFor(cost: LayoutCost): LayoutVariant {
  return cost.boxes > FAST_VARIANT_LIMITS.boxes ||
    cost.ports > FAST_VARIANT_LIMITS.ports ||
    cost.edges > FAST_VARIANT_LIMITS.edges
    ? 'fast'
    : 'default';
}

/** The root layout options for a graph of the view with the given cost. */
export function layoutOptionsFor(view: ViewKind, cost: LayoutCost): LayoutOptions {
  const fast = layoutVariantFor(cost) === 'fast';
  return {
    ...BASE_LAYOUT_OPTIONS,
    ...VIEW_LAYOUT_OPTIONS[view],
    ...(fast ? FAST_VARIANT_OPTIONS : DEFAULT_VARIANT_VIEW_OPTIONS[view]),
  };
}

/**
 * The graph with the root options for its view and cost; options the builder already set on the
 * root win (for example NESTED_LAYOUT_OPTIONS).
 */
export function withLayoutOptions(graph: ElkNode, view: ViewKind): ElkNode {
  return {
    ...graph,
    layoutOptions: {
      ...layoutOptionsFor(view, estimateLayoutCost(graph)),
      ...graph.layoutOptions,
    },
  };
}
