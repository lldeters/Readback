// The split of the hidden test commands (P1-015, D19, ADR 017): those that only report exist in
// every mode, those that act only in ExtensionMode.Test. Integration tests always run in Test
// mode, so only this test can see the other modes.
import type * as vscode from 'vscode';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangeTracker } from '../changes/changeTracker';
import type { EngineService } from '../engine/engineService';
import type { ChangesTreeHandle } from '../views/changesTree';
import type { GraphPanelHandle } from '../views/graphPanel';
import {
  CHANGES_TREE_COMMAND,
  CHANGE_TRACKER_STATE_COMMAND,
  COMPARE_WITH_LANGUAGE_SERVER_COMMAND,
  ENGINE_STATE_COMMAND,
  ENGINE_STATUS_COMMAND,
  EXPORT_TO_COMMAND,
  GRAPH_PANEL_STATE_COMMAND,
  LAST_GRAPH_COMMAND,
  RESET_RESTART_POLICY_COMMAND,
  RESOLVE_INTERPRETER_COMMAND,
  RESTART_ENGINE_COMMAND,
  SHOW_DOCUMENT_COMMAND,
  WEBVIEW_ACTION_COMMAND,
  registerTestCommands,
} from './testCommands';

const fake = vi.hoisted(() => ({
  commands: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('vscode', async (importOriginal) => {
  const stub = await importOriginal<typeof import('../../test/stubs/vscode')>();
  return {
    ...stub,
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    commands: {
      ...stub.commands,
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
        fake.commands.set(id, handler);
        return new stub.Disposable(() => {
          fake.commands.delete(id);
        });
      },
    },
  };
});

const PRODUCTION = 1;
const DEVELOPMENT = 2;
const TEST = 3;

/** The commands that only report: registered in every mode. */
const REPORTING = [
  GRAPH_PANEL_STATE_COMMAND,
  LAST_GRAPH_COMMAND,
  ENGINE_STATE_COMMAND,
  CHANGE_TRACKER_STATE_COMMAND,
  CHANGES_TREE_COMMAND,
];

/** The commands that act: registered in ExtensionMode.Test only. */
const ACTING = [
  SHOW_DOCUMENT_COMMAND,
  WEBVIEW_ACTION_COMMAND,
  RESET_RESTART_POLICY_COMMAND,
  RESOLVE_INTERPRETER_COMMAND,
  ENGINE_STATUS_COMMAND,
  RESTART_ENGINE_COMMAND,
  COMPARE_WITH_LANGUAGE_SERVER_COMMAND,
  EXPORT_TO_COMMAND,
];

function services() {
  const engine = {
    state: 'idle',
    status: vi.fn(() => ({ state: 'idle', recentCrashes: 0 })),
    resetRestartPolicy: vi.fn(),
    resolve: vi.fn(() => Promise.resolve({ attempts: [] })),
    ping: vi.fn(() => Promise.resolve(1)),
    restart: vi.fn(() => Promise.resolve()),
  };
  const changes = {
    ready: vi.fn(() => Promise.resolve()),
    state: vi.fn(() => ({ started: false })),
    baseFor: vi.fn(() => Promise.resolve({ kind: 'unchanged', revision: 'abc' })),
  };
  const panel = {
    state: vi.fn(() => ({ ready: false })),
    showDocument: vi.fn(() => 1),
    testAction: vi.fn(() => true),
    controller: {
      lastGraph: vi.fn(() => ({ type: 'setGraph', document: null })),
      compareWithLanguageServer: vi.fn(() => Promise.resolve(undefined)),
    },
  };
  const changesTree = { testState: vi.fn(() => Promise.resolve({ state: 'loading' })) };
  return { engine, changes, panel, changesTree };
}

let fakes: ReturnType<typeof services>;
let registration: vscode.Disposable | undefined;

function register(extensionMode: number): void {
  registration?.dispose();
  fake.commands.clear();
  fakes = services();
  registration = registerTestCommands({ extensionMode } as unknown as vscode.ExtensionContext, {
    engine: fakes.engine as unknown as EngineService,
    changes: fakes.changes as unknown as ChangeTracker,
    panel: fakes.panel as unknown as GraphPanelHandle,
    changesTree: fakes.changesTree as unknown as ChangesTreeHandle,
  });
}

async function run(command: string, ...args: unknown[]): Promise<unknown> {
  const handler = fake.commands.get(command);
  if (!handler) {
    throw new Error(`${command} is not registered`);
  }
  return await handler(...args);
}

beforeEach(() => {
  register(PRODUCTION);
});

describe('registerTestCommands', () => {
  it('registers only the reporting commands outside ExtensionMode.Test', () => {
    for (const mode of [PRODUCTION, DEVELOPMENT]) {
      register(mode);
      expect([...fake.commands.keys()].sort()).toEqual([...REPORTING].sort());
    }
  });

  it('registers the acting commands as well in ExtensionMode.Test', () => {
    register(TEST);
    expect([...fake.commands.keys()].sort()).toEqual([...REPORTING, ...ACTING].sort());
  });

  it('lets the reporting commands act on nothing outside ExtensionMode.Test', async () => {
    expect(
      await run(CHANGE_TRACKER_STATE_COMMAND, { start: true, baseOf: '/work/a.py', dirty: true }),
    ).toEqual({ started: false });
    expect(fakes.changes.ready).not.toHaveBeenCalled();
    expect(fakes.changes.baseFor).not.toHaveBeenCalled();
    await run(CHANGES_TREE_COMMAND, { expand: ['/work/a.py'] });
    expect(fakes.changesTree.testState).toHaveBeenCalledWith(undefined);
    expect(await run(ENGINE_STATE_COMMAND)).toBe('idle');
    expect(fakes.engine.ping).not.toHaveBeenCalled();
    expect(fakes.engine.restart).not.toHaveBeenCalled();
  });

  it('passes the acting options through in ExtensionMode.Test', async () => {
    register(TEST);
    await run(CHANGE_TRACKER_STATE_COMMAND, { start: true, baseOf: '/work/a.py', dirty: true });
    expect(fakes.changes.ready).toHaveBeenCalledOnce();
    expect(fakes.changes.baseFor).toHaveBeenCalledWith('/work/a.py', { dirty: true });
    await run(CHANGES_TREE_COMMAND, { expand: ['/work/a.py'] });
    expect(fakes.changesTree.testState).toHaveBeenCalledWith({ expand: ['/work/a.py'] });
    expect(await run(COMPARE_WITH_LANGUAGE_SERVER_COMMAND)).toBeNull();
    expect(await run(SHOW_DOCUMENT_COMMAND, { view: 'classAnatomy' })).toBe(1);
  });

  it('unregisters every command when disposed', () => {
    register(TEST);
    registration?.dispose();
    expect(fake.commands.size).toBe(0);
  });
});
