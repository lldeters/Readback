// An edge along the route ELK computed (WP21 for the class anatomy, WP22 for the other views). The
// route keeps ELK's own end points: the boxes sit exactly where ELK placed them, so its start and
// end points already lie on their borders, spread along a side where several edges meet it, while
// snapping them to a box's one handle would bend the route (ADR 018). The dash pattern follows the
// confidence and the change status adds its color, a wider stroke, its own arrowhead and a band
// beside the line in the status's line style (solid, dotted, dashed), all through classes that
// theme.css styles; an exception edge of the control flow is dashed. A control-flow edge shows its
// localized branch label near the start of its route. A row loop (a recursive method) has no route;
// it is drawn as a small loop beside its handle.
import { BaseEdge, EdgeLabelRenderer, type EdgeProps, type XYPosition } from '@xyflow/react';
import { placeLabels } from '../../graph/edgeLabels';
import type { GraphEdge } from '../../graph/toReactFlow';
import { changeClass, changeSymbol, classNames } from '../ChangeMark';

/** The id of the arrowhead marker; ElkEdgeMarkers defines it once per page. */
export const ARROW_MARKER_ID = 'hearback-arrow';

/** The change statuses with an arrowhead of their own, in the change color. */
const CHANGE_MARKERS = ['added', 'modified', 'deleted'] as const;

/**
 * The arrowhead of an edge in its change status: one marker per status, so that the head has the
 * edge's color without relying on context-stroke, which the webview's oldest Chromium (138, in
 * VS Code 1.105) was not checked for.
 */
export function arrowMarkerId(change: string | undefined): string {
  return changeSymbol(change) === undefined
    ? ARROW_MARKER_ID
    : `${ARROW_MARKER_ID}-${String(change)}`;
}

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
  let route: readonly XYPosition[];
  if (model?.rowLoop === true) {
    path = rowLoopPath(sourceX, sourceY);
    route = [];
  } else if (points.length >= 2) {
    path = polylinePath(points);
    route = points;
  } else {
    // ELK gave no route (it should always give one): a straight line between the handles.
    route = [
      { x: sourceX, y: sourceY },
      { x: targetX, y: targetY },
    ];
    path = polylinePath(route);
  }
  const edge = model?.edge;
  const change = edge?.change;
  const changed = changeSymbol(change) !== undefined;
  const label = data?.label;
  // toReactFlow() places the labels of a layout together, so that they do not overlap.
  const at =
    label === undefined || label === ''
      ? undefined
      : (data?.labelAt ?? placeLabels([{ id: '', points: route, label }]).get(''));
  return (
    <>
      {changed ? (
        // The change status as a line style, beside the confidence's dash pattern on the line.
        <path className={classNames('elk-edge__change', changeClass(change))} d={path} />
      ) : null}
      <BaseEdge
        path={path}
        className={classNames(
          'elk-edge',
          edge !== undefined && `elk-edge--${edge.kind}`,
          edge !== undefined && `elk-edge--${edge.confidence}`,
          model?.exceptional === true && 'elk-edge--exceptional',
          changeClass(change),
        )}
        markerEnd={`url(#${arrowMarkerId(change)})`}
      />
      {at === undefined ? null : (
        <EdgeLabelRenderer>
          <div
            className="elk-edge__label"
            // Positioned through the CSSOM, which the Content Security Policy allows (ADR 008).
            style={{
              transform: `translate(-50%, -50%) translate(${String(at.x)}px, ${String(at.y)}px)`,
            }}
            title={label}
            aria-hidden="true"
          >
            {label}
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
}

/**
 * The arrowheads the edges refer to, one per change status; rendered once inside the canvas, so
 * they take its colors.
 */
export function ElkEdgeMarkers() {
  return (
    <svg className="edge-markers" aria-hidden="true" focusable="false">
      <defs>
        {[undefined, ...CHANGE_MARKERS].map((change) => (
          <marker
            key={arrowMarkerId(change)}
            id={arrowMarkerId(change)}
            viewBox="0 0 10 10"
            refX="9"
            refY="5"
            markerWidth="9"
            markerHeight="9"
            markerUnits="userSpaceOnUse"
            orient="auto-start-reverse"
          >
            <path
              className={classNames('edge-marker__head', changeClass(change))}
              d="M0 0L10 5L0 10z"
            />
          </marker>
        ))}
      </defs>
    </svg>
  );
}
