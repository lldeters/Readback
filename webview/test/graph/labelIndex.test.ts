// The grid index of placeLabelsInOrder() (ADR 018): with the labels placed so far indexed in a
// uniform grid, each step tests only the labels near it, and the placements stay those of the
// algorithm without the index, which tested every label placed before at every step and is kept
// here as the reference. Compared on the routes toReactFlow() builds for the engine's control flow
// snapshots and the module graphs, and on synthetic fans whose labels all leave one point. The
// timing gate is in webview/test/perf/labels.perf.test.ts.
import type { XYPosition } from '@xyflow/react';
import { describe, expect, it, vi } from 'vitest';
import type { GraphDocument } from '../../../src/shared/generated/graph';
import {
  ARROW_LENGTH,
  LABEL_DISTANCE,
  LABEL_HEIGHT,
  LABEL_MAX_WIDTH,
  LABEL_STEP,
  labelWidth,
  placeLabelsInOrder,
  pointAlong,
  routeLength,
  type LabeledRoute,
} from '../../src/graph/edgeLabels';
import { toReactFlow } from '../../src/graph/toReactFlow';
import { laidOut, type AnatomyState } from '../anatomy';
import { cycleMarks, radialFan, trunkFan } from './fans';
import { moduleGraphSnapshot } from './fixtures';

/** The routes toReactFlow() passed to placeLabelsInOrder(), recorded by the mock below. */
const recorded: LabeledRoute[][] = [];

vi.mock('../../src/graph/edgeLabels', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/graph/edgeLabels')>();
  return {
    ...actual,
    placeLabelsInOrder: (routes: readonly LabeledRoute[]) => {
      recorded.push([...routes]);
      return actual.placeLabelsInOrder(routes);
    },
  };
});

interface Rect {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** placeLabelsInOrder() without the index, as it was before: every step tests every label. */
function placeWithoutIndex(routes: readonly LabeledRoute[]): (XYPosition | null | undefined)[] {
  const rectAt = (point: XYPosition, width: number): Rect => ({
    left: point.x - width / 2,
    top: point.y - LABEL_HEIGHT / 2,
    right: point.x + width / 2,
    bottom: point.y + LABEL_HEIGHT / 2,
  });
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

/** The routes with labels that toReactFlow() places for a document laid out by ELK. */
async function labeledRoutes(
  document: GraphDocument,
  state: AnatomyState = {},
): Promise<LabeledRoute[]> {
  const snapshot = await laidOut(document, state);
  recorded.length = 0;
  toReactFlow(snapshot.input, snapshot.graph);
  expect(recorded).toHaveLength(1);
  return recorded[0] ?? [];
}

/** The engine's control flow snapshots (engine/tests/snapshots/test_control_flow), by file name. */
async function controlFlowSnapshots(): Promise<Map<string, GraphDocument>> {
  // webview/ is compiled without Node types: an untyped import.
  const specifier = 'node:fs/promises';
  const fs = (await import(/* @vite-ignore */ specifier)) as {
    readdir(path: URL): Promise<string[]>;
    readFile(path: URL, encoding: 'utf8'): Promise<string>;
  };
  // Through a variable: Vite rewrites `new URL(…, import.meta.url)` into a dev-server URL.
  const base = import.meta.url;
  const folder = new URL('../../../engine/tests/snapshots/test_control_flow/', base);
  const names = (await fs.readdir(folder)).filter((name) => name.endsWith('.json')).sort();
  const documents = new Map<string, GraphDocument>();
  for (const name of names) {
    const document = JSON.parse(await fs.readFile(new URL(name, folder), 'utf8')) as GraphDocument;
    documents.set(name, document);
  }
  return documents;
}

describe('the label index', () => {
  it("places the labels of the engine's control flows as without the index", async () => {
    const documents = await controlFlowSnapshots();
    expect(documents.size).toBeGreaterThanOrEqual(17);
    let labels = 0;
    for (const [name, document] of documents) {
      const routes = await labeledRoutes(document);
      labels += routes.length;
      expect(placeLabelsInOrder(routes), name).toEqual(placeWithoutIndex(routes));
    }
    expect(labels).toBeGreaterThan(50);
  });

  it('places the cycle marks of the module graphs as without the index', async () => {
    for (const nested of [false, true]) {
      const routes = await labeledRoutes(moduleGraphSnapshot('workspace'), {
        layout: { nested },
      });
      expect(routes.some((route) => route.at === 'middle')).toBe(true);
      expect(placeLabelsInOrder(routes)).toEqual(placeWithoutIndex(routes));
    }
  });

  it('places fans of labels that leave one point as without the index', () => {
    const fans = {
      radial: radialFan(400, 900),
      shortRadial: radialFan(200, 40),
      trunk: trunkFan(250),
      cycles: cycleMarks(160),
      mixed: [...trunkFan(60), ...cycleMarks(60), ...radialFan(60, 300)],
    };
    for (const [name, routes] of Object.entries(fans)) {
      const placed = placeLabelsInOrder(routes);
      expect(placed, name).toEqual(placeWithoutIndex(routes));
      // The fans make labels move: not every label sits at its first place.
      expect(new Set(placed.map((point) => JSON.stringify(point))).size, name).toBeGreaterThan(1);
    }
    expect(placeLabelsInOrder(fans.cycles)).toContain(null);
  });

  it('places labels on routes with points that are not finite as without the index', () => {
    const routes: LabeledRoute[] = [
      { id: 'a', label: 'true', points: trunkFan(1)[0]?.points ?? [] },
      {
        id: 'b',
        label: 'false',
        points: [
          { x: Number.POSITIVE_INFINITY, y: 0 },
          { x: Number.POSITIVE_INFINITY, y: 100 },
        ],
      },
      {
        id: 'c',
        label: 'case 1',
        points: [
          { x: Number.NEGATIVE_INFINITY, y: 150 },
          { x: Number.NEGATIVE_INFINITY, y: 200 },
        ],
      },
      { id: 'd', label: 'case 2', points: trunkFan(2)[1]?.points ?? [] },
    ];
    expect(placeLabelsInOrder(routes)).toEqual(placeWithoutIndex(routes));
  });
});
