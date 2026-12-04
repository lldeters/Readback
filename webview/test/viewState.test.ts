import type { ElkNode } from 'elkjs/lib/elk-api';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_FILTERS,
  DEFAULT_VIEW_STATE,
  MAX_LAYOUT_CACHE_LENGTH,
  SAVE_INTERVAL_MS,
  SAVED_STATE_VERSION,
  ViewStateStore,
  browserSaveScheduler,
  hopsOf,
  layoutCacheKey,
  sanitizeViewState,
  targetKey,
  type SaveScheduler,
} from '../src/state/viewState';
import { FakeHost } from './fakes';

/** A scheduler driven by the test: time moves only through advance(), idle only through idle(). */
class FakeScheduler implements SaveScheduler {
  time = 0;
  private readonly timers: { at: number; callback: () => void }[] = [];
  private readonly idleCallbacks: (() => void)[] = [];

  readonly now = (): number => this.time;

  readonly delay = (callback: () => void, ms: number): (() => void) => {
    const timer = { at: this.time + ms, callback };
    this.timers.push(timer);
    return () => {
      this.timers.splice(this.timers.indexOf(timer), 1);
    };
  };

  readonly whenIdle = (callback: () => void): (() => void) => {
    this.idleCallbacks.push(callback);
    return () => {
      this.idleCallbacks.splice(this.idleCallbacks.indexOf(callback), 1);
    };
  };

  advance(ms: number): void {
    this.time += ms;
    for (const timer of this.timers.filter((entry) => entry.at <= this.time)) {
      this.timers.splice(this.timers.indexOf(timer), 1);
      timer.callback();
    }
  }

  idle(): void {
    for (const callback of this.idleCallbacks.splice(0)) {
      callback();
    }
  }
}

const TARGET = targetKey('/work/shop', 'py:shop.orders.OrderService');

function layout(id: string, size = 0): ElkNode {
  return {
    id,
    x: 0,
    y: 0,
    width: 10,
    height: 10,
    children: [{ id: `${id}/pad`, labels: [{ text: 'x'.repeat(size) }] }],
  };
}

function savedLayouts(host: FakeHost): { key: string; layout: ElkNode }[] {
  const state = host.state as { layouts: string };
  return JSON.parse(state.layouts) as { key: string; layout: ElkNode }[];
}

function store(state?: unknown) {
  const host = new FakeHost(state);
  const scheduler = new FakeScheduler();
  return { host, scheduler, store: new ViewStateStore(host, scheduler) };
}

describe('ViewStateStore', () => {
  it('starts from the defaults without a saved state', () => {
    const { store: views } = store();
    expect(views.state).toEqual(DEFAULT_VIEW_STATE);
    expect(views.layout('any')).toBeUndefined();
  });

  it('saves a choice at most every 500 ms without waiting for idle time, and restores it', () => {
    const { host, scheduler, store: views } = store();
    views.select('classAnatomy', TARGET);
    views.update({ viewport: { x: 10, y: -20, zoom: 0.75 } });
    expect(host.savedStates).toHaveLength(0);
    // The first save waits for nothing but the timer.
    scheduler.advance(0);
    expect(host.savedStates).toHaveLength(1);

    views.update({ viewport: { x: 11, y: -20, zoom: 0.75 } });
    views.update({ viewport: { x: 12, y: -20, zoom: 0.75 } });
    scheduler.advance(SAVE_INTERVAL_MS - 1);
    expect(host.savedStates).toHaveLength(1);
    // The save at hiding does not reach VS Code 1.149, so a choice does not wait for idle time.
    scheduler.advance(1);
    expect(host.savedStates).toHaveLength(2);
    scheduler.idle();
    expect(host.savedStates).toHaveLength(2);

    const reloaded = new ViewStateStore(host, new FakeScheduler());
    expect(reloaded.state).toEqual({
      ...DEFAULT_VIEW_STATE,
      view: 'classAnatomy',
      target: TARGET,
      viewport: { x: 12, y: -20, zoom: 0.75 },
    });
  });

  it('saves a new layout when the page is idle, and a choice made meanwhile without waiting', () => {
    const { host, scheduler, store: views } = store();
    views.putLayout('k1', layout('a'));
    scheduler.advance(0);
    expect(host.savedStates).toHaveLength(0);
    scheduler.idle();
    expect(host.savedStates).toHaveLength(1);

    views.putLayout('k2', layout('b'));
    scheduler.advance(SAVE_INTERVAL_MS);
    expect(host.savedStates).toHaveLength(1);
    // A choice does not wait for the idle time the layout's save waits for, and takes it along.
    views.update({ hops: 3 });
    scheduler.advance(0);
    expect(host.savedStates).toHaveLength(2);
    expect(savedLayouts(host).map((entry) => entry.key)).toEqual(['k2', 'k1']);
    scheduler.idle();
    expect(host.savedStates).toHaveLength(2);
  });

  it('keeps the state for the same view and target', () => {
    const { store: views } = store();
    views.select('callGraph', TARGET);
    views.update({ focus: 'py:shop.orders.OrderService.place', hops: 3 });
    const state = views.select('callGraph', TARGET);
    expect(state.focus).toBe('py:shop.orders.OrderService.place');
    expect(state.hops).toBe(3);
  });

  it('starts focus, collapse and viewport over for another target but keeps filters and hops', () => {
    const { store: views } = store();
    views.select('classAnatomy', TARGET);
    views.update({
      filters: { ...DEFAULT_FILTERS, showDunder: false, minConfidence: 'certain' },
      hops: 4,
      focus: 'py:shop.orders.OrderService.place',
      collapsed: { 'py:shop.orders.OrderService': false },
      viewport: { x: 1, y: 2, zoom: 1 },
    });
    const other = views.select('classAnatomy', targetKey('/work/shop', 'py:shop.cart.Cart'));
    expect(other).toEqual({
      ...DEFAULT_VIEW_STATE,
      view: 'classAnatomy',
      target: targetKey('/work/shop', 'py:shop.cart.Cart'),
      filters: { ...DEFAULT_FILTERS, showDunder: false, minConfidence: 'certain' },
      hops: 4,
    });
    expect(views.select('moduleGraph', targetKey('/work/shop', undefined)).hops).toBe(4);
  });

  it('flushes a pending save at once', () => {
    const { host, scheduler, store: views } = store();
    views.update({ hops: 5 });
    views.flush();
    expect(host.savedStates).toHaveLength(1);
    // Nothing is left pending.
    scheduler.advance(SAVE_INTERVAL_MS);
    scheduler.idle();
    expect(host.savedStates).toHaveLength(1);
    views.flush();
    expect(host.savedStates).toHaveLength(1);
  });

  it('cancels a pending save when disposed', () => {
    const { host, scheduler, store: views } = store();
    views.update({ hops: 5 });
    views.dispose();
    scheduler.advance(SAVE_INTERVAL_MS);
    scheduler.idle();
    expect(host.savedStates).toHaveLength(0);
  });

  it('saves the version, the view state and the layout cache as a string', () => {
    const { host, store: views } = store();
    views.putLayout('k1', layout('a'));
    views.flush();
    expect(host.state).toEqual({
      version: SAVED_STATE_VERSION,
      view: DEFAULT_VIEW_STATE,
      layouts: JSON.stringify([{ key: 'k1', layout: layout('a') }]),
    });
  });

  it('serializes the layout cache only when a layout is added', () => {
    const { host, store: views } = store();
    views.putLayout('k1', layout('a'));
    views.flush();
    const stringify = vi.spyOn(JSON, 'stringify');
    views.update({ viewport: { x: 1, y: 1, zoom: 1 } });
    views.flush();
    // The fake host copies the whole state as VS Code does; the store itself serialized nothing.
    expect(stringify.mock.calls.filter(([value]) => Array.isArray(value))).toEqual([]);
    stringify.mockRestore();
    expect(savedLayouts(host).map((entry) => entry.key)).toEqual(['k1']);
  });

  it('finds layouts by key across a reload', () => {
    const { host, store: views } = store();
    views.putLayout('k1', layout('a'));
    views.putLayout('k2', layout('b'));
    views.flush();
    const reloaded = new ViewStateStore(host, new FakeScheduler());
    expect(reloaded.layout('k1')).toEqual(layout('a'));
    expect(reloaded.layout('k2')).toEqual(layout('b'));
    expect(reloaded.layout('k3')).toBeUndefined();
  });

  it('keeps the cache under 512 KB by dropping the least recently used layouts', () => {
    const { host, store: views } = store();
    const third = Math.floor(MAX_LAYOUT_CACHE_LENGTH / 3);
    views.putLayout('a', layout('a', third));
    views.putLayout('b', layout('b', third));
    // Using a moves it to the front, so b is dropped first.
    expect(views.layout('a')).toBeDefined();
    views.putLayout('c', layout('c', third));
    views.flush();
    expect(savedLayouts(host).map((entry) => entry.key)).toEqual(['c', 'a']);
    expect((host.state as { layouts: string }).layouts.length).toBeLessThanOrEqual(
      MAX_LAYOUT_CACHE_LENGTH,
    );
  });

  it('does not cache a layout that alone exceeds the limit', () => {
    const { host, store: views } = store();
    views.putLayout('small', layout('small'));
    views.putLayout('huge', layout('huge', MAX_LAYOUT_CACHE_LENGTH));
    views.flush();
    expect(views.layout('huge')).toBeUndefined();
    expect(savedLayouts(host).map((entry) => entry.key)).toEqual(['small']);
  });

  it('rejects a layout that alone exceeds the limit after serializing it once', () => {
    const { store: views } = store();
    for (let index = 0; index < 40; index++) {
      views.putLayout(`k${String(index)}`, layout(`l${String(index)}`, 100));
    }
    const stringify = vi.spyOn(JSON, 'stringify');
    views.putLayout('huge', layout('huge', MAX_LAYOUT_CACHE_LENGTH));
    expect(stringify).toHaveBeenCalledOnce();
    stringify.mockRestore();
    expect(views.layout('huge')).toBeUndefined();
    expect(views.layout('k0')).toEqual(layout('l0', 100));
  });

  it('serializes every kept layout once when a layout is added', () => {
    const { host, store: views } = store();
    for (let index = 0; index < 40; index++) {
      views.putLayout(`k${String(index)}`, layout(`l${String(index)}`, 100));
    }
    const stringify = vi.spyOn(JSON, 'stringify');
    views.putLayout('new', layout('new', 100));
    // The new layout and the 40 kept ones, each once, and never the whole list.
    expect(stringify).toHaveBeenCalledTimes(41);
    expect(stringify.mock.calls.filter(([value]) => Array.isArray(value))).toEqual([]);
    stringify.mockRestore();
    views.flush();
    const saved = savedLayouts(host);
    expect(saved.map((entry) => entry.key)).toEqual([
      'new',
      ...Array.from({ length: 40 }, (_, index) => `k${String(39 - index)}`),
    ]);
    expect((host.state as { layouts: string }).layouts).toBe(JSON.stringify(saved));
  });

  it('keeps the most recently used layouts that fit exactly', () => {
    const { host, store: views } = store();
    // Two entries, the brackets and the comma fill the limit exactly.
    const bare = JSON.stringify({ key: 'a', layout: layout('a') }).length;
    const sizeA = Math.floor((MAX_LAYOUT_CACHE_LENGTH - 3) / 2) - bare;
    const sizeB = MAX_LAYOUT_CACHE_LENGTH - 3 - 2 * bare - sizeA;
    views.putLayout('a', layout('a', sizeA));
    views.putLayout('b', layout('b', sizeB));
    views.flush();
    expect(savedLayouts(host).map((entry) => entry.key)).toEqual(['b', 'a']);
    expect((host.state as { layouts: string }).layouts).toHaveLength(MAX_LAYOUT_CACHE_LENGTH);
    // One more character: the older layout no longer fits.
    views.putLayout('c', layout('c', sizeB + 1));
    views.flush();
    expect(savedLayouts(host).map((entry) => entry.key)).toEqual(['c']);
  });

  it('replaces a layout stored under the same key', () => {
    const { host, store: views } = store();
    views.putLayout('k', layout('old'));
    views.putLayout('k', layout('new'));
    views.flush();
    expect(savedLayouts(host)).toEqual([{ key: 'k', layout: layout('new') }]);
  });

  it.each([
    ['nothing', undefined],
    ['another version', { version: 2, view: { hops: 7 }, layouts: '[]' }],
    ['garbage', 'x'],
    ['an array', [1, 2]],
  ])('starts from the defaults for %s', (_name, saved) => {
    const { store: views } = store(saved);
    expect(views.state).toEqual(DEFAULT_VIEW_STATE);
  });

  it('ignores a damaged layout cache but keeps the view state', () => {
    for (const layouts of [
      '{not json',
      '{}',
      7,
      JSON.stringify([{ key: 1 }, { key: 'ok', layout: { id: 'r' } }]),
    ]) {
      const { store: views } = store({
        version: SAVED_STATE_VERSION,
        view: { hops: 3 },
        layouts,
      });
      expect(views.state.hops).toBe(3);
      expect(views.layout('1')).toBeUndefined();
    }
    const { store: views } = store({
      version: SAVED_STATE_VERSION,
      view: {},
      layouts: JSON.stringify([{ key: 'ok', layout: { id: 'r' } }]),
    });
    expect(views.layout('ok')).toEqual({ id: 'r' });
  });
});

describe('hopsOf', () => {
  it('follows hearback.graph.defaultHops until the user chooses, also when it changes', () => {
    const { store: views } = store();
    expect(views.state.hops).toBeUndefined();
    expect(hopsOf(views.state, { defaultHops: 2 })).toBe(2);
    // A live change of the setting applies while the user has chosen nothing.
    expect(hopsOf(views.state, { defaultHops: 4 })).toBe(4);
    views.update({ hops: 3 });
    expect(hopsOf(views.state, { defaultHops: 4 })).toBe(3);
    expect(hopsOf(views.state, { defaultHops: 1 })).toBe(3);
    // Choosing nothing again follows the setting again.
    views.update({ hops: undefined });
    expect(hopsOf(views.state, { defaultHops: 1 })).toBe(1);
  });

  it('keeps the choice across a reload, and nothing when there was none', () => {
    const { host, store: views } = store();
    views.flush();
    views.update({ viewport: { x: 1, y: 1, zoom: 1 } });
    views.flush();
    expect(new ViewStateStore(host, new FakeScheduler()).state.hops).toBeUndefined();
    views.update({ hops: 6 });
    views.flush();
    expect(new ViewStateStore(host, new FakeScheduler()).state.hops).toBe(6);
  });
});

describe('sanitizeViewState', () => {
  it('keeps valid fields and replaces invalid ones', () => {
    expect(
      sanitizeViewState({
        view: 'callGraph',
        target: TARGET,
        filters: {
          showPrivate: false,
          showDunder: 'no',
          hiddenEdgeKinds: ['reads', 'reads', 'teleports', 3],
          minConfidence: 'maybe',
          changedOnly: true,
        },
        hops: 11,
        focus: 7,
        collapsed: { a: true, b: 'yes', c: false },
        viewport: { x: 1, y: 2, zoom: 0 },
        nested: true,
        showDetails: 'no',
      }),
    ).toEqual({
      view: 'callGraph',
      target: TARGET,
      filters: {
        showPrivate: false,
        showDunder: true,
        hiddenEdgeKinds: ['reads'],
        minConfidence: 'unresolved',
        changedOnly: true,
      },
      // An invalid count is no choice: the view follows hearback.graph.defaultHops.
      hops: undefined,
      focus: undefined,
      collapsed: { a: true, c: false },
      viewport: undefined,
      nested: true,
      // The details pane is open unless the user closed it.
      showDetails: true,
    });
    expect(sanitizeViewState({ hops: 10 }).hops).toBe(10);
    expect(sanitizeViewState({ hops: 0 }).hops).toBeUndefined();
    expect(sanitizeViewState({ hops: 2.5 }).hops).toBeUndefined();
  });

  it('keeps node ids that look like object internals as plain keys', () => {
    const collapsed = sanitizeViewState({
      collapsed: JSON.parse('{"__proto__": true, "constructor": false}') as unknown,
    }).collapsed;
    expect(Object.keys(collapsed).sort()).toEqual(['__proto__', 'constructor']);
    expect(collapsed.__proto__).toBe(true);
  });

  it('rejects an unknown view', () => {
    expect(sanitizeViewState({ view: 'flameGraph' }).view).toBeUndefined();
  });
});

describe('keys', () => {
  it('keys targets by root and node id without ambiguity', () => {
    expect(targetKey('/a', 'b')).not.toBe(targetKey('/a",', 'b'));
    expect(targetKey('/a', undefined)).toBe(targetKey('/a', undefined));
    expect(targetKey('/a', undefined)).not.toBe(targetKey('/a', ''));
  });

  it('gives equal graphs equal layout keys and changed graphs other keys', () => {
    const graph: ElkNode = {
      id: 'root',
      layoutOptions: { 'elk.direction': 'DOWN' },
      children: [{ id: 'a', width: 10, height: 10 }],
    };
    expect(layoutCacheKey(graph)).toBe(layoutCacheKey(structuredClone(graph)));
    expect(layoutCacheKey(graph)).not.toBe(
      layoutCacheKey({ ...graph, layoutOptions: { 'elk.direction': 'RIGHT' } }),
    );
    expect(layoutCacheKey(graph)).toMatch(/^[0-9a-z]+:[0-9a-z]+$/);
  });
});

describe('browserSaveScheduler', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('falls back to a timeout without requestIdleCallback', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestIdleCallback', undefined);
    const callback = vi.fn();
    browserSaveScheduler.whenIdle(callback, 1000);
    vi.advanceTimersByTime(0);
    expect(callback).toHaveBeenCalledOnce();
    const cancelled = vi.fn();
    browserSaveScheduler.whenIdle(cancelled, 1000)();
    vi.advanceTimersByTime(10);
    expect(cancelled).not.toHaveBeenCalled();
  });

  it('uses requestIdleCallback with the timeout when it exists', () => {
    const request = vi.fn((_callback: () => void, _options: { timeout: number }) => 42);
    const cancel = vi.fn();
    vi.stubGlobal('requestIdleCallback', request);
    vi.stubGlobal('cancelIdleCallback', cancel);
    const stop = browserSaveScheduler.whenIdle(() => undefined, 1000);
    expect(request).toHaveBeenCalledWith(expect.any(Function), { timeout: 1000 });
    stop();
    expect(cancel).toHaveBeenCalledWith(42);
  });

  it('delays and cancels with timers', () => {
    vi.useFakeTimers();
    const callback = vi.fn();
    browserSaveScheduler.delay(callback, 500);
    vi.advanceTimersByTime(499);
    expect(callback).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(callback).toHaveBeenCalledOnce();
    const cancelled = vi.fn();
    browserSaveScheduler.delay(cancelled, 5)();
    vi.advanceTimersByTime(10);
    expect(cancelled).not.toHaveBeenCalled();
    expect(browserSaveScheduler.now()).toBeGreaterThanOrEqual(0);
  });
});
