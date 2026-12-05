import type { ElkNode } from 'elkjs/lib/elk-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { GraphDocument } from '../../src/shared/generated/graph';
import {
  DEFAULT_WEBVIEW_SETTINGS,
  EMPTY_GRAPH_MESSAGE,
  type WebviewSettings,
} from '../../src/shared/webviewProtocol';
import type { WebviewToHostMessage } from '../../src/shared/webviewProtocol';
import { estimateTextWidth } from '../src/graph/measure';
import {
  ENGINE_EDGE_FACTOR,
  ENGINE_NODE_FACTOR,
  GraphLayoutController,
  afterNextPaint,
  buildGraph,
  isUnparsed,
  type BuiltGraph,
  type GraphLayoutSnapshot,
} from '../src/layout/graphLayoutController';
import type { LayoutOutcome } from '../src/layout/layoutClient';
import {
  DEFAULT_VIEW_STATE,
  ViewStateStore,
  layoutCacheKey,
  targetKey,
  type ViewState,
} from '../src/state/viewState';
import { DOCUMENT, FakeHost, fakeLayout, graphMessage } from './fakes';

/** The ELK input the controller builds for a document with the default state and settings. */
function inputOf(
  document: GraphDocument = DOCUMENT,
  state: ViewState = DEFAULT_VIEW_STATE,
  settings: WebviewSettings = DEFAULT_WEBVIEW_SETTINGS,
): ElkNode {
  return buildGraph({ document, anchor: document.focus, settings, state }, estimateTextWidth).input
    .graph;
}

/** The parts of a snapshot that tests compare, without the derived graph and the models. */
function brief(snapshot: GraphLayoutSnapshot | undefined): unknown {
  if (snapshot === undefined || snapshot.status === 'empty' || snapshot.status === 'failed') {
    return snapshot;
  }
  const { derived: _derived, input, fitKey: _fitKey, ...rest } = snapshot;
  return { ...rest, input: input.graph };
}

function setup(options: { longTasks?: number[] | undefined; build?: () => BuiltGraph } = {}) {
  const pending: { graph: ElkNode; resolve: (outcome: LayoutOutcome) => void }[] = [];
  const client = {
    layout: vi.fn(
      (graph: ElkNode) =>
        new Promise<LayoutOutcome>((resolve) => {
          pending.push({ graph, resolve });
        }),
    ),
    prewarm: vi.fn(),
  };
  const store = new ViewStateStore(new FakeHost());
  const select = vi.spyOn(store, 'select');
  const reports: WebviewToHostMessage[] = [];
  const frames: (() => void)[] = [];
  let time = 1000;
  const controller = new GraphLayoutController({
    client,
    store,
    report: (message) => reports.push(message),
    now: () => time,
    afterNextPaint: (callback) => frames.push(callback),
    longTasksSince: () => ('longTasks' in options ? options.longTasks : [61]),
    ...(options.build ? { build: options.build } : {}),
  });
  const snapshots: GraphLayoutSnapshot[] = [];
  controller.subscribe(() => snapshots.push(controller.getSnapshot()));
  return {
    controller,
    client,
    store,
    select,
    reports,
    snapshots,
    pending,
    /** Draws the pending frames. */
    paint: () => {
      for (const frame of frames.splice(0)) {
        frame();
      }
    },
    advance: (ms: number) => {
      time += ms;
    },
  };
}

async function settle(): Promise<void> {
  for (let round = 0; round < 5; round++) {
    await Promise.resolve();
  }
}

describe('GraphLayoutController', () => {
  it('starts empty and shows the empty state for a null document', () => {
    const { controller, snapshots } = setup();
    expect(controller.getSnapshot()).toEqual({ status: 'empty' });
    controller.show(EMPTY_GRAPH_MESSAGE, 0);
    expect(snapshots).toEqual([{ status: 'empty' }]);
  });

  it('lays out a document in the worker and reports it once the frame is drawn', async () => {
    const { controller, client, reports, snapshots, pending, paint, advance, select } = setup();
    controller.show(graphMessage(), 1000);
    expect(select).toHaveBeenCalledExactlyOnceWith('callGraph', targetKey('/work', 'py:m.f'));
    expect(client.layout).toHaveBeenCalledExactlyOnceWith(inputOf());
    expect(snapshots.map(brief)).toEqual([
      { status: 'pending', document: DOCUMENT, input: inputOf() },
    ]);

    advance(380);
    pending[0]?.resolve({
      status: 'done',
      graph: fakeLayout(inputOf()),
      layoutMs: 210.5,
    });
    await settle();
    expect(brief(snapshots.at(-1))).toEqual({
      status: 'done',
      document: DOCUMENT,
      input: inputOf(),
      graph: fakeLayout(inputOf()),
      cached: false,
    });
    expect(reports).toEqual([]);
    advance(20);
    paint();
    expect(reports).toEqual([
      { type: 'layoutDone', layoutMs: 210.5, cached: false, firstViewMs: 400, longTasks: [61] },
    ]);
  });

  it('reports the first view only once per page', async () => {
    const { controller, reports, pending, paint } = setup();
    controller.show(graphMessage(), 1000);
    pending[0]?.resolve({ status: 'done', graph: { id: 'r' }, layoutMs: 5 });
    await settle();
    paint();
    const other = { ...DOCUMENT, nodes: DOCUMENT.nodes.slice(0, 1), edges: [] };
    controller.show(graphMessage(other), 1000);
    pending[1]?.resolve({ status: 'done', graph: { id: 'r' }, layoutMs: 6 });
    await settle();
    paint();
    expect(reports.map((report) => 'firstViewMs' in report)).toEqual([true, false]);
  });

  it('takes a layout from the cache without the worker', async () => {
    const { controller, client, store, reports, snapshots, paint } = setup({
      longTasks: undefined,
    });
    const graph = inputOf();
    store.putLayout(layoutCacheKey(graph), fakeLayout(graph));
    controller.show(graphMessage(), 1000);
    expect(client.layout).not.toHaveBeenCalled();
    expect(snapshots.map(brief)).toEqual([
      { status: 'done', document: DOCUMENT, input: graph, graph: fakeLayout(graph), cached: true },
    ]);
    paint();
    await settle();
    expect(reports).toEqual([{ type: 'layoutDone', layoutMs: 0, cached: true, firstViewMs: 0 }]);
  });

  it('repeats the serial of the setGraph message whose document it laid out', async () => {
    const { controller, store, reports, pending, paint } = setup({ longTasks: undefined });
    controller.show({ ...graphMessage(), serial: 7 }, 1000);
    pending[0]?.resolve({ status: 'done', graph: fakeLayout(inputOf()), layoutMs: 5 });
    await settle();
    paint();
    store.putLayout(layoutCacheKey(inputOf()), fakeLayout(inputOf()));
    controller.show({ ...graphMessage(), serial: 8 }, 1000);
    paint();
    expect(reports).toEqual([
      { type: 'layoutDone', layoutMs: 5, cached: false, firstViewMs: 0, serial: 7 },
      { type: 'layoutDone', layoutMs: 0, cached: true, serial: 8 },
    ]);
  });

  it('puts finished layouts into the cache', async () => {
    const { controller, store, pending } = setup();
    controller.show(graphMessage(), 0);
    pending[0]?.resolve({ status: 'done', graph: { id: 'laid-out' }, layoutMs: 1 });
    await settle();
    expect(store.layout(layoutCacheKey(inputOf()))).toEqual({ id: 'laid-out' });
  });

  it('drops the result for a document that a newer one replaced', async () => {
    const { controller, reports, snapshots, pending, paint } = setup();
    controller.show(graphMessage(), 0);
    controller.show(EMPTY_GRAPH_MESSAGE, 0);
    pending[0]?.resolve({ status: 'done', graph: { id: 'stale' }, layoutMs: 1 });
    await settle();
    paint();
    expect(snapshots.at(-1)).toEqual({ status: 'empty' });
    expect(reports).toEqual([]);
  });

  it('drops a report whose document was replaced before the frame was drawn', async () => {
    const { controller, reports, pending, paint } = setup();
    controller.show(graphMessage(), 0);
    pending[0]?.resolve({ status: 'done', graph: { id: 'r' }, layoutMs: 1 });
    await settle();
    controller.show(EMPTY_GRAPH_MESSAGE, 0);
    paint();
    expect(reports).toEqual([]);
  });

  it('shows the failure and reports a rejected layout', async () => {
    const { controller, reports, snapshots, pending } = setup();
    controller.show(graphMessage(), 0);
    pending[0]?.resolve({
      status: 'failed',
      reason: 'timeout',
      message: 'The layout did not finish within 10000 ms.',
    });
    await settle();
    expect(snapshots.at(-1)).toEqual({ status: 'failed', document: DOCUMENT });
    expect(reports).toEqual([
      { type: 'error', message: 'The layout failed: The layout did not finish within 10000 ms.' },
    ]);
  });

  it("marks a timeout of a graph above the fast variant's limits as too large", async () => {
    const nodes = Array.from({ length: 101 }, (_, index) => ({
      id: `py:m.f${String(index)}`,
      kind: 'function' as const,
      label: `f${String(index)}`,
    }));
    const large: GraphDocument = { ...DOCUMENT, nodes, edges: [], focus: 'py:m.f0' };
    const { controller, reports, snapshots, pending } = setup();
    controller.show(graphMessage(large), 0);
    pending[0]?.resolve({
      status: 'failed',
      reason: 'timeout',
      message: 'The layout did not finish within 10000 ms.',
    });
    await settle();
    expect(snapshots.at(-1)).toEqual({ status: 'failed', document: large, reason: 'tooLarge' });
    expect(reports).toEqual([
      { type: 'error', message: 'The layout failed: The layout did not finish within 10000 ms.' },
    ]);
  });

  it('marks a timeout of a document the engine cut as too large', async () => {
    const cut: GraphDocument = { ...DOCUMENT, meta: { ...DOCUMENT.meta, truncated: true } };
    const { controller, snapshots, pending } = setup();
    controller.show(graphMessage(cut), 0);
    pending[0]?.resolve({ status: 'failed', reason: 'timeout', message: 'timeout' });
    await settle();
    expect(snapshots.at(-1)).toEqual({ status: 'failed', document: cut, reason: 'tooLarge' });
  });

  it('marks a graph too large for ELK and reports it', async () => {
    const { controller, reports, snapshots, pending } = setup();
    controller.show(graphMessage(), 0);
    pending[0]?.resolve({
      status: 'failed',
      reason: 'tooLarge',
      message: 'RangeError: Maximum call stack size exceeded',
    });
    await settle();
    expect(snapshots.at(-1)).toEqual({ status: 'failed', document: DOCUMENT, reason: 'tooLarge' });
    expect(reports).toEqual([
      { type: 'error', message: 'The layout failed: RangeError: Maximum call stack size exceeded' },
    ]);
  });

  it('suggests a lower maxNodes when the engine would cut the document at the lowest one', async () => {
    // At hearback.graph.maxNodes 50 the engine keeps at most 500 nodes and 2,000 edges.
    expect([ENGINE_NODE_FACTOR, ENGINE_EDGE_FACTOR]).toEqual([10, 4]);
    const nodes = Array.from({ length: 501 }, (_, index) => ({
      id: `py:m.f${String(index)}`,
      kind: 'function' as const,
      label: `f${String(index)}`,
    }));
    const wide: GraphDocument = { ...DOCUMENT, nodes, edges: [], focus: 'py:m.f0' };
    const timeout = {
      status: 'failed',
      reason: 'timeout',
      message: 'The layout did not finish within 10000 ms.',
    } as const;
    const { controller, snapshots, pending } = setup();
    controller.show(graphMessage(wide), 0);
    pending[0]?.resolve(timeout);
    await settle();
    expect(snapshots.at(-1)).toEqual({
      status: 'failed',
      document: wide,
      reason: 'tooLarge',
      lowerMaxNodes: true,
    });
    // At the lowest setting already, nothing lower can help.
    controller.updateSettings({ maxNodes: 50, defaultHops: 2 }, 0);
    pending[1]?.resolve(timeout);
    await settle();
    expect(snapshots.at(-1)).toEqual({ status: 'failed', document: wide, reason: 'tooLarge' });
  });

  it('suggests a lower maxNodes when the size policy would close more groups', async () => {
    // Twelve classes of eight methods: open at maxNodes 300, mostly closed at 50.
    const nodes = Array.from({ length: 12 }, (_, card) => {
      const id = `py:m.C${String(card)}`;
      return [
        { id, kind: 'class' as const, label: `C${String(card)}` },
        ...Array.from({ length: 8 }, (_, row) => ({
          id: `${id}.m${String(row)}`,
          kind: 'method' as const,
          label: `m${String(row)}`,
          parent: id,
        })),
      ];
    }).flat();
    const cards: GraphDocument = {
      ...DOCUMENT,
      view: 'classAnatomy',
      nodes,
      edges: [],
      focus: 'py:m.C0',
    };
    const { controller, snapshots, pending } = setup();
    controller.show(graphMessage(cards), 0);
    pending[0]?.resolve({ status: 'failed', reason: 'tooLarge', message: 'RangeError' });
    await settle();
    expect(snapshots.at(-1)).toEqual({
      status: 'failed',
      document: cards,
      reason: 'tooLarge',
      lowerMaxNodes: true,
    });
  });

  it('suggests no lower maxNodes when it would not make the graph smaller', async () => {
    // A control flow of a few hundred nodes has no groups, and the engine keeps it whole even at
    // the lowest maxNodes: a lower setting changes nothing.
    const nodes = Array.from({ length: 304 }, (_, index) => ({
      id: `py:m.f@body/${String(index)}`,
      kind: 'block' as const,
      label: `y = ${String(index)}`,
    }));
    const edges = nodes.slice(1).map((node, index) => ({
      id: `e:flow:${nodes[index]?.id ?? ''}->${node.id}`,
      kind: 'flow' as const,
      source: nodes[index]?.id ?? '',
      target: node.id,
      confidence: 'certain' as const,
    }));
    const flow: GraphDocument = { ...DOCUMENT, view: 'controlFlow', nodes, edges };
    delete (flow as { focus?: string }).focus;
    const { controller, snapshots, pending } = setup();
    controller.show(graphMessage(flow), 0);
    pending[0]?.resolve({ status: 'failed', reason: 'timeout', message: 'timeout' });
    await settle();
    expect(snapshots.at(-1)).toEqual({ status: 'failed', document: flow, reason: 'tooLarge' });
  });

  it("uses the factors of the engine's cap", async () => {
    // engine/hearback_engine/graph.py: node_cap() is _CAP_FACTOR × maxNodes, the edge budget
    // EDGE_FACTOR × the node cap. webview/ is compiled without Node types: an untyped import.
    const specifier = 'node:fs/promises';
    const fs = (await import(/* @vite-ignore */ specifier)) as {
      readFile(path: URL, encoding: 'utf8'): Promise<string>;
    };
    const base = import.meta.url;
    const source = await fs.readFile(
      new URL('../../engine/hearback_engine/graph.py', base),
      'utf8',
    );
    const constant = (name: string) =>
      Number(new RegExp(`^${name}: Final = (\\d+)$`, 'm').exec(source)?.[1]);
    expect(constant('_CAP_FACTOR')).toBe(ENGINE_NODE_FACTOR);
    expect(constant('EDGE_FACTOR')).toBe(ENGINE_EDGE_FACTOR);
  });

  it('leaves the report of a failed worker to the worker client', async () => {
    const { controller, reports, snapshots, pending } = setup();
    controller.show(graphMessage(), 0);
    pending[0]?.resolve({ status: 'failed', reason: 'workerFailed', message: 'crashed' });
    await settle();
    expect(snapshots.at(-1)).toEqual({ status: 'failed', document: DOCUMENT });
    expect(reports).toEqual([]);
  });

  it('ignores a superseded layout', async () => {
    const { controller, reports, snapshots, pending } = setup();
    controller.show(graphMessage(), 0);
    pending[0]?.resolve({ status: 'superseded' });
    await settle();
    expect(snapshots.map(brief)).toEqual([
      { status: 'pending', document: DOCUMENT, input: inputOf() },
    ]);
    expect(reports).toEqual([]);
  });

  it('reports a builder that throws', () => {
    const { controller, reports, snapshots } = setup({
      build: () => {
        throw new RangeError('too deep');
      },
    });
    controller.show(graphMessage(), 0);
    expect(snapshots).toEqual([{ status: 'failed', document: DOCUMENT }]);
    expect(reports).toEqual([
      { type: 'error', message: 'Building the layout input failed: RangeError: too deep' },
    ]);
  });

  it('derives the graph from the view state and the settings', () => {
    const { controller, store, client } = setup();
    controller.show(graphMessage(), 0);
    store.update({ filters: { ...store.state.filters, hiddenEdgeKinds: ['calls'] } });
    controller.refresh(0);
    expect(client.layout).toHaveBeenLastCalledWith(inputOf(DOCUMENT, store.state));
    expect(client.layout.mock.lastCall?.[0].edges).toEqual([]);
    const snapshot = controller.getSnapshot();
    expect(snapshot.status === 'pending' && snapshot.derived.edges).toEqual([]);

    const settings = { maxNodes: 1, defaultHops: 2 };
    controller.updateSettings(settings, 0);
    const last = controller.getSnapshot();
    expect(last.status === 'pending' && last.derived.size).toEqual({
      total: 2,
      shown: 2,
      maxNodes: 1,
      warning: true,
    });
    expect(client.layout).toHaveBeenLastCalledWith(inputOf(DOCUMENT, store.state, settings));
  });

  it('ignores refresh and new settings without a document', () => {
    const { controller, client } = setup();
    controller.refresh();
    controller.updateSettings({ maxNodes: 5, defaultHops: 1 });
    controller.show(graphMessage(), 0);
    controller.show(EMPTY_GRAPH_MESSAGE, 0);
    controller.refresh();
    expect(client.layout).toHaveBeenCalledOnce();
  });

  it('keeps the view state when the target is unknown', () => {
    const { controller, select } = setup();
    controller.show({ ...graphMessage(), target: null }, 0);
    expect(select).not.toHaveBeenCalled();
  });

  it('knows which nodes the shown document has', () => {
    const { controller } = setup();
    expect(controller.hasNode('py:m.f')).toBe(false);
    controller.show(graphMessage(), 0);
    expect(controller.hasNode('py:m.f')).toBe(true);
    expect(controller.hasNode('py:m.missing')).toBe(false);
  });

  it('prewarms the worker and stops after dispose', () => {
    const { controller, client, snapshots } = setup();
    controller.prewarm();
    expect(client.prewarm).toHaveBeenCalledOnce();
    controller.dispose();
    controller.prewarm();
    controller.show(graphMessage(), 0);
    expect(client.prewarm).toHaveBeenCalledOnce();
    expect(client.layout).not.toHaveBeenCalled();
    expect(snapshots).toEqual([]);
  });

  it('keeps the last graph under a newer document of its target that did not parse (P1-025)', async () => {
    const { controller, client, snapshots, pending } = setup();
    controller.show(graphMessage(), 0);
    pending[0]?.resolve({ status: 'done', graph: fakeLayout(inputOf()), layoutMs: 1 });
    await settle();
    const broken: GraphDocument = {
      ...DOCUMENT,
      nodes: [],
      edges: [],
      diagnostics: [
        { severity: 'error', code: 'syntax-error', message: 'x', args: { detail: 'x' } },
      ],
    };
    expect(isUnparsed(broken)).toBe(true);
    controller.show(graphMessage(broken), 0);
    const kept = snapshots.at(-1);
    expect(kept?.status === 'done' && kept.document).toBe(DOCUMENT);
    expect(kept?.status === 'done' && kept.broken).toBe(broken);
    expect(client.layout).toHaveBeenCalledOnce();
    // Laid out again (other filters), the graph keeps the error until a document parses.
    controller.updateViewState({ hops: 3 });
    expect(snapshots.at(-1)).toMatchObject({ broken });
    controller.show(graphMessage(), 0);
    const fixed = snapshots.at(-1);
    expect(fixed?.status === 'done' || fixed?.status === 'pending').toBe(true);
    expect(fixed !== undefined && 'broken' in fixed).toBe(false);
  });

  it('shows a document that did not parse for another target, or as the first one', () => {
    const { controller, snapshots, pending } = setup();
    const broken: GraphDocument = {
      ...DOCUMENT,
      nodes: [],
      diagnostics: [{ severity: 'warning', code: 'newer-syntax', message: 'x' }],
    };
    controller.show(graphMessage(broken), 0);
    expect(snapshots.at(-1)?.status).toBe('pending');
    expect(pending).toHaveLength(1);
    expect(isUnparsed({ ...broken, nodes: DOCUMENT.nodes })).toBe(false);
    expect(isUnparsed({ ...broken, diagnostics: [] })).toBe(false);
  });

  it('lays out again only for view state that the layout depends on', () => {
    const { controller, client } = setup();
    const changes: ViewState[] = [];
    controller.subscribeViewState(() => changes.push(controller.getViewState()));
    controller.show(graphMessage(), 0);
    expect(client.layout).toHaveBeenCalledOnce();
    controller.updateViewState({ viewport: { x: 1, y: 2, zoom: 1 } });
    controller.updateViewState({ showDetails: false });
    expect(client.layout).toHaveBeenCalledOnce();
    controller.updateViewState({ nested: true });
    expect(client.layout).toHaveBeenCalledTimes(2);
    expect(changes.map((state) => state.showDetails)).toEqual([true, true, false, false]);
    expect(controller.getViewState().viewport).toEqual({ x: 1, y: 2, zoom: 1 });
  });

  it('keys a layout by what it was laid out for, not by the analysis', () => {
    const context = {
      document: DOCUMENT,
      anchor: 'py:m.f',
      settings: DEFAULT_WEBVIEW_SETTINGS,
      state: DEFAULT_VIEW_STATE,
      target: targetKey('/work', 'py:m.f'),
    };
    const key = buildGraph(context, estimateTextWidth).fitKey;
    const again = {
      ...context,
      document: { ...DOCUMENT, meta: { ...DOCUMENT.meta, durationMs: 9 } },
    };
    expect(buildGraph(again, estimateTextWidth).fitKey).toBe(key);
    const filtered = {
      ...context,
      state: {
        ...DEFAULT_VIEW_STATE,
        filters: { ...DEFAULT_VIEW_STATE.filters, showPrivate: false },
      },
    };
    expect(buildGraph(filtered, estimateTextWidth).fitKey).not.toBe(key);
    expect(
      buildGraph({ ...context, target: targetKey('/other', 'py:m.f') }, estimateTextWidth).fitKey,
    ).not.toBe(key);
  });

  it('stops notifying an unsubscribed listener', () => {
    const { controller } = setup();
    const listener = vi.fn();
    const unsubscribe = controller.subscribe(listener);
    unsubscribe();
    controller.show(EMPTY_GRAPH_MESSAGE, 0);
    expect(listener).not.toHaveBeenCalled();
  });
});

describe('afterNextPaint', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('waits for the next animation frame and then for the task after it', () => {
    vi.useFakeTimers();
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) =>
      frames.push(callback),
    );
    const callback = vi.fn();
    afterNextPaint(callback);
    vi.advanceTimersByTime(100);
    expect(callback).not.toHaveBeenCalled();
    // Style, layout and paint of the frame run after its animation frame callbacks.
    frames[0]?.(0);
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(0);
    expect(callback).toHaveBeenCalledOnce();
  });

  it('falls back to a timeout without requestAnimationFrame', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', undefined);
    const callback = vi.fn();
    afterNextPaint(callback);
    vi.advanceTimersByTime(0);
    expect(callback).toHaveBeenCalledOnce();
  });
});
