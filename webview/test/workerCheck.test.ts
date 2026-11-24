import { afterEach, describe, expect, it, vi } from 'vitest';
import { isWebviewToHostMessage } from '../../src/shared/webviewProtocol';
import type { LayoutWorkerRequest } from '../src/layout/layoutProtocol';
import {
  SCRIPT_SEPARATOR,
  WORKER_START_TIMEOUT_MS,
  browserWorkerEnvironment,
  browserWorkerStarter,
  startLayoutWorker,
  type ScriptResponse,
  type WorkerCheckEnvironment,
  type WorkerConnection,
  type WorkerHandlers,
} from '../src/workerCheck';
import { ELK_URI, WORKER_URI } from './fakes';

const SCRIPTS = { elkUri: ELK_URI, workerUri: WORKER_URI };
const ELK_TEXT = 'self.ELK = function ELK() {};';
const WORKER_TEXT = 'self.addEventListener("message", () => {});';

type Behaviour =
  | 'answer'
  | 'answer-after-noise'
  | 'answer-after-violation'
  | 'refuse'
  | 'fail'
  | 'fail-during-creation'
  | 'silent';

const VIOLATION = { type: 'cspViolation', directive: 'script-src', blockedUri: 'eval' } as const;

/** Stands in for a started worker; answering ones answer the ping with a pong. */
class FakeWorker implements WorkerConnection {
  readonly posted: LayoutWorkerRequest[] = [];
  terminated = false;

  constructor(
    readonly scriptUrl: string,
    readonly handlers: WorkerHandlers,
    private readonly behaviour: Behaviour,
  ) {
    if (behaviour === 'fail-during-creation') {
      handlers.onError('The layout worker script could not be started.');
    }
  }

  readonly post = (message: LayoutWorkerRequest): void => {
    this.posted.push(message);
    setTimeout(() => {
      switch (this.behaviour) {
        case 'answer-after-noise':
          this.handlers.onMessage({ type: 'progress' });
          this.handlers.onMessage({ type: 'pong', id: -1 });
          this.handlers.onMessage({ type: 'pong', id: message.id });
          break;
        case 'answer':
          this.handlers.onMessage({ type: 'pong', id: message.id });
          break;
        case 'answer-after-violation':
          this.handlers.onMessage(VIOLATION);
          this.handlers.onMessage({ type: 'pong', id: message.id });
          break;
        case 'refuse':
          this.handlers.onMessage({
            type: 'failed',
            id: message.id,
            message: 'elkjs is not loaded',
          });
          break;
        case 'fail':
          this.handlers.onError('The layout worker failed: ReferenceError: ELK is not defined');
          break;
        default:
          break;
      }
    }, 1);
  };

  readonly terminate = (): void => {
    this.terminated = true;
  };
}

interface FakeEnvironmentOptions {
  readonly behaviour?: Behaviour;
  readonly responses?: Partial<Record<string, Partial<ScriptResponse>>>;
  readonly fetchError?: Error;
  readonly hangingFetch?: boolean;
  readonly createWorkerError?: Error;
  readonly times?: readonly number[];
}

function fakeEnvironment(options: FakeEnvironmentOptions = {}) {
  const workers: FakeWorker[] = [];
  const blobs: Blob[] = [];
  const objectUrls: string[] = [];
  const revoked: string[] = [];
  const fetches: { url: string; signal: AbortSignal }[] = [];
  const times = [...(options.times ?? [10, 15])];
  const env: WorkerCheckEnvironment = {
    fetch: (url, init) => {
      fetches.push({ url, signal: init.signal });
      if (options.hangingFetch) {
        return new Promise<ScriptResponse>(() => undefined);
      }
      if (options.fetchError !== undefined) {
        return Promise.reject(options.fetchError);
      }
      const text = url === ELK_URI ? ELK_TEXT : WORKER_TEXT;
      return Promise.resolve({
        ok: true,
        status: 200,
        blob: () => Promise.resolve(new Blob([text])),
        ...options.responses?.[url],
      });
    },
    createWorker: (scriptUrl, handlers) => {
      if (options.createWorkerError !== undefined) {
        throw options.createWorkerError;
      }
      const worker = new FakeWorker(scriptUrl, handlers, options.behaviour ?? 'answer');
      workers.push(worker);
      return worker;
    },
    createObjectURL: (blob) => {
      blobs.push(blob);
      const url = `blob:vscode-webview://test/${objectUrls.length + 1}`;
      objectUrls.push(url);
      return url;
    },
    revokeObjectURL: (url) => {
      revoked.push(url);
    },
    now: () => times.shift() ?? 0,
  };
  return { env, workers, blobs, objectUrls, revoked, fetches };
}

function handlers() {
  return { onMessage: vi.fn(), onError: vi.fn() };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('startLayoutWorker', () => {
  it('starts one classic worker from elk.bundled.js and the worker script joined into one blob', async () => {
    const fake = fakeEnvironment();
    const result = await startLayoutWorker(SCRIPTS, handlers(), fake.env);
    expect(result.ok).toBe(true);
    expect(fake.fetches.map((entry) => entry.url).sort()).toEqual([ELK_URI, WORKER_URI].sort());
    expect(fake.blobs).toHaveLength(1);
    expect(await fake.blobs[0]?.text()).toBe(`${ELK_TEXT}${SCRIPT_SEPARATOR}${WORKER_TEXT}`);
    expect(fake.blobs[0]?.type).toBe('text/javascript');
    expect(fake.workers.map((worker) => worker.scriptUrl)).toEqual(fake.objectUrls);
  });

  it('keeps the started worker running and measures its start from creation to the pong', async () => {
    const fake = fakeEnvironment({ times: [100, 437.5] });
    const result = await startLayoutWorker(SCRIPTS, handlers(), fake.env);
    expect(result).toEqual({ ok: true, worker: fake.workers[0], roundTripMs: 337.5 });
    expect(fake.workers[0]?.terminated).toBe(false);
    expect(fake.workers[0]?.posted).toEqual([{ type: 'ping', id: expect.any(Number) as number }]);
    // The script has run; the blob URL is no longer needed.
    expect(fake.revoked).toEqual(fake.objectUrls);
  });

  it('hands later messages and errors of the worker to the handlers', async () => {
    const fake = fakeEnvironment();
    const received = handlers();
    await startLayoutWorker(SCRIPTS, received, fake.env);
    const worker = fake.workers[0];
    worker?.handlers.onMessage({ type: 'layoutResult', id: 7 });
    worker?.handlers.onError('boom');
    expect(received.onMessage).toHaveBeenCalledExactlyOnceWith({ type: 'layoutResult', id: 7 });
    expect(received.onError).toHaveBeenCalledExactlyOnceWith('boom');
  });

  it('ignores other messages and pongs for other pings during the start', async () => {
    const fake = fakeEnvironment({ behaviour: 'answer-after-noise' });
    const received = handlers();
    await expect(startLayoutWorker(SCRIPTS, received, fake.env)).resolves.toMatchObject({
      ok: true,
    });
    expect(received.onMessage).not.toHaveBeenCalled();
  });

  it('passes on a CSP violation that the worker reports before its first answer', async () => {
    const fake = fakeEnvironment({ behaviour: 'answer-after-violation' });
    const received = handlers();
    await expect(startLayoutWorker(SCRIPTS, received, fake.env)).resolves.toMatchObject({
      ok: true,
    });
    expect(received.onMessage).toHaveBeenCalledExactlyOnceWith(VIOLATION);
  });

  it('uses a new ping id for every start', async () => {
    const fake = fakeEnvironment({ times: [1, 2, 3, 4] });
    await startLayoutWorker(SCRIPTS, handlers(), fake.env);
    await startLayoutWorker(SCRIPTS, handlers(), fake.env);
    const ids = fake.workers.map((worker) => worker.posted[0]?.id);
    expect(new Set(ids).size).toBe(2);
  });

  it.each([
    [ELK_URI, 'Fetching elkjs failed with HTTP status 404.'],
    [WORKER_URI, 'Fetching the layout worker failed with HTTP status 404.'],
  ])('reports an HTTP error for %s without starting a worker', async (url, message) => {
    const fake = fakeEnvironment({ responses: { [url]: { ok: false, status: 404 } } });
    await expect(startLayoutWorker(SCRIPTS, handlers(), fake.env)).resolves.toEqual({
      ok: false,
      message,
    });
    expect(fake.workers).toHaveLength(0);
  });

  it('reports a failed fetch (for example blocked by connect-src)', async () => {
    const fake = fakeEnvironment({ fetchError: new TypeError('Failed to fetch') });
    await expect(startLayoutWorker(SCRIPTS, handlers(), fake.env)).resolves.toEqual({
      ok: false,
      message: 'Fetching elkjs failed: TypeError: Failed to fetch',
    });
  });

  it('reports a worker that cannot lay out because elkjs did not load', async () => {
    const fake = fakeEnvironment({ behaviour: 'refuse' });
    await expect(startLayoutWorker(SCRIPTS, handlers(), fake.env)).resolves.toEqual({
      ok: false,
      message: 'The layout worker cannot lay out: elkjs is not loaded',
    });
    expect(fake.workers[0]?.terminated).toBe(true);
  });

  it('reports a worker that cannot be constructed and still revokes the blob URL', async () => {
    const fake = fakeEnvironment({ createWorkerError: new Error('Worker creation blocked') });
    await expect(startLayoutWorker(SCRIPTS, handlers(), fake.env)).resolves.toEqual({
      ok: false,
      message: 'Starting the layout worker failed: Error: Worker creation blocked',
    });
    expect(fake.revoked).toEqual(fake.objectUrls);
  });

  it('reports an error raised by the worker during the start', async () => {
    const fake = fakeEnvironment({ behaviour: 'fail' });
    const received = handlers();
    await expect(startLayoutWorker(SCRIPTS, received, fake.env)).resolves.toEqual({
      ok: false,
      message: 'The layout worker failed: ReferenceError: ELK is not defined',
    });
    expect(fake.workers[0]?.terminated).toBe(true);
    expect(received.onError).not.toHaveBeenCalled();
  });

  it('terminates a worker that failed while it was being created', async () => {
    const fake = fakeEnvironment({ behaviour: 'fail-during-creation' });
    await expect(startLayoutWorker(SCRIPTS, handlers(), fake.env)).resolves.toMatchObject({
      ok: false,
    });
    expect(fake.workers[0]?.terminated).toBe(true);
    expect(fake.workers[0]?.posted).toEqual([]);
  });

  it('times out after ten seconds when the worker never answers', async () => {
    vi.useFakeTimers();
    const fake = fakeEnvironment({ behaviour: 'silent' });
    const result = startLayoutWorker(SCRIPTS, handlers(), fake.env);
    await vi.advanceTimersByTimeAsync(WORKER_START_TIMEOUT_MS - 1);
    expect(fake.workers[0]?.terminated).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual({
      ok: false,
      message: 'The layout worker did not start within 10000 ms.',
    });
    expect(fake.workers[0]?.terminated).toBe(true);
    expect(fake.revoked).toEqual(fake.objectUrls);
  });

  it('times out downloads that hang and aborts them', async () => {
    vi.useFakeTimers();
    const fake = fakeEnvironment({ hangingFetch: true });
    const result = startLayoutWorker(SCRIPTS, handlers(), fake.env);
    await vi.advanceTimersByTimeAsync(WORKER_START_TIMEOUT_MS);
    await expect(result).resolves.toMatchObject({ ok: false });
    expect(fake.fetches.map((entry) => entry.signal.aborted)).toEqual([true, true]);
    expect(fake.workers).toHaveLength(0);
  });

  it('honours a custom timeout', async () => {
    vi.useFakeTimers();
    const fake = fakeEnvironment({ behaviour: 'silent' });
    const result = startLayoutWorker(SCRIPTS, handlers(), { ...fake.env, timeoutMs: 50 });
    await vi.advanceTimersByTimeAsync(50);
    await expect(result).resolves.toEqual({
      ok: false,
      message: 'The layout worker did not start within 50 ms.',
    });
  });

  it('cancels when the signal aborts and cleans up', async () => {
    const fake = fakeEnvironment({ behaviour: 'silent' });
    const controller = new AbortController();
    const result = startLayoutWorker(SCRIPTS, handlers(), fake.env, controller.signal);
    await vi.waitFor(() => {
      expect(fake.workers).toHaveLength(1);
    });
    controller.abort();
    await expect(result).resolves.toEqual({
      ok: false,
      message: 'The worker start was cancelled.',
    });
    expect(fake.workers[0]?.terminated).toBe(true);
    expect(fake.revoked).toEqual(fake.objectUrls);
  });

  it('does not start at all with an aborted signal', async () => {
    const fake = fakeEnvironment();
    const controller = new AbortController();
    controller.abort();
    await expect(
      startLayoutWorker(SCRIPTS, handlers(), fake.env, controller.signal),
    ).resolves.toMatchObject({ ok: false });
    expect(fake.fetches).toHaveLength(0);
  });

  it('never reports a negative start time, which the host would reject', async () => {
    // A clock that goes backwards (it should not, but performance.now() is not ours).
    const fake = fakeEnvironment({ times: [50, 40] });
    const result = await startLayoutWorker(SCRIPTS, handlers(), fake.env);
    expect(result).toMatchObject({ ok: true, roundTripMs: 0 });
    expect(isWebviewToHostMessage({ type: 'workerReady', roundTripMs: 0 })).toBe(true);
  });
});

/** A minimal Worker for browserWorkerEnvironment that answers pings. */
class FakeBrowserWorker extends EventTarget {
  static readonly instances: FakeBrowserWorker[] = [];
  readonly constructorArguments: unknown[];
  terminated = false;

  constructor(...args: unknown[]) {
    super();
    this.constructorArguments = args;
    FakeBrowserWorker.instances.push(this);
  }

  postMessage(message: { type: string; id: number }): void {
    if (message.type === 'ping') {
      setTimeout(() => {
        this.dispatchEvent(new MessageEvent('message', { data: { type: 'pong', id: message.id } }));
      }, 1);
    }
  }

  terminate(): void {
    this.terminated = true;
  }
}

describe('browserWorkerEnvironment', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    FakeBrowserWorker.instances.length = 0;
  });

  function connect() {
    vi.stubGlobal('Worker', FakeBrowserWorker);
    const onMessage = vi.fn();
    const onError = vi.fn();
    const connection = browserWorkerEnvironment.createWorker('blob:test/1', { onMessage, onError });
    const [worker] = FakeBrowserWorker.instances;
    if (!worker) {
      throw new Error('no worker was created');
    }
    return { connection, worker, onMessage, onError };
  }

  it('creates a classic worker (no module type) for the blob URL', () => {
    const { worker } = connect();
    expect(worker.constructorArguments).toEqual(['blob:test/1']);
  });

  it('forwards messages and terminates', async () => {
    const { connection, worker, onMessage } = connect();
    connection.post({ type: 'ping', id: 7 });
    await vi.waitFor(() => {
      expect(onMessage).toHaveBeenCalledWith({ type: 'pong', id: 7 });
    });
    connection.terminate();
    expect(worker.terminated).toBe(true);
  });

  it('handles worker errors itself so they do not surface as page errors', () => {
    const { worker, onError } = connect();
    const scriptError = new ErrorEvent('error', { message: 'boom', cancelable: true });
    worker.dispatchEvent(scriptError);
    expect(scriptError.defaultPrevented).toBe(true);
    expect(onError).toHaveBeenLastCalledWith('The layout worker failed: boom');

    worker.dispatchEvent(new Event('error', { cancelable: true }));
    expect(onError).toHaveBeenLastCalledWith('The layout worker script could not be started.');
  });

  it('reports messages that cannot be deserialized', () => {
    const { worker, onError } = connect();
    worker.dispatchEvent(new MessageEvent('messageerror'));
    expect(onError).toHaveBeenCalledWith(
      'The layout worker sent a message that could not be read.',
    );
  });

  it('starts the worker with the browser globals', async () => {
    vi.stubGlobal('Worker', FakeBrowserWorker);
    vi.stubGlobal(
      'fetch',
      vi.fn((url: string) =>
        Promise.resolve(new Response(url === ELK_URI ? ELK_TEXT : WORKER_TEXT)),
      ),
    );
    const createObjectURL = vi.fn((_blob: Blob) => 'blob:test/2');
    const revokeObjectURL = vi.fn();
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
    const start = browserWorkerStarter(SCRIPTS);
    const result = await start(handlers(), new AbortController().signal);
    expect(result).toMatchObject({ ok: true });
    expect(fetch).toHaveBeenCalledWith(ELK_URI, expect.objectContaining({}));
    expect(fetch).toHaveBeenCalledWith(WORKER_URI, expect.objectContaining({}));
    expect(await createObjectURL.mock.calls[0]?.[0].text()).toBe(
      `${ELK_TEXT}${SCRIPT_SEPARATOR}${WORKER_TEXT}`,
    );
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:test/2');
    expect(FakeBrowserWorker.instances[0]?.terminated).toBe(false);
  });
});
