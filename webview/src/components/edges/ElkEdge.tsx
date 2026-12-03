// An edge along the route ELK computed (WP21 draws the edges of the class anatomy; WP22 adds the
// branch labels and what the other views need). The dash pattern follows the confidence and the
// color the change status, both through classes that theme.css styles. A row loop (a recursive
// method) has no route; it is drawn as a small loop beside its handle.
import { BaseEdge, type EdgeProps } from '@xyflow/react';
import type { XYPosition } from '@xyflow/react';
import type { GraphEdge } from '../../graph/toReactFlow';
import { changeClass, classNames } from '../ChangeMark';

/** The id of the arrowhead marker; ElkEdgeMarkers defines it once per page. */
export const ARROW_MARKER_ID = 'hearback-arrow';

/** The SVG path through the points. */
export function polylinePath(points: readonly XYPosition[]): string {
  return points
    .map((point, index) => `${index === 0 ? 'M' : 'L'}${String(point.x)} ${String(point.y)}`)
    .join(' ');
}

/** A loop that leaves a handle on the right side of a card and comes back to it. */
export function rowLoopPath(x: number, y: number): string {
  return `M${String(x)} ${String(y - 3)} C${String(x + 32)} ${String(y - 18)} ${String(x + 32)} ${String(y + 18)} ${String(x)} ${String(y + 3)}`;
}

export function ElkEdge({ data, sourceX, sourceY, targetX, targetY }: EdgeProps<GraphEdge>) {
  const model = data?.model;
  const points = data?.points ?? [];
  let path: string;
  if (model?.rowLoop === true) {
    path = rowLoopPath(sourceX, sourceY);
  } else if (points.length >= 2) {
    path = polylinePath(points);
  } else {
    // ELK gave no route (it should always give one): a straight line between the handles.
    path = polylinePath([
      { x: sourceX, y: sourceY },
      { x: targetX, y: targetY },
    ]);
  }
  const edge = model?.edge;
  return (
    <BaseEdge
      path={path}
      className={classNames(
        'elk-edge',
        edge !== undefined && `elk-edge--${edge.kind}`,
        edge !== undefined && `elk-edge--${edge.confidence}`,
        changeClass(edge?.change),
      )}
      markerEnd={`url(#${ARROW_MARKER_ID})`}
    />
  );
}

/** The arrowhead the edges refer to; rendered once inside the canvas, so it takes its colors. */
export function ElkEdgeMarkers() {
  return (
    <svg className="edge-markers" aria-hidden="true" focusable="false">
      <defs>
        <marker
          id={ARROW_MARKER_ID}
          viewBox="0 0 10 10"
          refX="9"
          refY="5"
          markerWidth="9"
          markerHeight="9"
          markerUnits="userSpaceOnUse"
          orient="auto-start-reverse"
        >
          <path className="edge-marker__head" d="M0 0L10 5L0 10z" />
        </marker>
      </defs>
    </svg>
  );
}
