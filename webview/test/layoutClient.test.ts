import type { ElkNode } from 'elkjs/lib/elk-api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LAYOUT_TIMEOUT_MS,
  LayoutClient,
  SUPERSEDED_GRACE_MS,
  type LayoutOutcome,
} from '../src/layout/layoutClient';
import { fakeLayout, fakeWorkerStarter, type FakeLayoutWorker } from './fakes';

const graph = (id: string): ElkNode => ({
  id,
  children: [{ id: `${id}.a`, width: 10, height: 10 }],
});

function setup(options: { autoAnswer?: boolean; failWith?: string } = {}) {
  const starter = fakeWorkerStarter({ autoAnswer: options.autoAnswer ?? false, ...options });
  const ready = vi.fn();
  const failed = vi.fn();
  const client = new LayoutClient({
    startWorker: starter,
    now: () => Date.now(),
    onWorkerReady: ready,
    onWorkerError: failed,
  });
  return { client, starter, ready, failed };
}

/** Advances the fake clock and lets the fake worker's microtasks run. */
async function tick(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  for (let round = 0; round < 10; round++) {
    await Promise.resolve();
  }
}

function onlyWorker(starter: { workers: FakeLayoutWorker[] }): FakeLayoutWorker {
  const worker = starter.workers.at(-1);
  if (worker === undefined) {
    throw new Error('no worker was started');
  }
  return worker;
}

/** Records how a layout ends, without awaiting it. */
function track(promise: Promise<LayoutOutcome>): { outcome: LayoutOutcome | undefined } {
  const result: { outcome: LayoutOutcome | undefined } = { outcome: undefined };
  void promise.then((outcome) => {
    result.outcome = outcome;
  });
  return result;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('LayoutClient', () => {
  it('starts no worker until the first layout, then keeps it for the next ones', async () => {
    const { client, starter, ready } = setup({ autoAnswer: true });
    await tick(100);
    expect(starter.workers).toHaveLength(0);

    const first = track(client.layout(graph('first')));
    await tick();
    await tick();
    expect(first.outcome).toEqual({
      status: 'done',
      graph: fakeLayout(graph('first')),
      layoutMs: 12,
    });
    expect(ready).toHaveBeenCalledExactlyOnceWith(40);

    const second = track(client.layout(graph('second')));
    await tick();
    expect(second.outcome).toMatchObject({ status: 'done' });
    expect(starter.workers).toHaveLength(1);
    expect(client.workerStarts).toBe(1);
    // A worker started for a layout runs no warm-up first: the layout warms it up.
    expect(onlyWorker(starter).posted.map((message) => message.type)).toEqual(['layout', 'layout']);
  });

  it('starts the worker early and warms it up on prewarm', async () => {
    const { client, starter } = setup({ autoAnswer: true });
    client.prewarm();
    await tick();
    await tick();
    const worker = onlyWorker(starter);
    expect(worker.posted.map((message) => message.type)).toEqual(['warmUp']);
    client.prewarm();
    const layout = track(client.layout(graph('g')));
    await tick();
    expect(layout.outcome).toMatchObject({ status: 'done' });
    expect(worker.posted.map((message) => message.type)).toEqual(['warmUp', 'layout']);
    expect(client.workerStarts).toBe(1);
  });

  it('lets a layout that arrives during the warm-up wait for it', async () => {
    const { client, starter } = setup();
    client.prewarm();
    await tick();
    const worker = onlyWorker(starter);
    const layout = track(client.layout(graph('g')));
    await tick();
    expect(worker.posted.map((message) => message.type)).toEqual(['warmUp']);
    worker.answer(worker.posted[0] ?? { type: 'ping', id: 0 });
    await tick();
    expect(worker.posted.map((message) => message.type)).toEqual(['warmUp', 'layout']);
    worker.answer(worker.posted[1] ?? { type: 'ping', id: 0 });
    await tick();
    expect(layout.outcome).toMatchObject({ status: 'done' });
  });

  it('supersedes a waiting layout at once and sends only the newest', async () => {
    const { client, starter } = setup({ autoAnswer: true });
    const first = track(client.layout(graph('first')));
    const second = track(client.layout(graph('second')));
    await tick();
    expect(first.outcome).toEqual({ status: 'superseded' });
    await tick();
    expect(second.outcome).toMatchObject({ status: 'done' });
    expect(onlyWorker(starter).posted).toEqual([
      { type: 'layout', id: expect.any(Number) as number, graph: graph('second') },
    ]);
  });

  it('lets a superseded layout finish within 750 ms and discards its result', async () => {
    const { client, starter } = setup();
    const first = track(client.layout(graph('first')));
    await tick();
    const worker = onlyWorker(starter);
    const running = worker.last('layout');
    await tick(300);
    const second = track(client.layout(graph('second')));
    await tick();
    expect(first.outcome).toEqual({ status: 'superseded' });
    // ELK cannot be interrupted: the worker finishes the first layout, whose result is dropped.
    if (running) {
      worker.answer(running);
    }
    await tick();
    expect(first.outcome).toEqual({ status: 'superseded' });
    expect(worker.last('layout')?.graph).toEqual(graph('second'));
    worker.answer(worker.last('layout') ?? { type: 'ping', id: 0 });
    await tick(SUPERSEDED_GRACE_MS);
    expect(second.outcome).toMatchObject({ status: 'done', graph: fakeLayout(graph('second')) });
    expect(worker.terminated).toBe(false);
    expect(client.workerStarts).toBe(1);
  });

  it('restarts the worker when a superseded layout has run for 750 ms', async () => {
    const { client, starter, ready } = setup();
    track(client.layout(graph('first')));
    await tick();
    const first = onlyWorker(starter);
    await tick(500);
    const second = track(client.layout(graph('second')));
    await tick(SUPERSEDED_GRACE_MS - 500 - 1);
    expect(first.terminated).toBe(false);
    await tick(1);
    expect(first.terminated).toBe(true);
    await tick();
    const replacement = onlyWorker(starter);
    expect(replacement).not.toBe(first);
    expect(ready).toHaveBeenCalledTimes(2);
    // The waiting layout goes first; it warms the new worker up.
    expect(replacement.posted.map((message) => message.type)).toEqual(['layout']);
    replacement.answer(replacement.posted[0] ?? { type: 'ping', id: 0 });
    await tick();
    expect(second.outcome).toMatchObject({ status: 'done', graph: fakeLayout(graph('second')) });
  });

  it('restarts at once when the superseded layout has already run for 750 ms', async () => {
    const { client, starter } = setup();
    track(client.layout(graph('first')));
    await tick();
    const first = onlyWorker(starter);
    await tick(2000);
    track(client.layout(graph('second')));
    await tick();
    expect(first.terminated).toBe(true);
    expect(client.workerStarts).toBe(2);
  });

  it('fails a layout at the 10 s timeout and restarts the worker with a warm-up', async () => {
    const { client, starter } = setup();
    const layout = track(client.layout(graph('slow')));
    await tick();
    const first = onlyWorker(starter);
    await tick(LAYOUT_TIMEOUT_MS - 1);
    expect(layout.outcome).toBeUndefined();
    await tick(1);
    expect(layout.outcome).toEqual({
      status: 'failed',
      reason: 'timeout',
      message: 'The layout did not finish within 10000 ms.',
    });
    expect(first.terminated).toBe(true);
    await tick();
    expect(onlyWorker(starter).posted.map((message) => message.type)).toEqual(['warmUp']);
  });

  it('reports a warm-up that never finishes once and does not restart into another one', async () => {
    const { client, starter, failed } = setup();
    client.prewarm();
    await tick();
    const first = onlyWorker(starter);
    expect(first.posted.map((message) => message.type)).toEqual(['warmUp']);
    await tick(LAYOUT_TIMEOUT_MS);
    expect(failed).toHaveBeenCalledExactlyOnceWith(
      'The layout worker did not finish its warm-up within 10000 ms.',
    );
    expect(first.terminated).toBe(true);
    for (let round = 0; round < 6; round++) {
      client.prewarm();
      await tick(LAYOUT_TIMEOUT_MS);
    }
    expect(client.workerStarts).toBe(1);
    expect(failed).toHaveBeenCalledOnce();
    // The next layout tries again, with a new worker and without a warm-up first.
    const layout = track(client.layout(graph('g')));
    await tick();
    const second = onlyWorker(starter);
    expect(second).not.toBe(first);
    expect(second.posted.map((message) => message.type)).toEqual(['layout']);
    second.answer(second.posted[0] ?? { type: 'ping', id: 0 });
    await tick();
    expect(layout.outcome).toMatchObject({ status: 'done' });
  });

  it('gives a layout that waits for a stuck warm-up a new worker at the timeout', async () => {
    const { client, starter, failed } = setup();
    client.prewarm();
    await tick();
    const first = onlyWorker(starter);
    const layout = track(client.layout(graph('g')));
    await tick(LAYOUT_TIMEOUT_MS);
    expect(failed).toHaveBeenCalledOnce();
    expect(first.terminated).toBe(true);
    const second = onlyWorker(starter);
    expect(second.posted.map((message) => message.type)).toEqual(['layout']);
    second.answer(second.posted[0] ?? { type: 'ping', id: 0 });
    await tick();
    expect(layout.outcome).toMatchObject({ status: 'done' });
  });

  it('stops after the warm-up of a worker restarted for a timed-out layout times out too', async () => {
    const { client, starter, failed } = setup();
    const layout = track(client.layout(graph('slow')));
    await tick();
    await tick(LAYOUT_TIMEOUT_MS);
    expect(layout.outcome).toMatchObject({ status: 'failed', reason: 'timeout' });
    expect(onlyWorker(starter).posted.map((message) => message.type)).toEqual(['warmUp']);
    await tick(LAYOUT_TIMEOUT_MS);
    expect(failed).toHaveBeenCalledOnce();
    await tick(5 * LAYOUT_TIMEOUT_MS);
    expect(client.workerStarts).toBe(2);
    expect(starter.workers.every((worker) => worker.terminated)).toBe(true);
  });

  it('does not repeat a warm-up that crashed on prewarm, only for the next layout', async () => {
    const { client, starter, failed } = setup();
    client.prewarm();
    await tick();
    onlyWorker(starter).handlers.onError('The layout worker failed: out of memory');
    await tick();
    expect(failed).toHaveBeenCalledOnce();
    client.prewarm();
    await tick();
    expect(client.workerStarts).toBe(1);
    track(client.layout(graph('g')));
    await tick();
    expect(client.workerStarts).toBe(2);
  });

  it('gives a waiting layout the restarted worker after a timeout', async () => {
    const { client, starter } = setup();
    track(client.layout(graph('slow')));
    await tick();
    await tick(LAYOUT_TIMEOUT_MS - 100);
    // Superseded close to the timeout: the grace period of 750 ms ends first.
    const waiting = track(client.layout(graph('next')));
    await tick();
    expect(client.workerStarts).toBe(2);
    const replacement = onlyWorker(starter);
    expect(replacement.posted.map((message) => message.type)).toEqual(['layout']);
    replacement.answer(replacement.posted[0] ?? { type: 'ping', id: 0 });
    await tick();
    expect(waiting.outcome).toMatchObject({ status: 'done' });
  });

  it('reports a graph that ELK rejects and keeps the worker', async () => {
    const { client, starter } = setup();
    const layout = track(client.layout(graph('bad')));
    await tick();
    const worker = onlyWorker(starter);
    const request = worker.last('layout');
    if (request) {
      worker.answer(request, {
        type: 'failed',
        id: request.id,
        message: 'Referenced shape does not exist: x',
      });
    }
    await tick();
    expect(layout.outcome).toEqual({
      status: 'failed',
      reason: 'layoutError',
      message: 'Referenced shape does not exist: x',
    });
    expect(worker.terminated).toBe(false);
  });

  it('reports a graph too large for ELK and keeps the worker', async () => {
    const { client, starter } = setup();
    const layout = track(client.layout(graph('chain')));
    await tick();
    const worker = onlyWorker(starter);
    const request = worker.last('layout');
    if (request) {
      worker.answer(request, {
        type: 'failed',
        id: request.id,
        message: 'RangeError: Maximum call stack size exceeded',
        reason: 'tooLarge',
      });
    }
    await tick();
    expect(layout.outcome).toEqual({
      status: 'failed',
      reason: 'tooLarge',
      message: 'RangeError: Maximum call stack size exceeded',
    });
    expect(worker.terminated).toBe(false);
  });

  it('fails the running layout when the worker crashes and starts a new one for the next', async () => {
    const { client, starter, failed } = setup();
    const layout = track(client.layout(graph('a')));
    await tick();
    const crashed = onlyWorker(starter);
    crashed.handlers.onError('The layout worker failed: out of memory');
    await tick();
    expect(layout.outcome).toEqual({
      status: 'failed',
      reason: 'workerFailed',
      message: 'The layout worker failed: out of memory',
    });
    expect(failed).toHaveBeenCalledExactlyOnceWith('The layout worker failed: out of memory');
    expect(crashed.terminated).toBe(true);
    // Not restarted on its own: nothing waits.
    expect(client.workerStarts).toBe(1);
    track(client.layout(graph('b')));
    await tick();
    expect(client.workerStarts).toBe(2);
  });

  it('fails the waiting layout when the worker cannot start, and tries again for the next one', async () => {
    const { client, failed } = setup({ failWith: 'Fetching elkjs failed with HTTP status 404.' });
    const layout = track(client.layout(graph('a')));
    await tick();
    expect(layout.outcome).toEqual({
      status: 'failed',
      reason: 'workerFailed',
      message: 'Fetching elkjs failed with HTTP status 404.',
    });
    expect(failed).toHaveBeenCalledOnce();
    await tick(10_000);
    expect(client.workerStarts).toBe(1);
    track(client.layout(graph('b')));
    await tick();
    expect(client.workerStarts).toBe(2);
  });

  it('retries a failed start with the next layout, not with every prewarm', async () => {
    const { client, failed } = setup({ failWith: 'Fetching elkjs failed with HTTP status 404.' });
    // The host sends setBusy with every indexing progress update.
    for (let update = 0; update < 20; update++) {
      client.prewarm();
      await tick(100);
    }
    expect(client.workerStarts).toBe(1);
    expect(failed).toHaveBeenCalledOnce();
    const layout = track(client.layout(graph('a')));
    await tick();
    expect(layout.outcome).toMatchObject({ status: 'failed', reason: 'workerFailed' });
    expect(client.workerStarts).toBe(2);
    expect(failed).toHaveBeenCalledTimes(2);
    client.prewarm();
    await tick();
    expect(client.workerStarts).toBe(2);
  });

  it('treats a starter that rejects like a failed start', async () => {
    const failed = vi.fn();
    const client = new LayoutClient({
      startWorker: () => Promise.reject(new Error('starter bug')),
      onWorkerError: failed,
    });
    const layout = track(client.layout(graph('a')));
    await tick();
    expect(layout.outcome).toEqual({
      status: 'failed',
      reason: 'workerFailed',
      message: 'Error: starter bug',
    });
    expect(failed).toHaveBeenCalledExactlyOnceWith('Error: starter bug');
  });

  it('passes on CSP violations of the worker without disturbing the layout', async () => {
    const starter = fakeWorkerStarter({ autoAnswer: false });
    const violations: unknown[] = [];
    const client = new LayoutClient({
      startWorker: starter,
      onCspViolation: (violation) => violations.push(violation),
    });
    const layout = track(client.layout(graph('a')));
    await tick();
    const worker = onlyWorker(starter);
    const notice = { type: 'cspViolation', directive: 'script-src', blockedUri: 'eval' };
    worker.handlers.onMessage(notice);
    worker.handlers.onMessage({ type: 'cspViolation', directive: 7 });
    expect(violations).toEqual([notice]);
    worker.answer(worker.last('layout') ?? { type: 'ping', id: 0 });
    await tick();
    expect(layout.outcome).toMatchObject({ status: 'done' });
    client.dispose();
  });

  it('ignores answers of a replaced worker, unknown ids and malformed answers', async () => {
    const { client, starter } = setup();
    const layout = track(client.layout(graph('a')));
    await tick();
    const worker = onlyWorker(starter);
    const request = worker.last('layout');
    worker.handlers.onMessage({ type: 'layoutResult', id: 999, layoutMs: 1, graph: { id: 'x' } });
    worker.handlers.onMessage({
      type: 'layoutResult',
      id: request?.id,
      layoutMs: -1,
      graph: { id: 'x' },
    });
    worker.handlers.onMessage('garbage');
    await tick();
    expect(layout.outcome).toBeUndefined();
    // After a restart, the old worker's late answer is ignored as well.
    await tick(LAYOUT_TIMEOUT_MS);
    worker.handlers.onMessage({
      type: 'layoutResult',
      id: request?.id,
      layoutMs: 1,
      graph: { id: 'x' },
    });
    expect(layout.outcome).toMatchObject({ status: 'failed', reason: 'timeout' });
  });

  it('answers waiting and running callers with superseded and stops the worker on dispose', async () => {
    const { client, starter } = setup();
    const running = track(client.layout(graph('a')));
    await tick();
    const waiting = track(client.layout(graph('b')));
    client.dispose();
    await tick();
    expect(running.outcome).toEqual({ status: 'superseded' });
    expect(waiting.outcome).toEqual({ status: 'superseded' });
    expect(onlyWorker(starter).terminated).toBe(true);
    const later = track(client.layout(graph('c')));
    client.prewarm();
    await tick();
    expect(later.outcome).toEqual({ status: 'superseded' });
    expect(client.workerStarts).toBe(1);
    client.dispose();
  });

  it('aborts a start in progress on dispose and terminates a worker that still arrives', async () => {
    const { client, starter, ready } = setup();
    track(client.layout(graph('a')));
    client.dispose();
    expect(starter.signals[0]?.aborted).toBe(true);
    await tick();
    expect(ready).not.toHaveBeenCalled();
    expect(starter.workers.every((worker) => worker.terminated)).toBe(true);
  });
});
