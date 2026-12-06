// placeLabelsInOrder() as it was before the grid index (ADR 018): every step tests every label
// placed before it. labelIndex.test.ts compares the index with it on small inputs that cover the
// grid's edge cases, and webview/test/perf/labels.perf.test.ts on the large fans, where the
// reference takes seconds.
import type { XYPosition } from '@xyflow/react';
import {
  ARROW_LENGTH,
  LABEL_DISTANCE,
  LABEL_HEIGHT,
  LABEL_MAX_WIDTH,
  LABEL_STEP,
  labelWidth,
  pointAlong,
  routeLength,
  type LabeledRoute,
} from '../../src/graph/edgeLabels';

interface Rect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** The rectangle of a label of `width` centered on `point`, as placeLabelsInOrder() takes it. */
export function labelRect(point: XYPosition, width: number): Rect {
  return {
    left: point.x - width / 2,
    top: point.y - LABEL_HEIGHT / 2,
    right: point.x + width / 2,
    bottom: point.y + LABEL_HEIGHT / 2,
  };
}

/** placeLabelsInOrder() without the index: every step tests every label placed before. */
export function placeWithoutIndex(
  routes: readonly LabeledRoute[],
): (XYPosition | null | undefined)[] {
  const overlaps = (a: Rect, b: Rect) =>
    a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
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
      placed.filter((other) => overlaps(other.rect, labelRect(point, width)));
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
    placed.push({ rect: labelRect(chosen, width), label, shareable });
    return chosen;
  });
}
