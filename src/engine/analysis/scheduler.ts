// The request scheduler in front of the serial engine (ADR 012). vscode-free.
//
// - At most one job is in flight. The engine answers one request at a time, and a deadline starts
//   when EngineConnection.request is called, so jobs only start that call when they are dispatched.
// - Foreground work goes first, then a tree file the user expanded, then background work.
// - Jobs coalesce per key: a newer job drops a queued one before it is sent and cancels an
//   in-flight one, whose late result is ignored.
// - User-facing work arriving while background work is in flight cancels it. When the background
//   job ends with that cancellation, it runs again later unless it was dropped in the meantime; a
//   preempted job that timed out (the engine was killed) or crashed the engine settles with that
//   error instead, so background work never restarts or kills the engine on its own.
import { CancellationTokenSource, type CancellationToken } from 'vscode-jsonrpc/node';
import { EngineRequestFailure } from '../engineConnection';

/**
 * foreground: a visible panel, an explicit command, a CodeLens or tree click. expanded: a tree file
 * the user expanded. background: hidden or stale panels, Git-triggered refreshes, index batches.
 */
export type Priority = 'foreground' | 'expanded' | 'background';

const RANK: Readonly<Record<Priority, number>> = { foreground: 0, expanded: 1, background: 2 };

/**
 * Why a job ended without a result. superseded: a newer job with the same key replaced it.
 * cancelled: its owner cancelled it. disposed: the scheduler shut down.
 */
export type DropReason = 'superseded' | 'cancelled' | 'disposed';

export type JobOutcome<T> =
  | { readonly status: 'done'; readonly value: T }
  | { readonly status: 'dropped'; readonly reason: DropReason }
  | { readonly status: 'error'; readonly error: unknown };

export interface Job<T> {
  /** Jobs with equal keys coalesce: the newer one replaces the older one. */
  readonly key: string;
  readonly priority: Priority;
  /**
   * Starts the work. Called at dispatch, possibly more than once when background work is
   * preempted; the token is cancelled when the job is superseded, cancelled or preempted.
   */
  readonly run: (token: CancellationToken) => Promise<T>;
}

export interface JobHandle<T> {
  /** Settles once; never rejects. */
  readonly outcome: Promise<JobOutcome<T>>;
  /** Drops the job: removed from the queue, or cancelled and its late result ignored. */
  cancel(): void;
}

export interface SchedulerSnapshot {
  /** The dispatched job whose owner still waits for it. */
  readonly inFlight: { readonly key: string; readonly priority: Priority } | undefined;
  /** Whether a run is still going, also one whose job was already dropped. */
  readonly busy: boolean;
  /** In dispatch order. */
  readonly queued: readonly { readonly key: string; readonly priority: Priority }[];
}

interface Entry {
  readonly key: string;
  readonly priority: Priority;
  /** Arrival order; a job that replaces a queued one keeps its place. */
  readonly sequence: number;
  readonly run: (token: CancellationToken) => Promise<unknown>;
  readonly settle: (outcome: JobOutcome<unknown>) => void;
  settled: boolean;
}

interface Active {
  readonly entry: Entry;
  readonly source: CancellationTokenSource;
  /** Cancelled to let user-facing work go first; requeued if the run ends with the cancellation. */
  preempted: boolean;
}

/** Whether an error is the cancellation itself: EngineRequestFailure of kind 'cancelled'. */
export function isCancellation(error: unknown): boolean {
  return error instanceof EngineRequestFailure && error.kind === 'cancelled';
}

export interface SchedulerOptions {
  /** Recognizes the error a run ends with when its token was cancelled; isCancellation by default. */
  readonly isCancellation?: (error: unknown) => boolean;
}

export class Scheduler {
  private readonly queue: Entry[] = [];
  private active: Active | undefined;
  private sequence = 0;
  private disposed = false;
  private readonly isCancellation: (error: unknown) => boolean;

  constructor(options: SchedulerOptions = {}) {
    this.isCancellation = options.isCancellation ?? isCancellation;
  }

  schedule<T>(job: Job<T>): JobHandle<T> {
    let resolve: (outcome: JobOutcome<T>) => void = () => undefined;
    const outcome = new Promise<JobOutcome<T>>((settle) => {
      resolve = settle;
    });
    const queuedIndex = this.queue.findIndex((queued) => queued.key === job.key);
    const replaced = queuedIndex >= 0 ? this.queue.splice(queuedIndex, 1)[0] : undefined;
    const entry: Entry = {
      key: job.key,
      priority: job.priority,
      sequence: replaced?.sequence ?? ++this.sequence,
      run: job.run,
      settle: (result) => {
        if (!entry.settled) {
          entry.settled = true;
          resolve(result as JobOutcome<T>);
        }
      },
      settled: false,
    };
    const handle: JobHandle<T> = {
      outcome,
      cancel: () => {
        this.drop(entry, 'cancelled');
      },
    };
    if (this.disposed) {
      entry.settle({ status: 'dropped', reason: 'disposed' });
      return handle;
    }
    replaced?.settle({ status: 'dropped', reason: 'superseded' });
    const active = this.active;
    if (active?.entry.key === job.key) {
      this.abandon(active, 'superseded');
    }
    this.enqueue(entry);
    if (
      active &&
      !active.entry.settled &&
      active.entry.priority === 'background' &&
      job.priority !== 'background'
    ) {
      active.preempted = true;
      active.source.cancel();
    }
    this.pump();
    return handle;
  }

  /**
   * Drops the queued or in-flight job of a key as superseded, before its successor is scheduled:
   * e.g. while the successor still gathers its params.
   */
  supersede(key: string): void {
    for (const entry of this.queue.filter((queued) => queued.key === key)) {
      this.drop(entry, 'superseded');
    }
    if (this.active?.entry.key === key) {
      this.drop(this.active.entry, 'superseded');
    }
  }

  /** Drops every queued or in-flight job whose key matches, e.g. all jobs of a closed panel. */
  cancelWhere(matches: (key: string) => boolean): void {
    for (const entry of this.queue.filter((queued) => matches(queued.key))) {
      this.drop(entry, 'cancelled');
    }
    if (this.active && matches(this.active.entry.key)) {
      this.drop(this.active.entry, 'cancelled');
    }
  }

  snapshot(): SchedulerSnapshot {
    const active = this.active;
    return {
      inFlight:
        active && !active.entry.settled
          ? { key: active.entry.key, priority: active.entry.priority }
          : undefined,
      busy: active !== undefined,
      queued: this.queue.map(({ key, priority }) => ({ key, priority })),
    };
  }

  /** Drops everything; later jobs are dropped at once. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    for (const entry of this.queue.splice(0)) {
      entry.settle({ status: 'dropped', reason: 'disposed' });
    }
    if (this.active) {
      this.abandon(this.active, 'disposed');
    }
  }

  private enqueue(entry: Entry): void {
    const rank = RANK[entry.priority];
    const index = this.queue.findIndex(
      (queued) =>
        RANK[queued.priority] > rank ||
        (RANK[queued.priority] === rank && queued.sequence > entry.sequence),
    );
    this.queue.splice(index < 0 ? this.queue.length : index, 0, entry);
  }

  private drop(entry: Entry, reason: DropReason): void {
    if (entry.settled) {
      return;
    }
    const index = this.queue.indexOf(entry);
    if (index >= 0) {
      this.queue.splice(index, 1);
      entry.settle({ status: 'dropped', reason });
      return;
    }
    if (this.active?.entry === entry) {
      this.abandon(this.active, reason);
    }
  }

  /**
   * Gives up on the in-flight job: its owner hears about it now, its late result is ignored. The
   * slot stays taken until the run settles, so the engine never queues requests behind it.
   */
  private abandon(active: Active, reason: DropReason): void {
    active.entry.settle({ status: 'dropped', reason });
    active.source.cancel();
  }

  private pump(): void {
    if (this.active || this.disposed) {
      return;
    }
    const entry = this.queue.shift();
    if (!entry) {
      return;
    }
    const active: Active = { entry, source: new CancellationTokenSource(), preempted: false };
    this.active = active;
    let running: Promise<unknown>;
    try {
      running = entry.run(active.source.token);
    } catch (error) {
      this.finish(active, { status: 'error', error });
      return;
    }
    running.then(
      (value: unknown) => {
        this.finish(active, { status: 'done', value });
      },
      (error: unknown) => {
        this.finish(active, { status: 'error', error });
      },
    );
  }

  private finish(active: Active, outcome: JobOutcome<unknown>): void {
    this.active = undefined;
    active.source.dispose();
    if (!active.entry.settled) {
      if (
        active.preempted &&
        outcome.status === 'error' &&
        this.isCancellation(outcome.error) &&
        !this.disposed
      ) {
        // Still wanted: it runs again once the user-facing work is done. Any other error, such as
        // a timeout that got the engine killed or a crash, is its outcome: running it again would
        // repeat the kill or the crash.
        this.enqueue(active.entry);
      } else {
        active.entry.settle(outcome);
      }
    }
    this.pump();
  }
}
