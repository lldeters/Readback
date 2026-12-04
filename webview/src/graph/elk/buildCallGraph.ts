// The ELK input of the call graph (WP20, WP22): one box per drawn node, calls from left to right
// (direction RIGHT), a collapsed group as a summary box. An unresolved target shows why it could
// not be resolved, in the display language, below its label, so its box grows by those lines.
// Views without a builder of their own (the SQL views until Phase 2) are laid out the same way,
// flat, with their own options.
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import type { Node } from '../../../../src/shared/generated/graph';
import { unresolvedReasonText } from '../../l10n/unresolvedReasons';
import type { DerivedGraph } from '../derive';
import { hasKind } from '../documentIndex';
import type { MeasureText } from '../measure';
import {
  BOX_MAX_WIDTH,
  BOX_MIN_WIDTH,
  BOX_PADDING,
  MAX_REASON_LINES,
  REASON_LINE_HEIGHT,
  plainBox,
  rootId,
  wrapText,
} from './boxes';
import {
  IdAllocator,
  clampWidth,
  usedIds,
  type BoxModel,
  type EdgeModel,
  type LayoutInput,
} from './layoutModel';
import { withLayoutOptions } from './options';

/** The box of a node: plainBox() unless a view draws some nodes its own way. */
export type FlatBox = (node: Node, collapsed: number | undefined, measure: MeasureText) => BoxModel;

/** Every drawn node as a box in document order, every edge between two boxes at node level. */
export function buildFlat(
  derived: DerivedGraph,
  measure: MeasureText,
  boxOf: FlatBox = plainBox,
): LayoutInput {
  const ids = new IdAllocator(usedIds(derived.index.nodes, derived.edges));
  const root = rootId(ids);
  const boxes: BoxModel[] = derived.nodes.map((node) =>
    boxOf(node, derived.collapsed.get(node.id), measure),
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

/**
 * A box of the call graph: an unresolved target gets its localized reason in lines below the
 * label, measured in the UI font, which make the box taller and at most BOX_MAX_WIDTH wide.
 */
export function callGraphBox(
  node: Node,
  collapsed: number | undefined,
  measure: MeasureText,
): BoxModel {
  const box = plainBox(node, collapsed, measure);
  if (box.type !== 'function' || !hasKind(node, 'unresolved')) {
    return box;
  }
  const room = BOX_MAX_WIDTH - 2 * BOX_PADDING;
  const reason = wrapText(unresolvedReasonText(node), room, MAX_REASON_LINES, measure, 'ui');
  if (reason.length === 0) {
    return box;
  }
  const widest = Math.max(...reason.map((line) => measure(line, 'ui')));
  return {
    ...box,
    reason,
    width: clampWidth(Math.max(box.width, widest + 2 * BOX_PADDING), BOX_MIN_WIDTH, BOX_MAX_WIDTH),
    height: box.height + reason.length * REASON_LINE_HEIGHT,
  };
}

/** The call graph: functions, methods, external packages and unresolved targets, flat. */
export function buildCallGraph(derived: DerivedGraph, measure: MeasureText): LayoutInput {
  return buildFlat(derived, measure, callGraphBox);
}
