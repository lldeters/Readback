// Where the branch labels of the control flow sit (WP22): on the route near its start, further
// along where they would overlap a label placed before, never on the arrowhead.
import { describe, expect, it } from 'vitest';
import {
  LABEL_DISTANCE,
  LABEL_HEIGHT,
  LABEL_MAX_WIDTH,
  LABEL_STEP,
  labelWidth,
  placeLabels,
  pointAlong,
  routeLength,
} from '../../src/graph/edgeLabels';

const down = (x: number, from: number, to: number) => [
  { x, y: from },
  { x, y: to },
];

describe('edge labels', () => {
  it('walks along a route', () => {
    const route = [
      { x: 0, y: 0 },
      { x: 0, y: 10 },
      { x: 30, y: 10 },
    ];
    expect(routeLength(route)).toBe(40);
    expect(pointAlong(route, 5)).toEqual({ x: 0, y: 5 });
    expect(pointAlong(route, 25)).toEqual({ x: 15, y: 10 });
    expect(pointAlong(route, 99)).toEqual({ x: 30, y: 10 });
    expect(pointAlong([], 5)).toBeUndefined();
  });

  it('estimates label widths on the wide side, up to the widest label', () => {
    expect(labelWidth('true')).toBeGreaterThan(0);
    expect(labelWidth('x'.repeat(500))).toBe(LABEL_MAX_WIDTH);
  });

  it('puts a label near the start of its route, halfway along a short one', () => {
    const places = placeLabels([
      { id: 'long', points: down(0, 0, 200), label: 'true' },
      { id: 'short', points: down(500, 0, 30), label: 'false' },
    ]);
    expect(places.get('long')).toEqual({ x: 0, y: LABEL_DISTANCE });
    expect(places.get('short')).toEqual({ x: 500, y: 15 });
  });

  it('moves a label along its route while it would overlap one placed before', () => {
    // Two edges leave a box 10 px apart: the second label moves down until it is clear.
    const places = placeLabels([
      { id: 'first', points: down(100, 0, 200), label: 'exception: OSError' },
      { id: 'second', points: down(110, 0, 200), label: 'exception' },
    ]);
    expect(places.get('first')).toEqual({ x: 100, y: LABEL_DISTANCE });
    const second = places.get('second');
    expect(second?.x).toBe(110);
    expect(second?.y).toBe(LABEL_DISTANCE + 2 * LABEL_STEP);
    expect((second?.y ?? 0) - LABEL_DISTANCE).toBeGreaterThanOrEqual(LABEL_HEIGHT);
  });

  it('keeps a label off the arrowhead, staying at its first place when no other is clear', () => {
    // On a route of 60 px a label may go down to 60 - 9 (the arrowhead) - 8 (half its height).
    const places = placeLabels([
      { id: 'first', points: down(100, 0, 60), label: 'then: return' },
      { id: 'second', points: down(104, 0, 60), label: 'then: raise' },
      { id: 'third', points: down(108, 0, 60), label: 'then: break' },
    ]);
    expect(places.get('second')).toEqual({ x: 104, y: LABEL_DISTANCE + 2 * LABEL_STEP });
    // Nothing between 20 and 43 px is clear of both: the third label keeps its first place.
    expect(places.get('third')).toEqual({ x: 108, y: LABEL_DISTANCE });
  });

  it('places no label for an edge without a route or text', () => {
    expect(
      placeLabels([
        { id: 'none', points: [], label: 'true' },
        { id: 'empty', points: down(0, 0, 100), label: '' },
      ]).size,
    ).toBe(0);
  });
});
