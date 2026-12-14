import { describe, expect, it, vi, beforeEach } from 'vitest';
import * as vscode from 'vscode';
import { nullLogger } from '../../util/log';
import { EngineRequestFailure, EngineStartFailure } from '../engineConnection';
import type { AnalysisFailure } from './failureState';

interface MockState {
  shown: { message: string; actions: string[] }[];
  answer: string | undefined;
  executed: string[];
  trusted: boolean;
  configuration: { section: string; scope: string | undefined; key: string }[];
  values: Record<string, unknown>;
  configurationListeners: ((event: { affectsConfiguration(section: string): boolean }) => void)[];
  found: { scheme: string; fsPath: string }[];
  findArguments: unknown[];
  documents: unknown[];
  folders: { uri: { scheme: string; fsPath: string } }[] | undefined;
}

const mock = vi.hoisted((): MockState => ({
  shown: [],
  answer: undefined,
  executed: [],
  trusted: true,
  configuration: [],
  values: {},
  configurationListeners: [],
  found: [],
  findArguments: [],
  documents: [],
  folders: undefined,
}));

vi.mock('vscode', async () => {
  const stub = await vi.importActual<typeof import('../../../test/stubs/vscode')>('vscode');
  return {
    ...stub,
    window: {
      ...stub.window,
      showErrorMessage: (message: string, ...actions: string[]) => {
        mock.shown.push({ message, actions });
        return Promise.resolve(mock.answer);
      },
    },
    commands: {
      ...stub.commands,
      executeCommand: (command: string) => {
        mock.executed.push(command);
        return Promise.resolve(undefined);
      },
    },
    workspace: {
      ...stub.workspace,
      get isTrusted() {
        return mock.trusted;
      },
      get textDocuments() {
        return mock.documents;
      },
      get workspaceFolders() {
        return mock.folders;
      },
      getConfiguration: (section: string, scope?: { fsPath: string }) => ({
        get: (key: string) => {
          mock.configuration.push({ section, scope: scope?.fsPath, key });
          return mock.values[key];
        },
      }),
      onDidChangeConfiguration: (
        listener: (event: { affectsConfiguration(section: string): boolean }) => void,
      ) => {
        mock.configurationListeners.push(listener);
        return new stub.Disposable(() => undefined);
      },
      findFiles: (...args: unknown[]) => {
        mock.findArguments = args;
        return Promise.resolve(mock.found);
      },
    },
  };
});

const {
  FIND_EXCLUDE,
  FailureNotifications,
  MAX_FIND_RESULTS,
  describeAnalysisFailure,
  dirtyDocuments,
  findPythonFiles,
  vscodeRulesRestriction,
  vscodeSettings,
  watchAnalysisSettings,
} = await import('./editorAdapters');

const resolution = { trusted: true, blockedBySetting: false, attempts: [], interpreter: undefined };

beforeEach(() => {
  mock.shown = [];
  mock.answer = undefined;
  mock.executed = [];
  mock.trusted = true;
  mock.configuration = [];
  mock.values = {};
  mock.configurationListeners = [];
  mock.found = [];
  mock.documents = [];
  mock.folders = undefined;
});

function log() {
  const shown = { count: 0 };
  const channel = {
    shown,
    show: () => {
      shown.count += 1;
    },
    error: () => undefined,
  };
  return channel;
}

async function notify(failure: AnalysisFailure, retry?: () => void) {
  const channel = log();
  new FailureNotifications(channel as never).notify(failure, retry);
  await vi.waitFor(() => {
    expect(mock.shown).toHaveLength(1);
  });
  // Lets the chosen action run.
  await new Promise((resolve) => setTimeout(resolve, 0));
  return { notification: mock.shown[0], channel };
}

describe('FailureNotifications', () => {
  it('offers Select Interpreter… without Python, and Manage Workspace Trust in Restricted Mode', async () => {
    const failure: AnalysisFailure = {
      kind: 'noInterpreter',
      message: 'none',
      engineFailure: { kind: 'noInterpreter', resolution },
    };
    mock.answer = 'Select Interpreter…';
    const { notification } = await notify(failure);
    expect(notification).toEqual({
      message: 'Hearback needs Python 3.10 or newer, but no suitable interpreter was found.',
      actions: ['Select Interpreter…', 'Show Log'],
    });
    expect(mock.executed).toEqual(['hearback.selectInterpreter']);

    mock.shown = [];
    mock.trusted = false;
    mock.answer = 'Manage Workspace Trust';
    const untrusted = await notify(failure);
    expect(untrusted.notification?.actions).toEqual([
      'Select Interpreter…',
      'Manage Workspace Trust',
      'Show Log',
    ]);
    expect(mock.executed).toEqual(['hearback.selectInterpreter', 'workbench.trust.manage']);
  });

  it('offers Restart Engine for a crash loop', async () => {
    mock.answer = 'Restart Engine';
    const { notification } = await notify({
      kind: 'crashLoop',
      message: 'loop',
      engineFailure: {
        kind: 'crashLoop',
        lastExit: { code: 1, signal: null, expected: false, hung: false },
      },
    });
    expect(notification?.actions).toEqual(['Restart Engine', 'Show Log']);
    expect(mock.executed).toEqual(['hearback.restartEngine']);
  });

  it('offers Retry where retrying can help, and runs it', async () => {
    let retried = 0;
    mock.answer = 'Retry';
    const crashed = await notify(
      {
        kind: 'crashed',
        message: 'gone',
        requestFailure: new EngineRequestFailure('unavailable', 'gone'),
      },
      () => {
        retried += 1;
      },
    );
    expect(crashed.notification).toEqual({
      message: 'The Hearback engine stopped during the analysis.',
      actions: ['Retry', 'Show Log'],
    });
    expect(retried).toBe(1);

    mock.shown = [];
    mock.answer = 'Show Log';
    const withoutRetry = await notify({ kind: 'timeout', message: 'slow', timeoutMs: 1_000 });
    expect(withoutRetry.notification?.actions).toEqual(['Show Log']);
    expect(withoutRetry.channel.shown.count).toBe(1);

    // A broken installation does not get better by retrying.
    mock.shown = [];
    const broken = await notify(
      {
        kind: 'engineError',
        message: 'broken',
        engineFailure: {
          kind: 'start',
          error: new EngineStartFailure('protocolMismatch', 'mismatch'),
          resolution,
        },
      },
      () => undefined,
    );
    expect(broken.notification).toEqual({
      message:
        'The Hearback engine does not match this version of the extension. Reinstall Hearback.',
      actions: ['Show Log'],
    });

    // Nor does a request that is too large to send.
    mock.shown = [];
    const tooLarge = await notify(
      { kind: 'engineError', message: 'too large', tooLarge: { bytes: 2, limit: 1 } },
      () => undefined,
    );
    expect(tooLarge.notification?.actions).toEqual(['Show Log']);
  });

  it('never turns an engine message into a link', async () => {
    const { notification } = await notify({
      kind: 'engineError',
      message: "cannot read '[Fix it](command:hearback.openGraphView).py'",
    });
    expect(notification?.message).not.toMatch(/\]\((?:https?:\/\/|command:|file:)/);
    expect(notification?.message.replaceAll('\u200B', '')).toBe(
      "The Hearback analysis failed: cannot read '[Fix it](command:hearback.openGraphView).py'",
    );
  });
});

describe('describeAnalysisFailure', () => {
  it('describes every failure in the display language', () => {
    expect(describeAnalysisFailure({ kind: 'timeout', message: '', timeoutMs: 30_000 })).toBe(
      'The Hearback analysis did not finish within 30000 ms (hearback.engine.timeoutMs).',
    );
    expect(describeAnalysisFailure({ kind: 'timeout', message: '' })).toBe(
      'The Hearback analysis did not finish in time.',
    );
    expect(describeAnalysisFailure({ kind: 'cancelled', message: '' })).toBe(
      'The Hearback analysis was cancelled.',
    );
    expect(
      describeAnalysisFailure({
        kind: 'engineError',
        message: 'Invalid params',
        requestFailure: new EngineRequestFailure('engineError', 'Invalid params', -32602),
      }),
    ).toBe('The Hearback analysis failed: engine error -32602');
    expect(describeAnalysisFailure({ kind: 'engineError', message: 'disposed' })).toBe(
      'The Hearback analysis failed: disposed',
    );
    expect(
      describeAnalysisFailure({
        kind: 'engineError',
        message: 'too large',
        tooLarge: { bytes: 60_000_000, limit: 50_331_648 },
      }),
    ).toBe(
      'The Hearback analysis was not sent: the request takes 60000000 bytes, more than the limit of 50331648 bytes.',
    );
  });
});

describe('editor adapters', () => {
  it('reads settings for the folder of a request', () => {
    mock.values = { 'sideEffects.rulesFile': 'rules.json' };
    expect(vscodeSettings.get('sideEffects.rulesFile', '/ws')).toBe('rules.json');
    expect(vscodeSettings.get('engine.useJedi', undefined)).toBeUndefined();
    expect(mock.configuration).toEqual([
      { section: 'hearback', scope: '/ws', key: 'sideEffects.rulesFile' },
      { section: 'hearback', scope: undefined, key: 'engine.useJedi' },
    ]);
  });

  // Owner decision of 2026-12-06 (ADR 014): the analysis client reads it per request.
  it('restricts the rules file to outside the local folders in Restricted Mode only', () => {
    mock.folders = [
      { uri: { scheme: 'file', fsPath: '/work/repo' } },
      { uri: { scheme: 'vscode-vfs', fsPath: '/remote' } },
    ];
    expect(vscodeRulesRestriction()).toBeUndefined();
    mock.trusted = false;
    expect(vscodeRulesRestriction()).toEqual({ workspaceFolders: ['/work/repo'] });
    mock.folders = undefined;
    expect(vscodeRulesRestriction()).toEqual({ workspaceFolders: [] });
  });

  it('forwards configuration changes to the client', () => {
    const changes: ((setting: string) => boolean)[] = [];
    const client = {
      configurationChanged: (affects: (setting: string) => boolean) => changes.push(affects),
    };
    watchAnalysisSettings(client as never);
    for (const listener of mock.configurationListeners) {
      listener({ affectsConfiguration: (section) => section === 'hearback.graph.maxNodes' });
    }
    expect(changes).toHaveLength(1);
    expect(changes[0]?.('hearback.graph.maxNodes')).toBe(true);
    expect(changes[0]?.('hearback.engine.useJedi')).toBe(false);
  });

  it('finds the Python files of a folder and filters them', async () => {
    mock.found = [
      { scheme: 'file', fsPath: '/ws/app.py' },
      { scheme: 'file', fsPath: '/ws/.venv/lib/site.py' },
      { scheme: 'file', fsPath: '/ws/venv/bin/activate_this.py' },
      { scheme: 'vscode-remote', fsPath: '/ws/remote.py' },
    ];
    const folder = { uri: vscode.Uri.file('/ws'), name: 'ws', index: 0 };
    const set = await findPythonFiles(folder);
    expect(set).toEqual({ root: '/ws', files: ['/ws/app.py'], total: 1, capped: false });
    const [pattern, exclude, maxResults] = mock.findArguments as [
      { pattern: string },
      unknown,
      unknown,
    ];
    expect(pattern.pattern).toBe('**/*.py');
    // A string exclude keeps files.exclude; it leaves out hidden and environment directories.
    expect(exclude).toBe('**/{.*,__pycache__,site-packages,node_modules}/**/*');
    expect(exclude).toBe(FIND_EXCLUDE);
    expect(maxResults).toBe(MAX_FIND_RESULTS);
  });

  it('marks the file set as capped and logs when the search reached its limit', async () => {
    mock.found = Array.from({ length: MAX_FIND_RESULTS }, (_, index) => ({
      scheme: 'file',
      fsPath: `/ws/pkg${String(index % 100)}/m${String(index)}.py`,
    }));
    const warnings: string[] = [];
    const log = { ...nullLogger, warn: (message: string) => warnings.push(message) };
    const folder = { uri: vscode.Uri.file('/ws'), name: 'ws', index: 0 };
    const set = await findPythonFiles(folder, { log });
    expect(set).toMatchObject({ capped: true, searchLimited: true, total: MAX_FIND_RESULTS });
    expect(set.files).toHaveLength(5_000);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain('stopped at 100000 results');
  });

  it('sends only dirty Python files as overlays', () => {
    const document = (
      fsPath: string,
      isDirty: boolean,
      languageId = 'python',
      scheme = 'file',
    ) => ({
      uri: { fsPath, scheme },
      isDirty,
      languageId,
      getText: () => `text of ${fsPath}`,
    });
    mock.documents = [
      document('/ws/a.py', true),
      document('/ws/b.py', false),
      document('/ws/c.txt', true, 'plaintext'),
      document('/ws/untitled', true, 'python', 'untitled'),
    ];
    expect(dirtyDocuments()).toEqual([{ file: '/ws/a.py', text: 'text of /ws/a.py' }]);
  });
});
