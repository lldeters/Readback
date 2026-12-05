// Synthetic routes with labels for the label placement tests (WP22, ADR 018): fans whose labels all
// leave one point, as the branch labels of a match statement do, the cycle marks of edges between
// the same boxes, and labels on the lines of the index's grid. labelIndex.test.ts compares their
// placements with the algorithm without the index on small fans, and
// webview/test/perf/labels.perf.test.ts on large ones, which it also times.
import {
  LABEL_DISTANCE,
  LABEL_HEIGHT,
  LABEL_MAX_WIDTH,
  labelWidth,
  type LabeledRoute,
} from '../../src/graph/edgeLabels';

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

/** The texts of gridLines(): one as wide as a cell of the index, and two narrower ones. */
const GRID_TEXTS = ['x'.repeat(60), 'true', 'case 12'];

/**
 * Labels on the lines of the index's grid, whose cells are LABEL_MAX_WIDTH x LABEL_HEIGHT px, on
 * both sides of 0. Vertical routes start where their labels' first rectangles have their left
 * edge, middle or right edge on a column line and their top on a row line, or every other one
 * halfway between two, so that labels that only touch another's edge do not overlap it and a label
 * as wide as a cell spans two columns; the labels of each column step down across the row lines.
 * Horizontal routes start where their labels' left edges lie on a column line, and those on one
 * row step along it across the column lines.
 */
export function gridLines(): LabeledRoute[] {
  const routes: LabeledRoute[] = [];
  // A label sits first LABEL_DISTANCE px along its route: there its top lies on a row line.
  const top = -2 * LABEL_HEIGHT + LABEL_HEIGHT / 2 - LABEL_DISTANCE;
  for (const column of [-2, -1, 0, 1]) {
    for (const label of GRID_TEXTS) {
      const width = labelWidth(label);
      for (const offset of [width / 2, 0, -width / 2]) {
        const x = column * LABEL_MAX_WIDTH + offset;
        const y = top + ((routes.length % 2) * LABEL_HEIGHT) / 2;
        routes.push({
          id: `down${String(routes.length)}`,
          label,
          points: [
            { x, y },
            { x, y: y + 10 * LABEL_HEIGHT },
          ],
        });
      }
    }
  }
  for (const row of [-1, 0, 1]) {
    const y = row * LABEL_HEIGHT + LABEL_HEIGHT / 2;
    for (const label of [...GRID_TEXTS, ...GRID_TEXTS]) {
      const x = -2 * LABEL_MAX_WIDTH + labelWidth(label) / 2 - LABEL_DISTANCE;
      routes.push({
        id: `along${String(routes.length)}`,
        label,
        points: [
          { x, y },
          { x: x + 4 * LABEL_MAX_WIDTH, y },
        ],
      });
    }
  }
  return routes;
}
