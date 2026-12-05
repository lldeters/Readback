// The label placement gate (ADR 018): toReactFlow() places the branch labels of a control flow on
// the main thread before the first view, each one stepping along its route past the labels placed
// before it (placeLabelsInOrder()). The labels of a match statement all leave the match box, and
// when each step tested every label placed before, a match of 1,400 cases (2,805 boxes, below the
// cap of 3,000 boxes of a chain view) blocked the page for about 7.6 s after its layout; with the
// placed labels indexed in a grid a step tests only the labels near it. Gates on Linux and reports
// elsewhere, with a warm-up and up to three rounds, like the layout gate. labelIndex.test.ts checks
// on small inputs that the index places every label where the algorithm without it did; the check
// on the large fans is here, because the algorithm without the index takes seconds on them.
import { describe, expect, it } from 'vitest';
import { placeLabelsInOrder, type LabeledRoute } from '../../src/graph/edgeLabels';
import { cycleMarks, radialFan, trunkFan } from '../graph/fans';
import { placeWithoutIndex } from '../graph/labelReference';

const PLATFORM = (globalThis as { process?: { platform?: string } }).process?.platform;
const GATED = PLATFORM === 'linux';
const RUNS = 5;
const ROUNDS = 3;

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

/** The median time of placing the labels, after a warm-up, in the best of up to three rounds. */
function measure(name: string, routes: readonly LabeledRoute[], gateMs: number): number {
  placeLabelsInOrder(routes);
  const medians: number[] = [];
  for (let round = 0; round < ROUNDS; round++) {
    const times: number[] = [];
    for (let run = 0; run < RUNS; run++) {
      const started = performance.now();
      placeLabelsInOrder(routes);
      times.push(performance.now() - started);
    }
    medians.push(median(times));
    console.log(
      `${name} (${String(routes.length)} labels): median ${median(times).toFixed(1)} ms, ` +
        `runs ${times.map((time) => time.toFixed(1)).join(', ')} ms`,
    );
    if (median(times) <= gateMs) {
      break;
    }
  }
  return Math.min(...medians);
}

describe('label placement', () => {
  it('places large fans of labels that leave one point as without the index', () => {
    // On every system: about a second in Node, most of it in the algorithm without the index.
    const fans = {
      radial: radialFan(400, 900),
      shortRadial: radialFan(200, 40),
      trunk: trunkFan(250),
      cycles: cycleMarks(160),
      mixed: [...trunkFan(60), ...cycleMarks(60), ...radialFan(60, 300)],
    };
    for (const [name, routes] of Object.entries(fans)) {
      expect(placeLabelsInOrder(routes), name).toEqual(placeWithoutIndex(routes));
    }
  });

  it('places 1,401 labels fanning out from one point in well under 100 ms', () => {
    // Without the index about 800 ms in Node, with it about 10 ms.
    const best = measure('radial fan', radialFan(1401, 3000), 100);
    if (GATED) {
      expect(best).toBeLessThanOrEqual(100);
    }
  }, 120_000);

  it('places the 1,401 labels of a match routed down one trunk in under 500 ms', () => {
    // Each label steps down the trunk past the labels placed before it, so the number of steps
    // still grows with the square of the labels: without the index about 35 s in Node, with it
    // about 150 ms.
    const best = measure('match trunk', trunkFan(1401), 500);
    if (GATED) {
      expect(best).toBeLessThanOrEqual(500);
    }
  }, 120_000);
});
