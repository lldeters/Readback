import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { CancellationToken } from 'vscode-jsonrpc/node';
import type { Logger } from '../../util/log';
import { EngineConnection, EngineRequestFailure } from '../engineConnection';
import { analysisRequest } from './requests';
import { Scheduler, type JobOutcome, type Priority } from './scheduler';

/** A job whose run the test settles by hand. */
interface Controlled {
  readonly runs: {
    readonly token: CancellationToken;
    resolve(value: string): void;
    reject(error: unknown): void;
  }[];
  readonly job: {
    key: string;
    priority: Priority;
    run: (token: CancellationToken) => Promise<string>;
  };
}

function controlled(key: string, priority: Priority = 'foreground'): Controlled {
  const runs: Controlled['runs'][number][] = [];
  return {
    runs,
    job: {
      key,
      priority,
      run: (token) =>
        new Promise<string>((resolve, reject) => {
          runs.push({ token, resolve, reject });
        }),
    },
  };
}

/** Lets pending promise callbacks run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await Promise.resolve();
  }
}

describe('Scheduler', () => {
  it('runs one job at a time: foreground, then expanded tree files, then background', async () => {
    const scheduler = new Scheduler();
    const order: string[] = [];
    const job = (key: string, priority: Priority) => ({
      key,
      priority,
      run: () => {
        order.push(key);
        return Promise.resolve(key);
      },
    });
    const first = controlled('first');
    scheduler.schedule(first.job);
    const outcomes = [
      scheduler.schedule(job('background-1', 'background')),
      scheduler.schedule(job('expanded', 'expanded')),
      scheduler.schedule(job('background-2', 'background')),
      scheduler.schedule(job('foreground', 'foreground')),
    ].map((handle) => handle.outcome);
    expect(scheduler.snapshot().queued.map((entry) => entry.key)).toEqual([
      'foreground',
      'expanded',
      'background-1',
      'background-2',
    ]);
    await settle();
    expect(order).toEqual([]);
    first.runs[0]?.resolve('first');
    await Promise.all(outcomes);
    expect(order).toEqual(['foreground', 'expanded', 'background-1', 'background-2']);
  });

  it('calls run only at dispatch, so a deadline cannot start in the queue', async () => {
    const scheduler = new Scheduler();
    const first = controlled('first');
    const second = controlled('second', 'background');
    scheduler.schedule(first.job);
    const later = scheduler.schedule(second.job);
    await settle();
    expect(second.runs).toHaveLength(0);
    first.runs[0]?.resolve('done');
    await settle();
    expect(second.runs).toHaveLength(1);
    second.runs[0]?.resolve('second');
    await expect(later.outcome).resolves.toEqual({ status: 'done', value: 'second' });
  });

  it('drops a superseded queued job before it is sent; the newer one keeps its place', async () => {
    const scheduler = new Scheduler();
    const first = controlled('first');
    const old = controlled('panel', 'background');
    const other = controlled('other', 'background');
    const newer = controlled('panel', 'background');
    scheduler.schedule(first.job);
    const oldHandle = scheduler.schedule(old.job);
    scheduler.schedule(other.job);
    const newerHandle = scheduler.schedule(newer.job);
    await expect(oldHandle.outcome).resolves.toEqual({ status: 'dropped', reason: 'superseded' });
    expect(scheduler.snapshot().queued.map((entry) => entry.key)).toEqual(['panel', 'other']);
    first.runs[0]?.resolve('done');
    await settle();
    expect(old.runs).toHaveLength(0);
    expect(newer.runs).toHaveLength(1);
    newer.runs[0]?.resolve('newer');
    await expect(newerHandle.outcome).resolves.toEqual({ status: 'done', value: 'newer' });
  });

  it('cancels a superseded in-flight job, ignores its late result and waits for it', async () => {
    const scheduler = new Scheduler();
    const old = controlled('panel');
    const newer = controlled('panel');
    const oldHandle = scheduler.schedule(old.job);
    await settle();
    const newerHandle = scheduler.schedule(newer.job);
    await expect(oldHandle.outcome).resolves.toEqual({ status: 'dropped', reason: 'superseded' });
    expect(old.runs[0]?.token.isCancellationRequested).toBe(true);
    // At most one request in flight: the newer job waits until the engine answered the old one.
    await settle();
    expect(newer.runs).toHaveLength(0);
    expect(scheduler.snapshot()).toMatchObject({ inFlight: undefined, busy: true });
    old.runs[0]?.resolve('late result');
    await settle();
    expect(newer.runs).toHaveLength(1);
    newer.runs[0]?.resolve('fresh');
    await expect(newerHandle.outcome).resolves.toEqual({ status: 'done', value: 'fresh' });
  });

  it('lets user-facing work preempt background work, which runs again afterwards', async () => {
    const scheduler = new Scheduler();
    const background = controlled('index', 'background');
    const foreground = controlled('panel', 'foreground');
    const backgroundHandle = scheduler.schedule(background.job);
    await settle();
    scheduler.schedule(foreground.job);
    expect(background.runs[0]?.token.isCancellationRequested).toBe(true);
    background.runs[0]?.reject(new EngineRequestFailure('cancelled', 'cancelled'));
    await settle();
    expect(foreground.runs).toHaveLength(1);
    expect(scheduler.snapshot().queued).toEqual([{ key: 'index', priority: 'background' }]);
    foreground.runs[0]?.resolve('panel');
    await settle();
    expect(background.runs).toHaveLength(2);
    expect(background.runs[1]?.token.isCancellationRequested).toBe(false);
    background.runs[1]?.resolve('index');
    await expect(backgroundHandle.outcome).resolves.toEqual({ status: 'done', value: 'index' });
  });

  it('settles preempted work that timed out or crashed instead of running it again', async () => {
    const failures = [
      // The engine ignored the cancellation and was killed 2 s after the deadline.
      new EngineRequestFailure('timeout', 'timed out', undefined, undefined, true),
      // The engine exited while answering.
      new EngineRequestFailure('unavailable', 'The engine is not running.'),
      // ensureStarted failed, e.g. no interpreter.
      new Error('no interpreter'),
    ];
    for (const failure of failures) {
      const scheduler = new Scheduler();
      const background = controlled('index', 'background');
      const handle = scheduler.schedule(background.job);
      await settle();
      const foreground = controlled('panel', 'foreground');
      scheduler.schedule(foreground.job);
      expect(background.runs[0]?.token.isCancellationRequested).toBe(true);
      background.runs[0]?.reject(failure);
      await expect(handle.outcome).resolves.toEqual({ status: 'error', error: failure });
      foreground.runs[0]?.resolve('panel');
      await settle();
      expect(background.runs).toHaveLength(1);
      expect(scheduler.snapshot()).toEqual({ inFlight: undefined, busy: false, queued: [] });
    }
  });

  it('recognizes the cancellation through the given check', async () => {
    const stopped = new Error('stopped');
    const scheduler = new Scheduler({ isCancellation: (error) => error === stopped });
    const background = controlled('index', 'background');
    const handle = scheduler.schedule(background.job);
    await settle();
    const foreground = controlled('panel', 'foreground');
    scheduler.schedule(foreground.job);
    background.runs[0]?.reject(stopped);
    await settle();
    foreground.runs[0]?.resolve('panel');
    await settle();
    expect(background.runs).toHaveLength(2);
    background.runs[1]?.resolve('index');
    await expect(handle.outcome).resolves.toEqual({ status: 'done', value: 'index' });
  });

  it('lets an expanded tree file preempt background work too, but nothing else', async () => {
    const scheduler = new Scheduler();
    const background = controlled('git', 'background');
    scheduler.schedule(background.job);
    await settle();
    scheduler.schedule(controlled('tree', 'expanded').job);
    expect(background.runs[0]?.token.isCancellationRequested).toBe(true);

    const other = new Scheduler();
    const foreground = controlled('panel', 'foreground');
    const expanded = controlled('tree', 'expanded');
    other.schedule(foreground.job);
    other.schedule(expanded.job);
    await settle();
    other.schedule(controlled('command', 'foreground').job);
    expect(foreground.runs[0]?.token.isCancellationRequested).toBe(false);
  });

  it('keeps the result of preempted work that finished anyway', async () => {
    const scheduler = new Scheduler();
    const background = controlled('index', 'background');
    const handle = scheduler.schedule(background.job);
    await settle();
    scheduler.schedule(controlled('panel').job);
    background.runs[0]?.resolve('finished before the cancellation arrived');
    await expect(handle.outcome).resolves.toEqual({
      status: 'done',
      value: 'finished before the cancellation arrived',
    });
    expect(background.runs).toHaveLength(1);
  });

  it('cancels queued and in-flight jobs by handle and by key', async () => {
    const scheduler = new Scheduler();
    const running = controlled('panel:a');
    const queued = controlled('panel:b');
    const kept = controlled('tree:c');
    const runningHandle = scheduler.schedule(running.job);
    const queuedHandle = scheduler.schedule(queued.job);
    const keptHandle = scheduler.schedule(kept.job);
    await settle();
    queuedHandle.cancel();
    await expect(queuedHandle.outcome).resolves.toEqual({ status: 'dropped', reason: 'cancelled' });
    scheduler.cancelWhere((key) => key.startsWith('panel:'));
    await expect(runningHandle.outcome).resolves.toEqual({
      status: 'dropped',
      reason: 'cancelled',
    });
    expect(running.runs[0]?.token.isCancellationRequested).toBe(true);
    running.runs[0]?.reject(new EngineRequestFailure('cancelled', 'cancelled'));
    await settle();
    kept.runs[0]?.resolve('tree');
    await expect(keptHandle.outcome).resolves.toEqual({ status: 'done', value: 'tree' });
    // Cancelling a settled job changes nothing.
    keptHandle.cancel();
    await expect(keptHandle.outcome).resolves.toEqual({ status: 'done', value: 'tree' });
  });

  it('supersedes the queued and the in-flight job of a key on request', async () => {
    const scheduler = new Scheduler();
    const running = controlled('panel');
    const queued = controlled('panel', 'background');
    const other = controlled('tree');
    const runningHandle = scheduler.schedule(running.job);
    await settle();
    const otherHandle = scheduler.schedule(other.job);
    scheduler.supersede('panel');
    await expect(runningHandle.outcome).resolves.toEqual({
      status: 'dropped',
      reason: 'superseded',
    });
    expect(running.runs[0]?.token.isCancellationRequested).toBe(true);
    const queuedHandle = scheduler.schedule(queued.job);
    scheduler.supersede('panel');
    await expect(queuedHandle.outcome).resolves.toEqual({
      status: 'dropped',
      reason: 'superseded',
    });
    running.runs[0]?.reject(new EngineRequestFailure('cancelled', 'cancelled'));
    await settle();
    other.runs[0]?.resolve('tree');
    await expect(otherHandle.outcome).resolves.toEqual({ status: 'done', value: 'tree' });
    expect(queued.runs).toHaveLength(0);
  });

  it('reports failures, also of runs that throw synchronously', async () => {
    const scheduler = new Scheduler();
    const error = new Error('boom');
    const thrown = scheduler.schedule({
      key: 'sync',
      priority: 'foreground',
      run: () => {
        throw error;
      },
    });
    await expect(thrown.outcome).resolves.toEqual({ status: 'error', error });
    const rejected = scheduler.schedule({
      key: 'async',
      priority: 'foreground',
      run: () => Promise.reject(error),
    });
    await expect(rejected.outcome).resolves.toEqual({ status: 'error', error });
  });

  it('drops everything on dispose and afterwards', async () => {
    const scheduler = new Scheduler();
    const running = controlled('a');
    const runningHandle = scheduler.schedule(running.job);
    const queuedHandle = scheduler.schedule(controlled('b').job);
    await settle();
    scheduler.dispose();
    scheduler.dispose();
    const outcomes: JobOutcome<string>[] = await Promise.all([
      runningHandle.outcome,
      queuedHandle.outcome,
      scheduler.schedule(controlled('c').job).outcome,
    ]);
    expect(outcomes.map((outcome) => outcome.status === 'dropped' && outcome.reason)).toEqual([
      'disposed',
      'disposed',
      'disposed',
    ]);
    expect(running.runs[0]?.token.isCancellationRequested).toBe(true);
    running.runs[0]?.reject(new Error('stopped'));
    await settle();
    expect(scheduler.snapshot()).toEqual({ inFlight: undefined, busy: false, queued: [] });
  });
});

// The same rules against the serial fake engine (test/fixtures/fakeEngine.cjs), whose deadlines
// start when EngineConnection.request is called, as in production.
const fakeEngine = fileURLToPath(new URL('../../../test/fixtures/fakeEngine.cjs', import.meta.url));
const ClassAnatomy = analysisRequest('python/classAnatomy');

interface RecordingLogger extends Logger {
  readonly lines: string[];
}

function recordingLogger(): RecordingLogger {
  const lines: string[] = [];
  const add = (message: string): void => {
    lines.push(message);
  };
  return { lines, trace: add, debug: add, info: add, warn: add, error: add };
}

const connections: EngineConnection[] = [];

async function startFake(): Promise<{ connection: EngineConnection; logger: RecordingLogger }> {
  const logger = recordingLogger();
  const connection = await EngineConnection.start({
    executable: 'python-ignored',
    engineDirectory: path.dirname(fakeEngine),
    env: process.env,
    client: { name: 'test', version: '0.0.1' },
    logLevel: 'info',
    workspaceTrusted: true,
    locale: 'en',
    startupTimeoutMs: 5_000,
    logger,
    spawnProcess: ((_command: string, _args: readonly string[], options: object) =>
      spawn(process.execPath, [fakeEngine, 'normal'], options)) as unknown as typeof spawn,
  });
  connections.push(connection);
  return { connection, logger };
}

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.stop()));
});

/** Lines the fake engine logged for one kind of event, e.g. 'start' or 'request'. */
function events(logger: RecordingLogger, event: string): string[] {
  const prefix = `engine: ${event} python/classAnatomy `;
  return logger.lines
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).split(' ')[0] ?? '');
}

function analysis(connection: EngineConnection, file: string, timeoutMs: number) {
  return (token: CancellationToken) =>
    connection.request(ClassAnatomy, { source: { file: `/ws/${file}` } }, { token, timeoutMs });
}

describe('Scheduler with the serial fake engine', () => {
  it('keeps ten background requests behind a slow one from timing out; foreground goes next', async () => {
    const { connection, logger } = await startFake();
    const scheduler = new Scheduler();
    const timeoutMs = 1_000;
    const started = Date.now();
    const slow = scheduler.schedule({
      key: 'slow',
      priority: 'foreground',
      run: analysis(connection, 'slow-600.py', timeoutMs),
    });
    const background = Array.from({ length: 10 }, (_, index) =>
      scheduler.schedule({
        key: `hidden-${String(index)}`,
        priority: 'background',
        run: analysis(connection, `wait-150.py`, timeoutMs),
      }),
    );
    const foreground = scheduler.schedule({
      key: 'command',
      priority: 'foreground',
      run: analysis(connection, 'command.py', timeoutMs),
    });
    const outcomes = await Promise.all([slow, ...background, foreground].map((job) => job.outcome));
    expect(outcomes.every((outcome) => outcome.status === 'done')).toBe(true);
    // Every request answered within its own deadline, although the queue took twice as long.
    expect(Date.now() - started).toBeGreaterThan(2 * timeoutMs);
    expect(connection.isRunning).toBe(true);
    expect(events(logger, 'start').slice(0, 3)).toEqual([
      'slow-600.py',
      'command.py',
      'wait-150.py',
    ]);
    expect(events(logger, 'cancelled')).toEqual([]);
  }, 15_000);

  it('times out the same queue when everything is sent at once, without the scheduler', async () => {
    const { connection } = await startFake();
    const timeoutMs = 1_000;
    const requests = ['slow-600.py', ...Array.from({ length: 10 }, () => 'wait-150.py')].map(
      (file) =>
        connection.request(ClassAnatomy, { source: { file: `/ws/${file}` } }, { timeoutMs }).then(
          () => 'done',
          (error: unknown) => (error instanceof EngineRequestFailure ? error.kind : 'other'),
        ),
    );
    const results = await Promise.all(requests);
    // The deadlines started in the engine's queue: the later requests were cancelled there.
    expect(results.filter((result) => result === 'timeout').length).toBeGreaterThan(3);
  }, 15_000);

  it('never sends a superseded request', async () => {
    const { connection, logger } = await startFake();
    const scheduler = new Scheduler();
    const busy = scheduler.schedule({
      key: 'busy',
      priority: 'foreground',
      run: analysis(connection, 'slow-300.py', 5_000),
    });
    const first = scheduler.schedule({
      key: 'panel',
      priority: 'foreground',
      run: analysis(connection, 'first.py', 5_000),
    });
    const second = scheduler.schedule({
      key: 'panel',
      priority: 'foreground',
      run: analysis(connection, 'second.py', 5_000),
    });
    await expect(first.outcome).resolves.toEqual({ status: 'dropped', reason: 'superseded' });
    await Promise.all([busy.outcome, second.outcome]);
    expect(events(logger, 'request')).toEqual(['slow-300.py', 'second.py']);
  }, 15_000);

  it('cancels in-flight background work for foreground work and runs it again', async () => {
    const { connection, logger } = await startFake();
    const scheduler = new Scheduler();
    const background = scheduler.schedule({
      key: 'git-refresh',
      priority: 'background',
      run: analysis(connection, 'wait-300.py', 5_000),
    });
    await expect.poll(() => events(logger, 'start')).toEqual(['wait-300.py']);
    const foreground = scheduler.schedule({
      key: 'command',
      priority: 'foreground',
      run: analysis(connection, 'command.py', 5_000),
    });
    const [backgroundOutcome, foregroundOutcome] = await Promise.all([
      background.outcome,
      foreground.outcome,
    ]);
    expect(foregroundOutcome.status).toBe('done');
    expect(backgroundOutcome).toMatchObject({
      status: 'done',
      value: { nodes: [{ label: 'wait-300.py' }] },
    });
    expect(events(logger, 'start')).toEqual(['wait-300.py', 'command.py', 'wait-300.py']);
    expect(events(logger, 'cancelled')).toEqual(['wait-300.py']);
  }, 15_000);
});
