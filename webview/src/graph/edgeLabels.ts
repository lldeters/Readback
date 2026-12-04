// Where the branch labels of the control flow sit (WP22). ELK does not place them (no label dummies,
// ADR 018), so the view puts each label on its edge's route, near the start, where the branch
// leaves its decision. Edges that leave one box close together would get labels on top of each
// other there, so a label that would overlap one placed before it moves further along its route.
import type { XYPosition } from '@xyflow/react';
import { estimateTextWidth } from './measure';

/** How far along its route, from the start, a label sits first (at most half the route). */
export const LABEL_DISTANCE = 20;
/** How much further a label moves when it would overlap another. */
export const LABEL_STEP = 8;
/** The length of the arrowhead (ElkEdgeMarkers), which a label must not cover. */
const ARROW_LENGTH = 9;
/** The height of a label (theme.css .elk-edge__label: line-height). */
export const LABEL_HEIGHT = 16;
/** The widest label (theme.css .elk-edge__label: max-width); longer ones end in an ellipsis. */
export const LABEL_MAX_WIDTH = 160;
/** The padding on both sides of a label's text (theme.css .elk-edge__label). */
const LABEL_PADDING = 4;

/** The point `distance` px along the route from its start; the end for a longer distance. */
export function pointAlong(
  points: readonly XYPosition[],
  distance: number,
): XYPosition | undefined {
  let remaining = distance;
  for (let index = 1; index < points.length; index++) {
    const from = points[index - 1];
    const to = points[index];
    if (from === undefined || to === undefined) {
      continue;
    }
    const length = Math.hypot(to.x - from.x, to.y - from.y);
    if (length > 0 && remaining <= length) {
      const share = remaining / length;
      return { x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share };
    }
    remaining -= length;
  }
  return points.at(-1);
}

/** The length of a route. */
export function routeLength(points: readonly XYPosition[]): number {
  let total = 0;
  for (let index = 1; index < points.length; index++) {
    const from = points[index - 1];
    const to = points[index];
    if (from !== undefined && to !== undefined) {
      total += Math.hypot(to.x - from.x, to.y - from.y);
    }
  }
  return total;
}

/**
 * The estimated width of a label on the canvas, padding included: the estimate of the UI font,
 * which is wider than the label's smaller font (0.85em), so that the estimate errs on the wide side.
 */
export function labelWidth(text: string): number {
  return Math.min(LABEL_MAX_WIDTH, estimateTextWidth(text, 'ui') + 2 * LABEL_PADDING);
}

interface Rect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

function rectAt(point: XYPosition, width: number): Rect {
  return {
    left: point.x - width / 2,
    top: point.y - LABEL_HEIGHT / 2,
    right: point.x + width / 2,
    bottom: point.y + LABEL_HEIGHT / 2,
  };
}

function overlaps(a: Rect, b: Rect): boolean {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
}

export interface LabeledRoute {
  readonly id: string;
  /** The route from the source to the target. */
  readonly points: readonly XYPosition[];
  readonly label: string;
}

/**
 * The center of every label, by edge id, in the order of the edges: LABEL_DISTANCE px along its
 * route (halfway along a shorter one), or LABEL_STEP px further each time it would overlap a label
 * placed before it, as long as it stays clear of the arrowhead; where every place overlaps, the
 * first one. Edges without a route get no place.
 */
export function placeLabels(routes: readonly LabeledRoute[]): Map<string, XYPosition> {
  const placed: Rect[] = [];
  const result = new Map<string, XYPosition>();
  for (const { id, points, label } of routes) {
    if (points.length < 2 || label === '') {
      continue;
    }
    const width = labelWidth(label);
    const length = routeLength(points);
    const first = pointAlong(points, Math.min(LABEL_DISTANCE, length / 2));
    if (first === undefined) {
      continue;
    }
    const free = (point: XYPosition): boolean =>
      !placed.some((other) => overlaps(other, rectAt(point, width)));
    let chosen = free(first) ? first : undefined;
    const last = length - ARROW_LENGTH - LABEL_HEIGHT / 2;
    for (
      let distance = LABEL_DISTANCE + LABEL_STEP;
      chosen === undefined && distance <= last;
      distance += LABEL_STEP
    ) {
      const point = pointAlong(points, distance);
      if (point !== undefined && free(point)) {
        chosen = point;
      }
    }
    chosen ??= first;
    placed.push(rectAt(chosen, width));
    result.set(id, chosen);
  }
  return result;
}
