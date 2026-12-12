import { Emitter } from 'vscode-jsonrpc/node';
import { describe, expect, it, vi } from 'vitest';
import type { BaseProblem, ResolvedBase } from '../changes/baseResolver';
import type { FileChange } from '../changes/changeSet';
import type {
  BaseLookup,
  ChangeTrackerState,
  RepositoryLookup,
  RepositorySnapshot,
} from '../changes/changeTracker';
import type {
  AnalysisHandle,
  AnalysisOutcome,
  AnalysisRequest,
} from '../engine/analysis/analysisClient';
import { ENGINE_FILE_LIMIT, type DirtyDocument } from '../engine/analysis/fileSet';
import type { AnalysisParams, AnalysisResult } from '../engine/analysis/requests';
import { DEFAULT_ANALYSIS_SETTINGS, DEFAULT_CHANGE_SETTINGS } from '../engine/settings';
import type { DiffCompareParams } from '../shared/generated/engineProtocol';
import type { ChangeSummary, Diagnostic, Node } from '../shared/generated/graph';
import {
  CHANGES_OWNER,
  ChangesTreeModel,
  changedSymbols,
  changedSymbolTarget,
  changeMarker,
  isChangedSymbolArgument,
  type ChangesElement,
  type ChangesTracker,
  type FileChild,
  type FileElement,
  type NoteElement,
  type RepositoryElement,
  type SymbolElement,
} from './changesTreeModel';

const ROOT = '/work';
const FILE = '/work/retrying_client.py';
const REVISION = '0123456789abcdef0123456789abcdef01234567';
const HEAD_BASE: ResolvedBase = { kind: 'HEAD', revision: REVISION };

function change(
  file: string,
  kind: FileChange['kind'],
  extra: Partial<FileChange> = {},
): FileChange {
  return { file, path: file.slice(ROOT.length + 1), kind, ...extra };
}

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

function ready(...repositories: RepositorySnapshot[]): ChangeTrackerState {
  return { status: 'ready', repositories };
}

function problem(problem: BaseProblem): RepositorySnapshot['base'] {
  return { status: 'problem', problem };
}

const SUMMARY_SYMBOLS: Node[] = [
  {
    id: 'py:retrying_client',
    kind: 'module',
    label: 'retrying_client',
    change: 'unchanged',
    changeDetail: { changedDescendants: 3 },
  },
  {
    id: 'py:retrying_client.RetryingClient',
    kind: 'class',
    label: 'RetryingClient',
    parent: 'py:retrying_client',
    change: 'modified',
    changeDetail: { changedDescendants: 2, membersReorderedOnly: true },
  },
  {
    id: 'py:retrying_client.RetryingClient.get',
    kind: 'method',
    label: 'get',
    parent: 'py:retrying_client.RetryingClient',
    change: 'unchanged',
    changeDetail: { formattingOnly: true },
  },
  {
    id: 'py:retrying_client.RetryingClient._send',
    kind: 'method',
    label: '_send',
    parent: 'py:retrying_client.RetryingClient',
    change: 'modified',
  },
  {
    id: 'py:retrying_client.RetryingClient._send.inner',
    kind: 'function',
    label: 'inner',
    parent: 'py:retrying_client.RetryingClient._send',
    change: 'added',
    changeDetail: { renamedFrom: 'py:retrying_client.RetryingClient._send.helper' },
  },
  {
    id: 'py:retrying_client.RetryingClient._log_retry',
    kind: 'method',
    label: '_log_retry',
    parent: 'py:retrying_client.RetryingClient',
    change: 'deleted',
    range: {
      file: FILE,
      start: { line: 32, character: 4 },
      end: { line: 34, character: 10 },
      revision: REVISION,
    },
  },
  // A ghost class with a ghost member: the member's parent is a ghost too.
  {
    id: 'py:retrying_client.Old',
    kind: 'class',
    label: 'Old',
    parent: 'py:retrying_client',
    change: 'deleted',
  },
  {
    id: 'py:retrying_client.Old.run',
    kind: 'method',
    label: 'run',
    parent: 'py:retrying_client.Old',
    change: 'deleted',
  },
];

function summaryOf(
  symbols: Node[] = SUMMARY_SYMBOLS,
  diagnostics: Diagnostic[] = [],
): ChangeSummary {
  return {
    schemaVersion: 2,
    file: FILE,
    module: 'retrying_client',
    baseRevision: REVISION,
    symbols,
    hunks: [],
    diagnostics,
    meta: { engineVersion: '0.0.1', durationMs: 1, baseRevision: REVISION },
  };
}

type AnyRequest = AnalysisRequest<AnalysisParams, AnalysisResult, unknown>;

interface Harness {
  readonly model: ChangesTreeModel;
  /** The tracker's spies. */
  readonly tracker: {
    readonly start: ReturnType<typeof vi.fn>;
    readonly refresh: ReturnType<typeof vi.fn>;
    readonly baseFor: ReturnType<typeof vi.fn>;
    readonly lookup: ReturnType<typeof vi.fn>;
    readonly ready: ReturnType<typeof vi.fn>;
    readonly set: (state: ChangeTrackerState) => void;
  };
  readonly requests: AnyRequest[];
  readonly cancelled: number[];
  readonly changes: (FileElement | undefined)[];
  readonly answer: (outcome: AnalysisOutcome<ChangeSummary>) => void;
  dirty: DirtyDocument[];
  folders: string[];
}

function harness(
  initial: ChangeTrackerState,
  options: {
    readonly base?: BaseLookup;
    readonly lookups?: Record<string, RepositoryLookup>;
    readonly outcome?: AnalysisOutcome<ChangeSummary>;
    readonly manual?: boolean;
  } = {},
): Harness {
  const emitter = new Emitter<void>();
  let state = initial;
  const spies = {
    start: vi.fn(),
    set: (next: ChangeTrackerState) => {
      state = next;
      emitter.fire();
    },
    lookup: vi.fn((folder: string) =>
      Promise.resolve(
        options.lookups?.[folder] ??
          ({ kind: 'unavailable', reason: 'noRepository' } satisfies RepositoryLookup),
      ),
    ),
    baseFor: vi.fn(() =>
      Promise.resolve(
        options.base ??
          ({ kind: 'base', base: { revision: REVISION, text: 'old\n' } } satisfies BaseLookup),
      ),
    ),
    refresh: vi.fn(),
    ready: vi.fn(() => Promise.resolve(true)),
  };
  const tracker: ChangesTracker = {
    start: spies.start,
    state: () => state,
    lookup: spies.lookup,
    baseFor: spies.baseFor,
    refresh: spies.refresh,
    ready: spies.ready,
    onDidChange: emitter.event,
  };
  const requests: AnyRequest[] = [];
  const cancelled: number[] = [];
  const pending: ((outcome: AnalysisOutcome<ChangeSummary>) => void)[] = [];
  const result: Harness = {
    model: undefined as unknown as ChangesTreeModel,
    tracker: spies,
    requests,
    cancelled,
    changes: [],
    answer: (outcome) => {
      pending.shift()?.(outcome);
    },
    dirty: [],
    folders: [ROOT],
  };
  const model = new ChangesTreeModel({
    tracker,
    analysis: {
      request: (request) => {
        const index = requests.length;
        requests.push(request as unknown as AnyRequest);
        const outcome = options.manual
          ? new Promise<AnalysisOutcome<ChangeSummary>>((resolve) => {
              pending.push(resolve);
            })
          : Promise.resolve(
              options.outcome ?? { status: 'ok', result: summaryOf(), hostDiagnostics: [] },
            );
        return {
          outcome,
          cancel: () => {
            cancelled.push(index);
          },
        } as unknown as AnalysisHandle<never>;
      },
      cancelOwner: vi.fn(),
    },
    folders: () => result.folders,
    dirtyDocuments: () => result.dirty,
    log: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    platform: 'linux',
    expandWaitMs: 20,
  });
  model.onDidChange((element) => {
    result.changes.push(element);
  });
  return Object.assign(result, { model });
}

/** The value, which the test expects to be there. */
function defined<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error('expected a value');
  }
  return value;
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function paramsOf(request: AnyRequest): DiffCompareParams {
  return request.params(DEFAULT_ANALYSIS_SETTINGS, undefined) as unknown as DiffCompareParams;
}

async function filesOf(model: ChangesTreeModel): Promise<FileElement[]> {
  const [repository] = await model.children(undefined);
  expect(repository?.type).toBe('repository');
  return (await model.children(repository)) as FileElement[];
}

function symbolsOf(children: readonly ChangesElement[]): SymbolElement[] {
  return children.filter((child): child is SymbolElement => child.type === 'symbol');
}

function notesOf(children: readonly ChangesElement[]): NoteElement[] {
  return children.filter((child): child is NoteElement => child.type === 'note');
}

describe('changedSymbols', () => {
  it('lists the changed symbols in diff/compare order, ghosts after their parent’s children', () => {
    const symbols = changedSymbols(summaryOf(), ROOT, FILE, 'file-id');
    expect(symbols.map((symbol) => [symbol.name, symbol.kind, symbol.change])).toEqual([
      ['RetryingClient', 'class', 'modified'],
      ['RetryingClient._send', 'method', 'modified'],
      ['RetryingClient._send.inner', 'function', 'added'],
      ['RetryingClient._log_retry', 'method', 'deleted'],
      ['Old', 'class', 'deleted'],
      // A ghost whose parent is a ghost: named through it.
      ['Old.run', 'method', 'deleted'],
    ]);
  });

  it('gives each symbol the id [repository, file, node id] and keeps its details', () => {
    const [first, , inner] = changedSymbols(summaryOf(), ROOT, FILE, 'file-id');
    expect(first?.id).toBe(JSON.stringify([ROOT, FILE, 'py:retrying_client.RetryingClient']));
    expect(first).toMatchObject({
      type: 'symbol',
      parent: 'file-id',
      repository: ROOT,
      file: FILE,
      nodeId: 'py:retrying_client.RetryingClient',
      detail: { membersReorderedOnly: true },
    });
    // renamedFrom names an id that the outline does not hold: its plain qualified name.
    expect(inner?.renamedFrom).toBe('retrying_client.RetryingClient._send.helper');
  });

  it('names a modified module by its dotted name and lists each id once', () => {
    const symbols = changedSymbols(
      summaryOf([
        { id: 'py:pkg.mod', kind: 'module', label: 'pkg.mod', change: 'modified' },
        { id: 'py:pkg.mod.f', kind: 'function', label: 'f', parent: 'py:pkg.mod', change: 'added' },
        { id: 'py:pkg.mod.f', kind: 'function', label: 'f', parent: 'py:pkg.mod', change: 'added' },
        // Not a symbol kind of the outline: never listed.
        {
          id: 'py:pkg.mod.x',
          kind: 'attribute',
          label: 'x',
          parent: 'py:pkg.mod',
          change: 'added',
        },
        // No status (a file without a syntax tree): not listed.
        { id: 'py:pkg.mod.g', kind: 'function', label: 'g', parent: 'py:pkg.mod' },
      ]),
      ROOT,
      FILE,
      'file-id',
    );
    expect(symbols.map((symbol) => symbol.name)).toEqual(['pkg.mod', 'f']);
  });

  it('keeps a hostile name as it is: the adapter shows it as plain text', () => {
    const hostile = '![x](https://example.com/a.png)';
    const [symbol] = changedSymbols(
      summaryOf([{ id: 'py:m.x', kind: 'function', label: hostile, change: 'added' }]),
      ROOT,
      FILE,
      'file-id',
    );
    expect(symbol?.name).toBe(hostile);
  });
});

describe('changedSymbolTarget', () => {
  it('opens functions in their control flow and the rest in the class anatomy (D23)', () => {
    const at = (kind: SymbolElement['kind'], nodeId: string) =>
      changedSymbolTarget({ file: FILE, nodeId, kind }, [ROOT], 'linux');
    expect(at('function', 'py:m.f')).toEqual({
      view: 'controlFlow',
      root: ROOT,
      file: FILE,
      symbol: 'py:m.f',
    });
    for (const kind of ['class', 'method', 'property'] as const) {
      expect(at(kind, 'py:m.C')).toEqual({
        view: 'classAnatomy',
        root: ROOT,
        file: FILE,
        symbol: 'py:m.C',
      });
    }
    // A module: the class anatomy of its file.
    expect(at('module', 'py:m')).toEqual({ view: 'classAnatomy', root: ROOT, file: FILE });
    // Outside every folder.
    expect(
      changedSymbolTarget({ file: '/elsewhere/a.py', nodeId: 'py:a.f', kind: 'function' }, [ROOT]),
    ).toMatchObject({ root: '' });
  });

  it('accepts only a plain argument with a file, a node id and a symbol kind', () => {
    expect(isChangedSymbolArgument({ file: FILE, nodeId: 'py:m.f', kind: 'function' })).toBe(true);
    for (const value of [
      undefined,
      null,
      'py:m.f',
      { file: FILE, nodeId: 'py:m.f' },
      { file: '', nodeId: 'py:m.f', kind: 'function' },
      { file: FILE, nodeId: '', kind: 'function' },
      { file: FILE, nodeId: 'py:m.f', kind: 'attribute' },
      { file: 1, nodeId: 'py:m.f', kind: 'function' },
    ]) {
      expect(isChangedSymbolArgument(value), JSON.stringify(value)).toBe(false);
    }
  });

  it('marks changes with + ~ −', () => {
    expect(
      ['added', 'modified', 'deleted', 'renamed'].map((kind) => changeMarker(kind as never)),
    ).toEqual(['+', '~', '−', '~']);
  });
});

describe('ChangesTreeModel: welcome states', () => {
  it('waits for Git while it is idle, acquiring or initializing', async () => {
    for (const status of ['idle', 'acquiring', 'initializing'] as const) {
      const { model } = harness({ status, repositories: [] });
      await model.update();
      expect(model.view().state).toBe('loading');
      expect(model.repositories()).toEqual([]);
    }
  });

  it('names why Git is unavailable', async () => {
    for (const reason of ['untrusted', 'extensionDisabled', 'gitDisabled', 'gitMissing'] as const) {
      const { model } = harness({ status: 'unavailable', reason, repositories: [] });
      await model.update();
      expect(model.view()).toEqual({ state: reason, problems: [], repositories: 0 });
    }
  });

  it('tells a folder in an unopened repository from one in none', async () => {
    const notOpened = harness(ready(), {
      lookups: { [ROOT]: { kind: 'unavailable', reason: 'notOpened' } },
    });
    await notOpened.model.update();
    expect(notOpened.model.view().state).toBe('notOpened');
    expect(notOpened.tracker.lookup).toHaveBeenCalledWith(ROOT);

    const none = harness(ready());
    await none.model.update();
    expect(none.model.view().state).toBe('noRepository');

    // No folder at all.
    const empty = harness(ready());
    empty.folders = [];
    await empty.model.update();
    expect(empty.model.view().state).toBe('noRepository');

    // A repository whose snapshot is on its way.
    const pending = harness(ready(), { lookups: { [ROOT]: { kind: 'pending' } } });
    await pending.model.update();
    expect(pending.model.view().state).toBe('loading');
  });

  it('puts the base problem of the only repository into the welcome state', async () => {
    const { model } = harness(
      ready(snapshot(ROOT, [], problem({ kind: 'noMainBranch', candidates: ['main'] }))),
    );
    await model.update();
    expect(model.view()).toEqual({
      state: 'baseNotFound',
      baseProblem: 'noMainBranch',
      problems: [{ root: ROOT, problem: { kind: 'noMainBranch', candidates: ['main'] } }],
      repositories: 1,
    });
  });

  it('lists the problems of several repositories for the message', async () => {
    const other = '/other';
    const { model } = harness(
      ready(
        snapshot(ROOT, [], problem({ kind: 'noCommit' })),
        snapshot(other, [], problem({ kind: 'mainBranchNotFound', mainBranch: 'trunk' })),
      ),
    );
    await model.update();
    const view = model.view();
    expect(view.state).toBe('baseNotFound');
    expect(view.baseProblem).toBeUndefined();
    expect(view.problems.map(({ root }) => root)).toEqual([ROOT, other]);
  });

  it('says that nothing changed, with the shared base for the description', async () => {
    const { model } = harness(ready(snapshot(ROOT, [])));
    await model.update();
    expect(model.view()).toEqual({
      state: 'noChanges',
      problems: [],
      repositories: 1,
      base: HEAD_BASE,
    });
    // A repository waiting for HEAD.
    const { base: _resolved, ...withoutBase } = snapshot(ROOT, []);
    const waiting = harness(ready(withoutBase));
    await waiting.model.update();
    expect(waiting.model.view().state).toBe('loading');
  });

  it('lists changes, and the problem of another repository beside them', async () => {
    const other = '/other';
    const { model } = harness(
      ready(
        snapshot(ROOT, [change(FILE, 'modified')]),
        snapshot(other, [], problem({ kind: 'noCommit' })),
      ),
    );
    await model.update();
    expect(model.view()).toMatchObject({
      state: 'changes',
      problems: [{ root: other }],
      repositories: 2,
      base: HEAD_BASE,
    });
    expect(model.view().baseProblem).toBeUndefined();
  });
});

describe('ChangesTreeModel: grouping', () => {
  it('groups changed files by repository, sorted, and skips repositories without changes', async () => {
    const second = '/work/sub';
    const { model } = harness(
      ready(
        snapshot(ROOT, [
          change('/work/z.py', 'added'),
          change('/work/a/b.py', 'deleted'),
          change('/work/m.py', 'renamed', { baseFile: '/work/old.py', basePath: 'old.py' }),
        ]),
        snapshot(second, [change('/work/sub/x.py', 'modified')]),
        snapshot('/clean', []),
      ),
    );
    await model.update();
    const roots = (await model.children(undefined)) as RepositoryElement[];
    expect(roots.map((root) => [root.root, root.files])).toEqual([
      [ROOT, 3],
      [second, 1],
    ]);
    const files = (await model.children(roots[0])) as FileElement[];
    expect(files.map((file) => file.change.path)).toEqual(['a/b.py', 'm.py', 'z.py']);
    expect(files.map((file) => [file.repository, file.folder, file.revision])).toEqual([
      [ROOT, ROOT, REVISION],
      [ROOT, ROOT, REVISION],
      [ROOT, ROOT, REVISION],
    ]);
    expect(model.parent(defined(files[0]))).toBe(roots[0]);
    expect(model.parent(defined(roots[0]))).toBeUndefined();
  });

  it('keeps a file’s element while its change and base stay, and gives it a new id when they differ', async () => {
    const { model, tracker } = harness(ready(snapshot(ROOT, [change(FILE, 'modified')])));
    await model.update();
    const [before] = await filesOf(model);
    tracker.set(ready(snapshot(ROOT, [change(FILE, 'modified')])));
    await settle();
    const [same] = await filesOf(model);
    expect(same).toBe(before);
    tracker.set(
      ready(
        snapshot(ROOT, [change(FILE, 'modified')], {
          status: 'resolved',
          base: { kind: 'HEAD', revision: 'f'.repeat(40) },
        }),
      ),
    );
    await settle();
    const [after] = await filesOf(model);
    expect(after?.id).not.toBe(before?.id);
    expect(after?.file).toBe(FILE);
  });

  it('starts Git when the view asks for its top level or is shown, never the engine', async () => {
    const { model, tracker, requests } = harness({ status: 'idle', repositories: [] });
    model.visibilityChanged(false);
    expect(tracker.start).not.toHaveBeenCalled();
    model.visibilityChanged(true);
    expect(tracker.start).toHaveBeenCalledTimes(1);
    await model.children(undefined);
    expect(tracker.start).toHaveBeenCalledTimes(2);
    expect(requests).toEqual([]);
  });
});

describe('ChangesTreeModel: symbols on expansion only', () => {
  it('never asks the engine for the children of a file nobody expanded (P1-096)', async () => {
    const { model, requests, tracker } = harness(ready(snapshot(ROOT, [change(FILE, 'modified')])));
    await model.update();
    const [file] = await filesOf(model);
    const children = await model.children(file);
    expect(requests).toEqual([]);
    expect(tracker.baseFor).not.toHaveBeenCalled();
    expect(notesOf(children).map((note) => note.note.kind)).toEqual(['expand']);
  });

  it('computes the symbols of an expanded file with diff/compare, as a user action', async () => {
    const { model, requests, tracker, changes } = harness(
      ready(snapshot(ROOT, [change(FILE, 'modified')])),
    );
    await model.update();
    const [file] = await filesOf(model);
    if (file === undefined) {
      throw new Error('no file');
    }
    // VS Code asks first; the expansion event follows.
    const asked = model.children(file);
    model.expandedElement(file);
    const children = await asked;
    expect(symbolsOf(children).map((symbol) => symbol.name)).toEqual([
      'RetryingClient',
      'RetryingClient._send',
      'RetryingClient._send.inner',
      'RetryingClient._log_retry',
      'Old',
      'Old.run',
    ]);
    expect(tracker.baseFor).toHaveBeenCalledWith(FILE, expect.objectContaining({ dirty: false }));
    expect(requests).toHaveLength(1);
    const [request] = requests;
    expect(request).toMatchObject({
      key: { owner: CHANGES_OWNER, view: 'diffCompare', root: ROOT, file: FILE },
      priority: 'expanded',
      userAction: true,
      folder: ROOT,
    });
    expect(paramsOf(defined(request))).toEqual({
      language: 'python',
      source: { file: FILE },
      base: { revision: REVISION, text: 'old\n' },
      workspace: { root: ROOT },
    });
    // Cached: VS Code asking again (a refresh of the tree) sends nothing.
    expect(model.computed(file)).toBe(children);
    await model.children(file);
    expect(requests).toHaveLength(1);
    // The result came while VS Code waited for it: no extra refresh of the file.
    expect(changes.filter((element) => element !== undefined)).toEqual([]);
  });

  it('shows the result of an expansion that came after VS Code stopped waiting', async () => {
    const { model, changes } = harness(ready(snapshot(ROOT, [change(FILE, 'modified')])));
    await model.update();
    const [file] = await filesOf(model);
    if (file === undefined) {
      throw new Error('no file');
    }
    const first = await model.children(file);
    expect(notesOf(first).map((note) => note.note.kind)).toEqual(['expand']);
    model.expandedElement(file);
    await settle();
    expect(changes.at(-1)).toBe(file);
    expect(symbolsOf(await model.children(file))).toHaveLength(6);
  });

  it('sends the unsaved text, a deleted file without text, a renamed file with its base path', async () => {
    const dirtyHarness = harness(ready(snapshot(ROOT, [change(FILE, 'modified')])));
    dirtyHarness.dirty = [{ file: FILE, text: 'new\n' }];
    await dirtyHarness.model.update();
    const [dirtyFile] = await filesOf(dirtyHarness.model);
    dirtyHarness.model.expandedElement(defined(dirtyFile));
    await dirtyHarness.model.children(dirtyFile);
    expect(dirtyHarness.tracker.baseFor).toHaveBeenCalledWith(
      FILE,
      expect.objectContaining({ dirty: true }),
    );
    expect(paramsOf(defined(dirtyHarness.requests[0])).source).toEqual({
      file: FILE,
      text: 'new\n',
    });

    const gone = '/work/gone.py';
    const deleted = harness(ready(snapshot(ROOT, [change(gone, 'deleted')])));
    await deleted.model.update();
    const [deletedFile] = await filesOf(deleted.model);
    deleted.model.expandedElement(defined(deletedFile));
    await deleted.model.children(deletedFile);
    expect(paramsOf(defined(deleted.requests[0])).source).toEqual({ file: gone, text: null });

    const moved = '/work/new.py';
    const renamed = harness(
      ready(
        snapshot(ROOT, [
          change(moved, 'renamed', { baseFile: '/work/old.py', basePath: 'old.py' }),
        ]),
      ),
      { base: { kind: 'base', base: { revision: REVISION, file: '/work/old.py', text: 'x\n' } } },
    );
    await renamed.model.update();
    const [renamedFile] = await filesOf(renamed.model);
    renamed.model.expandedElement(defined(renamedFile));
    await renamed.model.children(renamedFile);
    expect(paramsOf(defined(renamed.requests[0]))).toMatchObject({
      source: { file: moved },
      base: { revision: REVISION, file: '/work/old.py', text: 'x\n' },
    });
  });

  it('explains a file whose base the tracker cannot give, without the engine', async () => {
    const cases: [BaseLookup, string, string | undefined][] = [
      [{ kind: 'omitted', revision: REVISION }, 'diagnostic', 'changes-partial'],
      [{ kind: 'problem', problem: { kind: 'noCommit' } }, 'diagnostic', 'base-unavailable'],
      [{ kind: 'unavailable', reason: 'gitDisabled' }, 'diagnostic', 'git-unavailable'],
      [{ kind: 'pending' }, 'pending', undefined],
      [{ kind: 'unchanged', revision: REVISION }, 'noSymbols', undefined],
    ];
    for (const [base, kind, code] of cases) {
      const { model, requests } = harness(ready(snapshot(ROOT, [change(FILE, 'modified')])), {
        base,
      });
      await model.update();
      const [file] = await filesOf(model);
      model.expandedElement(defined(file));
      const notes = notesOf(await model.children(file));
      expect(
        notes.map((note) => note.note.kind),
        base.kind,
      ).toEqual([kind]);
      const note = notes[0]?.note;
      expect(note?.kind === 'diagnostic' ? note.diagnostic.code : undefined).toBe(code);
      expect(requests, base.kind).toEqual([]);
    }
  });

  it('does not send an unsaved text above the engine’s limit: diff/compare cannot withhold it', async () => {
    const test = harness(ready(snapshot(ROOT, [change(FILE, 'modified')])));
    const { model, requests, tracker } = test;
    test.dirty = [{ file: FILE, text: 'x'.repeat(ENGINE_FILE_LIMIT + 1) }];
    await model.update();
    const [file] = await filesOf(model);
    model.expandedElement(defined(file));
    const notes = notesOf(await model.children(file));
    const note = notes[0]?.note;
    expect(note?.kind === 'diagnostic' ? note.diagnostic.code : undefined).toBe('file-too-large');
    expect(requests).toEqual([]);
    expect(tracker.baseFor).not.toHaveBeenCalled();
  });

  it('shows a failure, the explaining diagnostics, and a note when no symbol changed', async () => {
    const failed = harness(ready(snapshot(ROOT, [change(FILE, 'modified')])), {
      outcome: { status: 'failed', failure: { kind: 'timeout', message: 'late' } },
    });
    await failed.model.update();
    const [failedFile] = await filesOf(failed.model);
    failed.model.expandedElement(defined(failedFile));
    const failure = notesOf(await failed.model.children(failedFile));
    expect(failure.map((note) => note.note.kind)).toEqual(['failure']);

    const syntax: Diagnostic = {
      severity: 'error',
      code: 'syntax-error',
      message: 'invalid syntax',
      file: FILE,
    };
    const duplicate: Diagnostic = {
      severity: 'warning',
      code: 'duplicate-definition',
      message: 'twice',
    };
    const broken = harness(ready(snapshot(ROOT, [change(FILE, 'modified')])), {
      outcome: {
        status: 'ok',
        result: summaryOf(
          [{ id: 'py:retrying_client', kind: 'module', label: 'retrying_client' }],
          [syntax, duplicate],
        ),
        hostDiagnostics: [],
      },
    });
    await broken.model.update();
    const [brokenFile] = await filesOf(broken.model);
    broken.model.expandedElement(defined(brokenFile));
    const children = await broken.model.children(brokenFile);
    // Only the diagnostics that explain missing change information.
    expect(
      notesOf(children).map((note) =>
        note.note.kind === 'diagnostic' ? note.note.diagnostic.code : note.note.kind,
      ),
    ).toEqual(['syntax-error']);
    expect(symbolsOf(children)).toEqual([]);

    const formatting = harness(ready(snapshot(ROOT, [change(FILE, 'modified')])), {
      outcome: {
        status: 'ok',
        result: summaryOf([
          {
            id: 'py:retrying_client',
            kind: 'module',
            label: 'retrying_client',
            change: 'unchanged',
            changeDetail: { formattingOnly: true },
          },
        ]),
        hostDiagnostics: [],
      },
    });
    await formatting.model.update();
    const [formattedFile] = await filesOf(formatting.model);
    formatting.model.expandedElement(defined(formattedFile));
    expect(
      notesOf(await formatting.model.children(formattedFile)).map((note) => note.note.kind),
    ).toEqual(['noSymbols']);
  });

  it('sends a file outside every workspace folder without a workspace', async () => {
    const test = harness(ready(snapshot('/repo', [change('/repo/a.py', 'added')])));
    const { model, requests } = test;
    test.folders = [];
    await model.update();
    const [repository] = await model.children(undefined);
    const [file] = (await model.children(repository)) as FileElement[];
    expect(file?.folder).toBe('');
    model.expandedElement(defined(file));
    await model.children(file);
    const [request] = requests;
    expect(request?.folder).toBeUndefined();
    expect(paramsOf(defined(request)).workspace).toBeUndefined();
  });

  it('refreshes the tracker and recomputes the expanded files after its snapshot, first as the user action', async () => {
    const other = '/work/other.py';
    const { model, requests, tracker, changes } = harness(
      ready(snapshot(ROOT, [change(FILE, 'modified'), change(other, 'added')])),
    );
    await model.update();
    const files = await filesOf(model);
    for (const file of files) {
      model.expandedElement(file);
      await model.children(file);
    }
    expect(requests).toHaveLength(2);
    changes.length = 0;
    model.refresh();
    expect(tracker.refresh).toHaveBeenCalledTimes(1);
    expect(changes[0]).toBeUndefined();
    const again = await Promise.all(files.map((file) => model.children(file)));
    expect(tracker.ready).toHaveBeenCalled();
    expect(requests).toHaveLength(4);
    expect(requests.slice(2).map((request) => request.userAction)).toEqual([true, false]);
    expect(again.map((children) => symbolsOf(children).length)).toEqual([6, 6]);
  });

  it('does not recompute collapsed files on Refresh', async () => {
    const { model, requests } = harness(ready(snapshot(ROOT, [change(FILE, 'modified')])));
    await model.update();
    const [file] = await filesOf(model);
    model.expandedElement(defined(file));
    await model.children(file);
    model.collapsedElement(defined(file));
    model.refresh();
    await settle();
    expect(requests).toHaveLength(1);
  });

  it('cancels the computation of a file that got a new id, and forgets its symbols', async () => {
    const { model, requests, tracker, cancelled } = harness(
      ready(snapshot(ROOT, [change(FILE, 'modified')])),
      { manual: true },
    );
    await model.update();
    const [file] = await filesOf(model);
    model.expandedElement(defined(file));
    await settle();
    expect(requests).toHaveLength(1);
    tracker.set(ready(snapshot(ROOT, [change(FILE, 'added')])));
    await settle();
    expect(cancelled).toEqual([0]);
    const [renewed] = await filesOf(model);
    expect(renewed?.id).not.toBe(file?.id);
    expect(model.computed(defined(renewed))).toBeUndefined();
    // The old element is gone: VS Code no longer asks for it, and it gets nothing.
    expect(await model.children(file)).toEqual([]);
  });

  it('retries a failed file as a user action from the notification', async () => {
    const { model, requests, changes } = harness(
      ready(snapshot(ROOT, [change(FILE, 'modified')])),
      {
        outcome: { status: 'failed', failure: { kind: 'crashed', message: 'gone' } },
      },
    );
    await model.update();
    const [file] = await filesOf(model);
    model.expandedElement(defined(file));
    await model.children(file);
    changes.length = 0;
    requests[0]?.retry?.();
    expect(changes).toEqual([file]);
    await model.children(file);
    expect(requests).toHaveLength(2);
    expect(requests[1]?.userAction).toBe(true);
  });

  it('stops on dispose: computations, waits and the owner’s requests', async () => {
    const { model } = harness(ready(snapshot(ROOT, [change(FILE, 'modified')])));
    await model.update();
    const [file] = await filesOf(model);
    const waiting = model.children(file);
    model.dispose();
    const children: readonly FileChild[] = (await waiting) as FileChild[];
    expect(notesOf(children).map((note) => note.note.kind)).toEqual(['expand']);
    model.expandedElement(defined(file));
    model.refresh();
  });
});
