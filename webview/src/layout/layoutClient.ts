// Owns the long-lived layout worker (ADR 018, D11) and runs one layout at a time in it.
//
// - The worker starts lazily, with the first layout, or early through prewarm() (the host sends
//   setBusy while the engine analyses). A worker started early runs a warm-up layout.
// - It stays alive between layouts.
// - A newer layout supersedes the waiting one at once and the running one when it finishes: the
//   running layout's result is discarded, because ELK cannot be interrupted.
// - The worker is terminated and restarted only when a superseded layout has run for 750 ms, or
//   when a layout reaches the 10 s timeout. The restarted worker warms up unless a layout waits.
// - A warm-up that reaches the timeout, or crashes, is reported once and not repeated; neither is
//   a start that fails. prewarm() then waits for the next layout to try again, so setBusy, which
//   the host sends with every indexing progress update, cannot start one worker after another.
import type { ElkNode } from 'elkjs/lib/elk-api';
import { describeError } from '../text';
import type { StartLayoutWorker, WorkerConnection, WorkerStartResult } from '../workerCheck';
import {
  isCspViolationNotice,
  isLayoutWorkerResponse,
  type CspViolationNotice,
  type LayoutWorkerRequest,
} from './layoutProtocol';

/**
 * A layout that runs longer fails and gets the worker restarted; a warm-up that runs longer is
 * reported and its worker stopped.
 */
export const LAYOUT_TIMEOUT_MS = 10_000;

/** How long a superseded layout may run before the worker is restarted to drop it. */
export const SUPERSEDED_GRACE_MS = 750;

export type LayoutOutcome =
  | { readonly status: 'done'; readonly graph: ElkNode; readonly layoutMs: number }
  /** A newer layout replaced this one, or the client was disposed. */
  | { readonly status: 'superseded' }
  | {
      readonly status: 'failed';
      /** timeout: no result within LAYOUT_TIMEOUT_MS; workerFailed: the worker could not start or
       * crashed; layoutError: ELK rejected the graph; tooLarge: the graph is too large for ELK
       * (it ran out of stack). */
      readonly reason: 'timeout' | 'workerFailed' | 'layoutError' | 'tooLarge';
      readonly message: string;
    };

export interface LayoutClientOptions {
  readonly startWorker: StartLayoutWorker;
  readonly now?: () => number;
  readonly timeoutMs?: number;
  readonly supersededGraceMs?: number;
  /** A worker started; roundTripMs runs from its creation to its first answer. */
  readonly onWorkerReady?: (roundTripMs: number) => void;
  /** A worker could not start or failed; the message is for the host's log. */
  readonly onWorkerError?: (message: string) => void;
  /** The Content Security Policy blocked something in the worker. */
  readonly onCspViolation?: (violation: CspViolationNotice) => void;
}

interface PendingLayout {
  readonly graph: ElkNode;
  readonly resolve: (outcome: LayoutOutcome) => void;
}

interface Job {
  readonly id: number;
  readonly kind: 'warmUp' | 'layout';
  readonly startedAt: number;
  readonly timeout: ReturnType<typeof setTimeout>;
  /** The waiting caller; undefined once the layout was superseded. */
  request: PendingLayout | undefined;
  graceTimer?: ReturnType<typeof setTimeout>;
}

type WorkerSlot =
  | { readonly state: 'none' }
  | { readonly state: 'starting'; readonly abort: AbortController }
  | { readonly state: 'running'; readonly worker: WorkerConnection };

const SUPERSEDED: LayoutOutcome = Object.freeze({ status: 'superseded' });

export class LayoutClient {
  private slot: WorkerSlot = { state: 'none' };
  /** Bumped for every worker, so that late events of a replaced worker are ignored. */
  private generation = 0;
  private active: Job | undefined;
  private waiting: PendingLayout | undefined;
  private warmUpWanted = false;
  /** Whether the current worker has finished a warm-up or a layout. */
  private warm = false;
  /**
   * Set when a start failed or a warm-up did not finish: prewarm() then does nothing until the
   * next layout, which tries again.
   */
  private prewarmBlocked = false;
  private nextId = 1;
  private disposed = false;
  private starts = 0;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly graceMs: number;

  constructor(private readonly options: LayoutClientOptions) {
    this.now = options.now ?? (() => performance.now());
    this.timeoutMs = options.timeoutMs ?? LAYOUT_TIMEOUT_MS;
    this.graceMs = options.supersededGraceMs ?? SUPERSEDED_GRACE_MS;
  }

  /** How many workers this client has started (or tried to start). */
  get workerStarts(): number {
    return this.starts;
  }

  /** Lays out the graph in the worker, starting it if needed. Never rejects. */
  layout(graph: ElkNode): Promise<LayoutOutcome> {
    const { promise, resolve } = Promise.withResolvers<LayoutOutcome>();
    if (this.disposed) {
      resolve(SUPERSEDED);
      return promise;
    }
    this.prewarmBlocked = false;
    this.waiting?.resolve(SUPERSEDED);
    this.waiting = { graph, resolve };
    const running = this.active;
    if (running?.kind === 'layout' && running.request !== undefined) {
      running.request.resolve(SUPERSEDED);
      running.request = undefined;
      const remaining = Math.max(0, running.startedAt + this.graceMs - this.now());
      running.graceTimer = setTimeout(() => {
        if (this.active === running) {
          this.restart();
        }
      }, remaining);
    }
    this.pump();
    return promise;
  }

  /**
   * Starts the worker ahead of the first layout and warms it up (setBusy). Does nothing after a
   * failed start or warm-up until the next layout.
   */
  prewarm(): void {
    if (this.disposed || this.warm || this.prewarmBlocked) {
      return;
    }
    this.warmUpWanted = true;
    this.pump();
  }

  /** Terminates the worker; waiting callers get 'superseded'. */
  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.waiting?.resolve(SUPERSEDED);
    this.waiting = undefined;
    this.active?.request?.resolve(SUPERSEDED);
    this.stopWorker();
  }

  private pump(): void {
    if (this.disposed || this.active !== undefined) {
      return;
    }
    switch (this.slot.state) {
      case 'none':
        if (this.waiting !== undefined || this.warmUpWanted) {
          this.startWorker();
        }
        return;
      case 'starting':
        return;
      case 'running':
        break;
    }
    const worker = this.slot.worker;
    const waiting = this.waiting;
    if (waiting !== undefined) {
      this.waiting = undefined;
      this.send(worker, 'layout', waiting);
    } else if (this.warmUpWanted && !this.warm) {
      this.send(worker, 'warmUp', undefined);
    }
  }

  private send(worker: WorkerConnection, kind: Job['kind'], request: PendingLayout | undefined) {
    const id = this.nextId++;
    const job: Job = {
      id,
      kind,
      startedAt: this.now(),
      timeout: setTimeout(() => {
        if (this.active === job) {
          this.timedOut(job);
        }
      }, this.timeoutMs),
      request,
    };
    this.active = job;
    const message: LayoutWorkerRequest =
      request === undefined ? { type: 'warmUp', id } : { type: 'layout', id, graph: request.graph };
    worker.post(message);
  }

  private startWorker(): void {
    const generation = ++this.generation;
    const abort = new AbortController();
    this.slot = { state: 'starting', abort };
    this.warm = false;
    this.starts += 1;
    const current = (): boolean => generation === this.generation && !this.disposed;
    void this.options
      .startWorker(
        {
          onMessage: (data) => {
            if (current()) {
              this.received(data);
            }
          },
          onError: (message) => {
            if (current()) {
              this.crashed(message);
            }
          },
        },
        abort.signal,
      )
      // The starter never rejects; should one do so anyway, it counts as a failed start.
      .catch((error: unknown): WorkerStartResult => ({ ok: false, message: describeError(error) }))
      .then((result) => {
        if (!current()) {
          if (result.ok) {
            result.worker.terminate();
          }
          return;
        }
        if (!result.ok) {
          this.slot = { state: 'none' };
          this.warmUpWanted = false;
          // Not retried on its own, nor by prewarm(); the next layout tries again.
          this.prewarmBlocked = true;
          this.options.onWorkerError?.(result.message);
          const waiting = this.waiting;
          this.waiting = undefined;
          waiting?.resolve({ status: 'failed', reason: 'workerFailed', message: result.message });
          return;
        }
        this.slot = { state: 'running', worker: result.worker };
        this.options.onWorkerReady?.(result.roundTripMs);
        this.pump();
      });
  }

  private received(data: unknown): void {
    if (isCspViolationNotice(data)) {
      this.options.onCspViolation?.(data);
      return;
    }
    const job = this.active;
    if (job === undefined || !isLayoutWorkerResponse(data)) {
      return;
    }
    if (data.id !== job.id) {
      // An answer to a request that timed out or was dropped with a restart.
      return;
    }
    this.finish(job);
    this.warm = true;
    if (job.kind === 'warmUp') {
      this.warmUpWanted = false;
    } else if (job.request !== undefined) {
      job.request.resolve(
        data.type === 'layoutResult'
          ? { status: 'done', graph: data.graph, layoutMs: data.layoutMs }
          : {
              status: 'failed',
              reason:
                data.type === 'failed' && data.reason === 'tooLarge' ? 'tooLarge' : 'layoutError',
              message: data.type === 'failed' ? data.message : `Unexpected answer '${data.type}'.`,
            },
      );
    }
    this.pump();
  }

  private timedOut(job: Job): void {
    if (job.kind === 'warmUp') {
      // Restarting would only run into the next warm-up; the next layout gets a new worker.
      this.options.onWorkerError?.(
        `The layout worker did not finish its warm-up within ${this.timeoutMs} ms.`,
      );
      this.prewarmBlocked = true;
      this.stopWorker();
      this.warmUpWanted = false;
      // A layout that waits for the warm-up gets a new worker at once.
      this.pump();
      return;
    }
    job.request?.resolve({
      status: 'failed',
      reason: 'timeout',
      message: `The layout did not finish within ${this.timeoutMs} ms.`,
    });
    job.request = undefined;
    this.restart();
  }

  /** Replaces the worker; the waiting layout, if any, goes to the new one. */
  private restart(): void {
    this.stopWorker();
    this.warmUpWanted = this.waiting === undefined;
    this.pump();
  }

  private crashed(message: string): void {
    this.options.onWorkerError?.(message);
    const job = this.active;
    job?.request?.resolve({ status: 'failed', reason: 'workerFailed', message });
    if (job?.kind === 'warmUp') {
      this.prewarmBlocked = true;
    }
    this.stopWorker();
    // A waiting layout gets one new worker; a crashed warm-up is not repeated.
    this.warmUpWanted = false;
    this.pump();
  }

  private finish(job: Job): void {
    clearTimeout(job.timeout);
    if (job.graceTimer !== undefined) {
      clearTimeout(job.graceTimer);
    }
    if (this.active === job) {
      this.active = undefined;
    }
  }

  private stopWorker(): void {
    if (this.active !== undefined) {
      this.finish(this.active);
    }
    this.generation += 1;
    switch (this.slot.state) {
      case 'starting':
        this.slot.abort.abort();
        break;
      case 'running':
        this.slot.worker.terminate();
        break;
      case 'none':
        break;
    }
    this.slot = { state: 'none' };
    this.warm = false;
  }
}
