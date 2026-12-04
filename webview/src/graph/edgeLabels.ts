// Where the branch labels of the control flow and the cycle marks of the module graph sit (WP22).
// ELK does not place them (no label dummies, ADR 018), so the view puts each label on its edge's
// route: a branch label near the start, where the branch leaves its decision, a cycle mark near the
// middle. Edges that leave one box close together would get labels on top of each other there, so
// a label that would overlap one placed before it moves along its route.
import type { XYPosition } from '@xyflow/react';
import { estimateTextWidth } from './measure';

/** How far along its route, from the start, a label sits first (at most half the route). */
export const LABEL_DISTANCE = 20;
/** How much further a label moves when it would overlap another. */
export const LABEL_STEP = 8;
/** The length of the arrowhead (ElkEdgeMarkers), which a label must not cover. */
export const ARROW_LENGTH = 9;
/** The height of a label (theme.css .elk-edge__label: line-height). */
export const LABEL_HEIGHT = 16;
/** The widest label (theme.css .elk-edge__label: max-width); longer ones end in an ellipsis. */
export const LABEL_MAX_WIDTH = 160;
/** The padding on both sides of a label's text (theme.css .elk-edge__label). */
const LABEL_PADDING = 4;
/**
 * What a cycle mark shows beside its number: the cycle icon and the gap after it (theme.css
 * .elk-edge__cycle-mark).
 */
export const CYCLE_MARK_CHROME = 14;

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

/**
 * The route without its last `length` px, e.g. what the arrowhead covers; a shorter route keeps
 * its start only.
 */
export function trimEnd(points: readonly XYPosition[], length: number): XYPosition[] {
  const total = routeLength(points);
  const [start] = points;
  if (start === undefined) {
    return [];
  }
  if (total <= length) {
    return [start];
  }
  const kept = total - length;
  const result: XYPosition[] = [start];
  let walked = 0;
  for (let index = 1; index < points.length; index++) {
    const from = points[index - 1];
    const to = points[index];
    if (from === undefined || to === undefined) {
      continue;
    }
    const segment = Math.hypot(to.x - from.x, to.y - from.y);
    if (walked + segment >= kept) {
      const share = segment === 0 ? 0 : (kept - walked) / segment;
      result.push({ x: from.x + (to.x - from.x) * share, y: from.y + (to.y - from.y) * share });
      return result;
    }
    walked += segment;
    result.push(to);
  }
  return result;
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
  /**
   * Where the label sits first: LABEL_DISTANCE px after the start (branch labels, the default) or
   * the middle of the route (cycle marks).
   */
  readonly at?: 'start' | 'middle';
  /** Room the label takes besides its text, e.g. an icon. */
  readonly extraWidth?: number;
  /**
   * A mark that an identical one can stand for (the cycle marks of two edges of one cycle between
   * the same boxes): where no place is free and the label would only cover marks with its own
   * text, it is not placed at all (null) rather than drawn on top of them.
   */
  readonly shareable?: boolean;
}

/**
 * The center of every label, in the order of the routes: LABEL_DISTANCE px along its route (halfway
 * along a shorter one), or for a label `at` the middle, the middle of the route; then, each time
 * it would overlap a label placed before it, LABEL_STEP px further along (for a middle label also
 * back, alternately), as long as it stays clear of the arrowhead and of the start; where every
 * place overlaps, the first one, or null for a shareable label that would only cover identical
 * ones. Routes without a point to place on get undefined.
 */
export function placeLabelsInOrder(
  routes: readonly LabeledRoute[],
): (XYPosition | null | undefined)[] {
  const placed: { readonly rect: Rect; readonly label: string; readonly shareable: boolean }[] = [];
  return routes.map(({ points, label, at = 'start', extraWidth = 0, shareable = false }) => {
    if (points.length < 2 || label === '') {
      return undefined;
    }
    const width = Math.min(LABEL_MAX_WIDTH, labelWidth(label) + extraWidth);
    const length = routeLength(points);
    const start = at === 'middle' ? length / 2 : Math.min(LABEL_DISTANCE, length / 2);
    const first = pointAlong(points, start);
    if (first === undefined) {
      return undefined;
    }
    const covered = (point: XYPosition) =>
      placed.filter((other) => overlaps(other.rect, rectAt(point, width)));
    let chosen = covered(first).length === 0 ? first : undefined;
    const lowest = at === 'middle' ? LABEL_HEIGHT / 2 : start;
    const last = length - ARROW_LENGTH - LABEL_HEIGHT / 2;
    for (let step = 1; chosen === undefined; step++) {
      const forward = start + step * LABEL_STEP;
      const back = start - step * LABEL_STEP;
      const candidates = at === 'middle' ? [forward, back] : [forward];
      const inRange = candidates.filter((distance) => distance >= lowest && distance <= last);
      if (inRange.length === 0) {
        break;
      }
      for (const distance of inRange) {
        const point = pointAlong(points, distance);
        if (point !== undefined && covered(point).length === 0) {
          chosen = point;
          break;
        }
      }
    }
    if (
      chosen === undefined &&
      shareable &&
      covered(first).every((other) => other.shareable && other.label === label)
    ) {
      return null;
    }
    chosen ??= first;
    placed.push({ rect: rectAt(chosen, width), label, shareable });
    return chosen;
  });
}

/** The center of every label by edge id (placeLabelsInOrder()), for routes with distinct ids. */
export function placeLabels(routes: readonly LabeledRoute[]): Map<string, XYPosition> {
  const result = new Map<string, XYPosition>();
  for (const [position, place] of placeLabelsInOrder(routes).entries()) {
    const route = routes[position];
    if (route !== undefined && place !== undefined && place !== null) {
      result.set(route.id, place);
    }
  }
  return result;
}
