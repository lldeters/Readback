// Records main-thread long tasks through the Long Tasks API, so that layoutDone can show whether
// showing a graph blocked the page (spec 8: a 300-node layout must not block the UI).
import { MAX_LONG_TASKS } from '../../../src/shared/webviewProtocol';

/** How many recent long tasks are kept. */
export const MAX_KEPT_LONG_TASKS = 200;

export interface LongTaskRecorder {
  /**
   * Durations in milliseconds (rounded) of the long tasks that ended after `since`, at most
   * MAX_LONG_TASKS; undefined where the browser cannot observe long tasks. A task that was
   * already running at `since` counts: the task that receives a document reads the time while it
   * runs, so the task itself started earlier.
   */
  readonly since: (since: number) => number[] | undefined;
  readonly dispose: () => void;
}

/** The part of the PerformanceObserver class the recorder uses. */
export interface ObserverClass {
  new (callback: (list: { getEntries(): readonly PerformanceEntry[] }) => void): {
    observe(options: { type: string; buffered?: boolean }): void;
    takeRecords(): PerformanceEntry[];
    disconnect(): void;
  };
  readonly supportedEntryTypes?: readonly string[];
}

const UNSUPPORTED: LongTaskRecorder = Object.freeze({
  since: () => undefined,
  dispose: () => undefined,
});

/** Starts recording; without support for long tasks it records nothing. */
export function recordLongTasks(
  observerClass: ObserverClass | undefined = globalThis.PerformanceObserver,
): LongTaskRecorder {
  if (
    typeof observerClass !== 'function' ||
    observerClass.supportedEntryTypes?.includes('longtask') !== true
  ) {
    return UNSUPPORTED;
  }
  const tasks: { readonly start: number; readonly duration: number }[] = [];
  const keep = (entries: readonly PerformanceEntry[]): void => {
    for (const entry of entries) {
      tasks.push({ start: entry.startTime, duration: entry.duration });
    }
    tasks.splice(0, Math.max(0, tasks.length - MAX_KEPT_LONG_TASKS));
  };
  const observer = new observerClass((list) => {
    keep(list.getEntries());
  });
  observer.observe({ type: 'longtask', buffered: true });
  return {
    since: (since) => {
      // Entries of tasks that just ended may not have been delivered yet.
      keep(observer.takeRecords());
      return tasks
        .filter((task) => task.start + task.duration > since)
        .map((task) => Math.round(task.duration))
        .slice(0, MAX_LONG_TASKS);
    },
    dispose: () => {
      observer.disconnect();
    },
  };
}
