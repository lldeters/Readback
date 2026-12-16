// The layout gate in VS Code (spec 8, P1-131, WP27): benchmark documents, shown through
// hearback._test.showDocument in a new graph panel each, lay out in the real blob worker in under
// 2,000 ms (layoutDone's layoutMs, the time ELK spends in the worker), and the page has no
// main-thread long task over 200 ms from receiving the document to the frame that shows it
// (layoutDone's longTasks, which the page observes with the Long Tasks API). The time to the first
// view (worker start, layout and rendering, layoutDone's firstViewMs) is reported beside them.
//
// A gated benchmark is the best of up to three rounds, as in the Node gate (ADR 018): each round
// shows the document in a new panel, the first round within both limits passes it, and a failure
// lists every round. One noisy sample does not fail the gate; a benchmark that misses a limit in
// three rounds in a row does. Report-only cases are shown once. Before the first benchmark, the
// suite shows a small document of each view, untimed, as the engine's budget warms up: the first
// graph after VS Code's start pays for loading the page's code, which a first round of the first
// benchmark would otherwise measure.
//
// The documents are in the shape of the engine's output (webview/test/perf/documents.ts and
// webview/test/graph/moduleGraphs.ts), as the size policy of ADR 018 leaves them at the default
// hearback.graph.maxNodes of 300: the three views at 300 nodes, the hard cases of the Node gate,
// and the module graph within its line budget of 800 lines (D-M4-3). Just below that budget,
// 200 modules without packages are reported only, as in the Node gate. A control flow at the
// engine's cap of 3,000 nodes is at the edge of ELK's stack: it lays out or shows the too-large
// state, which the test reports; one beyond the cap shows the too-large state with the
// hearback.graph.maxNodes remedy (D-M4-2).
//
// It runs as the label 'perf' only when asked for by name (npm run test:perf:vscode; CI's
// perf-vscode job on ubuntu-latest), so that the other labels stay fast. The script builds the
// production bundles first, as the VSIX ships them: the development build's React checks make the
// page's tasks longer than any user sees them, so the suite refuses to measure any other build.
// The measurements depend on the machine; a busy one can fail the gate.
import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { GraphDocument } from '../../src/shared/generated/graph';
import { denseModuleGraph } from '../../webview/test/graph/moduleGraphs';
import {
  callDagDocument,
  callerStar,
  classAnatomyDocument,
  controlFlowDocument,
  elifChain,
  ifChainFlow,
  matchFlow,
  retryFlow,
  subclassAnatomy,
  tryChainFlow,
} from '../../webview/test/perf/documents';
import { DevTools, devtoolsPort } from './devtools';
import {
  command,
  extension,
  graphPanelState,
  showGraph,
  waitFor,
  type PanelState,
} from './helpers';

/** Spec 8: a layout in the worker under 2 s. */
const LAYOUT_LIMIT_MS = 2000;
/** Spec 8: no main-thread long task over 200 ms while a graph is shown. */
const LONG_TASK_LIMIT_MS = 200;
/** Rounds of a gated benchmark; the first within both limits ends them. */
const ROUNDS = 3;
/** The engine's cap on a control flow's nodes (graph.MAX_CHAIN_VIEW_NODES). */
const CHAIN_CAP = 3000;
/** Small documents of the four views, shown untimed in one panel before the benchmarks. */
const WARM_UPS: readonly (() => GraphDocument)[] = [
  () => classAnatomyDocument(3, 3),
  () => callDagDocument(30),
  () => controlFlowDocument(30),
  () => denseModuleGraph({ packages: 1, modules: 10, imports: 2 }),
];

interface Benchmark {
  readonly name: string;
  readonly description: string;
  /** false: reported only. */
  readonly gate: boolean;
  readonly document: () => GraphDocument;
}

const BENCHMARKS: readonly Benchmark[] = [
  {
    name: 'classAnatomy300',
    description: '30 classes of 9 members',
    gate: true,
    document: () => classAnatomyDocument(30, 9),
  },
  {
    name: 'callDag300',
    description: '300 functions without a cycle',
    gate: true,
    document: () => callDagDocument(300),
  },
  {
    name: 'controlFlow300',
    description: 'a function of about 300 nodes',
    gate: true,
    document: () => controlFlowDocument(300),
  },
  {
    name: 'retryFlow25',
    description: 'a retry loop with 25 branches',
    gate: true,
    document: () => retryFlow(25),
  },
  {
    name: 'tryChain60',
    description: '60 try/except/finally statements',
    gate: true,
    document: () => tryChainFlow(60),
  },
  {
    name: 'callerStar600',
    description: '600 callers of one function',
    gate: true,
    document: () => callerStar(600),
  },
  {
    name: 'elifChain150',
    description: 'an if/elif chain of 150 branches',
    gate: true,
    document: () => elifChain(150),
  },
  {
    name: 'match300',
    description: 'a match statement of 300 cases',
    gate: true,
    document: () => matchFlow(300),
  },
  {
    name: 'subclasses150',
    description: '150 subclasses of one class',
    gate: true,
    document: () => subclassAnatomy(150),
  },
  {
    name: 'subclasses300',
    description: '300 subclasses of one class',
    gate: true,
    document: () => subclassAnatomy(300),
  },
  {
    name: 'denseModules500',
    description: '500 modules in 5 packages, 8 imports each',
    gate: true,
    document: () => denseModuleGraph({ packages: 5, modules: 100, imports: 8 }),
  },
  {
    name: 'denseModules1000',
    description: '1,000 modules in packages of 50, 8 imports each',
    gate: true,
    document: () => denseModuleGraph({ packages: 20, modules: 50, imports: 8 }),
  },
  {
    name: 'moduleLines800',
    description: '200 modules without packages and 799 imports, just below the line budget',
    gate: false,
    document: () => denseModuleGraph({ packages: 0, modules: 200, imports: 1 }),
  },
];

/** Closes every editor, the graph panel included, so that the next document gets a new page. */
async function closePanel(): Promise<void> {
  await command('workbench.action.closeAllEditors');
  await waitFor(
    async () => ((await graphPanelState()).open ? undefined : true),
    10_000,
    'the graph panel to close',
  );
}

/** One line of the report, also when the gate fails. */
function report(line: string): void {
  console.log(`    layout perf: ${line}`);
}

/** What the page measured for a document in a new panel. */
interface Sample {
  readonly layoutMs: number;
  readonly firstViewMs: number;
  readonly longTasks: readonly number[];
}

/** Shows a document in a new panel and returns what the page measured for it. */
async function measure(document: GraphDocument): Promise<Sample> {
  await closePanel();
  const shown = await showGraph(document);
  const { layoutMs, cached, firstViewMs, longTasks } = shown.shownLayout;
  assert.strictEqual(cached, false, 'a new page has no cached layout');
  assert.ok(firstViewMs !== undefined, 'the first graph of a page reports its first view');
  assert.ok(longTasks !== undefined, "the page observes long tasks in VS Code's Chromium");
  assert.deepStrictEqual(shown.errors, []);
  assert.deepStrictEqual(shown.cspViolations, []);
  return { layoutMs, firstViewMs, longTasks };
}

/** The longest main-thread task of a sample, 0 without any. */
function longest(sample: Sample): number {
  return Math.max(0, ...sample.longTasks);
}

/** Whether a sample is within both limits of spec 8. */
function withinLimits(sample: Sample): boolean {
  return sample.layoutMs < LAYOUT_LIMIT_MS && longest(sample) <= LONG_TASK_LIMIT_MS;
}

/** A sample in the report and in the failure message. */
function describeSample(sample: Sample): string {
  return (
    `layout ${sample.layoutMs.toFixed(0)} ms, first view ${sample.firstViewMs.toFixed(0)} ms, ` +
    `long tasks [${sample.longTasks.join(', ')}] ms`
  );
}

/**
 * Fails unless the extension under test runs the production bundles that the VSIX ships: no linked
 * source maps, and React's production build in the page (esbuild names it in the bundle's license
 * comments). A development build, which npm run build and npm run test:integration leave in dist/,
 * would measure React's development checks.
 */
function assertProductionBundles(): void {
  const webview = path.join(extension().extensionPath, 'dist', 'webview');
  const page = readFileSync(path.join(webview, 'main.js'), 'utf8');
  const worker = readFileSync(path.join(webview, 'layout.worker.js'), 'utf8');
  const hint = 'the layout gate measures the production bundles; run npm run test:perf:vscode';
  assert.ok(page.includes('react-dom-client.production.js'), `React's production build: ${hint}`);
  assert.ok(
    !page.includes('react-dom-client.development.js'),
    `no React development build: ${hint}`,
  );
  for (const [name, bundle] of [
    ['main.js', page],
    ['layout.worker.js', worker],
  ] as const) {
    assert.ok(!bundle.includes('//# sourceMappingURL='), `${name} without a source map: ${hint}`);
  }
}

suiteSetup(async function () {
  this.timeout(120_000);
  assertProductionBundles();
  // The hidden test commands are not contributed and do not activate the extension.
  await extension().activate();
  // The warm-up: untimed, and closed again, so that each benchmark still gets a new page.
  await closePanel();
  for (const document of WARM_UPS) {
    const shown = await showGraph(document());
    assert.deepStrictEqual(shown.errors, []);
  }
  await closePanel();
});

suiteTeardown(async () => {
  await command('workbench.action.closeAllEditors');
});

suite('Layout in VS Code (P1-131)', () => {
  for (const benchmark of BENCHMARKS) {
    test(`${benchmark.name}: ${benchmark.description}${benchmark.gate ? '' : ' (report only)'}`, async function () {
      this.timeout(ROUNDS * 90_000);
      const document = benchmark.document();
      if (!benchmark.gate) {
        report(`${benchmark.name}: ${describeSample(await measure(document))} (report only)`);
        return;
      }
      const rounds: Sample[] = [];
      while (rounds.length < ROUNDS) {
        const measured = await measure(document);
        rounds.push(measured);
        report(`${benchmark.name}, round ${String(rounds.length)}: ${describeSample(measured)}`);
        if (withinLimits(measured)) {
          return;
        }
      }
      assert.fail(
        `${benchmark.name}: no round within the limits (layout under ${String(LAYOUT_LIMIT_MS)} ms, ` +
          `no long task over ${String(LONG_TASK_LIMIT_MS)} ms): ` +
          rounds
            .map((round, index) => `round ${String(index + 1)}: ${describeSample(round)}`)
            .join('; '),
      );
    });
  }

  test('the largest control flow the engine sends lays out or shows the too-large state (D-M4-2)', async function () {
    this.timeout(120_000);
    await closePanel();
    // At its cap the engine's control flow is at the edge of ELK's stack in a Chromium worker:
    // how deep ELK gets depends on how far the worker's code is optimized (ADR 018).
    const document = ifChainFlow(1500, CHAIN_CAP);
    assert.strictEqual(document.nodes.length, CHAIN_CAP);
    const outcome = await settle(document);
    report(`ifChain3000: ${outcome.summary} (report only)`);
    if (outcome.state.errors.length > 0) {
      await assertTooLarge(outcome.state);
    } else {
      assert.strictEqual(outcome.state.shownLayout?.cached, false);
    }
    // The worker survives either way: the next document lays out on the same page.
    const next = await showGraph(controlFlowDocument(30));
    assert.strictEqual(next.shownLayout.cached, false);
  });

  test('a control flow beyond the cap shows the too-large state with the maxNodes remedy (D-M4-2)', async function () {
    this.timeout(120_000);
    await closePanel();
    // Twice the engine's cap: beyond ELK's stack in a Chromium worker, however optimized.
    const document = ifChainFlow(3000, 2 * CHAIN_CAP);
    assert.strictEqual(document.nodes.length, 2 * CHAIN_CAP);
    const outcome = await settle(document);
    report(`ifChain6000: ${outcome.summary}`);
    await assertTooLarge(outcome.state);
  });
});

/** What became of a document that the page may fail to lay out. */
interface Outcome {
  readonly state: PanelState;
  readonly summary: string;
}

/** Shows a document and waits until the page has laid it out or reported a failure. */
async function settle(document: GraphDocument): Promise<Outcome> {
  const started = Date.now();
  const serial = await command<number>('hearback._test.showDocument', document);
  const state = await waitFor(
    async () => {
      const current = await graphPanelState();
      return current.errors.length > 0 || current.shownLayout?.serial === serial
        ? current
        : undefined;
    },
    60_000,
    `the layout or the failure of ${String(document.nodes.length)} nodes`,
  );
  const elapsed = String(Date.now() - started);
  const summary =
    state.errors.length > 0
      ? `failed after ${elapsed} ms: ${state.errors.join('; ')}`
      : `laid out in ${(state.shownLayout?.layoutMs ?? 0).toFixed(0)} ms, shown after ` +
        `${elapsed} ms`;
  return { state, summary };
}

/**
 * The page failed to lay out the shown control flow because ELK ran out of stack or time, and
 * shows the too-large state, which suggests a lower maxNodes, since the engine would cut the
 * function shorter there.
 */
async function assertTooLarge(state: PanelState): Promise<void> {
  assert.strictEqual(state.errors.length, 1, JSON.stringify(state.errors));
  assert.match(
    state.errors[0] ?? '',
    /^The layout failed: (RangeError|The layout did not finish within)/,
  );
  const devtools = await DevTools.connect(devtoolsPort());
  try {
    const shown = await waitFor(
      async () => (await devtools.viewError()) ?? undefined,
      10_000,
      "the page's too-large state",
    );
    assert.deepStrictEqual(shown, [
      'This graph is too large to lay out.',
      'Lower the setting hearback.graph.maxNodes to show a smaller part of it.',
    ]);
  } finally {
    devtools.close();
  }
}
