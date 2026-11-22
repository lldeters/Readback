// Starts the layout worker the only way webviews allow (ADR 008, ADR 018): fetch the unmodified
// elk.bundled.js and Hearback's layout.worker.js, join them into one blob, start a classic worker
// from its blob: URL and wait for the first answer. The worker then stays alive; the layout
// client (layout/layoutClient.ts) owns it.
import { isCspViolationNotice, type LayoutWorkerRequest } from './layout/layoutProtocol';
import { describeError } from './text';

/** How long the start (both downloads, ELK's construction, the first answer) may take. */
export const WORKER_START_TIMEOUT_MS = 10_000;

/** Joins the two scripts; the semicolon ends elk.bundled.js's last statement in any case. */
export const SCRIPT_SEPARATOR = '\n;\n';

/** The two scripts of the worker, as webview resource URLs. */
export interface WorkerScripts {
  /** dist/webview/elkjs/elk.bundled.js, which defines the global ELK. */
  readonly elkUri: string;
  /** dist/webview/layout.worker.js, which serves Hearback's messages. */
  readonly workerUri: string;
}

export type WorkerStartResult =
  | { readonly ok: true; readonly worker: WorkerConnection; readonly roundTripMs: number }
  | { readonly ok: false; readonly message: string };

/** Receives what a started worker sends later, and its failures. */
export interface WorkerHandlers {
  readonly onMessage: (data: unknown) => void;
  /** The worker failed to start or threw; the message is for the log. */
  readonly onError: (message: string) => void;
}

/** Starts a worker; aborting the signal cancels the start. Never rejects. */
export type StartLayoutWorker = (
  handlers: WorkerHandlers,
  signal: AbortSignal,
) => Promise<WorkerStartResult>;

/** The response fields the start reads; a fetch Response has them. */
export interface ScriptResponse {
  readonly ok: boolean;
  readonly status: number;
  blob(): Promise<Blob>;
}

export interface WorkerConnection {
  readonly post: (message: LayoutWorkerRequest) => void;
  readonly terminate: () => void;
}

/** Browser APIs the start uses, injectable for tests (jsdom has no Worker). */
export interface WorkerCheckEnvironment {
  readonly fetch: (url: string, init: { signal: AbortSignal }) => Promise<ScriptResponse>;
  readonly createWorker: (scriptUrl: string, handlers: WorkerHandlers) => WorkerConnection;
  readonly createObjectURL: (blob: Blob) => string;
  readonly revokeObjectURL: (url: string) => void;
  readonly now: () => number;
  readonly timeoutMs?: number;
}

/** The real browser implementation. */
export const browserWorkerEnvironment: WorkerCheckEnvironment = {
  fetch: (url, init) => fetch(url, init),
  createWorker: (scriptUrl, handlers) => {
    // A classic worker: elk.bundled.js and the worker bundle are plain scripts.
    const worker = new Worker(scriptUrl);
    worker.addEventListener('message', (event: MessageEvent<unknown>) => {
      handlers.onMessage(event.data);
    });
    worker.addEventListener('messageerror', () => {
      handlers.onError('The layout worker sent a message that could not be read.');
    });
    worker.addEventListener('error', (event: Event) => {
      // Handled here; without this the error would also surface as an uncaught page error.
      event.preventDefault();
      handlers.onError(describeWorkerError(event));
    });
    return {
      post: (message) => {
        worker.postMessage(message);
      },
      terminate: () => {
        worker.terminate();
      },
    };
  },
  createObjectURL: (blob) => URL.createObjectURL(blob),
  revokeObjectURL: (url) => {
    URL.revokeObjectURL(url);
  },
  now: () => performance.now(),
};

/** The starter the page uses: the real browser APIs and the scripts from the boot data. */
export function browserWorkerStarter(scripts: WorkerScripts): StartLayoutWorker {
  return (handlers, signal) =>
    startLayoutWorker(scripts, handlers, browserWorkerEnvironment, signal);
}

const CANCELLED: WorkerStartResult = { ok: false, message: 'The worker start was cancelled.' };

let nextPingId = 1;

/**
 * Fetches both scripts, starts the worker from one blob: URL, sends a ping and waits for the
 * matching pong; roundTripMs runs from the worker's creation to the pong. On success the worker
 * keeps running and the handlers receive its messages; on failure it is terminated. The blob URL
 * is revoked either way.
 */
export function startLayoutWorker(
  scripts: WorkerScripts,
  handlers: WorkerHandlers,
  env: WorkerCheckEnvironment,
  signal?: AbortSignal,
): Promise<WorkerStartResult> {
  const timeoutMs = env.timeoutMs ?? WORKER_START_TIMEOUT_MS;
  const { promise, resolve } = Promise.withResolvers<WorkerStartResult>();
  const download = new AbortController();
  let worker: WorkerConnection | undefined;
  let scriptUrl: string | undefined;
  let settled = false;
  let started = false;
  // Read through functions: callbacks change the flags, which TypeScript's narrowing cannot see.
  const isSettled = (): boolean => settled;
  const isStarted = (): boolean => started;

  const settle = (result: WorkerStartResult): void => {
    if (settled) {
      return;
    }
    settled = true;
    started = result.ok;
    clearTimeout(timer);
    signal?.removeEventListener('abort', cancel);
    download.abort();
    if (!result.ok) {
      worker?.terminate();
    }
    if (scriptUrl !== undefined) {
      env.revokeObjectURL(scriptUrl);
    }
    resolve(result);
  };
  const cancel = (): void => {
    settle(CANCELLED);
  };
  const timer = setTimeout(() => {
    settle(failure(`The layout worker did not start within ${timeoutMs} ms.`));
  }, timeoutMs);

  const fetchScript = async (url: string, name: string): Promise<Blob | string> => {
    try {
      const response = await env.fetch(url, { signal: download.signal });
      if (!response.ok) {
        return `Fetching ${name} failed with HTTP status ${response.status}.`;
      }
      return await response.blob();
    } catch (error) {
      return `Fetching ${name} failed: ${describeError(error)}`;
    }
  };

  const start = async (): Promise<void> => {
    const [elk, layout] = await Promise.all([
      fetchScript(scripts.elkUri, 'elkjs'),
      fetchScript(scripts.workerUri, 'the layout worker'),
    ]);
    if (typeof elk === 'string' || typeof layout === 'string') {
      settle(failure(typeof elk === 'string' ? elk : (layout as string)));
      return;
    }
    // The start may have timed out or been cancelled while the scripts were downloading.
    if (isSettled()) {
      return;
    }
    try {
      scriptUrl = env.createObjectURL(
        new Blob([elk, SCRIPT_SEPARATOR, layout], { type: 'text/javascript' }),
      );
      const id = nextPingId++;
      // Measured from creation: the ping waits in the worker's queue until both scripts have run.
      const createdAt = env.now();
      worker = env.createWorker(scriptUrl, {
        onMessage: (data) => {
          // A CSP violation can arrive before the first answer, while elk.bundled.js loads.
          if (isStarted() || isCspViolationNotice(data)) {
            handlers.onMessage(data);
          } else if (answers(data, id, 'pong') && worker !== undefined) {
            settle({ ok: true, worker, roundTripMs: Math.max(0, env.now() - createdAt) });
          } else if (answers(data, id, 'failed')) {
            settle(failure(`The layout worker cannot lay out: ${failedMessage(data)}`));
          }
        },
        onError: (message) => {
          if (isStarted()) {
            handlers.onError(message);
          } else {
            settle(failure(message));
          }
        },
      });
      // A handler that fired during creation settled the start before the worker was assigned.
      if (isSettled()) {
        worker.terminate();
        return;
      }
      worker.post({ type: 'ping', id });
    } catch (error) {
      settle(failure(`Starting the layout worker failed: ${describeError(error)}`));
    }
  };

  if (signal?.aborted) {
    cancel();
  } else {
    signal?.addEventListener('abort', cancel, { once: true });
    void start();
  }
  return promise;
}

function failure(message: string): WorkerStartResult {
  return { ok: false, message };
}

function answers(data: unknown, id: number, type: 'pong' | 'failed'): boolean {
  if (typeof data !== 'object' || data === null) {
    return false;
  }
  const response = data as { readonly type?: unknown; readonly id?: unknown };
  return response.type === type && response.id === id;
}

function failedMessage(data: unknown): string {
  const message = (data as { readonly message?: unknown }).message;
  return typeof message === 'string' ? message : 'unknown reason';
}

function describeWorkerError(event: Event): string {
  // Script errors arrive as ErrorEvent; a script that cannot be loaded at all fires a plain Event.
  if (event instanceof ErrorEvent && event.message !== '') {
    return `The layout worker failed: ${event.message}`;
  }
  return 'The layout worker script could not be started.';
}
