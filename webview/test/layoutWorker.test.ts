import ELK from 'elkjs/lib/elk.bundled.js';
import type { ELKConstructorArguments, ElkNode } from 'elkjs/lib/elk-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_WORKER_MESSAGE_LENGTH,
  isCspViolationNotice,
  isLayoutWorkerResponse,
  type LayoutWorkerResponse,
} from '../src/layout/layoutProtocol';
import {
  ELK_ARGUMENTS,
  forwardCspViolations,
  serveLayouts,
  stripLayout,
  warmUpGraphs,
  type CreateLayoutEngine,
  type LayoutEngine,
  type LayoutWorkerScope,
  type ViolationScope,
} from '../worker/layout.worker';

/** A worker scope that records answers; deliver() dispatches like the worker's message event. */
function fakeScope() {
  const listeners: ((event: MessageEvent<unknown>) => void)[] = [];
  const posted: LayoutWorkerResponse[] = [];
  const scope: LayoutWorkerScope = {
    onmessage: undefined,
    addEventListener: (_type, listener) => {
      listeners.push(listener);
    },
    postMessage: (message) => {
      posted.push(message);
    },
  };
  const deliver = (data: unknown): void => {
    for (const listener of listeners) {
      listener(new MessageEvent('message', { data }));
    }
  };
  return { scope, posted, deliver, listeners };
}

const GRAPH: ElkNode = {
  id: 'root',
  layoutOptions: { 'elk.algorithm': 'layered' },
  children: [
    { id: 'a', width: 10, height: 10 },
    { id: 'b', width: 10, height: 10 },
  ],
  edges: [{ id: 'e', sources: ['a'], targets: ['b'] }],
};

/** An engine that answers with fixed positions after one tick of the injected clock. */
function fakeEngine(clock: { time: number }, step = 25): LayoutEngine {
  return {
    layout: (graph) => {
      clock.time += step;
      return Promise.resolve({ ...graph, $H: 7, x: 0, y: 0 } as never);
    },
  };
}

async function settle(): Promise<void> {
  for (let round = 0; round < 5; round++) {
    await Promise.resolve();
  }
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('serveLayouts', () => {
  it('constructs ELK once, for the layered algorithm, without a worker of its own', () => {
    const calls: ELKConstructorArguments[] = [];
    const { scope } = fakeScope();
    serveLayouts(
      scope,
      (args) => {
        calls.push(args);
        return fakeEngine({ time: 0 });
      },
      () => 0,
    );
    expect(calls).toEqual([{ algorithms: ['layered'] }]);
    expect(calls[0]).not.toHaveProperty('workerUrl');
    expect(calls[0]).not.toHaveProperty('workerFactory');
    expect(ELK_ARGUMENTS).toEqual({ algorithms: ['layered'] });
  });

  it('removes the message handler that ELK installs while it is constructed', () => {
    const { scope } = fakeScope();
    const elkDispatcher = vi.fn();
    serveLayouts(
      scope,
      () => {
        // What elk-worker.js's exportLayout does inside a worker.
        scope.onmessage = elkDispatcher;
        return fakeEngine({ time: 0 });
      },
      () => 0,
    );
    expect(scope.onmessage).toBeNull();
  });

  it('answers a ping with a pong', async () => {
    const { scope, posted, deliver } = fakeScope();
    serveLayouts(
      scope,
      () => fakeEngine({ time: 0 }),
      () => 0,
    );
    deliver({ type: 'ping', id: 4 });
    await settle();
    expect(posted).toEqual([{ type: 'pong', id: 4 }]);
  });

  it('keeps serving requests after an answer could not be posted', async () => {
    const { scope, posted, deliver } = fakeScope();
    let failures = 2;
    scope.postMessage = (message) => {
      // The answer, and then the failure that reports it, cannot be cloned.
      if (failures > 0) {
        failures -= 1;
        throw new DOMException('The object could not be cloned.', 'DataCloneError');
      }
      posted.push(message);
    };
    serveLayouts(
      scope,
      () => fakeEngine({ time: 0 }),
      () => 0,
    );
    deliver({ type: 'ping', id: 1 });
    deliver({ type: 'ping', id: 2 });
    await vi.waitFor(() => {
      expect(posted).toEqual([{ type: 'pong', id: 2 }]);
    });
    expect(failures).toBe(0);
  });

  it('lays out a graph and measures the time inside the worker', async () => {
    const clock = { time: 100 };
    const { scope, posted, deliver } = fakeScope();
    serveLayouts(
      scope,
      () => fakeEngine(clock, 40),
      () => clock.time,
    );
    deliver({ type: 'layout', id: 9, graph: GRAPH });
    await settle();
    expect(posted).toEqual([
      {
        type: 'layoutResult',
        id: 9,
        layoutMs: 40,
        graph: {
          id: 'root',
          children: GRAPH.children,
          edges: GRAPH.edges,
          x: 0,
          y: 0,
        },
      },
    ]);
    expect(posted.every((message) => isLayoutWorkerResponse(message))).toBe(true);
  });

  it('warms up on the built-in graphs', async () => {
    const clock = { time: 0 };
    const layout = vi.fn(fakeEngine(clock, 10).layout);
    const { scope, posted, deliver } = fakeScope();
    serveLayouts(
      scope,
      () => ({ layout }),
      () => clock.time,
    );
    deliver({ type: 'warmUp', id: 2 });
    await settle();
    expect(layout).toHaveBeenCalledTimes(warmUpGraphs().length);
    expect(posted).toEqual([{ type: 'warmedUp', id: 2, layoutMs: 10 * warmUpGraphs().length }]);
  });

  it('reports a graph that ELK rejects, with a bounded message', async () => {
    const { scope, posted, deliver } = fakeScope();
    serveLayouts(
      scope,
      () => ({
        layout: () =>
          Promise.reject(new Error(`Referenced shape does not exist: ${'z'.repeat(5000)}`)),
      }),
      () => 0,
    );
    deliver({ type: 'layout', id: 3, graph: GRAPH });
    await settle();
    expect(posted).toHaveLength(1);
    const [answer] = posted;
    expect(answer).toMatchObject({ type: 'failed', id: 3 });
    expect(answer?.type === 'failed' ? answer.message : '').toMatch(/^Error: Referenced shape/);
    expect(answer?.type === 'failed' ? answer.message.length : 0).toBe(MAX_WORKER_MESSAGE_LENGTH);
  });

  it('reports a RangeError as a graph too large for ELK and keeps serving', async () => {
    const { scope, posted, deliver } = fakeScope();
    let calls = 0;
    serveLayouts(
      scope,
      () => ({
        layout: (graph) => {
          calls += 1;
          // ELK overflows the stack of a dedicated worker on long chains.
          return calls === 1
            ? Promise.reject(new RangeError('Maximum call stack size exceeded'))
            : Promise.resolve(graph as never);
        },
      }),
      () => 0,
    );
    deliver({ type: 'layout', id: 1, graph: GRAPH });
    deliver({ type: 'layout', id: 2, graph: GRAPH });
    await settle();
    expect(posted[0]).toEqual({
      type: 'failed',
      id: 1,
      message: 'RangeError: Maximum call stack size exceeded',
      reason: 'tooLarge',
    });
    expect(posted[1]).toMatchObject({ type: 'layoutResult', id: 2 });
    expect(posted.every((message) => isLayoutWorkerResponse(message))).toBe(true);
    // Other errors carry no reason.
    expect(isLayoutWorkerResponse({ type: 'failed', id: 1, message: 'x', reason: 'other' })).toBe(
      false,
    );
  });

  it('fails every request when elkjs is missing from the blob', async () => {
    const { scope, posted, deliver } = fakeScope();
    serveLayouts(scope, undefined, () => 0);
    deliver({ type: 'ping', id: 1 });
    deliver({ type: 'layout', id: 2, graph: GRAPH });
    await settle();
    expect(posted).toEqual([
      {
        type: 'failed',
        id: 1,
        message: 'elkjs is not loaded: the worker blob lacks elk.bundled.js.',
      },
      {
        type: 'failed',
        id: 2,
        message: 'elkjs is not loaded: the worker blob lacks elk.bundled.js.',
      },
    ]);
    expect(scope.onmessage).toBeNull();
  });

  it('fails every request when ELK cannot be constructed', async () => {
    const { scope, posted, deliver } = fakeScope();
    const broken: CreateLayoutEngine = () => {
      throw new TypeError('not a constructor');
    };
    serveLayouts(scope, broken, () => 0);
    deliver({ type: 'ping', id: 1 });
    await settle();
    expect(posted).toEqual([
      { type: 'failed', id: 1, message: 'ELK could not be created: TypeError: not a constructor' },
    ]);
  });

  it.each([
    ['null', null],
    ['a string', 'ping'],
    ['an unknown type', { type: 'algorithms', id: 1 }],
    ["ELK's own protocol", { cmd: 'layout', id: 1, graph: GRAPH }],
    ['a missing id', { type: 'ping' }],
    ['a zero id', { type: 'ping', id: 0 }],
    ['a fractional id', { type: 'ping', id: 1.5 }],
    ['a layout without a graph', { type: 'layout', id: 1 }],
    ['a graph without an id', { type: 'layout', id: 1, graph: { children: [] } }],
  ])('does not answer %s', async (_name, data) => {
    const { scope, posted, deliver } = fakeScope();
    serveLayouts(
      scope,
      () => fakeEngine({ time: 0 }),
      () => 0,
    );
    deliver(data);
    await settle();
    expect(posted).toEqual([]);
  });

  it('runs one request at a time, in order', async () => {
    const started: string[] = [];
    const finish: (() => void)[] = [];
    const engine: LayoutEngine = {
      layout: (graph) => {
        started.push(graph.id);
        return new Promise((resolve) => {
          finish.push(() => {
            resolve(graph as never);
          });
        });
      },
    };
    const { scope, posted, deliver } = fakeScope();
    serveLayouts(
      scope,
      () => engine,
      () => 0,
    );
    deliver({ type: 'layout', id: 1, graph: { id: 'first' } });
    deliver({ type: 'layout', id: 2, graph: { id: 'second' } });
    await settle();
    expect(started).toEqual(['first']);
    finish[0]?.();
    await settle();
    expect(started).toEqual(['first', 'second']);
    finish[1]?.();
    await settle();
    expect(posted.map((message) => message.id)).toEqual([1, 2]);
  });

  it('lays out with the real ELK and returns plain JSON without $H', async () => {
    const { scope, posted, deliver } = fakeScope();
    serveLayouts(
      scope,
      (args) => new ELK(args),
      () => performance.now(),
    );
    deliver({ type: 'layout', id: 5, graph: GRAPH });
    deliver({ type: 'warmUp', id: 6 });
    // The real ELK's first layouts can take longer than vi.waitFor's default second on a loaded
    // machine.
    await vi.waitFor(
      () => {
        expect(posted).toHaveLength(2);
      },
      { timeout: 4_000 },
    );
    const [result, warmed] = posted;
    expect(result?.type).toBe('layoutResult');
    expect(warmed?.type).toBe('warmedUp');
    const text = JSON.stringify(result);
    expect(text).not.toContain('$H');
    expect(text).not.toContain('layoutOptions');
    const graph = result?.type === 'layoutResult' ? result.graph : undefined;
    expect(graph?.children?.map((child) => [child.id, typeof child.x, typeof child.y])).toEqual([
      ['a', 'number', 'number'],
      ['b', 'number', 'number'],
    ]);
    expect(graph?.edges?.[0]?.sections?.[0]?.startPoint).toBeDefined();
  });
});

describe('forwardCspViolations', () => {
  it('posts every violation of the worker scope to the page, with bounded texts', () => {
    const listeners: Parameters<ViolationScope['addEventListener']>[1][] = [];
    const posted: unknown[] = [];
    forwardCspViolations({
      addEventListener: (type, listener) => {
        expect(type).toBe('securitypolicyviolation');
        listeners.push(listener);
      },
      postMessage: (message) => {
        posted.push(message);
      },
    });
    expect(listeners).toHaveLength(1);
    listeners[0]?.({ violatedDirective: 'script-src', blockedURI: 'eval' });
    listeners[0]?.({ violatedDirective: 'connect-src', blockedURI: `data:${'x'.repeat(5000)}` });
    expect(posted[0]).toEqual({
      type: 'cspViolation',
      directive: 'script-src',
      blockedUri: 'eval',
    });
    expect((posted[1] as { blockedUri: string }).blockedUri).toHaveLength(
      MAX_WORKER_MESSAGE_LENGTH,
    );
    expect(posted.every((message) => isCspViolationNotice(message))).toBe(true);
  });
});

describe('stripLayout', () => {
  it('drops $H and layout options at every depth and keeps the geometry', () => {
    const stripped = stripLayout({
      id: 'root',
      $H: 1,
      layoutOptions: { a: 'b' },
      children: [
        {
          id: 'n',
          x: 1,
          y: 2,
          $H: 2,
          layoutOptions: { c: 'd' },
          ports: [{ id: 'p', x: 3, y: 4, $H: 3, layoutOptions: { 'elk.port.side': 'WEST' } }],
        },
      ],
    } as unknown as ElkNode);
    expect(stripped).toEqual({
      id: 'root',
      children: [{ id: 'n', x: 1, y: 2, ports: [{ id: 'p', x: 3, y: 4 }] }],
    });
  });
});

describe('warmUpGraphs', () => {
  it('lay out without errors and use ports and model order like the real views', async () => {
    const elk = new ELK({ algorithms: ['layered'] });
    const graphs = warmUpGraphs();
    expect(
      graphs.some((graph) => graph.children?.some((child) => (child.ports?.length ?? 0) > 0)),
    ).toBe(true);
    expect(JSON.stringify(warmUpGraphs())).toBe(JSON.stringify(graphs));
    for (const graph of graphs) {
      const result = await elk.layout(graph);
      expect(result.children?.length).toBe(graph.children?.length);
    }
  });
});

describe('module start-up', () => {
  it('does not serve when imported into a page (only a worker has WorkerGlobalScope)', async () => {
    const postMessage = vi.spyOn(window, 'postMessage');
    vi.resetModules();
    await import('../worker/layout.worker');
    window.dispatchEvent(new MessageEvent('message', { data: { type: 'ping', id: 9 } }));
    await settle();
    expect(postMessage).not.toHaveBeenCalled();
    expect(window.onmessage).toBeNull();
  });
});
