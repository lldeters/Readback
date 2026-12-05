// The grid index of placeLabelsInOrder() (ADR 018): with the labels placed so far indexed in a
// uniform grid, each step tests only the labels near it, and the placements stay those of the
// algorithm without the index, which tested every label placed before at every step and is kept
// as the reference (labelReference.ts). Compared on the routes toReactFlow() builds for the
// engine's control flow snapshots and the module graphs, on small synthetic fans whose labels all
// leave one point, and on labels placed on the grid's lines. The reference grows with the square of
// the labels, so the large fans are compared, and timed, in webview/test/perf/labels.perf.test.ts.
import { describe, expect, it, vi } from 'vitest';
import type { GraphDocument } from '../../../src/shared/generated/graph';
import {
  LABEL_HEIGHT,
  LABEL_MAX_WIDTH,
  labelWidth,
  placeLabelsInOrder,
  type LabeledRoute,
} from '../../src/graph/edgeLabels';
import { toReactFlow } from '../../src/graph/toReactFlow';
import { laidOut, type AnatomyState } from '../anatomy';
import { cycleMarks, gridLines, radialFan, trunkFan } from './fans';
import { moduleGraphSnapshot } from './fixtures';
import { labelRect, placeWithoutIndex } from './labelReference';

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
    // Small enough for the reference: crowded where the labels leave their point, with labels
    // that step far along their routes, run out of room (the short fan) or share a place.
    const fans = {
      radial: radialFan(120, 900),
      shortRadial: radialFan(60, 40),
      trunk: trunkFan(80),
      cycles: cycleMarks(60),
      mixed: [...trunkFan(20), ...cycleMarks(20), ...radialFan(20, 300)],
    };
    for (const [name, routes] of Object.entries(fans)) {
      const placed = placeLabelsInOrder(routes);
      expect(placed, name).toEqual(placeWithoutIndex(routes));
      // The fans make labels move: not every label sits at its first place.
      expect(new Set(placed.map((point) => JSON.stringify(point))).size, name).toBeGreaterThan(1);
    }
    expect(placeLabelsInOrder(fans.cycles)).toContain(null);
  });

  it("places labels on the grid's lines as without the index", () => {
    const routes = gridLines();
    const placed = placeLabelsInOrder(routes);
    expect(placed).toEqual(placeWithoutIndex(routes));
    // The edge cases the routes are made for happen: rectangles whose edges lie on a column or a
    // row line, on both sides of 0, and labels that moved off their first place.
    const onLine = (value: number, size: number) => Number.isInteger(value / size);
    const rects = routes.flatMap((route, index) => {
      const point = placed[index];
      return point === null || point === undefined
        ? []
        : [labelRect(point, labelWidth(route.label))];
    });
    expect(rects).toHaveLength(routes.length);
    const edges = {
      leftOnLine: rects.filter((rect) => onLine(rect.left, LABEL_MAX_WIDTH)),
      rightOnLine: rects.filter((rect) => onLine(rect.right, LABEL_MAX_WIDTH)),
      topOnLine: rects.filter((rect) => onLine(rect.top, LABEL_HEIGHT)),
      topOffLine: rects.filter((rect) => !onLine(rect.top, LABEL_HEIGHT)),
      negative: rects.filter((rect) => rect.left < 0 && rect.top < 0),
      wide: rects.filter((rect) => rect.right - rect.left === LABEL_MAX_WIDTH),
    };
    for (const [name, found] of Object.entries(edges)) {
      expect(found.length, name).toBeGreaterThan(2);
    }
    const moved = routes.filter(
      (route, index) =>
        JSON.stringify(placeLabelsInOrder([route])[0]) !== JSON.stringify(placed[index]),
    );
    expect(moved.length).toBeGreaterThan(routes.length / 2);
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
