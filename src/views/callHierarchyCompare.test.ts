// The language-server comparison's walk through VS Code's call hierarchy (WP24, P1-071), with a
// stubbed port: the hops in both directions, the folder, the 5 s budget, the limits and the
// outcomes without a provider, for a ghost and for a failing command.
import { describe, expect, it, vi } from 'vitest';
import placeOrder from '../../engine/tests/snapshots/test_call_graph/place_order_both_2.json';
import type { GraphDocument, Position } from '../shared/generated/graph';
import {
  CONCURRENCY,
  COMPARE_BUDGET_MS,
  ENGINE_MAX_CALL_GRAPH_NODES,
  MAX_EXPANSIONS,
  callGraphNodeCap,
  compareCallGraph,
  explore,
  type CallHierarchyPort,
  type Clock,
  type PortCall,
  type PortItem,
} from './callHierarchyCompare';
import type { HierarchyCall, HierarchyItem, Span } from './callHierarchyMerge';
import { isInside } from './targets';

const ROOT = '<fixtures>/python/ws_calls';
const ORDERS = `${ROOT}/shop/orders.py`;
const PRICING = `${ROOT}/shop/pricing.py`;
const APP = `${ROOT}/app.py`;

function span(line: number, start: number, endLine: number, end: number): Span {
  return { start: { line, character: start }, end: { line: endLine, character: end } };
}

function portItem(file: string, name: string, line: number): PortItem {
  const item: HierarchyItem = {
    file,
    name,
    kind: 'function',
    range: span(line, 0, line + 1, 10),
    selectionRange: span(line, 4, line, 4 + name.length),
  };
  return { item, handle: { name } };
}

const PLACE_ORDER = portItem(ORDERS, 'place_order', 9);
const VALIDATE = portItem(PRICING, 'validate', 17);
const TOTAL = portItem(PRICING, 'total', 5);
const SUBTOTAL = portItem(PRICING, 'subtotal', 9);
const PRICE = portItem(PRICING, '_price', 13);
const MAIN = portItem(APP, 'main', 5);
const RUN = portItem(APP, 'run', 9);
const OUTSIDE = portItem('/opt/stubs/builtins.pyi', 'round', 40);

function to(other: PortItem, ...sites: Span[]): PortCall {
  return { other, sites };
}

/** A port that answers from tables by item name, and records what it was asked. */
function fakePort(
  outgoing: Readonly<Record<string, readonly PortCall[]>>,
  incoming: Readonly<Record<string, readonly PortCall[]>> = {},
  roots: readonly PortItem[] = [PLACE_ORDER],
) {
  const asked: string[] = [];
  const nameOf = (item: PortItem) => (item.handle as { name: string }).name;
  const prepare = vi.fn((_file: string, _position: Position) => Promise.resolve(roots));
  const port: CallHierarchyPort = {
    prepare,
    outgoing: (item) => {
      asked.push(`out:${nameOf(item)}`);
      return Promise.resolve(outgoing[nameOf(item)] ?? []);
    },
    incoming: (item) => {
      asked.push(`in:${nameOf(item)}`);
      return Promise.resolve(incoming[nameOf(item)] ?? []);
    },
  };
  return { port, asked, prepare };
}

/** A clock whose timers fire only when the test says so. */
function manualClock() {
  let now = 0;
  const timers: { at: number; callback: () => void; cleared: boolean }[] = [];
  const clock: Clock = {
    now: () => now,
    setTimeout: (callback, ms) => {
      const timer = { at: now + ms, callback, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
  };
  return {
    clock,
    advance(ms: number) {
      now += ms;
      for (const timer of timers.splice(0)) {
        if (timer.at <= now && !timer.cleared) {
          timer.callback();
        } else if (!timer.cleared) {
          timers.push(timer);
        }
      }
    },
    pending: () => timers.filter((timer) => !timer.cleared).length,
  };
}

const options = (hops: number, clock = manualClock().clock) => ({
  hops,
  inScope: (file: string) => isInside(ROOT, file, 'linux'),
  budgetMs: COMPARE_BUDGET_MS,
  clock,
});

describe('explore', () => {
  it('follows outgoing and incoming calls level by level up to the hops', async () => {
    const { port, asked, prepare } = fakePort(
      {
        place_order: [to(VALIDATE, span(10, 12, 10, 20)), to(TOTAL)],
        total: [to(SUBTOTAL)],
        subtotal: [to(PRICE)],
      },
      { place_order: [to(MAIN)], main: [to(RUN)], run: [] },
    );
    const explored = await explore(port, ORDERS, { line: 9, character: 4 }, options(2));
    expect(prepare).toHaveBeenCalledWith(ORDERS, { line: 9, character: 4 });
    // Level 1 asks the root, level 2 its callees and callers; nothing beyond k = 2.
    expect([...asked].sort()).toEqual(
      ['out:place_order', 'out:validate', 'out:total', 'in:place_order', 'in:main'].sort(),
    );
    expect(explored?.complete).toBe(true);
    // Each direction keeps its own calls, so that it is judged by its own answers.
    const names = (calls: readonly HierarchyCall[] | undefined) =>
      calls?.map((call) => `${call.from.name}->${call.to.name}`).sort();
    expect(names(explored?.exploration.outgoing.calls)).toEqual(
      ['place_order->validate', 'place_order->total', 'total->subtotal'].sort(),
    );
    // Incoming calls point from the caller.
    expect(names(explored?.exploration.incoming.calls)).toEqual(
      ['main->place_order', 'run->main'].sort(),
    );
    // The sites stay with their call.
    expect(explored?.exploration.outgoing.calls[0]?.sites).toEqual([span(10, 12, 10, 20)]);
    expect(explored?.exploration.outgoing.asked.map((item) => item.name)).toEqual([
      'place_order',
      'validate',
      'total',
    ]);
    expect(explored?.exploration.incoming.asked.map((item) => item.name)).toEqual([
      'place_order',
      'main',
    ]);
  });

  it('asks nothing about items outside the folder and nothing twice', async () => {
    const { port, asked } = fakePort({
      place_order: [to(OUTSIDE), to(TOTAL), to(TOTAL)],
      total: [to(PLACE_ORDER)],
    });
    await explore(port, ORDERS, { line: 9, character: 4 }, options(3));
    expect(asked.filter((entry) => entry.startsWith('out:'))).toEqual([
      'out:place_order',
      'out:total',
    ]);
  });

  it('answers undefined when the language server has no item at the position', async () => {
    const { port } = fakePort({}, {}, []);
    expect(await explore(port, ORDERS, { line: 9, character: 4 }, options(2))).toBeUndefined();
  });

  it('keeps what arrived within the budget and says that the rest is missing', async () => {
    const manual = manualClock();
    const never = new Promise<readonly PortCall[]>(() => undefined);
    let waiting = false;
    const port: CallHierarchyPort = {
      prepare: () => Promise.resolve([PLACE_ORDER]),
      outgoing: (item) => {
        if (item === PLACE_ORDER) {
          return Promise.resolve([to(TOTAL)]);
        }
        waiting = true;
        return never;
      },
      incoming: () => never,
    };
    const exploring = explore(port, ORDERS, { line: 9, character: 4 }, options(2, manual.clock));
    // The second level asks about total, which never answers.
    await vi.waitFor(() => {
      expect(waiting).toBe(true);
    });
    manual.advance(COMPARE_BUDGET_MS);
    const explored = await exploring;
    expect(explored?.complete).toBe(false);
    expect(explored?.exploration.outgoing.calls.map((call) => call.to.name)).toEqual(['total']);
    // Only the items whose calls arrived count as asked.
    expect(explored?.exploration.outgoing.asked.map((item) => item.name)).toEqual(['place_order']);
    expect(explored?.exploration.incoming).toEqual({ asked: [], calls: [] });
  });

  it('treats a prepare that misses the budget as an incomplete comparison without calls', async () => {
    const manual = manualClock();
    const port: CallHierarchyPort = {
      prepare: () => new Promise(() => undefined),
      outgoing: () => Promise.resolve([]),
      incoming: () => Promise.resolve([]),
    };
    const exploring = explore(port, ORDERS, { line: 9, character: 4 }, options(2, manual.clock));
    manual.advance(COMPARE_BUDGET_MS);
    expect(await exploring).toEqual({
      exploration: { outgoing: { asked: [], calls: [] }, incoming: { asked: [], calls: [] } },
      complete: false,
    });
  });

  it('counts a failing call as missing and goes on', async () => {
    const port: CallHierarchyPort = {
      prepare: () => Promise.resolve([PLACE_ORDER]),
      outgoing: () => Promise.reject(new Error('invalid item')),
      incoming: () => Promise.resolve([to(MAIN)]),
    };
    const explored = await explore(port, ORDERS, { line: 9, character: 4 }, options(1));
    expect(explored?.complete).toBe(false);
    expect(explored?.exploration.outgoing).toEqual({ asked: [], calls: [] });
    expect(explored?.exploration.incoming.calls.map((call) => call.from.name)).toEqual(['main']);
  });

  it('asks at most MAX_EXPANSIONS items per direction, CONCURRENCY at once', async () => {
    const many = Array.from({ length: MAX_EXPANSIONS + 20 }, (_, index) =>
      portItem(PRICING, `f${String(index)}`, 100 + 2 * index),
    );
    let running = 0;
    let most = 0;
    const port: CallHierarchyPort = {
      prepare: () => Promise.resolve([PLACE_ORDER]),
      outgoing: async (item) => {
        running += 1;
        most = Math.max(most, running);
        await new Promise((resolve) => setTimeout(resolve, 1));
        running -= 1;
        return item === PLACE_ORDER ? many.map((other) => to(other)) : [];
      },
      incoming: () => Promise.resolve([]),
    };
    const explored = await explore(
      port,
      ORDERS,
      { line: 9, character: 4 },
      {
        ...options(2),
        clock: { now: () => 0, setTimeout: () => undefined, clearTimeout: () => undefined },
      },
    );
    expect(explored?.exploration.outgoing.asked).toHaveLength(MAX_EXPANSIONS);
    expect(explored?.complete).toBe(false);
    expect(most).toBe(CONCURRENCY);
  });
});

function document(): GraphDocument {
  return structuredClone(placeOrder) as unknown as GraphDocument;
}

describe('compareCallGraph', () => {
  const request = (overrides: Partial<Parameters<typeof compareCallGraph>[1]> = {}) => ({
    document: document(),
    root: ROOT,
    hops: 2,
    maxNodes: 300,
    platform: 'linux' as const,
    ...overrides,
  });

  it('prepares at the name of the call graph function and merges the answer', async () => {
    const { port, prepare } = fakePort({ place_order: [to(VALIDATE, span(10, 12, 10, 20))] });
    const result = await compareCallGraph(port, request(), { clock: manualClock().clock });
    expect(prepare).toHaveBeenCalledWith(ORDERS, { line: 9, character: 4 });
    expect(result.comparison).toEqual({
      outcome: 'compared',
      // place_order's incoming calls came back empty although the engine has main's certain call:
      // that answer judges nothing (VS Code answers [] also when a provider throws).
      complete: false,
      // validate confirmed; total, Client.__init__ and json not reported by the stub.
      confirmed: 1,
      notReported: 3,
      resolved: 0,
      added: 0,
    });
    expect(result.document?.edges.some((edge) => edge.props !== undefined)).toBe(true);
  });

  it('says that no language server answered when there is no item', async () => {
    const { port } = fakePort({}, {}, []);
    const result = await compareCallGraph(port, request(), { clock: manualClock().clock });
    expect(result).toEqual({
      comparison: {
        outcome: 'unavailable',
        complete: true,
        confirmed: 0,
        notReported: 0,
        resolved: 0,
        added: 0,
      },
    });
  });

  it('does not ask about a function that exists only in the base version', async () => {
    const { port, prepare } = fakePort({});
    const ghost = document();
    const focus = ghost.nodes.find((node) => node.id === ghost.focus);
    if (focus?.range !== undefined) {
      focus.range = { ...focus.range, revision: 'abc1234' };
    }
    const result = await compareCallGraph(port, request({ document: ghost }));
    expect(result.comparison.outcome).toBe('baseOnly');
    expect(prepare).not.toHaveBeenCalled();
  });

  it('reports a failing prepare as a failed comparison and logs it', async () => {
    const port: CallHierarchyPort = {
      prepare: () => Promise.reject(new Error('no such file')),
      outgoing: () => Promise.resolve([]),
      incoming: () => Promise.resolve([]),
    };
    const log = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const result = await compareCallGraph(port, request(), { log });
    expect(result.comparison.outcome).toBe('failed');
    expect(result.document).toBeUndefined();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('no such file'));
  });

  it('keeps a file outside every folder to itself', async () => {
    const { port, asked } = fakePort({ place_order: [to(TOTAL)], total: [to(SUBTOTAL)] });
    await compareCallGraph(port, request({ root: '' }), { clock: manualClock().clock });
    // total lies in another file, so its calls are not asked for.
    expect(asked.filter((entry) => entry.startsWith('out:'))).toEqual(['out:place_order']);
  });
});

describe('callGraphNodeCap', () => {
  it('is the engine cap of call graphs: ten times maxNodes, at most 3,000', () => {
    expect(callGraphNodeCap(50)).toBe(500);
    expect(callGraphNodeCap(300)).toBe(ENGINE_MAX_CALL_GRAPH_NODES);
    expect(callGraphNodeCap(5000)).toBe(3000);
  });
});
