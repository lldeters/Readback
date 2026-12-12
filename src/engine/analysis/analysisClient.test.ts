import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as vscode from 'vscode';
import type { Diagnostic, GraphDocument } from '../../shared/generated/graph';
import { nullLogger } from '../../util/log';
import { EngineConnection, type EngineLaunchOptions } from '../engineConnection';
import type { ResolutionResult } from '../interpreter/types';
import { RestartPolicy } from '../restartPolicy';
import {
  DEFAULT_HOPS_SETTING,
  MAX_NODES_SETTING,
  RULES_FILE_SETTING,
  TIMEOUT_SETTING,
  USE_JEDI_SETTING,
} from '../settings';
import type { AnalysisConnection, AnalysisOutcome, SettingsChange } from './analysisClient';
import type { AnalysisFailure } from './failureState';
import { analysisRequest } from './requests';
import type { RulesFileProblem, RulesFileRestriction } from './rulesFile';

interface Notification {
  readonly kind: 'error' | 'warning' | 'information';
  readonly message: string;
  readonly actions: readonly string[];
}

interface MockState {
  notifications: Notification[];
  /** The action the next notification answers with. */
  answer: string | undefined;
  executed: string[];
}

const mock = vi.hoisted((): MockState => ({ notifications: [], answer: undefined, executed: [] }));

vi.mock('vscode', async () => {
  const stub = await vi.importActual<typeof import('../../../test/stubs/vscode')>('vscode');
  const show =
    (kind: Notification['kind']) =>
    (message: string, ...rest: unknown[]) => {
      mock.notifications.push({
        kind,
        message,
        actions: rest.filter((item): item is string => typeof item === 'string'),
      });
      return Promise.resolve(mock.answer);
    };
  return {
    ...stub,
    window: {
      ...stub.window,
      showErrorMessage: show('error'),
      showWarningMessage: show('warning'),
      showInformationMessage: show('information'),
    },
    commands: {
      ...stub.commands,
      executeCommand: (command: string) => {
        mock.executed.push(command);
        return Promise.resolve(undefined);
      },
    },
  };
});

// Its CommonJS build requires the real vscode module.
vi.mock('@vscode/python-extension', () => ({
  PythonExtension: { api: () => Promise.reject(new Error('not installed')) },
}));

const { EngineService } = await import('../engineService');
const { AnalysisClient, MAX_REQUEST_BYTES } = await import('./analysisClient');
const { FailureNotifications } = await import('./editorAdapters');

const fakeEngine = fileURLToPath(new URL('../../../test/fixtures/fakeEngine.cjs', import.meta.url));
const ClassAnatomy = analysisRequest('python/classAnatomy');
const CallGraph = analysisRequest('python/callGraph');

const interpreter: ResolutionResult = {
  trusted: true,
  blockedBySetting: false,
  attempts: [],
  interpreter: {
    candidate: { source: 'path', command: '/usr/bin/python3', prefixArgs: [] },
    probe: {
      executable: '/usr/bin/python3',
      version: [3, 12, 3],
      releaseLevel: 'final',
      implementation: 'cpython',
      platform: 'linux',
      bits64: true,
    },
  },
};
const noInterpreter: ResolutionResult = {
  trusted: true,
  blockedBySetting: false,
  attempts: [],
  interpreter: undefined,
};

let scratch: string;

beforeEach(async () => {
  scratch = await mkdtemp(path.join(os.tmpdir(), 'hearback-analysis-'));
  // The engine's working directory.
  await mkdir(path.join(scratch, 'extension', 'engine'), { recursive: true });
  mock.notifications = [];
  mock.answer = undefined;
  mock.executed = [];
});

interface Harness {
  readonly client: InstanceType<typeof AnalysisClient>;
  readonly service: InstanceType<typeof EngineService>;
  readonly connections: EngineConnection[];
  readonly lines: string[];
  readonly values: Map<string, unknown>;
  timeoutMs: number;
  resolution: ResolutionResult;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  for (const harness of harnesses.splice(0)) {
    harness.client.dispose();
    await harness.service.shutdown();
  }
  await rm(scratch, { recursive: true, force: true });
});

function harness(restartPolicy?: RestartPolicy): Harness {
  const lines: string[] = [];
  const write = (message: string): void => {
    lines.push(message);
  };
  const log = {
    logLevel: vscode.LogLevel.Info,
    onDidChangeLogLevel: new vscode.EventEmitter<vscode.LogLevel>().event,
    trace: write,
    debug: write,
    info: write,
    warn: write,
    error: write,
    show: () => undefined,
  };
  const context = {
    extensionUri: vscode.Uri.file(path.join(scratch, 'extension')),
    globalStorageUri: vscode.Uri.file(path.join(scratch, 'storage')),
    globalState: {
      get: (_key: string, fallback: unknown) => fallback,
      update: () => Promise.resolve(),
    },
    extension: { id: 'lldeters.hearback', packageJSON: { version: '0.0.1' } },
  };
  const connections: EngineConnection[] = [];
  const created = {
    lines,
    connections,
    values: new Map<string, unknown>(),
    timeoutMs: 5_000,
    resolution: interpreter,
  } as Harness;
  const service = new EngineService(context as never, log as never, {
    resolveInterpreter: () => Promise.resolve(created.resolution),
    startConnection: async (options: EngineLaunchOptions) => {
      const connection = await EngineConnection.start({
        ...options,
        spawnProcess: ((_command: string, _args: readonly string[], spawnOptions: object) =>
          spawn(process.execPath, [fakeEngine, 'normal'], spawnOptions)) as unknown as typeof spawn,
      });
      connections.push(connection);
      return connection;
    },
    restartPolicy:
      restartPolicy ??
      new RestartPolicy({ baseDelayMs: 20, maxDelayMs: 100, maxCrashes: 5, windowMs: 60_000 }),
    interpreterChangeDebounceMs: 20,
  });
  const client = new AnalysisClient({
    engine: {
      ensureStarted: (options) => service.ensureStarted(options),
      timeoutMs: () => created.timeoutMs,
    },
    settings: { get: (key) => created.values.get(key) },
    notifier: new FailureNotifications(log as never),
    log,
  });
  Object.assign(created, { client, service });
  harnesses.push(created);
  return created;
}

function classAnatomy(
  target: Harness,
  file: string,
  options: { owner?: string; userAction?: boolean; priority?: 'foreground' | 'background' } = {},
) {
  return target.client.request({
    type: ClassAnatomy,
    key: { owner: options.owner ?? 'panel', view: 'classAnatomy', root: '/ws', file },
    priority: options.priority ?? 'foreground',
    userAction: options.userAction ?? false,
    params: () => ({ source: { file: `/ws/${file}` } }),
  });
}

function label(outcome: AnalysisOutcome<GraphDocument>): string | undefined {
  return outcome.status === 'ok' ? outcome.result.nodes[0]?.label : undefined;
}

function engineEvents(target: Harness, event: string): string[] {
  const prefix = `engine: ${event} python/classAnatomy `;
  return target.lines
    .filter((line) => line.startsWith(prefix))
    .map((line) => line.slice(prefix.length).split(' ')[0] ?? '');
}

describe('AnalysisClient with the fake engine', () => {
  it('drops a superseded request at once and ignores its late result', async () => {
    const target = harness();
    const old = classAnatomy(target, 'slow-400.py', { owner: 'panel' });
    await expect.poll(() => engineEvents(target, 'start')).toEqual(['slow-400.py']);
    const fresh = target.client.request({
      type: ClassAnatomy,
      key: { owner: 'panel', view: 'classAnatomy', root: '/ws', file: 'slow-400.py' },
      priority: 'foreground',
      userAction: false,
      params: () => ({ source: { file: '/ws/fresh.py' } }),
    });
    await expect(old.outcome).resolves.toEqual({ status: 'dropped', reason: 'superseded' });
    // The engine still answers the old request after its slow call, then gets the new one.
    const outcome = await fresh.outcome;
    expect(label(outcome)).toBe('fresh.py');
    expect(engineEvents(target, 'start')).toEqual(['slow-400.py', 'fresh.py']);
  }, 15_000);

  it('cancels queued requests before they are sent and in-flight ones in the engine', async () => {
    const target = harness();
    const running = classAnatomy(target, 'wait-5000.py', { owner: 'panel' });
    const queued = classAnatomy(target, 'queued.py', { owner: 'tree' });
    await expect.poll(() => engineEvents(target, 'start')).toEqual(['wait-5000.py']);
    queued.cancel();
    await expect(queued.outcome).resolves.toEqual({ status: 'dropped', reason: 'cancelled' });
    // A closed panel drops all of its requests.
    target.client.cancelOwner('panel');
    await expect(running.outcome).resolves.toEqual({ status: 'dropped', reason: 'cancelled' });
    await expect.poll(() => engineEvents(target, 'cancelled')).toEqual(['wait-5000.py']);
    expect(engineEvents(target, 'request')).toEqual(['wait-5000.py']);
    expect(mock.notifications).toEqual([]);
  }, 15_000);

  it('starts the deadline at dispatch, not when the request was queued', async () => {
    const target = harness();
    target.timeoutMs = 400;
    const first = classAnatomy(target, 'slow-300.py', { owner: 'one' });
    const second = classAnatomy(target, 'wait-250.py', { owner: 'two' });
    const outcomes = await Promise.all([first.outcome, second.outcome]);
    // The second request waited 300 ms in the queue and took 250 ms: 550 ms after it was queued.
    expect(outcomes.map((outcome) => outcome.status)).toEqual(['ok', 'ok']);
  }, 15_000);

  it('cancels at the deadline, kills the engine 2 s later and reports a timeout', async () => {
    const target = harness();
    target.timeoutMs = 300;
    const started = Date.now();
    const outcome = await classAnatomy(target, 'hang.py').outcome;
    expect(outcome).toMatchObject({
      status: 'failed',
      failure: { kind: 'timeout', timeoutMs: 300, requestFailure: { engineKilled: true } },
    });
    expect(Date.now() - started).toBeGreaterThanOrEqual(2_250);
    await expect(target.connections[0]?.exited).resolves.toMatchObject({
      expected: false,
      hung: true,
    });
    target.timeoutMs = 5_000;
    const next = await classAnatomy(target, 'after.py').outcome;
    expect(label(next)).toBe('after.py');
    expect(target.service.status().pid).not.toBe(target.connections[0]?.pid);
  }, 15_000);

  it('reports a cooperative timeout without killing the engine', async () => {
    const target = harness();
    target.timeoutMs = 200;
    const outcome = await classAnatomy(target, 'wait-5000.py').outcome;
    expect(outcome).toMatchObject({
      status: 'failed',
      failure: { kind: 'timeout', requestFailure: { engineKilled: false } },
    });
    expect(target.connections[0]?.isRunning).toBe(true);
  }, 15_000);

  it('reports a crash, and the next request uses the restarted engine', async () => {
    const target = harness();
    const before = await classAnatomy(target, 'before.py').outcome;
    expect(label(before)).toBe('before.py');
    const crashed = await classAnatomy(target, 'crash.py').outcome;
    expect(crashed).toMatchObject({ status: 'failed', failure: { kind: 'crashed' } });
    const after = await classAnatomy(target, 'after.py').outcome;
    expect(label(after)).toBe('after.py');
    expect(target.connections.length).toBeGreaterThanOrEqual(2);
    expect(target.service.status().pid).not.toBe(target.connections[0]?.pid);
  }, 15_000);

  it('returns analysis problems as diagnostics of a result, engine errors as failures', async () => {
    const target = harness();
    const syntax = await classAnatomy(target, 'syntax.py').outcome;
    expect(syntax).toMatchObject({
      status: 'ok',
      result: { diagnostics: [{ code: 'syntax-error', args: { detail: "expected ':'" } }] },
    });
    const error = await classAnatomy(target, 'error.py').outcome;
    expect(error).toMatchObject({
      status: 'failed',
      failure: { kind: 'engineError', requestFailure: { code: -32603 } },
    });
  }, 15_000);

  it('does not restart a crash-looping engine for background work, but for a user action', async () => {
    const target = harness(
      new RestartPolicy({
        baseDelayMs: 60_000,
        maxDelayMs: 60_000,
        maxCrashes: 1,
        windowMs: 60_000,
      }),
    );
    await classAnatomy(target, 'crash.py').outcome;
    await classAnatomy(target, 'crash.py').outcome;
    await expect.poll(() => target.service.status().failure?.kind).toBe('crashLoop');
    const background = await classAnatomy(target, 'ok.py', { priority: 'background' }).outcome;
    expect(background).toMatchObject({ status: 'failed', failure: { kind: 'crashLoop' } });
    expect(target.connections).toHaveLength(2);
    const user = await classAnatomy(target, 'ok.py', { userAction: true }).outcome;
    expect(label(user)).toBe('ok.py');
    expect(target.connections).toHaveLength(3);
  }, 15_000);
});

describe('notifications (P1-018)', () => {
  it('never shows one for background work', async () => {
    const target = harness();
    target.resolution = noInterpreter;
    const missing = await classAnatomy(target, 'a.py', { priority: 'background' }).outcome;
    expect(missing).toMatchObject({ status: 'failed', failure: { kind: 'noInterpreter' } });
    target.resolution = interpreter;
    target.timeoutMs = 200;
    const slow = await classAnatomy(target, 'wait-5000.py', { priority: 'background' }).outcome;
    expect(slow).toMatchObject({ status: 'failed', failure: { kind: 'timeout' } });
    target.timeoutMs = 5_000;
    const crashed = await classAnatomy(target, 'crash.py', { priority: 'background' }).outcome;
    expect(crashed).toMatchObject({ status: 'failed', failure: { kind: 'crashed' } });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mock.notifications).toEqual([]);
  }, 15_000);

  it('shows exactly one, with its actions, for a failed user action', async () => {
    const target = harness();
    target.resolution = noInterpreter;
    await classAnatomy(target, 'a.py', { userAction: true }).outcome;
    await expect.poll(() => mock.notifications).toHaveLength(1);
    expect(mock.notifications[0]).toMatchObject({
      kind: 'error',
      actions: ['Select Interpreter…', 'Show Log'],
    });

    target.resolution = interpreter;
    target.timeoutMs = 200;
    let retried = 0;
    mock.answer = 'Retry';
    await target.client.request({
      type: ClassAnatomy,
      key: { owner: 'panel', view: 'classAnatomy' },
      priority: 'foreground',
      userAction: true,
      params: () => ({ source: { file: '/ws/wait-5000.py' } }),
      retry: () => {
        retried += 1;
      },
    }).outcome;
    await expect.poll(() => mock.notifications).toHaveLength(2);
    expect(mock.notifications[1]).toEqual({
      kind: 'error',
      message: 'The Hearback analysis did not finish within 200 ms (hearback.engine.timeoutMs).',
      actions: ['Retry', 'Show Log'],
    });
    await expect.poll(() => retried).toBe(1);
  }, 15_000);

  it('shows none for a cancelled user action', async () => {
    const target = harness();
    const request = classAnatomy(target, 'wait-5000.py', { userAction: true });
    await expect.poll(() => engineEvents(target, 'start')).toEqual(['wait-5000.py']);
    request.cancel();
    await expect(request.outcome).resolves.toMatchObject({ status: 'dropped' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(mock.notifications).toEqual([]);
  }, 15_000);

  it('lets background work start the engine again once the restart policy is reset', async () => {
    const target = harness(
      new RestartPolicy({
        baseDelayMs: 60_000,
        maxDelayMs: 60_000,
        maxCrashes: 0,
        windowMs: 60_000,
      }),
    );
    await classAnatomy(target, 'crash.py').outcome;
    await expect.poll(() => target.service.status().failure?.kind).toBe('crashLoop');
    expect(target.service.status()).toMatchObject({ state: 'failed', recentCrashes: 1 });
    // hearback._test.resetRestartPolicy, so that kill tests leave later suites a usable engine.
    target.service.resetRestartPolicy();
    expect(target.service.status()).toMatchObject({ state: 'idle', recentCrashes: 0 });
    const outcome = await classAnatomy(target, 'ok.py', { priority: 'background' }).outcome;
    expect(label(outcome)).toBe('ok.py');
    expect(mock.notifications).toEqual([]);
  }, 15_000);
});

/** A connection that records what the client sends. */
function recordingEngine() {
  const sent: { method: string; params: Record<string, unknown> }[] = [];
  const connection: AnalysisConnection = {
    request: (type, params) => {
      sent.push({ method: type.method, params: params as Record<string, unknown> });
      const document: GraphDocument = {
        schemaVersion: 2,
        view: 'callGraph',
        nodes: [],
        edges: [],
        diagnostics: [],
        meta: { engineVersion: '0.0.1', durationMs: 0 },
      };
      return Promise.resolve(document as never);
    },
  };
  return { sent, connection };
}

describe('live settings (P1-125)', () => {
  function client(
    values: Map<string, unknown>,
    rulesProblemText?: (problem: RulesFileProblem) => string,
    maxRequestBytes?: number,
    rulesRestriction?: () => RulesFileRestriction | undefined,
  ) {
    const { sent, connection } = recordingEngine();
    const lines: string[] = [];
    const write = (message: string): void => {
      lines.push(message);
    };
    const analysis = new AnalysisClient({
      engine: { ensureStarted: () => Promise.resolve(connection), timeoutMs: () => 1_000 },
      settings: { get: (key) => values.get(key) },
      notifier: { notify: () => undefined },
      log: { trace: write, debug: write, info: write, warn: write, error: write },
      ...(rulesProblemText ? { rulesProblemText } : {}),
      ...(maxRequestBytes === undefined ? {} : { maxRequestBytes }),
      ...(rulesRestriction === undefined ? {} : { rulesRestriction }),
    });
    const callGraph = () =>
      analysis.request({
        type: CallGraph,
        key: { owner: 'panel', view: 'callGraph' },
        priority: 'foreground',
        userAction: false,
        folder: scratch,
        params: (settings) => ({
          source: { file: path.join(scratch, 'a.py') },
          position: { line: 0, character: 0 },
          hops: settings.defaultHops,
          direction: 'outgoing' as const,
          workspace: { root: scratch, files: [] },
        }),
      }).outcome;
    return { analysis, sent, lines, callGraph };
  }

  it('applies useJedi, maxNodes, defaultHops and rulesFile to the next request', async () => {
    const values = new Map<string, unknown>();
    const { analysis, sent, lines, callGraph } = client(values);
    const changes: SettingsChange[] = [];
    analysis.onDidChangeSettings((change) => changes.push(change));

    await callGraph();
    expect(sent[0]?.params).toMatchObject({ hops: 2, options: { useJedi: true, maxNodes: 300 } });
    expect(sent[0]?.params.options).not.toHaveProperty('sideEffectRules');

    await writeFile(path.join(scratch, 'rules.json'), '{"secret": "never logged"}');
    values.set('engine.useJedi', false);
    values.set('graph.maxNodes', 120);
    values.set('graph.defaultHops', 4);
    values.set('sideEffects.rulesFile', 'rules.json');
    const changed = new Set([
      USE_JEDI_SETTING,
      MAX_NODES_SETTING,
      DEFAULT_HOPS_SETTING,
      RULES_FILE_SETTING,
    ]);
    analysis.configurationChanged((setting) => changed.has(setting));
    expect(changes).toEqual([
      { settings: [USE_JEDI_SETTING, MAX_NODES_SETTING, DEFAULT_HOPS_SETTING, RULES_FILE_SETTING] },
    ]);

    await callGraph();
    expect(sent[1]?.params).toMatchObject({
      hops: 4,
      options: {
        useJedi: false,
        maxNodes: 120,
        sideEffectRules: {
          path: path.join(scratch, 'rules.json'),
          text: '{"secret": "never logged"}',
        },
      },
    });

    // Each setting on its own, as the configuration-change events of VS Code report them.
    for (const [setting, key, value] of [
      [USE_JEDI_SETTING, 'engine.useJedi', true],
      [MAX_NODES_SETTING, 'graph.maxNodes', 999],
      [DEFAULT_HOPS_SETTING, 'graph.defaultHops', 1],
      [RULES_FILE_SETTING, 'sideEffects.rulesFile', ''],
    ] as const) {
      values.set(key, value);
      analysis.configurationChanged((affected) => affected === setting);
      expect(changes.at(-1)).toEqual({ settings: [setting] });
    }
    await callGraph();
    expect(sent[2]?.params).toMatchObject({ hops: 1, options: { useJedi: true, maxNodes: 999 } });
    expect(sent[2]?.params.options).not.toHaveProperty('sideEffectRules');
    expect(lines.join('\n')).not.toContain('never logged');
    analysis.dispose();
  });

  it('ignores changes of other settings', () => {
    const { analysis } = client(new Map());
    const changes: SettingsChange[] = [];
    analysis.onDidChangeSettings((change) => changes.push(change));
    analysis.configurationChanged((setting) => setting === TIMEOUT_SETTING);
    expect(changes).toEqual([]);
    analysis.dispose();
  });

  it('clamps values outside the manifest bounds', async () => {
    const values = new Map<string, unknown>([
      ['graph.maxNodes', 1],
      ['graph.defaultHops', 50],
      ['engine.useJedi', 'yes'],
    ]);
    const { analysis, sent, callGraph } = client(values);
    await callGraph();
    expect(sent[0]?.params).toMatchObject({ hops: 10, options: { useJedi: true, maxNodes: 50 } });
    analysis.dispose();
  });

  it('sends the request without user rules when the rules file is unusable', async () => {
    const values = new Map<string, unknown>([['sideEffects.rulesFile', 'missing.json']]);
    const { analysis, sent, callGraph } = client(values);
    const outcome = await callGraph();
    expect(outcome).toMatchObject({
      status: 'ok',
      hostDiagnostics: [
        {
          code: 'rules-file-invalid',
          args: { path: path.join(scratch, 'missing.json'), detail: 'The file does not exist.' },
        },
      ],
    });
    expect(sent[0]?.params.options).not.toHaveProperty('sideEffectRules');
    analysis.dispose();
  });

  it('gives a rules-file problem its detail in the display language, the log English', async () => {
    const values = new Map<string, unknown>([['sideEffects.rulesFile', 'missing.json']]);
    const { analysis, lines, callGraph } = client(values, (problem) => `«${problem.reason}»`);
    const file = path.join(scratch, 'missing.json');
    await expect(callGraph()).resolves.toMatchObject({
      status: 'ok',
      hostDiagnostics: [
        {
          code: 'rules-file-invalid',
          message: `The side-effect rules file ${file} cannot be used: The file does not exist. The built-in rules still apply.`,
          args: { path: file, detail: '«notFound»' },
        },
      ],
    });
    expect(lines.filter((line) => line.startsWith('Side-effect rules not used'))).toEqual([
      `Side-effect rules not used: The side-effect rules file ${file} cannot be used: The file does not exist. The built-in rules still apply.`,
    ]);
    analysis.dispose();
  });

  // Owner decision of 2026-12-06 (D-M4-7, ADR 014).
  it('ignores a rules file the untrusted workspace controls, and says so', async () => {
    await writeFile(path.join(scratch, 'rules.json'), '{"version": 1}');
    const values = new Map<string, unknown>([['sideEffects.rulesFile', 'rules.json']]);
    let trusted = false;
    const { analysis, sent, lines, callGraph } = client(values, undefined, undefined, () =>
      trusted ? undefined : { workspaceFolders: [scratch] },
    );
    const detail =
      'In Restricted Mode, a rules file inside the workspace or given as a relative path is ignored.';
    await expect(callGraph()).resolves.toMatchObject({
      status: 'ok',
      hostDiagnostics: [{ code: 'rules-file-invalid', args: { path: 'rules.json', detail } }],
    });
    expect(sent[0]?.params.options).not.toHaveProperty('sideEffectRules');
    expect(lines).toContain(
      `Side-effect rules not used: The side-effect rules file rules.json cannot be used: ${detail} The built-in rules still apply.`,
    );
    // Once the workspace is trusted, the next request reads the file.
    trusted = true;
    await expect(callGraph()).resolves.toMatchObject({ status: 'ok', hostDiagnostics: [] });
    expect(sent[1]?.params.options).toMatchObject({
      sideEffectRules: { path: path.join(scratch, 'rules.json'), text: '{"version": 1}' },
    });
    analysis.dispose();
  });

  it('does not send a request whose params exceed the size limit', async () => {
    const { analysis, sent, callGraph } = client(new Map(), undefined, 100);
    const outcome = await callGraph();
    expect(outcome).toMatchObject({
      status: 'failed',
      failure: { kind: 'engineError', tooLarge: { limit: 100 } },
    });
    expect(sent).toEqual([]);
    expect(MAX_REQUEST_BYTES).toBe(48 * 1024 * 1024);
    analysis.dispose();
  });

  it('reports its queue for the test commands', () => {
    const { analysis } = client(new Map());
    expect(analysis.state()).toEqual({
      inFlight: undefined,
      busy: false,
      queued: [],
      preparing: [],
    });
    analysis.dispose();
  });
});

describe('preparing a request (outside the engine slot)', () => {
  interface Deferred<T> {
    readonly promise: Promise<T>;
    resolve(value: T): void;
    reject(error: unknown): void;
  }

  function deferred<T>(): Deferred<T> {
    let resolve: (value: T) => void = () => undefined;
    let reject: (error: unknown) => void = () => undefined;
    const promise = new Promise<T>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    return { promise, resolve, reject };
  }

  /** An engine whose answers the test releases one by one. */
  function heldEngine() {
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    const answers: Deferred<unknown>[] = [];
    const connection: AnalysisConnection = {
      request: (type, params) => {
        sent.push({ method: type.method, params: params as Record<string, unknown> });
        const answer = deferred<unknown>();
        answers.push(answer);
        return answer.promise as never;
      },
    };
    const notified: AnalysisFailure[] = [];
    const analysis = new AnalysisClient({
      engine: { ensureStarted: () => Promise.resolve(connection), timeoutMs: () => 1_000 },
      settings: { get: () => undefined },
      notifier: {
        notify: (failure) => {
          notified.push(failure);
        },
      },
      log: nullLogger,
    });
    const document = (view: GraphDocument['view']): GraphDocument => ({
      schemaVersion: 2,
      view,
      nodes: [],
      edges: [],
      diagnostics: [],
      meta: { engineVersion: '0.0.1', durationMs: 0 },
    });
    return { analysis, sent, answers, notified, document };
  }

  const tooLarge: Diagnostic = {
    severity: 'error',
    code: 'file-too-large',
    message: 'The file is too large to analyze.',
    args: { size: 2_000_000, limit: 1_048_576 },
    file: '/ws/big.py',
  };

  async function flush(): Promise<void> {
    for (let index = 0; index < 10; index++) {
      await Promise.resolve();
    }
  }

  it('builds the params from what prepare gathered and keeps its diagnostics', async () => {
    const { analysis, sent, answers, document } = heldEngine();
    const handle = analysis.request({
      type: ClassAnatomy,
      key: { owner: 'panel', view: 'classAnatomy' },
      priority: 'foreground',
      userAction: false,
      prepare: () => Promise.resolve({ files: ['/ws/a.py'], diagnostics: [tooLarge] }),
      params: (_settings, prepared) => ({
        source: { file: '/ws/a.py' },
        workspace: { root: '/ws', files: prepared.files },
      }),
      hostDiagnostics: (prepared) => prepared.diagnostics,
    });
    await flush();
    expect(sent[0]?.params.workspace).toEqual({ root: '/ws', files: ['/ws/a.py'] });
    answers[0]?.resolve(document('classAnatomy'));
    await expect(handle.outcome).resolves.toMatchObject({
      status: 'ok',
      hostDiagnostics: [tooLarge],
    });
    analysis.dispose();
  });

  it('prepares while another request is in flight, and queues behind it', async () => {
    const { analysis, sent, answers, document } = heldEngine();
    const first = analysis.request({
      type: ClassAnatomy,
      key: { owner: 'panel', view: 'classAnatomy', file: '/ws/a.py' },
      priority: 'foreground',
      userAction: false,
      params: () => ({ source: { file: '/ws/a.py' } }),
    });
    await flush();
    let prepared = false;
    const second = analysis.request({
      type: ClassAnatomy,
      key: { owner: 'tree', view: 'classAnatomy', file: '/ws/b.py' },
      priority: 'foreground',
      userAction: false,
      prepare: () => {
        prepared = true;
        return Promise.resolve('/ws/b.py');
      },
      params: (_settings, file) => ({ source: { file } }),
    });
    await flush();
    expect(prepared).toBe(true);
    expect(sent).toHaveLength(1);
    expect(analysis.state().queued).toHaveLength(1);
    answers[0]?.resolve(document('classAnatomy'));
    await expect(first.outcome).resolves.toMatchObject({ status: 'ok' });
    await flush();
    expect(sent.map(({ params }) => params.source)).toEqual([
      { file: '/ws/a.py' },
      { file: '/ws/b.py' },
    ]);
    answers[1]?.resolve(document('classAnatomy'));
    await expect(second.outcome).resolves.toMatchObject({ status: 'ok' });
    analysis.dispose();
  });

  it('drops a preparing request that a newer one of its key replaces', async () => {
    const { analysis, sent, answers, document } = heldEngine();
    const gathering = deferred<string>();
    let token: { isCancellationRequested: boolean } | undefined;
    const old = analysis.request({
      type: ClassAnatomy,
      key: { owner: 'panel', view: 'classAnatomy' },
      priority: 'foreground',
      userAction: false,
      prepare: (cancellation) => {
        token = cancellation;
        return gathering.promise;
      },
      params: (_settings, file) => ({ source: { file } }),
    });
    expect(analysis.state().preparing).toHaveLength(1);
    const newer = analysis.request({
      type: ClassAnatomy,
      key: { owner: 'panel', view: 'classAnatomy' },
      priority: 'foreground',
      userAction: false,
      params: () => ({ source: { file: '/ws/new.py' } }),
    });
    await expect(old.outcome).resolves.toEqual({ status: 'dropped', reason: 'superseded' });
    expect(token?.isCancellationRequested).toBe(true);
    // Its late preparation is ignored.
    gathering.resolve('/ws/old.py');
    await flush();
    expect(sent.map(({ params }) => params.source)).toEqual([{ file: '/ws/new.py' }]);
    answers[0]?.resolve(document('classAnatomy'));
    await expect(newer.outcome).resolves.toMatchObject({ status: 'ok' });
    expect(analysis.state().preparing).toEqual([]);
    analysis.dispose();
  });

  it('replaces the queued request of its key at once, before it is sent', async () => {
    const { analysis, sent, answers, document } = heldEngine();
    const blocker = analysis.request({
      type: ClassAnatomy,
      key: { owner: 'index', view: 'indexFiles' },
      priority: 'foreground',
      userAction: false,
      params: () => ({ source: { file: '/ws/blocker.py' } }),
    });
    await flush();
    const queued = analysis.request({
      type: ClassAnatomy,
      key: { owner: 'panel', view: 'classAnatomy' },
      priority: 'foreground',
      userAction: false,
      params: () => ({ source: { file: '/ws/stale.py' } }),
    });
    const gathering = deferred<string>();
    const newer = analysis.request({
      type: ClassAnatomy,
      key: { owner: 'panel', view: 'classAnatomy' },
      priority: 'foreground',
      userAction: false,
      prepare: () => gathering.promise,
      params: (_settings, file) => ({ source: { file } }),
    });
    await expect(queued.outcome).resolves.toEqual({ status: 'dropped', reason: 'superseded' });
    answers[0]?.resolve(document('classAnatomy'));
    await expect(blocker.outcome).resolves.toMatchObject({ status: 'ok' });
    await flush();
    expect(sent).toHaveLength(1);
    gathering.resolve('/ws/fresh.py');
    await flush();
    expect(sent.map(({ params }) => params.source)).toEqual([
      { file: '/ws/blocker.py' },
      { file: '/ws/fresh.py' },
    ]);
    answers[1]?.resolve(document('classAnatomy'));
    await expect(newer.outcome).resolves.toMatchObject({ status: 'ok' });
    analysis.dispose();
  });

  it('cancels a preparation through its handle, its owner and dispose', async () => {
    const { analysis, sent } = heldEngine();
    const tokens: { isCancellationRequested: boolean }[] = [];
    const preparing = (owner: string) =>
      analysis.request({
        type: ClassAnatomy,
        key: { owner, view: 'classAnatomy' },
        priority: 'foreground',
        userAction: true,
        prepare: (token) => {
          tokens.push(token);
          return new Promise<string>(() => undefined);
        },
        params: (_settings, file) => ({ source: { file } }),
      });
    const byHandle = preparing('panel');
    byHandle.cancel();
    await expect(byHandle.outcome).resolves.toEqual({ status: 'dropped', reason: 'cancelled' });
    const byOwner = preparing('tree');
    analysis.cancelOwner('tree');
    await expect(byOwner.outcome).resolves.toEqual({ status: 'dropped', reason: 'cancelled' });
    const byDispose = preparing('panel');
    analysis.dispose();
    await expect(byDispose.outcome).resolves.toEqual({ status: 'dropped', reason: 'disposed' });
    expect(tokens.map((token) => token.isCancellationRequested)).toEqual([true, true, true]);
    expect(sent).toEqual([]);
  });

  it('fails a request whose preparation fails, with one notification for a user action', async () => {
    const { analysis, sent, notified } = heldEngine();
    const failing = (userAction: boolean) =>
      analysis.request({
        type: ClassAnatomy,
        key: { owner: 'panel', view: 'classAnatomy', file: String(userAction) },
        priority: 'foreground',
        userAction,
        prepare: () => Promise.reject(new Error('git show failed')),
        params: () => ({ source: { file: '/ws/a.py' } }),
      }).outcome;
    await expect(failing(true)).resolves.toEqual({
      status: 'failed',
      failure: { kind: 'engineError', message: 'git show failed' },
    });
    await expect(failing(false)).resolves.toMatchObject({ status: 'failed' });
    expect(notified).toHaveLength(1);
    expect(sent).toEqual([]);
    analysis.dispose();
  });
});
