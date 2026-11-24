import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { EngineConnection } from '../engineConnection';
import { AnalysisClient } from './analysisClient';
import { fileTooLargeDiagnostic } from './fileSet';
import { analysisRequest } from './requests';
import {
  MAX_BATCH_BYTES,
  MAX_BATCH_FILES,
  WorkspaceIndexer,
  planBatches,
  type IndexProgress,
} from './workspaceIndexer';

const MiB = 1024 * 1024;

describe('planBatches', () => {
  const files = (count: number, bytes: number) =>
    Array.from({ length: count }, (_, index) => ({ file: `/ws/m${String(index)}.py`, bytes }));

  it('splits at 250 files', () => {
    const batches = planBatches(files(2 * MAX_BATCH_FILES + 1, 10));
    expect(batches.map((batch) => batch.length)).toEqual([MAX_BATCH_FILES, MAX_BATCH_FILES, 1]);
  });

  it('splits at 4 MB of source and counts each file at most at the engine limit', () => {
    expect(planBatches(files(9, MiB / 2)).map((batch) => batch.length)).toEqual([8, 1]);
    // Larger files are skipped by the engine without reading; they cost no more than 1 MiB.
    expect(planBatches(files(5, 50 * MiB)).map((batch) => batch.length)).toEqual([4, 1]);
    expect(MAX_BATCH_BYTES).toBe(4 * MiB);
  });

  it('counts an overlay with all the bytes it sends', () => {
    const overlays = Array.from({ length: 3 }, (_, index) => ({
      file: `/ws/o${String(index)}.py`,
      bytes: 3 * MiB,
      overlay: true,
    }));
    expect(planBatches(overlays).map((batch) => batch.length)).toEqual([1, 1, 1]);
  });

  it('keeps file order and puts a file larger than the limit into a batch of its own', () => {
    const input = [
      { file: '/ws/a.py', bytes: 10 },
      { file: '/ws/big.py', bytes: MiB },
      { file: '/ws/b.py', bytes: 10 },
    ];
    const batches = planBatches(input, { files: 10, bytes: 100 });
    expect(batches.map((batch) => batch.map((entry) => entry.file))).toEqual([
      ['/ws/a.py'],
      ['/ws/big.py'],
      ['/ws/b.py'],
    ]);
    expect(planBatches([])).toEqual([]);
  });
});

const fakeEngine = fileURLToPath(new URL('../../../test/fixtures/fakeEngine.cjs', import.meta.url));
const IndexFiles = analysisRequest('python/indexFiles');
const ClassAnatomy = analysisRequest('python/classAnatomy');
const connections: EngineConnection[] = [];

afterEach(async () => {
  await Promise.all(connections.splice(0).map((connection) => connection.stop()));
});

async function setup(options: { timeoutMs?: number; batchFiles?: number } = {}) {
  const lines: string[] = [];
  const write = (message: string): void => {
    lines.push(message);
  };
  const logger = { trace: write, debug: write, info: write, warn: write, error: write };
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
    spawnProcess: ((_command: string, _args: readonly string[], spawnOptions: object) =>
      spawn(process.execPath, [fakeEngine, 'normal'], spawnOptions)) as unknown as typeof spawn,
  });
  connections.push(connection);
  const timeout = { ms: options.timeoutMs ?? 5_000 };
  const client = new AnalysisClient({
    engine: { ensureStarted: () => Promise.resolve(connection), timeoutMs: () => timeout.ms },
    settings: { get: () => undefined },
    notifier: { notify: () => undefined },
    log: logger,
  });
  const indexer = new WorkspaceIndexer(client, IndexFiles, {
    limits: { files: options.batchFiles ?? 3, bytes: MAX_BATCH_BYTES },
    sizeOf: () => Promise.resolve(100),
  });
  const events = (prefix: string) =>
    lines.filter((line) => line.startsWith(`engine: ${prefix}`)).map((line) => line.slice(8));
  return { client, indexer, lines, timeout, events };
}

const files = (...names: string[]) => names.map((name) => `/ws/${name}`);

describe('WorkspaceIndexer', () => {
  it('indexes in batches, reports progress and reuses summaries on the next run', async () => {
    const { indexer, events } = await setup();
    const progress: IndexProgress[] = [];
    const input = {
      root: '/ws',
      files: files('a.py', 'b.py', 'c.py', 'd.py', 'e.py', 'f.py', 'g.py'),
      overlays: [{ file: '/ws/b.py', text: 'dirty = True\n' }],
    };
    const first = await indexer.index(input, {
      userAction: false,
      onProgress: (entry) => progress.push(entry),
    }).outcome;
    expect(first).toEqual({ status: 'ok', files: 7, parsed: 7, reused: 0, diagnostics: [] });
    expect(progress.map((entry) => entry.done)).toEqual([0, 3, 6, 7]);
    expect(progress.every((entry) => entry.total === 7 && entry.root === '/ws')).toBe(true);
    expect(events('batch')).toEqual([
      'batch 3 files 1 overlays',
      'batch 3 files 0 overlays',
      'batch 1 files 0 overlays',
    ]);
    const second = await indexer.index(input, { userAction: false }).outcome;
    expect(second).toMatchObject({ status: 'ok', parsed: 0, reused: 7 });
  }, 15_000);

  it('does not index a dirty document above the engine limit, which it reports', async () => {
    const { indexer, events } = await setup();
    const size = 1024 * 1024 + 1;
    const outcome = await indexer.index(
      {
        root: '/ws',
        files: files('a.py', 'huge.py'),
        overlays: [{ file: '/ws/huge.py', text: 'h'.repeat(size) }],
      },
      { userAction: false },
    ).outcome;
    expect(outcome).toEqual({
      status: 'ok',
      files: 1,
      parsed: 1,
      reused: 0,
      diagnostics: [fileTooLargeDiagnostic('/ws/huge.py', size)],
    });
    expect(events('batch')).toEqual(['batch 1 files 0 overlays']);
  }, 15_000);

  it('resumes from the summaries the engine kept when a batch timed out', async () => {
    const { indexer, timeout } = await setup({ timeoutMs: 300, batchFiles: 2 });
    const input = {
      root: '/ws',
      files: files('a.py', 'b.py', 'c.py', 'wait-800.py'),
      overlays: [],
    };
    const failed = await indexer.index(input, { userAction: false }).outcome;
    expect(failed).toMatchObject({ status: 'failed', failure: { kind: 'timeout' }, done: 2 });
    timeout.ms = 5_000;
    // c.py was indexed before the cancellation stopped the second batch.
    const retried = await indexer.index(input, { userAction: false }).outcome;
    expect(retried).toEqual({ status: 'ok', files: 4, parsed: 1, reused: 3, diagnostics: [] });
  }, 15_000);

  it('lets foreground requests go between and before the batches', async () => {
    const { client, indexer, events } = await setup({ batchFiles: 1 });
    const run = indexer.index(
      { root: '/ws', files: files('wait-300.py', 'two.py', 'three.py'), overlays: [] },
      { userAction: false },
    );
    await expect.poll(() => events('start python/indexFiles')).toHaveLength(1);
    const foreground = client.request({
      type: ClassAnatomy,
      key: { owner: 'panel', view: 'classAnatomy' },
      priority: 'foreground',
      userAction: true,
      params: () => ({ source: { file: '/ws/command.py' } }),
    });
    await expect(foreground.outcome).resolves.toMatchObject({ status: 'ok' });
    await expect(run.outcome).resolves.toMatchObject({ status: 'ok', files: 3, parsed: 3 });
    const order = events('start').map((line) => line.split(' ')[1]);
    // The first batch was cancelled for the foreground request and ran again afterwards.
    expect(order).toEqual([
      'python/indexFiles',
      'python/classAnatomy',
      'python/indexFiles',
      'python/indexFiles',
      'python/indexFiles',
    ]);
  }, 15_000);

  it('drops a run that a newer run of the same folder or its owner replaced', async () => {
    const { indexer } = await setup({ batchFiles: 1 });
    const input = { root: '/ws', files: files('wait-300.py', 'two.py'), overlays: [] };
    const old = indexer.index(input, { userAction: false });
    const newer = indexer.index(input, { userAction: false });
    await expect(old.outcome).resolves.toEqual({ status: 'dropped', reason: 'superseded' });
    await expect(newer.outcome).resolves.toMatchObject({ status: 'ok', files: 2 });
    const cancelled = indexer.index(input, { userAction: false });
    cancelled.cancel();
    await expect(cancelled.outcome).resolves.toEqual({ status: 'dropped', reason: 'cancelled' });
  }, 15_000);

  it('stops at a failed batch and keeps going for other folders', async () => {
    const { indexer } = await setup({ batchFiles: 1 });
    const failed = await indexer.index(
      { root: '/ws', files: files('one.py', 'error.py', 'three.py'), overlays: [] },
      { userAction: false },
    ).outcome;
    expect(failed).toMatchObject({ status: 'failed', failure: { kind: 'engineError' }, done: 1 });
    const other = await indexer.index(
      { root: '/other', files: ['/other/x.py'], overlays: [] },
      { userAction: false },
    ).outcome;
    expect(other).toMatchObject({ status: 'ok', parsed: 1 });
  }, 15_000);
});
