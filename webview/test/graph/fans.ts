// Synthetic routes with labels for the label placement tests (WP22, ADR 018): fans whose labels all
// leave one point, as the branch labels of a match statement do, and the cycle marks of edges
// between the same boxes. labelIndex.test.ts compares their placements with the algorithm without
// the index; webview/test/perf/labels.perf.test.ts times them.
import type { LabeledRoute } from '../../src/graph/edgeLabels';

/** Labels that differ in width, as branch labels and case patterns do. */
const text = (index: number) =>
  ['true', 'false', `case ${String(index)}`, 'exception: OSError', 'x'.repeat(index % 40)][
    index % 5
  ] ?? 'true';

/** `count` straight routes from one point in every direction. */
export function radialFan(count: number, length: number): LabeledRoute[] {
  return Array.from({ length: count }, (_, index) => {
    const angle = (2 * Math.PI * index) / count;
    return {
      id: `radial${String(index)}`,
      label: text(index),
      points: [
        { x: 0.5, y: -0.25 },
        { x: 0.5 + length * Math.cos(angle), y: -0.25 + length * Math.sin(angle) },
      ],
    };
  });
}

/**
 * `count` routes the way ELK routes the cases of a match: from one point down a shared trunk, each
 * turning off at its own depth to its case.
 */
export function trunkFan(count: number): LabeledRoute[] {
  return Array.from({ length: count }, (_, index) => {
    const depth = 20 * count - 10 * index;
    const x = 144 * (index + 1) - 3000;
    return {
      id: `trunk${String(index)}`,
      label: text(index),
      points: [
        { x: 72.2, y: 148 },
        { x: 72.2, y: depth },
        { x, y: depth },
        { x, y: depth + 10 },
      ],
    };
  });
}

/**
 * Cycle marks in the middle of edges between the same boxes, as the module graph draws them: pairs
 * of short edges there and back, 8 px apart, whose marks have no room for two (identical marks
 * that may share, different ones that may not), and long edges close together, whose marks move
 * forth and back from the middle.
 */
export function cycleMarks(count: number): LabeledRoute[] {
  return Array.from({ length: count }, (_, index) => {
    const pair = Math.floor(index / 2);
    const short = pair % 2 === 0;
    const y = 30 * pair - 100.5;
    const span = short ? 48 : 400;
    const points =
      index % 2 === 0
        ? [
            { x: -20, y },
            { x: span - 20, y },
          ]
        : [
            { x: span - 20, y: y + 8 },
            { x: -20, y: y + 8 },
          ];
    return {
      id: `cycle${String(index)}`,
      label: index % 6 === 5 ? 'other' : String(pair % 4),
      points: short ? points : points.map((point) => ({ x: point.x, y: point.y % 60 })),
      at: 'middle',
      extraWidth: 14,
      shareable: index % 7 !== 6,
    } as const;
  });
}
