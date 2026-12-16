// The Changes view's adapter against a fake TreeView: the words of its items (plain text only,
// P1-100), the context keys, message and description of its states, the hidden command of a click,
// and that showing the view and asking for its items never starts the engine (P1-096). What the
// tree lists and when it computes symbols is covered by changesTreeModel.test.ts.
import { Emitter } from 'vscode-jsonrpc/node';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResolvedBase } from '../changes/baseResolver';
import type { FileChange } from '../changes/changeSet';
import type {
  BaseLookup,
  ChangeTrackerState,
  RepositoryLookup,
  RepositorySnapshot,
} from '../changes/changeTracker';
import { AnalysisClient, type EngineAccess } from '../engine/analysis/analysisClient';
import { DEFAULT_CHANGE_SETTINGS } from '../engine/settings';
import {
  CHANGES_BASE_PROBLEM_CONTEXT,
  CHANGES_STATE_CONTEXT,
  CHANGES_VIEW_ID,
  OPEN_CHANGED_SYMBOL_COMMAND,
  baseText,
  registerChangesTree,
  treeItemOf,
  viewMessage,
  type ChangesTreeHandle,
} from './changesTree';
import type {
  ChangesElement,
  ChangesTracker,
  FileElement,
  NoteElement,
  RepositoryElement,
  SymbolElement,
} from './changesTreeModel';

const fake = vi.hoisted(() => {
  type Listener = (value: unknown) => void;

  class FakeEmitter {
    private readonly listeners = new Set<Listener>();
    readonly event = (listener: Listener): { dispose(): void } => {
      this.listeners.add(listener);
      return {
        dispose: () => {
          this.listeners.delete(listener);
        },
      };
    };
    fire(value: unknown): void {
      for (const listener of [...this.listeners]) {
        listener(value);
      }
    }
  }

  class FakeTreeView {
    visible = false;
    message: string | undefined;
    description: string | undefined;
    readonly visibility = new FakeEmitter();
    readonly onDidChangeVisibility = this.visibility.event;
    readonly expand = new FakeEmitter();
    readonly onDidExpandElement = this.expand.event;
    readonly collapse = new FakeEmitter();
    readonly onDidCollapseElement = this.collapse.event;
    readonly reveal = vi.fn((element: unknown, options: { expand?: boolean }) => {
      if (options.expand === true) {
        this.expand.fire({ element });
      }
      return Promise.resolve();
    });
    disposed = false;
    constructor(
      readonly id: string,
      readonly options: { treeDataProvider: unknown; showCollapseAll?: boolean },
    ) {}
    show(visible: boolean): void {
      this.visible = visible;
      this.visibility.fire({ visible });
    }
    dispose(): void {
      this.disposed = true;
    }
  }

  return {
    FakeTreeView,
    views: [] as FakeTreeView[],
    commands: new Map<string, (...args: unknown[]) => unknown>(),
    executed: vi.fn((..._args: unknown[]) => Promise.resolve(undefined)),
    information: vi.fn((..._args: unknown[]) => Promise.resolve(undefined)),
    folders: new FakeEmitter(),
    workspaceFolders: [] as { uri: { scheme: string; fsPath: string } }[],
  };
});

vi.mock('vscode', async (importOriginal) => {
  const stub = await importOriginal<typeof import('../../test/stubs/vscode')>();
  class ThemeColor {
    constructor(readonly id: string) {}
  }
  class ThemeIcon {
    constructor(
      readonly id: string,
      readonly color?: ThemeColor,
    ) {}
  }
  class MarkdownString {
    constructor(readonly value = '') {}
  }
  class TreeItem {
    id?: string;
    description?: string;
    tooltip?: string | MarkdownString;
    iconPath?: ThemeIcon;
    contextValue?: string;
    command?: { command: string; title: string; arguments?: unknown[] };
    accessibilityInformation?: { label: string };
    constructor(
      readonly label: string,
      readonly collapsibleState?: number,
    ) {}
  }
  return {
    ...stub,
    ThemeColor,
    ThemeIcon,
    MarkdownString,
    TreeItem,
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    workspace: {
      ...stub.workspace,
      get workspaceFolders() {
        return fake.workspaceFolders;
      },
      onDidChangeWorkspaceFolders: fake.folders.event,
    },
    window: {
      ...stub.window,
      showInformationMessage: fake.information,
      createTreeView: (
        id: string,
        options: { treeDataProvider: unknown; showCollapseAll?: boolean },
      ) => {
        const view = new fake.FakeTreeView(id, options);
        fake.views.push(view);
        return view;
      },
    },
    commands: {
      ...stub.commands,
      executeCommand: fake.executed,
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
        fake.commands.set(id, handler);
        return new stub.Disposable(() => {
          fake.commands.delete(id);
        });
      },
    },
  };
});

const ROOT = '/work';
const FILE = '/work/pkg/retrying_client.py';
const REVISION = '0123456789abcdef0123456789abcdef01234567';
const HEAD_BASE: ResolvedBase = { kind: 'HEAD', revision: REVISION };
const HOSTILE = '![x](https://example.com/a.png)';

function snapshot(
  root: string,
  changes: readonly FileChange[],
  base: RepositorySnapshot['base'] = { status: 'resolved', base: HEAD_BASE },
): RepositorySnapshot {
  return {
    root,
    settings: DEFAULT_CHANGE_SETTINGS,
    head: { name: 'main', commit: REVISION },
    base,
    changes,
  };
}

function fileChange(kind: FileChange['kind'] = 'modified'): FileChange {
  return { file: FILE, path: 'pkg/retrying_client.py', kind };
}

interface Setup {
  readonly handle: ChangesTreeHandle;
  readonly view: InstanceType<typeof fake.FakeTreeView>;
  readonly provider: {
    getChildren(element?: ChangesElement): Promise<ChangesElement[]>;
    getTreeItem(element: ChangesElement): { label: string };
  };
  readonly ensureStarted: ReturnType<typeof vi.fn>;
  readonly start: ReturnType<typeof vi.fn>;
  readonly show: ReturnType<typeof vi.fn>;
  readonly setTracker: (state: ChangeTrackerState) => void;
}

const handles: ChangesTreeHandle[] = [];

afterEach(() => {
  for (const handle of handles.splice(0)) {
    handle.dispose();
  }
  fake.views.length = 0;
  fake.commands.clear();
  fake.executed.mockClear();
  fake.information.mockClear();
  fake.workspaceFolders = [];
});

function setup(
  initial: ChangeTrackerState,
  options: { readonly lookup?: RepositoryLookup; readonly testMode?: boolean } = {},
): Setup {
  fake.workspaceFolders = [{ uri: { scheme: 'file', fsPath: ROOT } }];
  const emitter = new Emitter<void>();
  let state = initial;
  const start = vi.fn();
  const tracker: ChangesTracker = {
    start,
    state: () => state,
    lookup: () =>
      Promise.resolve(options.lookup ?? { kind: 'unavailable', reason: 'noRepository' }),
    baseFor: () =>
      Promise.resolve({
        kind: 'base',
        base: { revision: REVISION, text: 'old\n' },
      } satisfies BaseLookup),
    refresh: vi.fn(),
    ready: () => Promise.resolve(true),
    onDidChange: emitter.event,
  };
  // The real analysis client, whose engine reports every start: nothing may start it but an
  // expansion or Refresh.
  const ensureStarted = vi.fn(() => Promise.reject(new Error('no engine in this test')));
  const engine: EngineAccess = { ensureStarted, timeoutMs: () => 1_000 };
  const analysis = new AnalysisClient({
    engine,
    settings: { get: () => undefined },
    notifier: { notify: () => undefined },
    log: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  });
  const show = vi.fn();
  const handle = registerChangesTree(
    { show },
    { tracker, analysis },
    { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
    options.testMode ?? false,
  );
  handles.push(handle);
  const [view] = fake.views;
  if (view === undefined) {
    throw new Error('no tree view');
  }
  return {
    handle,
    view,
    provider: providerOf(view),
    ensureStarted,
    start,
    show,
    setTracker: (next) => {
      state = next;
      emitter.fire();
    },
  };
}

function providerOf(view: InstanceType<typeof fake.FakeTreeView>): Setup['provider'] {
  return view.options.treeDataProvider as Setup['provider'];
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function contextValue(key: string): unknown {
  const calls = fake.executed.mock.calls.filter(
    (call) => call[0] === 'setContext' && call[1] === key,
  );
  return calls.at(-1)?.[2];
}

function symbol(overrides: Partial<SymbolElement> = {}): SymbolElement {
  return {
    type: 'symbol',
    id: JSON.stringify([ROOT, FILE, 'py:pkg.retrying_client.RetryingClient._send']),
    parent: 'file',
    repository: ROOT,
    file: FILE,
    nodeId: 'py:pkg.retrying_client.RetryingClient._send',
    kind: 'method',
    change: 'modified',
    name: 'RetryingClient._send',
    ...overrides,
  };
}

const FILE_ELEMENT: FileElement = {
  type: 'file',
  id: JSON.stringify(['file', ROOT, FILE, 0]),
  repository: ROOT,
  folder: ROOT,
  file: FILE,
  change: fileChange(),
  revision: REVISION,
};

describe('the Changes view never starts the engine on its own (P1-096)', () => {
  it('acquires Git when shown, lists repositories and files, and leaves the engine alone', async () => {
    const { view, provider, ensureStarted, start } = setup({ status: 'idle', repositories: [] });
    expect(view.id).toBe(CHANGES_VIEW_ID);
    expect(view.options.showCollapseAll).toBe(true);
    // Registered while hidden: nothing is acquired.
    expect(start).not.toHaveBeenCalled();
    view.show(true);
    view.show(false);
    view.show(true);
    expect(start).toHaveBeenCalled();
    expect(await provider.getChildren()).toEqual([]);
    expect(ensureStarted).not.toHaveBeenCalled();
  });

  it('does not start the engine for the children of a file nobody expanded', async () => {
    const setupResult = setup({ status: 'ready', repositories: [snapshot(ROOT, [fileChange()])] });
    const { view, provider, ensureStarted, setTracker } = setupResult;
    view.show(true);
    setTracker({ status: 'ready', repositories: [snapshot(ROOT, [fileChange()])] });
    await settle();
    const [repository] = await provider.getChildren();
    expect(repository?.type).toBe('repository');
    const [file] = await provider.getChildren(repository);
    expect(file?.type).toBe('file');
    // VS Code asks for an expanded file's children on its own when the tree refreshes.
    const children = await provider.getChildren(file);
    expect(children.map((child) => child.type)).toEqual(['note']);
    view.show(false);
    view.show(true);
    await settle();
    expect(ensureStarted).not.toHaveBeenCalled();
    // The user's expansion does: the request reaches the engine.
    view.expand.fire({ element: file });
    await provider.getChildren(file);
    expect(ensureStarted).toHaveBeenCalledTimes(1);
    expect(ensureStarted).toHaveBeenCalledWith({ interactive: true });
  });
});

describe('the items', () => {
  it('shows a hostile name as literal text, never as Markdown (P1-100)', () => {
    const item = treeItemOf(symbol({ name: HOSTILE, kind: 'function', change: 'added' }));
    expect(item.label).toBe(HOSTILE);
    expect(typeof item.tooltip).toBe('string');
    expect(item.tooltip).toContain(HOSTILE);
    expect(item.accessibilityInformation?.label).toContain(HOSTILE);
    const renamed = treeItemOf(symbol({ change: 'added', renamedFrom: HOSTILE }));
    expect(renamed.description).toBe(`+ renamed from ${HOSTILE}`);
    expect(typeof renamed.tooltip).toBe('string');
    expect(renamed.tooltip).toContain(`Renamed from ${HOSTILE}.`);
    // A file path is plain text too.
    const file = treeItemOf({
      ...FILE_ELEMENT,
      change: { file: FILE, path: `${HOSTILE}/a.py`, kind: 'added' },
    });
    expect(typeof file.tooltip).toBe('string');
    expect(file.description).toBe(`+ ${HOSTILE}`);
  });

  it('escapes bidirectional controls in names and paths', () => {
    const item = treeItemOf(symbol({ name: 'admin\u202E' }));
    expect(item.label).toBe('admin⟨U+202E⟩');
  });

  it('words a changed symbol: marker, kind icon in a charts color, context value and click', () => {
    const item = treeItemOf(symbol({ change: 'deleted' }));
    expect(item.label).toBe('RetryingClient._send');
    expect(item.description).toBe('−');
    expect(item.tooltip).toBe('Method RetryingClient._send\nDeleted since the base');
    expect(item.iconPath).toMatchObject({ id: 'symbol-method', color: { id: 'charts.red' } });
    expect(item.contextValue).toBe('hearback.symbol.method.deleted');
    expect(item.collapsibleState).toBe(0);
    expect(item.id).toBe(
      JSON.stringify([ROOT, FILE, 'py:pkg.retrying_client.RetryingClient._send']),
    );
    expect(item.command).toMatchObject({
      command: OPEN_CHANGED_SYMBOL_COMMAND,
      arguments: [
        { file: FILE, nodeId: 'py:pkg.retrying_client.RetryingClient._send', kind: 'method' },
      ],
    });
    expect(item.accessibilityInformation?.label).toBe(
      'Method RetryingClient._send, Deleted since the base',
    );
    const docstring = treeItemOf(
      symbol({ kind: 'class', name: 'RetryingClient', detail: { docstringOnly: true } }),
    );
    expect(docstring.description).toBe('~ docstring only');
    expect(docstring.tooltip).toBe(
      'Class RetryingClient\nModified since the base\nOnly its docstring changed.',
    );
    expect(docstring.iconPath).toMatchObject({
      id: 'symbol-class',
      color: { id: 'charts.yellow' },
    });
    const added = treeItemOf(symbol({ kind: 'function', change: 'added' }));
    expect(added.iconPath).toMatchObject({
      id: 'symbol-function',
      color: { id: 'charts.green' },
    });
  });

  it('words a changed file and a repository', () => {
    const file = treeItemOf(FILE_ELEMENT);
    expect(file.label).toBe('retrying_client.py');
    expect(file.description).toBe('~ pkg');
    expect(file.tooltip).toBe('pkg/retrying_client.py\nModified since the base');
    expect(file.iconPath).toMatchObject({ id: 'diff-modified', color: { id: 'charts.yellow' } });
    expect(file.contextValue).toBe('hearback.file.modified');
    expect(file.collapsibleState).toBe(1);
    expect(file.command).toBeUndefined();
    const renamed = treeItemOf({
      ...FILE_ELEMENT,
      change: {
        file: '/work/new.py',
        path: 'new.py',
        kind: 'renamed',
        baseFile: '/work/old.py',
        basePath: 'old.py',
        conflict: true,
      },
    });
    expect(renamed.description).toBe('~');
    expect(renamed.tooltip).toBe(
      'new.py\nRenamed since the base\nRenamed from old.py.\nIt has merge conflicts.',
    );
    expect(renamed.iconPath).toMatchObject({ id: 'diff-renamed', color: { id: 'charts.blue' } });
    const repository: RepositoryElement = {
      type: 'repository',
      id: JSON.stringify(['repository', ROOT]),
      root: ROOT,
      base: HEAD_BASE,
      files: 1,
    };
    const item = treeItemOf(repository);
    expect(item.label).toBe('work');
    expect(item.description).toBe('vs HEAD (0123456)');
    expect(item.collapsibleState).toBe(2);
    expect(item.contextValue).toBe('hearback.repository');
    expect(baseText({ kind: 'mergeBase', revision: REVISION, mainBranch: 'origin/main' })).toBe(
      'vs the merge base with origin/main (0123456)',
    );
  });

  it('words the notes under a file', () => {
    const note = (value: NoteElement['note']): NoteElement => ({
      type: 'note',
      id: 'n',
      parent: FILE_ELEMENT.id,
      note: value,
    });
    const partial = treeItemOf(
      note({
        kind: 'diagnostic',
        folder: ROOT,
        diagnostic: {
          severity: 'information',
          code: 'changes-partial',
          message: 'partial',
          args: { files: 1 },
        },
      }),
      FILE,
    );
    expect(typeof partial.label).toBe('string');
    expect(partial.tooltip).toBe(partial.label);
    expect(partial.iconPath).toMatchObject({ id: 'info' });
    expect(partial.contextValue).toBe('hearback.note');
    const syntax = treeItemOf(
      note({
        kind: 'diagnostic',
        folder: ROOT,
        diagnostic: {
          severity: 'error',
          code: 'syntax-error',
          message: 'invalid syntax',
          file: FILE,
        },
      }),
      FILE,
    );
    expect(syntax.iconPath).toMatchObject({ id: 'warning' });
    expect(treeItemOf(note({ kind: 'noSymbols' })).label).toBe(
      'No class, function, method or property changed.',
    );
    expect(
      treeItemOf(note({ kind: 'failure', failure: { kind: 'timeout', message: 'late' } })).iconPath,
    ).toMatchObject({ id: 'warning' });
  });
});

describe('the view state', () => {
  it('sets the welcome state, the base problem, the message and the description', async () => {
    const { view, setTracker } = setup({ status: 'idle', repositories: [] });
    expect(contextValue(CHANGES_STATE_CONTEXT)).toBe('loading');
    setTracker({ status: 'unavailable', reason: 'untrusted', repositories: [] });
    await settle();
    expect(contextValue(CHANGES_STATE_CONTEXT)).toBe('untrusted');
    expect(view.message).toBeUndefined();
    setTracker({
      status: 'ready',
      repositories: [
        snapshot(ROOT, [], {
          status: 'problem',
          problem: { kind: 'mainBranchNotFound', mainBranch: 'trunk' },
        }),
      ],
    });
    await settle();
    expect(contextValue(CHANGES_STATE_CONTEXT)).toBe('baseNotFound');
    expect(contextValue(CHANGES_BASE_PROBLEM_CONTEXT)).toBe('mainBranchNotFound');
    // The welcome content explains it: no message, which would hide the welcome content.
    expect(view.message).toBeUndefined();
    setTracker({ status: 'ready', repositories: [snapshot(ROOT, [fileChange()])] });
    await settle();
    expect(contextValue(CHANGES_STATE_CONTEXT)).toBe('changes');
    expect(contextValue(CHANGES_BASE_PROBLEM_CONTEXT)).toBeUndefined();
    expect(view.description).toBe('vs HEAD (0123456)');
  });

  it('names the problems of several repositories in the message', () => {
    expect(
      viewMessage({
        state: 'changes',
        problems: [{ root: '/other', problem: { kind: 'noCommit' } }],
        repositories: 2,
      }),
    ).toBe('other: Changes are not shown: the repository has no commits yet.');
    expect(
      viewMessage({
        state: 'baseNotFound',
        baseProblem: 'noCommit',
        problems: [{ root: ROOT, problem: { kind: 'noCommit' } }],
        repositories: 1,
      }),
    ).toBeUndefined();
    expect(viewMessage({ state: 'noChanges', problems: [], repositories: 1 })).toBeUndefined();
  });

  it('escapes bidirectional controls in the message and in a failure note', () => {
    // hearback.diff.mainBranch is a resource-scoped setting, which the workspace can set.
    const message = viewMessage({
      state: 'changes',
      problems: [
        { root: '/other', problem: { kind: 'mainBranchNotFound', mainBranch: 'ma\u202Ein' } },
      ],
      repositories: 2,
    });
    expect(message).toContain('ma⟨U+202E⟩in');
    expect(message).not.toMatch(/\u202E/);
    const failure = treeItemOf({
      type: 'note',
      id: 'n',
      parent: FILE_ELEMENT.id,
      note: { kind: 'failure', failure: { kind: 'engineError', message: 'bad\u202Eyp.py' } },
    });
    expect(failure.label).toContain('bad⟨U+202E⟩yp.py');
    expect(failure.tooltip).toBe(failure.label);
  });

  it('reports the folder of an unopened repository as notOpened', async () => {
    const { view, setTracker } = setup(
      { status: 'idle', repositories: [] },
      { lookup: { kind: 'unavailable', reason: 'notOpened' } },
    );
    view.show(true);
    setTracker({ status: 'ready', repositories: [] });
    await settle();
    expect(contextValue(CHANGES_STATE_CONTEXT)).toBe('notOpened');
    // Welcome content shows only while the tree is empty and has no message.
    expect(await providerOf(view).getChildren()).toEqual([]);
    expect(view.message).toBeUndefined();
  });
});

describe('hearback.openChangedSymbol', () => {
  it('shows the view of the clicked symbol, and ignores anything else', () => {
    const { show } = setup({ status: 'idle', repositories: [] });
    const handler = fake.commands.get(OPEN_CHANGED_SYMBOL_COMMAND);
    if (handler === undefined) {
      throw new Error('not registered');
    }
    handler({ file: FILE, nodeId: 'py:pkg.retrying_client.helper', kind: 'function' });
    expect(show).toHaveBeenCalledWith({
      view: 'controlFlow',
      root: ROOT,
      file: FILE,
      symbol: 'py:pkg.retrying_client.helper',
    });
    show.mockClear();
    handler(undefined);
    handler({ file: FILE, nodeId: 'py:x' });
    expect(show).not.toHaveBeenCalled();
    expect(fake.information).not.toHaveBeenCalled();
  });

  it('shows no stub file (.pyi), and says so (D20)', () => {
    const { show } = setup({ status: 'idle', repositories: [] });
    const handler = fake.commands.get(OPEN_CHANGED_SYMBOL_COMMAND);
    if (handler === undefined) {
      throw new Error('not registered');
    }
    // The tree lists .py files only, but anyone can run the command.
    for (const file of ['/work/pkg/client.pyi', '/work/pkg/CLIENT.PYI']) {
      handler({ file, nodeId: 'py:pkg.client.get', kind: 'function' });
    }
    expect(show).not.toHaveBeenCalled();
    expect(fake.information.mock.calls).toEqual([
      ['Hearback does not support stub files (.pyi) in this version.'],
      ['Hearback does not support stub files (.pyi) in this version.'],
    ]);
  });
});

describe('hearback._test.changesTree', () => {
  it('reports the items, and expands files as the user does only in Test mode', async () => {
    const quiet = setup({ status: 'ready', repositories: [snapshot(ROOT, [fileChange()])] });
    quiet.view.show(true);
    await settle();
    const reported = await quiet.handle.testState({ expand: [FILE] });
    expect(quiet.view.reveal).not.toHaveBeenCalled();
    expect(reported).toMatchObject({
      visible: true,
      state: 'changes',
      description: 'vs HEAD (0123456)',
      items: [
        {
          label: 'work',
          description: 'vs HEAD (0123456)',
          children: [{ label: 'retrying_client.py', description: '~ pkg', collapsible: 1 }],
        },
      ],
    });
    expect(reported.items[0]?.children?.[0]?.children).toBeUndefined();
    quiet.handle.dispose();
    fake.views.length = 0;

    const acting = setup(
      { status: 'ready', repositories: [snapshot(ROOT, [fileChange()])] },
      { testMode: true },
    );
    acting.view.show(true);
    await settle();
    const expanded = await acting.handle.testState({ expand: [FILE] });
    expect(acting.view.reveal).toHaveBeenCalledWith(expect.objectContaining({ file: FILE }), {
      expand: true,
      select: false,
      focus: false,
    });
    // The fake engine fails: the file says why.
    const [failure] = expanded.items[0]?.children?.[0]?.children ?? [];
    expect(failure?.contextValue).toBe('hearback.note');
    expect(acting.ensureStarted).toHaveBeenCalledTimes(1);
  });
});
