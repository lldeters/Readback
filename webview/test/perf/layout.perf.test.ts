// The layout gate of spec 8 (P1-131, ADR 018): on the pinned corpora, the median time ELK spends
// inside the worker stays at or under 1.3 s with the shipped options. It gates on Linux and reports
// elsewhere, with warm-ups and up to three rounds; the random port graph is reported only. Run it
// with `npm run test:perf`; it is not part of test:unit, and CI does not run it yet (the perf job
// on ubuntu-latest comes with WP27). The corpora come from scripts/gen-perf-graphs.mjs; ten more
// are built here from documents in the shape of python/controlFlow's, python/callGraph's,
// python/classAnatomy's and python/moduleGraph's output (WP08, WP06, WP04, WP09) through the size
// policy and the real view builder, since their cost depends on what the policy and the builder
// make of the engine's edges and on the options they pick.
import ELK from 'elkjs/lib/elk.bundled.js';
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import { describe, expect, it } from 'vitest';
import type { Edge, GraphDocument, Node, ViewKind } from '../../../src/shared/generated/graph';
import { deriveGraph } from '../../src/graph/derive';
import { buildLayoutInput } from '../../src/graph/elk/buildLayoutInput';
import { estimateTextWidth } from '../../src/graph/measure';
import { DEFAULT_FILTERS } from '../../src/state/viewState';
import {
  MODULE_GRAPH_LINE_BUDGET,
  estimateLayoutCost,
  layoutVariantFor,
  withLayoutOptions,
} from '../../src/graph/elk/options';
import type { LayoutWorkerRequest, LayoutWorkerResponse } from '../../src/layout/layoutProtocol';
import { serveLayouts, type LayoutWorkerScope } from '../../worker/layout.worker';
import { denseModuleGraph } from '../graph/moduleGraphs';

/** The gate for the median in-worker layout time. */
const GATE_MS = 1300;
/** Measured layouts per round of a gated corpus; a report-only corpus gets one. */
const RUNS = 5;
const ROUNDS = 3;

interface Corpus {
  readonly name: string;
  readonly view: ViewKind;
  readonly gate: boolean;
  readonly description: string;
  readonly graph: ElkNode;
}

const PLATFORM = (globalThis as { process?: { platform?: string } }).process?.platform;
const GATED = PLATFORM === 'linux';

/** A control flow in the engine's shape, with the flow edges of its props. */
class FlowDocument {
  readonly nodes: Node[] = [];
  readonly edges: Edge[] = [];

  constructor(private readonly function_: string) {}

  at(path: string): string {
    return `${this.function_}@${path}`;
  }

  node(path: string, kind: Node['kind'], label: string, props?: Node['props']): string {
    this.nodes.push({ id: this.at(path), kind, label, ...(props === undefined ? {} : { props }) });
    return this.at(path);
  }

  flow(source: string, target: string, props: Record<string, unknown> = {}): void {
    this.edges.push({
      id: `e:flow:${source}->${target}`,
      kind: 'flow',
      source,
      target,
      confidence: props.exceptional === true ? 'inferred' : 'certain',
      props,
    });
  }

  document(): GraphDocument {
    return {
      schemaVersion: 2,
      view: 'controlFlow',
      nodes: this.nodes,
      edges: this.edges,
      diagnostics: [],
      meta: { engineVersion: '0.0.1', durationMs: 0 },
    };
  }
}

const EXCEPTION = { branch: 'exception', exceptional: true, text: 'Exception' } as const;

/**
 * A retry loop as WP08 draws it: a for loop around a try with `branches` if/else branches that
 * call functions, three handlers and a finally block. Every condition and block may raise, so
 * each has an implicit exception edge to every handler and into the finally block.
 */
function retryFlow(branches: number): GraphDocument {
  const flow = new FlowDocument('py:perf.retry');
  const entry = flow.node('entry', 'entry', 'def retry(items)');
  const loop = flow.node('body/0', 'loop', 'for item in items');
  const tryNode = flow.node('body/0/body/0', 'try', 'try');
  const handlers = [0, 1, 2].map((k) =>
    flow.node(`body/0/body/0/handler${String(k)}`, 'handler', `except E${String(k)}`),
  );
  const finallyNode = flow.node('body/0/body/0/finalbody', 'finally', 'finally');
  const cleanup = flow.node('body/0/body/0/finalbody/0', 'block', 'cleanup()');
  const done = flow.node('body/1', 'return', 'return done()');
  const exit = flow.node('exit', 'exit', 'exit');
  flow.flow(entry, loop);
  flow.flow(loop, tryNode, { branch: 'loopNext' });
  let ends = [tryNode];
  for (let i = 0; i < branches; i++) {
    const path = `body/0/body/0/body/${String(i)}`;
    const condition = flow.node(path, 'condition', `if check${String(i)}(item)`);
    const then = flow.node(`${path}/body/0`, 'block', `act${String(i)}(item)`);
    const orElse = flow.node(`${path}/orelse/0`, 'block', `other${String(i)}(item)`);
    for (const end of ends) {
      flow.flow(end, condition);
    }
    flow.flow(condition, then, { branch: 'true' });
    flow.flow(condition, orElse, { branch: 'false' });
    for (const risky of [condition, then, orElse]) {
      for (const target of [...handlers, finallyNode]) {
        flow.flow(risky, target, EXCEPTION);
      }
    }
    ends = [then, orElse];
  }
  for (const end of ends) {
    flow.flow(end, finallyNode);
  }
  for (const [k, handler] of handlers.entries()) {
    const body = flow.node(`body/0/body/0/handler${String(k)}/0`, 'block', `log${String(k)}()`);
    flow.flow(handler, body);
    flow.flow(body, finallyNode);
  }
  flow.flow(finallyNode, cleanup);
  flow.flow(cleanup, loop, { branch: 'back', back: true });
  flow.flow(loop, done, { branch: 'loopDone' });
  flow.flow(done, exit);
  return flow.document();
}

/**
 * `count` sequential try/except/finally statements: every finally block may re-raise into the
 * exceptional exit (a finallyThen edge), which is a terminal of its own for each of them.
 */
function tryChainFlow(count: number): GraphDocument {
  const flow = new FlowDocument('py:perf.tries');
  let previous = flow.node('entry', 'entry', 'def tries(x)');
  const exception = flow.node('exception', 'exit', 'exceptional exit');
  for (let i = 0; i < count; i++) {
    const path = `body/${String(i)}`;
    const tryNode = flow.node(path, 'try', 'try');
    const body = flow.node(`${path}/body/0`, 'block', `x = f${String(i)}(x)`);
    const handler = flow.node(`${path}/handler0`, 'handler', 'except KeyError as error');
    const log = flow.node(`${path}/handler0/0`, 'block', 'log(error)');
    const finallyNode = flow.node(`${path}/finalbody`, 'finally', 'finally');
    const after = flow.node(`${path}/finalbody/0`, 'block', 'x += 1');
    flow.flow(previous, tryNode);
    flow.flow(tryNode, body);
    flow.flow(body, handler, EXCEPTION);
    flow.flow(body, finallyNode);
    flow.flow(handler, log);
    flow.flow(log, finallyNode);
    flow.flow(log, finallyNode, EXCEPTION);
    flow.flow(finallyNode, after);
    flow.flow(after, exception, { branch: 'finallyThen', text: 'raise', exceptional: true });
    previous = after;
  }
  const done = flow.node(`body/${String(count)}`, 'return', 'return x');
  flow.flow(previous, done);
  flow.flow(done, flow.node('exit', 'exit', 'exit'));
  return flow.document();
}

const ONE_STATEMENT = { statements: 1 } as const;

/**
 * An if/elif chain as python/controlFlow returns it for `if x == 0: … elif x == 1: … else: …`
 * followed by `return y`: a chain of `branches` conditions, each with a block beside it, and every
 * block falling through to the one return. The edges from the blocks to the return span the
 * chain's layers, and ELK's model order made 150 branches take 16.6 s (ADR 018).
 */
function elifChain(branches: number): GraphDocument {
  const flow = new FlowDocument('py:perf.f');
  const entry = flow.node('entry', 'entry', 'def f(x)');
  const blocks: string[] = [];
  let previous = entry;
  let branch: Record<string, unknown> = {};
  for (let i = 0; i < branches; i++) {
    const path = i === 0 ? 'body/0' : `body/0/elif${String(i)}`;
    const condition = flow.node(path, 'condition', `${i === 0 ? 'if' : 'elif'} x == ${String(i)}`);
    flow.flow(previous, condition, branch);
    const then = flow.node(`${path}/body/0`, 'block', `y = ${String(i)}`, ONE_STATEMENT);
    flow.flow(condition, then, { branch: 'true' });
    blocks.push(then);
    previous = condition;
    branch = { branch: 'false' };
  }
  const orElse = flow.node(
    `body/0/elif${String(branches - 1)}/orelse/0`,
    'block',
    'y = -1',
    ONE_STATEMENT,
  );
  flow.flow(previous, orElse, branch);
  blocks.push(orElse);
  const done = flow.node('body/1', 'return', 'return y');
  for (const block of blocks) {
    flow.flow(block, done);
  }
  flow.flow(done, flow.node('exit', 'exit', 'exit'));
  return flow.document();
}

/**
 * A match statement as python/controlFlow returns it for `match x: case 0: … case _: …` followed
 * by `return y`: `cases` literal cases and the wildcard, each with a block, all falling through to
 * the return. ELK's model order made 300 cases take 1.7 s and 600 take 9 s (ADR 018).
 */
function matchFlow(cases: number): GraphDocument {
  const flow = new FlowDocument('py:perf.f');
  const entry = flow.node('entry', 'entry', 'def f(x)');
  const match = flow.node('body/0', 'match', 'match x');
  flow.flow(entry, match);
  const blocks: string[] = [];
  for (let i = 0; i <= cases; i++) {
    const pattern = i === cases ? '_' : String(i);
    const path = `body/0/case${String(i)}`;
    const node = flow.node(path, 'case', `case ${pattern}`);
    flow.flow(match, node, { branch: 'case', text: pattern });
    const block = flow.node(
      `${path}/0`,
      'block',
      `y = ${i === cases ? '-1' : String(i)}`,
      ONE_STATEMENT,
    );
    flow.flow(node, block);
    blocks.push(block);
  }
  const done = flow.node('body/1', 'return', 'return y');
  for (const block of blocks) {
    flow.flow(block, done);
  }
  flow.flow(done, flow.node('exit', 'exit', 'exit'));
  return flow.document();
}

/** The props python/classAnatomy gives `def m(self): return 0`. */
function methodProps(selfUnused: boolean): Node['props'] {
  return {
    signature: '(self)',
    parameters: [{ name: 'self', kind: 'positionalOrKeyword' }],
    async: false,
    decorators: [],
    visibility: 'public',
    methodKind: 'instance',
    group: 'public',
    abstract: false,
    metrics: { complexity: 1, nesting: 0, lines: 2, sloc: 2, parameters: 0 },
    sideEffects: [],
    sideEffectsComplete: true,
    raises: [],
    catches: [],
    builtinCalls: [],
    dynamicSelfAccess: false,
    selfUnused,
  };
}

/**
 * A module with a class Base and `count` subclasses of it, each overriding Base.m, as
 * python/classAnatomy returns it: one layer of `count` cards below Base, with an inherits edge from
 * each card and an overrides edge from each of their rows. ELK's model order made 150 subclasses
 * take 1.5 s and 300 take 7.2 s (ADR 018).
 */
function subclassAnatomy(count: number): GraphDocument {
  const nodes: Node[] = [];
  const edges: Edge[] = [];
  const addClass = (name: string, bases: string[], selfUnused: boolean) => {
    const id = `py:perf.${name}`;
    const mro = [id, ...(bases.length > 0 ? ['py:perf.Base'] : []), 'py:builtins.object'];
    nodes.push(
      {
        id,
        kind: 'class',
        label: name,
        props: {
          bases,
          decorators: [],
          mro,
          components: [],
          matrix: { rows: [`${id}.m`], columns: [], cells: [] },
        },
      },
      { id: `${id}.m`, kind: 'method', label: 'm', parent: id, props: methodProps(selfUnused) },
    );
    return id;
  };
  const base = addClass('Base', [], true);
  for (let i = 0; i < count; i++) {
    const id = addClass(`C${String(i)}`, ['Base'], false);
    edges.push(
      {
        id: `e:inherits:${id}->${base}`,
        kind: 'inherits',
        source: id,
        target: base,
        confidence: 'certain',
      },
      {
        id: `e:overrides:${id}.m->${base}.m`,
        kind: 'overrides',
        source: `${id}.m`,
        target: `${base}.m`,
        confidence: 'certain',
      },
    );
  }
  return {
    schemaVersion: 2,
    view: 'classAnatomy',
    nodes,
    edges,
    diagnostics: [],
    meta: { engineVersion: '0.0.1', durationMs: 0 },
  };
}

/**
 * The callers of one widely used function, as python/callGraph returns them: one layer of
 * `callers` boxes. ELK's model order made such a layer take 31 s for 600 callers (ADR 018).
 */
function callerStar(callers: number): GraphDocument {
  const focus = 'py:util.log';
  const nodes: Node[] = [{ id: focus, kind: 'function', label: 'log' }];
  const edges: Edge[] = [];
  for (let i = 0; i < callers; i++) {
    const id = `py:mod${String(i % 40)}.caller_${String(i)}`;
    nodes.push({ id, kind: 'function', label: `caller_${String(i)}` });
    edges.push({
      id: `e:calls:${id}->${focus}`,
      kind: 'calls',
      source: id,
      target: focus,
      confidence: 'certain',
    });
  }
  return {
    schemaVersion: 2,
    view: 'callGraph',
    focus,
    nodes,
    edges,
    diagnostics: [],
    meta: { engineVersion: '0.0.1', durationMs: 0 },
  };
}

/** The ELK input the view's builder makes of a document, after the size policy. */
function builtCorpus(
  name: string,
  description: string,
  document: GraphDocument,
  gate = true,
): Corpus {
  const derived = deriveGraph({
    document,
    filters: DEFAULT_FILTERS,
    hops: 1,
    collapsed: {},
    maxNodes: 300,
  });
  const { graph } = buildLayoutInput(derived, estimateTextWidth);
  return { name, view: document.view, gate, description, graph };
}

const BUILT: Readonly<Record<string, () => Corpus>> = {
  retryFlow25: () =>
    builtCorpus('retryFlow25', 'a retry loop with 25 branches (WP08)', retryFlow(25)),
  tryChain60: () =>
    builtCorpus('tryChain60', '60 try/except/finally statements (WP08)', tryChainFlow(60)),
  callerStar600: () =>
    builtCorpus('callerStar600', '600 callers of one function (WP06)', callerStar(600)),
  elifChain150: () =>
    builtCorpus('elifChain150', 'an if/elif chain of 150 branches (WP08)', elifChain(150)),
  match300: () => builtCorpus('match300', 'a match statement of 300 cases (WP08)', matchFlow(300)),
  subclasses150: () =>
    builtCorpus('subclasses150', '150 subclasses of one class (WP04)', subclassAnatomy(150)),
  subclasses300: () =>
    builtCorpus('subclasses300', '300 subclasses of one class (WP04)', subclassAnatomy(300)),
  // The module graph's line budget (owner decision of 2026-12-06): before it, the first took
  // 4.8 s in a Chromium worker and the second ran into the layout timeout.
  denseModules500: () =>
    builtCorpus(
      'denseModules500',
      '500 modules in 5 packages, 8 imports each (WP09)',
      denseModuleGraph({ packages: 5, modules: 100, imports: 8 }),
    ),
  denseModules1000: () =>
    builtCorpus(
      'denseModules1000',
      '1,000 modules in packages of 50, 8 imports each (WP09)',
      denseModuleGraph({ packages: 20, modules: 50, imports: 8 }),
    ),
  // Just below the budget, without a package to collapse: what the budget lets through.
  moduleLines800: () =>
    builtCorpus(
      'moduleLines800',
      '200 modules without packages and 799 imports, just below the line budget (WP09)',
      denseModuleGraph({ packages: 0, modules: 200, imports: 1 }),
      false,
    ),
};

async function loadCorpus(name: string): Promise<Corpus> {
  const built = BUILT[name];
  if (built !== undefined) {
    return built();
  }
  // Not a string literal, so TypeScript does not type the large JSON files.
  const url = new URL(`../fixtures/perf/${name}.json`, import.meta.url).href;
  const module = (await import(/* @vite-ignore */ url)) as { default: Corpus };
  return module.default;
}

/**
 * The worker's request loop in this thread, with the real ELK and the worker's own clock. Like a
 * real worker, every request gets a fresh structured clone: ELK writes into its input ($H,
 * coordinates, sections), so reusing one object would lay out an already laid-out graph.
 */
function workerInThisThread() {
  const listeners: ((event: MessageEvent<unknown>) => void)[] = [];
  const waiting = new Map<number, (response: LayoutWorkerResponse) => void>();
  const scope: LayoutWorkerScope = {
    onmessage: undefined,
    addEventListener: (_type, listener) => {
      listeners.push(listener);
    },
    postMessage: (message) => {
      waiting.get(message.id)?.(message);
    },
  };
  serveLayouts(
    scope,
    (args) => new ELK(args),
    () => performance.now(),
  );
  let nextId = 1;
  type Request = LayoutWorkerRequest extends infer T
    ? T extends unknown
      ? Omit<T, 'id'>
      : never
    : never;
  return (request: Request): Promise<LayoutWorkerResponse> =>
    new Promise((resolve) => {
      const id = nextId++;
      waiting.set(id, resolve);
      for (const listener of listeners) {
        listener(new MessageEvent('message', { data: structuredClone({ ...request, id }) }));
      }
    });
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? (sorted[middle] ?? 0)
    : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2;
}

/** Lays the corpus out after a warm-up and returns the in-worker times. */
async function measure(corpus: Corpus): Promise<number[]> {
  const send = workerInThisThread();
  const graph = withLayoutOptions(corpus.graph, corpus.view);
  const warmed = await send({ type: 'warmUp' });
  expect(warmed.type).toBe('warmedUp');
  const times: number[] = [];
  for (let run = 0; run < (corpus.gate ? RUNS : 1); run++) {
    const answer = await send({ type: 'layout', graph });
    if (answer.type !== 'layoutResult') {
      throw new Error(`${corpus.name}: ${answer.type === 'failed' ? answer.message : answer.type}`);
    }
    times.push(answer.layoutMs);
  }
  return times;
}

// ---------------------------------------------------------------------------------------------
// What the corpora must look like, so that a regenerated corpus cannot weaken the gate.

const cardOf = (end: string): string => end.split('.')[0] ?? end;
const isPort = (end: string): boolean => end.includes('.');
const endsOf = (edge: ElkExtendedEdge): [string, string] => [
  edge.sources[0] ?? '',
  edge.targets[0] ?? '',
];

function rows(graph: ElkNode): number {
  return (graph.children ?? []).reduce((sum, card) => sum + (card.ports?.length ?? 0) / 2, 0);
}

function isAcyclic(graph: ElkNode): boolean {
  const edges = (graph.edges ?? []).map(endsOf);
  const incoming = new Map((graph.children ?? []).map((child) => [child.id, 0]));
  for (const [, target] of edges) {
    incoming.set(target, (incoming.get(target) ?? 0) + 1);
  }
  const ready = [...incoming].filter(([, count]) => count === 0).map(([id]) => id);
  let visited = 0;
  for (let node = ready.pop(); node !== undefined; node = ready.pop()) {
    visited += 1;
    for (const [source, target] of edges) {
      if (source === node) {
        const left = (incoming.get(target) ?? 0) - 1;
        incoming.set(target, left);
        if (left === 0) {
          ready.push(target);
        }
      }
    }
  }
  return visited === incoming.size;
}

describe('perf corpora', () => {
  it('classAnatomy300: 30 cards, about 300 rows, at least 80 % of the edges within a card', async () => {
    const { graph } = await loadCorpus('classAnatomy300');
    expect(graph.children).toHaveLength(30);
    expect(rows(graph)).toBeGreaterThanOrEqual(270);
    expect(rows(graph)).toBeLessThanOrEqual(330);
    const edges = (graph.edges ?? []).map(endsOf);
    const intra = edges.filter(
      ([source, target]) => isPort(source) && cardOf(source) === cardOf(target),
    );
    expect(intra.length / edges.length).toBeGreaterThanOrEqual(0.8);
    // Inheritance between cards, and overrides between rows of different cards.
    expect(edges.some(([source, target]) => !isPort(source) && !isPort(target))).toBe(true);
    expect(
      edges.some(([source, target]) => isPort(source) && cardOf(source) !== cardOf(target)),
    ).toBe(true);
    expect(
      graph.children?.every((card) => card.layoutOptions?.['elk.portConstraints'] === 'FIXED_POS'),
    ).toBe(true);
  });

  it('callDag300: 300 functions without a cycle', async () => {
    const { graph } = await loadCorpus('callDag300');
    expect(graph.children).toHaveLength(300);
    expect(graph.edges?.length).toBeGreaterThan(300);
    expect(isAcyclic(graph)).toBe(true);
  });

  it('controlFlow300: about 300 nodes and one terminal per exit', async () => {
    const { graph } = await loadCorpus('controlFlow300');
    expect(graph.children?.length).toBeGreaterThanOrEqual(290);
    expect(graph.children?.length).toBeLessThanOrEqual(310);
    const edges = (graph.edges ?? []).map(endsOf);
    const sinks = (graph.children ?? [])
      .map((child) => child.id)
      .filter((id) => !edges.some(([source]) => source === id));
    expect(sinks.length).toBeGreaterThan(5);
    for (const sink of sinks) {
      expect(
        edges.filter(([, target]) => target === sink),
        sink,
      ).toHaveLength(1);
    }
  });

  it("retryFlow25 and tryChain60: the builder keeps the engine's fan-out out of ELK", async () => {
    const retry = await loadCorpus('retryFlow25');
    expect(retryFlow(25).edges.length).toBeGreaterThan(400);
    // One edge from the try node per handler and the finally block instead of one per raiser.
    expect(retry.graph.edges?.length).toBeLessThan(150);
    const chain = await loadCorpus('tryChain60');
    const exits = (chain.graph.children ?? []).filter((child) =>
      child.id.startsWith('py:perf.tries@exception'),
    );
    expect(exits).toHaveLength(60);
  });

  it('callerStar600: one layer of 600 callers, flat, in the fast variant', async () => {
    const { graph, view } = await loadCorpus('callerStar600');
    expect(view).toBe('callGraph');
    expect(graph.children).toHaveLength(601);
    expect(graph.children?.every((child) => child.children === undefined)).toBe(true);
    const edges = (graph.edges ?? []).map(endsOf);
    expect(edges).toHaveLength(600);
    expect(new Set(edges.map(([, target]) => target))).toEqual(new Set(['py:util.log']));
    expect(layoutVariantFor(estimateLayoutCost(graph))).toBe('fast');
  });

  it('elifChain150, match300, subclasses150 and subclasses300: wide or long, in the fast variant', async () => {
    const chain = await loadCorpus('elifChain150');
    expect(chain.view).toBe('controlFlow');
    // 150 conditions, 151 blocks, the entry and the return; the exit only the return reaches.
    expect(chain.graph.children).toHaveLength(303);
    const intoReturn = (chain.graph.edges ?? []).filter(
      (edge) => edge.targets[0] === 'py:perf.f@body/1',
    );
    expect(intoReturn).toHaveLength(151);
    const match = await loadCorpus('match300');
    expect(match.graph.children).toHaveLength(605);
    expect(
      (match.graph.edges ?? []).filter((edge) => edge.sources[0] === 'py:perf.f@body/0'),
    ).toHaveLength(301);
    const classes = await loadCorpus('subclasses150');
    expect(classes.view).toBe('classAnatomy');
    // The size policy closes two of the 151 cards (302 members against a maxNodes of 300).
    expect(classes.graph.children).toHaveLength(151);
    const inherits = (classes.graph.edges ?? []).filter((edge) =>
      edge.id.startsWith('e:inherits:'),
    );
    expect(inherits).toHaveLength(150);
    expect(new Set(inherits.map((edge) => edge.targets[0]))).toEqual(new Set(['py:perf.Base']));
    // Above the size policy's 300 members, every card but the focused one's would close; the
    // document has no focus, so all 301 cards close and the layer keeps its width.
    const closed = await loadCorpus('subclasses300');
    expect(closed.graph.children).toHaveLength(301);
    expect(estimateLayoutCost(closed.graph).ports).toBe(0);
    for (const corpus of [chain, match, classes, closed]) {
      expect(layoutVariantFor(estimateLayoutCost(corpus.graph)), corpus.name).toBe('fast');
    }
  });

  it('denseModules500 and denseModules1000: dense module graphs within the line budget', async () => {
    for (const name of ['denseModules500', 'denseModules1000']) {
      const { graph, view } = await loadCorpus(name);
      expect(view).toBe('moduleGraph');
      // No module box is drawn: maxNodes collapsed some packages, the budget the others.
      expect(graph.children?.filter((child) => child.id.includes('.mod'))).toEqual([]);
      expect(graph.edges?.length).toBeLessThanOrEqual(MODULE_GRAPH_LINE_BUDGET);
    }
    expect((await loadCorpus('denseModules500')).graph.children).toHaveLength(8);
    expect((await loadCorpus('denseModules1000')).graph.children).toHaveLength(23);
    const edge = await loadCorpus('moduleLines800');
    expect(edge.gate).toBe(false);
    expect(edge.graph.children).toHaveLength(203);
    expect(edge.graph.edges?.length).toBeGreaterThan(MODULE_GRAPH_LINE_BUDGET - 10);
    expect(edge.graph.edges?.length).toBeLessThanOrEqual(MODULE_GRAPH_LINE_BUDGET);
  });

  it('randomPorts300: 30 cards and 400 random row edges, reported only', async () => {
    const corpus = await loadCorpus('randomPorts300');
    expect(corpus.gate).toBe(false);
    expect(corpus.graph.children).toHaveLength(30);
    expect(corpus.graph.edges).toHaveLength(400);
  });
});

describe.each([
  'classAnatomy300',
  'callDag300',
  'controlFlow300',
  'retryFlow25',
  'tryChain60',
  'callerStar600',
  'elifChain150',
  'match300',
  'subclasses150',
  'subclasses300',
  'denseModules500',
  'denseModules1000',
  'randomPorts300',
  'moduleLines800',
])('layout of %s', (name) => {
  it('stays within the gate in the worker', async () => {
    const corpus = await loadCorpus(name);
    const cost = estimateLayoutCost(corpus.graph);
    const medians: number[] = [];
    for (let round = 0; round < ROUNDS; round++) {
      const times = await measure(corpus);
      medians.push(median(times));
      console.log(
        `${name} (${layoutVariantFor(cost)} variant; ${cost.boxes} boxes, ${cost.ports} ports, ` +
          `${cost.edges} edges): median ${median(times).toFixed(0)} ms, ` +
          `runs ${times.map((time) => time.toFixed(0)).join(', ')} ms` +
          (corpus.gate ? '' : ' (report only)'),
      );
      if (!corpus.gate || median(times) <= GATE_MS) {
        break;
      }
    }
    if (corpus.gate && GATED) {
      expect(Math.min(...medians)).toBeLessThanOrEqual(GATE_MS);
    }
  }, 240_000);
});
