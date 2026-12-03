// The ELK input of the call graph (WP20): one box per drawn node, calls from left to right
// (direction RIGHT), a collapsed group as a summary box. Views without a builder of their own (the
// SQL views until Phase 2) are laid out the same way, flat, with their own options.
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import type { DerivedGraph } from '../derive';
import type { MeasureText } from '../measure';
import { plainBox, rootId } from './boxes';
import {
  IdAllocator,
  usedIds,
  type BoxModel,
  type EdgeModel,
  type LayoutInput,
} from './layoutModel';
import { withLayoutOptions } from './options';

/** Every drawn node as a box in document order, every edge between two boxes at node level. */
export function buildFlat(derived: DerivedGraph, measure: MeasureText): LayoutInput {
  const ids = new IdAllocator(usedIds(derived.index.nodes, derived.edges));
  const root = rootId(ids);
  const boxes: BoxModel[] = derived.nodes.map((node) =>
    plainBox(node, derived.collapsed.get(node.id), measure),
  );
  const children: ElkNode[] = boxes.map(({ id, width, height }) => ({ id, width, height }));
  const edges: EdgeModel[] = derived.edges.map((edge) => ({
    id: edge.id,
    edge,
    source: edge.source,
    target: edge.target,
    rowLoop: false,
  }));
  const elkEdges: ElkExtendedEdge[] = edges.map(({ id, edge }) => ({
    id,
    sources: [edge.source],
    targets: [edge.target],
  }));
  return {
    view: derived.view,
    graph: withLayoutOptions({ id: root, children, edges: elkEdges }, derived.view),
    boxes,
    edges,
  };
}

/** The call graph: functions, methods, external packages and unresolved targets, flat. */
export function buildCallGraph(derived: DerivedGraph, measure: MeasureText): LayoutInput {
  return buildFlat(derived, measure);
}
