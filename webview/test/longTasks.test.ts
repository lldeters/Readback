import { describe, expect, it } from 'vitest';
import { MAX_LONG_TASKS } from '../../src/shared/webviewProtocol';
import { MAX_KEPT_LONG_TASKS, recordLongTasks, type ObserverClass } from '../src/layout/longTasks';

function entry(startTime: number, duration: number): PerformanceEntry {
  return { startTime, duration, entryType: 'longtask', name: 'self', toJSON: () => ({}) };
}

/** A PerformanceObserver that the test feeds with entries. */
function fakeObserverClass(supported: readonly string[] = ['longtask']) {
  const instances: {
    callback: (list: { getEntries(): readonly PerformanceEntry[] }) => void;
    observed: { type: string; buffered?: boolean }[];
    queued: PerformanceEntry[];
    disconnected: boolean;
  }[] = [];
  class FakeObserver {
    private readonly state: (typeof instances)[number];
    constructor(callback: (list: { getEntries(): readonly PerformanceEntry[] }) => void) {
      this.state = { callback, observed: [], queued: [], disconnected: false };
      instances.push(this.state);
    }
    observe(options: { type: string; buffered?: boolean }): void {
      this.state.observed.push(options);
    }
    takeRecords(): PerformanceEntry[] {
      return this.state.queued.splice(0);
    }
    disconnect(): void {
      this.state.disconnected = true;
    }
    static readonly supportedEntryTypes = supported;
  }
  return { observerClass: FakeObserver as unknown as ObserverClass, instances };
}

describe('recordLongTasks', () => {
  it('observes long tasks, buffered, and reports those since a time', () => {
    const { observerClass, instances } = fakeObserverClass();
    const recorder = recordLongTasks(observerClass);
    const [observer] = instances;
    expect(observer?.observed).toEqual([{ type: 'longtask', buffered: true }]);
    observer?.callback({ getEntries: () => [entry(10, 52.4), entry(120, 230.6)] });
    // Not delivered to the callback yet: takeRecords() picks it up.
    observer?.queued.push(entry(300, 75));
    expect(recorder.since(100)).toEqual([231, 75]);
    expect(recorder.since(0)).toEqual([52, 231, 75]);
    expect(recorder.since(1000)).toEqual([]);
    recorder.dispose();
    expect(observer?.disconnected).toBe(true);
  });

  it('counts a task that was already running at the time', () => {
    const { observerClass, instances } = fakeObserverClass();
    const recorder = recordLongTasks(observerClass);
    // The task that delivers a document starts before its handler reads the clock (at 176.8).
    instances[0]?.callback({ getEntries: () => [entry(120, 50), entry(175.3, 301)] });
    expect(recorder.since(176.8)).toEqual([301]);
    // A task that ended exactly at the time, or earlier, does not count.
    expect(recorder.since(170)).toEqual([301]);
    expect(recorder.since(476.3)).toEqual([]);
  });

  it('keeps a bounded number of tasks and reports at most the protocol limit', () => {
    const { observerClass, instances } = fakeObserverClass();
    const recorder = recordLongTasks(observerClass);
    const total = MAX_KEPT_LONG_TASKS + 50;
    instances[0]?.callback({
      getEntries: () =>
        Array.from({ length: total }, (_, index) => entry(index * 1000, 60 + index)),
    });
    const all = recorder.since(0) ?? [];
    expect(all).toHaveLength(MAX_LONG_TASKS);
    // The 50 oldest tasks were dropped.
    expect(all[0]).toBe(60 + 50);
    expect(recorder.since((total - 3) * 1000)).toEqual([
      60 + total - 3,
      60 + total - 2,
      60 + total - 1,
    ]);
  });

  it('reports nothing where long tasks cannot be observed', () => {
    expect(recordLongTasks(undefined).since(0)).toBeUndefined();
    const { observerClass, instances } = fakeObserverClass(['mark', 'measure']);
    const recorder = recordLongTasks(observerClass);
    expect(instances).toHaveLength(0);
    expect(recorder.since(0)).toBeUndefined();
    recorder.dispose();
  });

  it('uses the page PerformanceObserver by default', () => {
    // jsdom has no long tasks; the recorder still works and reports nothing.
    const recorder = recordLongTasks();
    expect(recorder.since(0)).toBeUndefined();
    recorder.dispose();
  });
});
