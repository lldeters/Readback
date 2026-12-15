import { describe, expect, it, vi } from 'vitest';
import type { BaseLookup, ComparisonLookup } from '../changes/changeTracker';
import type {
  AnalysisHandle,
  AnalysisOutcome,
  AnalysisRequest,
} from '../engine/analysis/analysisClient';
import type { AnalysisFailure } from '../engine/analysis/failureState';
import { ENGINE_FILE_LIMIT, MAX_FILES_PER_ROOT, type FileSet } from '../engine/analysis/fileSet';
import type { AnalysisParams, AnalysisResult } from '../engine/analysis/requests';
import type { IndexOptions, IndexOutcome } from '../engine/analysis/workspaceIndexer';
import { DEFAULT_ANALYSIS_SETTINGS, type AnalysisSettings } from '../engine/settings';
import type { Diagnostic, GraphDocument, Node, Range } from '../shared/generated/graph';
import {
  EMPTY_GRAPH_MESSAGE,
  type HostToWebviewMessage,
  type SetGraphMessage,
} from '../shared/webviewProtocol';
import {
  EDIT_DELAY_MS,
  GraphController,
  PANEL_OWNER,
  PANEL_REQUEST_KEY,
  type SourceLocation,
} from './graphController';
import type { CallHierarchyPort, PortCall, PortItem } from './callHierarchyCompare';
import type { EditorCursor } from './editorSync';
import { symbolReplacedDiagnostic } from './hostDiagnostics';
import type { GraphTarget } from './targets';

const ROOT = '/work';
const FILE = '/work/retrying_client.py';
const OTHER = '/work/pkg/other.py';
const REVISION = '0123456789abcdef0123456789abcdef01234567';

function failure(kind: AnalysisFailure['kind']): AnalysisFailure {
  return { kind, message: `${kind} (test)` };
}

function documentOf(
  view: GraphDocument['view'],
  options: {
    readonly focus?: string;
    readonly nodes?: Node[];
    readonly diagnostics?: Diagnostic[];
    readonly baseRevision?: string;
  } = {},
): GraphDocument {
  return {
    schemaVersion: 2,
    view,
    ...(options.focus === undefined ? {} : { focus: options.focus }),
    nodes: options.nodes ?? [
      { id: options.focus ?? 'py:retrying_client', kind: 'module', label: 'm' },
    ],
    edges: [],
    diagnostics: options.diagnostics ?? [],
    meta: {
      engineVersion: '0.0.1',
      durationMs: 1,
      ...(options.baseRevision === undefined ? {} : { baseRevision: options.baseRevision }),
    },
  };
}

const GET: Node = {
  id: 'py:retrying_client.RetryingClient.get',
  kind: 'method',
  label: 'get',
  range: {
    file: FILE,
    start: { line: 17, character: 4 },
    end: { line: 22, character: 19 },
  },
  selectionRange: {
    file: FILE,
    start: { line: 17, character: 8 },
    end: { line: 17, character: 11 },
  },
};

const SYNTAX_ERROR: Diagnostic = {
  severity: 'error',
  code: 'syntax-error',
  message: 'invalid syntax',
  args: { detail: 'invalid syntax' },
  range: { file: FILE, start: { line: 40, character: 4 }, end: { line: 40, character: 5 } },
};

interface Sent {
  readonly request: AnalysisRequest<AnalysisParams, AnalysisResult, unknown>;
  readonly settle: (outcome: AnalysisOutcome<AnalysisResult>) => void;
  cancelled: boolean;
}

interface Indexing {
  readonly root: string;
  readonly files: readonly string[];
  readonly overlays: readonly { file: string; text: string }[];
  readonly options: IndexOptions;
  readonly settle: (outcome: IndexOutcome) => void;
  cancelled: boolean;
}

function harness(
  options: {
    readonly baseFor?: BaseLookup;
    readonly comparison?: ComparisonLookup;
    readonly fileSet?: Partial<FileSet>;
    readonly dirty?: { file: string; text: string }[];
    readonly missing?: readonly string[];
    readonly saved?: Readonly<Record<string, string>>;
    readonly languageServer?: CallHierarchyPort;
  } = {},
) {
  const sent: Sent[] = [];
  const indexing: Indexing[] = [];
  const posts: HostToWebviewMessage[] = [];
  const timers: { callback: () => void; ms: number; cleared: boolean }[] = [];
  let settings: AnalysisSettings = DEFAULT_ANALYSIS_SETTINGS;
  let clock = 0;
  const state = {
    cursor: undefined as EditorCursor | undefined,
    visible: true,
    dirty: options.dirty ?? [],
    baseFor: options.baseFor ?? { kind: 'unchanged', revision: REVISION },
    comparison: options.comparison ?? {
      kind: 'compared',
      comparison: { baseRevision: REVISION, bases: [] },
    },
  };
  const ports = {
    analysis: {
      request<P extends AnalysisParams, R extends AnalysisResult, Prepared>(
        request: AnalysisRequest<P, R, Prepared>,
      ): AnalysisHandle<R> {
        let settle: (outcome: AnalysisOutcome<R>) => void = () => undefined;
        const outcome = new Promise<AnalysisOutcome<R>>((resolve) => {
          settle = resolve;
        });
        const entry: Sent = {
          request: request as unknown as Sent['request'],
          settle: settle as Sent['settle'],
          cancelled: false,
        };
        sent.push(entry);
        return {
          outcome,
          cancel: () => {
            entry.cancelled = true;
          },
        };
      },
      cancelOwner: vi.fn(),
      settings: () => settings,
    },
    indexer: {
      index: (
        input: {
          root: string;
          files: readonly string[];
          overlays: readonly { file: string; text: string }[];
        },
        indexOptions: IndexOptions,
      ) => {
        let settle: (outcome: IndexOutcome) => void = () => undefined;
        const outcome = new Promise<IndexOutcome>((resolve) => {
          settle = resolve;
        });
        const entry: Indexing = { ...input, options: indexOptions, settle, cancelled: false };
        indexing.push(entry);
        return {
          outcome,
          cancel: () => {
            entry.cancelled = true;
          },
        };
      },
    },
    changes: {
      start: vi.fn(),
      baseFor: vi.fn(() => Promise.resolve(state.baseFor)),
      comparison: vi.fn(() => Promise.resolve(state.comparison)),
    },
    workspace: {
      fileSet: vi.fn((root: string): Promise<FileSet> =>
        Promise.resolve({
          root,
          files: [FILE, OTHER],
          total: 2,
          capped: false,
          ...options.fileSet,
        }),
      ),
      dirtyDocuments: () => state.dirty,
      savedText: vi.fn((file: string) => Promise.resolve(options.saved?.[file])),
      exists: (file: string) => Promise.resolve(!(options.missing ?? []).includes(file)),
      diffBase: () => 'HEAD' as const,
    },
    page: {
      reveal: vi.fn(),
      isVisible: () => state.visible,
      post: (message: HostToWebviewMessage) => {
        posts.push(message);
      },
    },
    user: {
      restartEngine: vi.fn(() => Promise.resolve()),
      selectInterpreter: vi.fn(() => Promise.resolve()),
      moduleGraphUnavailable: vi.fn(),
      reveal: vi.fn((_location: SourceLocation, _focusEditor: boolean) => undefined),
      explainExternal: vi.fn((_name: string) => undefined),
      diff: vi.fn((_base: SourceLocation, _working: string) => undefined),
    },
    editor: { cursor: vi.fn(() => state.cursor) },
    ...(options.languageServer === undefined ? {} : { languageServer: options.languageServer }),
    notifier: { notify: vi.fn() },
    engineVersion: '0.0.1',
    log: { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    platform: 'linux' as const,
    now: () => clock,
    setTimeout: (callback: () => void, ms: number) => {
      const timer = { callback, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (handle: unknown) => {
      (handle as { cleared: boolean }).cleared = true;
    },
  };
  const controller = new GraphController(ports);
  return {
    controller,
    ports,
    state,
    sent,
    indexing,
    posts,
    setSettings(next: Partial<AnalysisSettings>) {
      settings = { ...settings, ...next };
    },
    advance(ms: number) {
      clock += ms;
    },
    highlights(): (string | null)[] {
      return posts.flatMap((message) => (message.type === 'highlight' ? [message.nodeId] : []));
    },
    /** The params the n-th request sends, built as the client would at dispatch. */
    params(index: number): Record<string, unknown> {
      const entry = sent[index];
      if (!entry) {
        throw new Error(`no request ${String(index)}`);
      }
      return entry.request.params(settings, undefined);
    },
    async requests(count: number): Promise<void> {
      await vi.waitFor(() => {
        expect(sent).toHaveLength(count);
      });
    },
    async indexed(count: number): Promise<void> {
      await vi.waitFor(() => {
        expect(indexing).toHaveLength(count);
      });
    },
    /** Runs the timers that are due, in order. */
    fireTimers(): void {
      for (const timer of timers.splice(0)) {
        if (!timer.cleared) {
          timer.callback();
        }
      }
    },
    timers,
    graphs(): SetGraphMessage[] {
      return posts.filter((message): message is SetGraphMessage => message.type === 'setGraph');
    },
  };
}

type Harness = ReturnType<typeof harness>;

async function answer(
  h: Harness,
  index: number,
  document: GraphDocument,
  hostDiagnostics: Diagnostic[] = [],
) {
  h.sent[index]?.settle({ status: 'ok', result: document, hostDiagnostics });
  await vi.waitFor(() => {
    expect(h.posts.at(-1)).toEqual({ type: 'setBusy', busy: false });
  });
}

const ANATOMY: GraphTarget = {
  view: 'classAnatomy',
  root: ROOT,
  file: FILE,
  position: { line: 18, character: 8 },
};

describe('GraphController: showing a target', () => {
  it('reveals the panel, requests the class anatomy and sends the document with its target', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    expect(h.ports.page.reveal).toHaveBeenCalledOnce();
    expect(h.posts[0]).toEqual({ type: 'setBusy', busy: true });
    await h.requests(1);
    const [request] = h.sent;
    expect(request?.request).toMatchObject({
      key: PANEL_REQUEST_KEY,
      priority: 'foreground',
      userAction: true,
      folder: ROOT,
    });
    expect(request?.request.type.method).toBe('python/classAnatomy');
    expect(h.params(0)).toEqual({
      source: { file: FILE },
      position: { line: 18, character: 8 },
      workspace: { root: ROOT, files: [FILE, OTHER], baseRevision: REVISION },
    });
    // Git is acquired by the view request (D10), the workspace is not indexed for this view.
    expect(h.ports.changes.start).toHaveBeenCalled();
    expect(h.indexing).toHaveLength(0);
    const document = documentOf('classAnatomy', {
      focus: GET.id,
      nodes: [GET],
      baseRevision: REVISION,
    });
    await answer(h, 0, document);
    expect(h.graphs()).toEqual([
      {
        type: 'setGraph',
        document,
        target: { root: ROOT, nodeId: GET.id },
        compare: { base: 'HEAD', revision: REVISION },
        settings: { maxNodes: 300, defaultHops: 2 },
        serial: 1,
      },
    ]);
    expect(h.controller.state()).toEqual({
      view: 'classAnatomy',
      target: { root: ROOT, nodeId: GET.id },
      busy: false,
      banner: null,
      history: { index: 0, length: 1 },
      stale: false,
      highlight: null,
      languageServer: null,
    });
  });

  it('sends the state matrix as the class anatomy request with the view set', async () => {
    const h = harness();
    h.controller.show({ ...ANATOMY, view: 'stateMatrix' });
    await h.requests(1);
    expect(h.sent[0]?.request.type.method).toBe('python/classAnatomy');
    await answer(h, 0, documentOf('classAnatomy', { focus: GET.id, nodes: [GET] }));
    expect(h.graphs()[0]?.document?.view).toBe('stateMatrix');
    expect(h.graphs()[0]?.compare).toBeNull();
  });

  it('indexes the folder before the call graph, with progress, and asks for the default hops', async () => {
    const h = harness({
      dirty: [
        { file: OTHER, text: 'x = 1\n' },
        { file: '/elsewhere/y.py', text: '' },
      ],
    });
    h.controller.show({
      view: 'callGraph',
      root: ROOT,
      file: FILE,
      position: { line: 18, character: 8 },
    });
    await h.indexed(1);
    expect(h.indexing[0]).toMatchObject({
      root: ROOT,
      files: [FILE, OTHER],
      overlays: [{ file: OTHER, text: 'x = 1\n' }],
    });
    expect(h.indexing[0]?.options.userAction).toBe(true);
    h.indexing[0]?.options.onProgress?.({ root: ROOT, done: 1, total: 2 });
    expect(h.posts.at(-1)).toEqual({
      type: 'setBusy',
      busy: true,
      progress: { done: 1, total: 2 },
    });
    expect(h.sent).toHaveLength(0);
    h.indexing[0]?.settle({ status: 'ok', files: 2, parsed: 2, reused: 0, diagnostics: [] });
    await h.requests(1);
    // The progress banner goes once the index is done.
    expect(h.posts).toContainEqual({ type: 'setBusy', busy: true });
    expect(h.sent[0]?.request.type.method).toBe('python/callGraph');
    expect(h.params(0)).toMatchObject({
      source: { file: FILE },
      position: { line: 18, character: 8 },
      hops: 2,
      direction: 'both',
      workspace: { root: ROOT, files: [FILE, OTHER], overlays: [{ file: OTHER, text: 'x = 1\n' }] },
    });
    // The hops follow hearback.graph.defaultHops at dispatch.
    h.setSettings({ defaultHops: 4 });
    expect(h.params(0).hops).toBe(4);
  });

  it('stops at a failed index batch with its banner', async () => {
    const h = harness();
    h.controller.show({ view: 'moduleGraph', root: ROOT });
    await h.indexed(1);
    h.indexing[0]?.settle({ status: 'failed', failure: failure('crashed'), done: 0 });
    await vi.waitFor(() => {
      expect(h.controller.state().busy).toBe(false);
    });
    expect(h.sent).toHaveLength(0);
    expect(h.controller.state().banner).toEqual({
      kind: 'crashed',
      retry: 'rerun',
      selectInterpreter: false,
    });
  });

  it('asks for the module graph of the scopes with the focus file', async () => {
    const h = harness();
    h.controller.show({ view: 'moduleGraph', root: ROOT, file: FILE, scopes: ['/work/pkg'] });
    await h.indexed(1);
    h.indexing[0]?.settle({ status: 'ok', files: 2, parsed: 0, reused: 2, diagnostics: [] });
    await h.requests(1);
    expect(h.params(0)).toEqual({
      workspace: { root: ROOT, files: [FILE, OTHER], baseRevision: REVISION },
      scopes: ['/work/pkg'],
      focusFile: FILE,
    });
    expect(h.ports.changes.baseFor).not.toHaveBeenCalled();
  });

  it('says that a file outside every folder has no module graph, and sends nothing', () => {
    const h = harness();
    h.controller.show({ view: 'moduleGraph', root: '', file: '/tmp/x.py' });
    expect(h.ports.user.moduleGraphUnavailable).toHaveBeenCalledWith('/tmp/x.py');
    expect(h.ports.page.reveal).not.toHaveBeenCalled();
    expect(h.controller.state().history.length).toBe(0);
  });

  it('analyzes a file outside every folder on its own', async () => {
    const h = harness({ dirty: [{ file: '/tmp/x.py', text: 'def f():\n    pass\n' }] });
    h.controller.show({
      view: 'callGraph',
      root: '',
      file: '/tmp/x.py',
      position: { line: 0, character: 4 },
    });
    await h.requests(1);
    // No index: the folder holds only the file.
    expect(h.indexing).toHaveLength(0);
    expect(h.sent[0]?.request.folder).toBeUndefined();
    expect(h.params(0)).toMatchObject({
      source: { file: '/tmp/x.py', text: 'def f():\n    pass\n' },
      workspace: {
        root: '/tmp',
        files: ['/tmp/x.py'],
        overlays: [{ file: '/tmp/x.py', text: 'def f():\n    pass\n' }],
      },
    });
    h.controller.show({ view: 'classAnatomy', root: '', file: '/tmp/x.py' });
    await h.requests(2);
    expect(h.params(1)).toEqual({
      source: { file: '/tmp/x.py', text: 'def f():\n    pass\n' },
      base: { revision: REVISION, text: 'def f():\n    pass\n' },
    });
  });

  it('cancels a superseded run and ignores its late result', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    h.controller.show({ ...ANATOMY, view: 'controlFlow' });
    expect(h.sent[0]?.cancelled).toBe(true);
    await h.requests(2);
    h.sent[0]?.settle({ status: 'ok', result: documentOf('classAnatomy'), hostDiagnostics: [] });
    await answer(h, 1, documentOf('controlFlow', { focus: `${GET.id}@entry`, nodes: [] }));
    expect(h.graphs().map((message) => message.document?.view)).toEqual(['controlFlow']);
    // The busy state was announced once and ended once.
    expect(h.posts.filter((message) => message.type === 'setBusy')).toEqual([
      { type: 'setBusy', busy: true },
      { type: 'setBusy', busy: false },
    ]);
  });

  it('cancels the index of a superseded run', async () => {
    const h = harness();
    h.controller.show({ view: 'moduleGraph', root: ROOT });
    await h.indexed(1);
    h.controller.show(ANATOMY);
    expect(h.indexing[0]?.cancelled).toBe(true);
  });
});

describe('GraphController: bases and host diagnostics', () => {
  it('sends the base of the source and leaves it out of the folder bases', async () => {
    const base = { revision: REVISION, text: 'old\n' };
    const h = harness({
      baseFor: { kind: 'base', base },
      comparison: {
        kind: 'compared',
        comparison: {
          baseRevision: REVISION,
          bases: [
            { file: FILE, base },
            { file: OTHER, base: { revision: REVISION, text: null } },
          ],
        },
      },
    });
    h.controller.show(ANATOMY);
    await h.requests(1);
    expect(h.params(0)).toMatchObject({
      base,
      workspace: {
        baseRevision: REVISION,
        bases: [{ file: OTHER, base: { revision: REVISION, text: null } }],
      },
    });
  });

  it('compares an unchanged control flow with its saved text (ADR 016)', async () => {
    const h = harness({ saved: { [FILE]: 'saved\n' } });
    h.controller.show({ view: 'controlFlow', root: ROOT, file: FILE, symbol: GET.id });
    await h.requests(1);
    expect(h.params(0)).toEqual({
      source: { file: FILE },
      symbol: GET.id,
      base: { revision: REVISION, text: 'saved\n' },
      workspace: { root: ROOT },
    });
    // No file set and no index for a control flow.
    expect(h.ports.workspace.fileSet).not.toHaveBeenCalled();
  });

  it('sends a deleted file without text, so its symbols come back as ghosts', async () => {
    const h = harness({
      missing: [FILE],
      baseFor: { kind: 'base', base: { revision: REVISION, text: 'def f(): pass\n' } },
    });
    h.controller.show({
      view: 'controlFlow',
      root: ROOT,
      file: FILE,
      symbol: 'py:retrying_client.f',
    });
    await h.requests(1);
    expect(h.params(0)).toMatchObject({
      source: { file: FILE, text: null },
      base: { revision: REVISION, text: 'def f(): pass\n' },
    });
  });

  it('adds why there are no changes: Git unavailable, no base, a capped folder, an omitted base', async () => {
    const unavailable = harness({
      baseFor: { kind: 'unavailable', reason: 'untrusted' },
      comparison: { kind: 'unavailable', reason: 'untrusted' },
      fileSet: { capped: true, total: 7000 },
    });
    unavailable.controller.show(ANATOMY);
    await unavailable.requests(1);
    const rules: Diagnostic = {
      severity: 'warning',
      code: 'rules-file-invalid',
      message: 'restricted',
      args: { detail: 'restricted' },
    };
    await answer(unavailable, 0, documentOf('classAnatomy'), [rules]);
    expect(unavailable.graphs()[0]?.document?.diagnostics.map((d) => [d.code, d.args])).toEqual([
      ['rules-file-invalid', { detail: 'restricted' }],
      ['files-capped', { root: ROOT, limit: MAX_FILES_PER_ROOT, total: 7000 }],
      ['git-unavailable', { reason: 'untrusted' }],
    ]);

    const noBase = harness({
      baseFor: { kind: 'problem', problem: { kind: 'noCommit' } },
      comparison: { kind: 'problem', problem: { kind: 'noCommit' } },
    });
    noBase.controller.show(ANATOMY);
    await noBase.requests(1);
    await answer(noBase, 0, documentOf('classAnatomy'));
    expect(noBase.graphs()[0]?.document?.diagnostics).toEqual([
      {
        severity: 'warning',
        code: 'base-unavailable',
        message: 'Changes are not shown: the repository has no commits yet.',
        args: { reason: 'noCommit' },
      },
    ]);

    const omitted = harness({ baseFor: { kind: 'omitted', revision: REVISION } });
    omitted.controller.show({ view: 'controlFlow', root: ROOT, file: FILE, symbol: GET.id });
    await omitted.requests(1);
    expect(omitted.params(0)).not.toHaveProperty('base');
    await answer(omitted, 0, documentOf('controlFlow'));
    expect(omitted.graphs()[0]?.document?.diagnostics.map((d) => d.code)).toEqual([
      'changes-partial',
    ]);
  });

  it('withholds a dirty source above the engine limit, or reports it where it cannot (ADR 012)', async () => {
    const text = 'x'.repeat(ENGINE_FILE_LIMIT + 1);
    const h = harness({
      dirty: [{ file: FILE, text }],
      baseFor: { kind: 'base', base: { revision: REVISION, text: 'old' } },
    });
    h.controller.show(ANATOMY);
    await h.requests(1);
    expect(h.params(0)).toMatchObject({
      source: { file: FILE },
      workspace: { withheld: [{ file: FILE, size: ENGINE_FILE_LIMIT + 1 }] },
    });
    expect(h.params(0)).not.toHaveProperty('base');
    // The control flow sends nothing and shows the host's file-too-large.
    h.controller.show({ view: 'controlFlow', root: ROOT, file: FILE, symbol: GET.id });
    await vi.waitFor(() => {
      expect(h.graphs()).toHaveLength(1);
    });
    expect(h.sent).toHaveLength(1);
    const shown = h.graphs()[0]?.document;
    expect(shown).toMatchObject({ view: 'controlFlow', nodes: [], edges: [] });
    expect(shown?.diagnostics).toEqual([
      expect.objectContaining({ code: 'file-too-large', file: FILE }),
    ]);
  });
});

describe('GraphController: failures, retry and re-analysis', () => {
  it('shows the failure banner and keeps the last document; Retry runs again as a user action', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    await answer(h, 0, documentOf('classAnatomy', { focus: GET.id, nodes: [GET] }));
    h.controller.documentSaved(FILE);
    h.fireTimers();
    await h.requests(2);
    // Re-analysis is no user action: no interactive start, no notification.
    expect(h.sent[1]?.request.userAction).toBe(false);
    h.sent[1]?.settle({ status: 'failed', failure: failure('timeout') });
    await vi.waitFor(() => {
      expect(h.controller.state().banner).toEqual({
        kind: 'timeout',
        retry: 'rerun',
        selectInterpreter: false,
      });
    });
    expect(h.posts).toContainEqual({
      type: 'setBanner',
      banner: { kind: 'timeout', retry: 'rerun', selectInterpreter: false },
    });
    expect(h.graphs()).toHaveLength(1);
    h.controller.pageRequest({ type: 'retry' });
    await h.requests(3);
    expect(h.sent[2]?.request.userAction).toBe(true);
    await answer(h, 2, documentOf('classAnatomy', { focus: GET.id, nodes: [GET] }));
    expect(h.posts).toContainEqual({ type: 'setBanner', banner: null });
    expect(h.ports.user.restartEngine).not.toHaveBeenCalled();
  });

  it('restarts the engine before retrying after a crash loop', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    h.sent[0]?.settle({ status: 'failed', failure: failure('crashLoop') });
    await vi.waitFor(() => {
      expect(h.controller.state().banner?.retry).toBe('restartEngine');
    });
    // The user moves on while the engine restarts: Retry analyzes what the panel shows then.
    let restarted: () => void = () => undefined;
    h.ports.user.restartEngine.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          restarted = resolve;
        }),
    );
    h.controller.pageRequest({ type: 'retry' });
    h.controller.show({ ...ANATOMY, view: 'controlFlow', symbol: GET.id });
    await h.requests(2);
    restarted();
    await h.requests(3);
    expect(h.ports.user.restartEngine).toHaveBeenCalledOnce();
    expect(h.sent[2]?.request.type.method).toBe('python/controlFlow');
    expect(h.sent[2]?.request.userAction).toBe(true);
  });

  it('runs Select Interpreter, then analyzes again', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    h.sent[0]?.settle({ status: 'failed', failure: failure('noInterpreter') });
    h.controller.pageRequest({ type: 'selectInterpreter' });
    await h.requests(2);
    expect(h.ports.user.selectInterpreter).toHaveBeenCalledOnce();
    expect(h.sent[1]?.request.userAction).toBe(true);
  });

  it('asks for a module graph once more after a timeout, and notifies only for the attempt that counts', async () => {
    const h = harness();
    h.controller.show({ view: 'moduleGraph', root: ROOT });
    await h.indexed(1);
    h.indexing[0]?.settle({ status: 'ok', files: 2, parsed: 2, reused: 0, diagnostics: [] });
    await h.requests(1);
    // The first attempt is quiet: its timeout is no failure the user has to hear about.
    expect(h.sent[0]?.request.userAction).toBe(false);
    h.sent[0]?.settle({ status: 'failed', failure: failure('timeout') });
    await h.indexed(2);
    h.indexing[1]?.settle({ status: 'ok', files: 2, parsed: 0, reused: 2, diagnostics: [] });
    await h.requests(2);
    expect(h.sent[1]?.request.userAction).toBe(true);
    h.sent[1]?.settle({ status: 'failed', failure: failure('timeout') });
    await vi.waitFor(() => {
      expect(h.controller.state().banner?.kind).toBe('timeout');
    });
    expect(h.sent).toHaveLength(2);
    expect(h.ports.notifier.notify).not.toHaveBeenCalled();

    // Any other failure of the quiet attempt gets the user action's one notification.
    const other = harness();
    other.controller.show({ view: 'moduleGraph', root: ROOT });
    await other.indexed(1);
    other.indexing[0]?.settle({ status: 'ok', files: 2, parsed: 2, reused: 0, diagnostics: [] });
    await other.requests(1);
    other.sent[0]?.settle({ status: 'failed', failure: failure('engineError') });
    await vi.waitFor(() => {
      expect(other.ports.notifier.notify).toHaveBeenCalledOnce();
    });
    expect(other.controller.state().banner?.kind).toBe('engineError');
  });

  it('analyzes again 500 ms after the last edit, at once after a save, only for what it shows', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    await answer(h, 0, documentOf('classAnatomy', { focus: GET.id, nodes: [GET] }));
    h.controller.documentChanged('/elsewhere/x.py');
    expect(h.timers).toHaveLength(0);
    h.controller.documentChanged(OTHER);
    h.controller.documentChanged(FILE);
    expect(h.timers.map((timer) => [timer.ms, timer.cleared])).toEqual([
      [EDIT_DELAY_MS, true],
      [EDIT_DELAY_MS, false],
    ]);
    h.fireTimers();
    await h.requests(2);
    // The entry now names the symbol the engine focused, so edits that move it keep the view on it,
    // and its name's position as the fallback.
    expect(h.params(1)).toMatchObject({ symbol: GET.id, position: GET.selectionRange?.start });
    h.controller.documentSaved(FILE);
    expect(h.timers.at(-1)?.ms).toBe(0);
  });

  it('asks at the last position quietly, also for a user action, and keeps the first answer when that fails', async () => {
    const h = harness();
    const range: Range = {
      file: FILE,
      start: { line: 30, character: 0 },
      end: { line: 30, character: 12 },
    };
    const name: Range = {
      file: FILE,
      start: { line: 30, character: 4 },
      end: { line: 30, character: 10 },
    };
    const entry: Node = {
      id: 'py:retrying_client.helper@entry',
      kind: 'entry',
      label: 'def helper()',
      range,
      selectionRange: name,
    };
    const ghost: Node = {
      ...entry,
      range: { ...range, revision: REVISION },
      selectionRange: { ...name, revision: REVISION },
      change: 'deleted',
    };
    h.controller.show({
      view: 'controlFlow',
      root: ROOT,
      file: FILE,
      position: { line: 31, character: 8 },
    });
    await h.requests(1);
    await answer(h, 0, documentOf('controlFlow', { focus: entry.id, nodes: [entry] }));
    h.controller.show({ view: 'classAnatomy', root: ROOT, file: FILE });
    await h.requests(2);
    await answer(h, 1, documentOf('classAnatomy'));
    // Back to the control flow (a user action), whose function only the base has now.
    h.controller.pageRequest({ type: 'navigate', direction: 'back' });
    await h.requests(3);
    expect(h.sent[2]?.request.userAction).toBe(true);
    expect(h.params(2)).toMatchObject({ symbol: 'py:retrying_client.helper' });
    h.sent[2]?.settle({
      status: 'ok',
      result: documentOf('controlFlow', { focus: ghost.id, nodes: [ghost] }),
      hostDiagnostics: [],
    });
    await h.requests(4);
    expect(h.params(3)).toMatchObject({ position: { line: 30, character: 4 } });
    expect(h.sent[3]?.request.userAction).toBe(false);
    h.sent[3]?.settle({ status: 'failed', failure: failure('timeout') });
    await vi.waitFor(() => {
      expect(h.controller.state().busy).toBe(false);
    });
    expect(h.controller.state().banner).toBeNull();
    expect(h.graphs().at(-1)?.document?.nodes).toEqual([ghost]);
  });

  it('re-analyzes a control flow only for its own file', async () => {
    const h = harness();
    h.controller.show({ view: 'controlFlow', root: ROOT, file: FILE, symbol: GET.id });
    await h.requests(1);
    h.controller.documentChanged(OTHER);
    expect(h.timers).toHaveLength(0);
    h.controller.documentChanged(FILE);
    expect(h.timers).toHaveLength(1);
  });

  it('marks a hidden panel stale and analyzes it once its page is back', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    await answer(h, 0, documentOf('classAnatomy', { focus: GET.id, nodes: [GET] }));
    h.state.visible = false;
    h.controller.documentSaved(FILE);
    h.fireTimers();
    expect(h.sent).toHaveLength(1);
    expect(h.controller.state().stale).toBe(true);
    h.state.visible = true;
    h.posts.length = 0;
    h.controller.pageReady();
    // The new page gets the document first, then the refresh starts.
    expect(h.posts[0]).toMatchObject({ type: 'setGraph', serial: 1 });
    await h.requests(2);
    expect(h.controller.state().stale).toBe(false);
  });

  it('keeps the user action of a Show command on a hidden, stale panel when its page is back', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    await answer(h, 0, documentOf('classAnatomy', { focus: GET.id, nodes: [GET] }));
    h.state.visible = false;
    h.controller.documentSaved(FILE);
    h.fireTimers();
    expect(h.controller.state().stale).toBe(true);
    // A CodeLens click reveals the panel; its new page reports ready while the run works.
    h.state.visible = true;
    h.controller.show({ view: 'controlFlow', root: ROOT, file: FILE, symbol: GET.id });
    expect(h.controller.state().stale).toBe(false);
    await h.requests(2);
    h.controller.pageReady();
    await Promise.resolve();
    expect(h.sent).toHaveLength(2);
    expect(h.sent[1]?.cancelled).toBe(false);
    expect(h.sent[1]?.request.userAction).toBe(true);

    // The module graph's quiet first attempt keeps the user action's one notification.
    const m = harness();
    m.controller.show(ANATOMY);
    await m.requests(1);
    await answer(m, 0, documentOf('classAnatomy'));
    m.state.visible = false;
    m.controller.documentSaved(FILE);
    m.fireTimers();
    m.state.visible = true;
    m.controller.show({ view: 'moduleGraph', root: ROOT });
    m.controller.pageReady();
    await m.indexed(1);
    m.indexing[0]?.settle({ status: 'ok', files: 2, parsed: 2, reused: 0, diagnostics: [] });
    await m.requests(2);
    expect(m.indexing).toHaveLength(1);
    expect(m.indexing[0]?.options.userAction).toBe(true);
    m.sent[1]?.settle({ status: 'failed', failure: failure('engineError') });
    await vi.waitFor(() => {
      expect(m.ports.notifier.notify).toHaveBeenCalledOnce();
    });
  });

  it('keeps the user action when an edit re-analyzes before its run answered', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    h.controller.documentChanged(FILE);
    h.fireTimers();
    await h.requests(2);
    expect(h.sent[0]?.cancelled).toBe(true);
    // The user's run did not answer yet: the one that replaces it is still the user's action.
    expect(h.sent[1]?.request.userAction).toBe(true);
    await answer(h, 1, documentOf('classAnatomy', { focus: GET.id, nodes: [GET] }));
    // Once it answered, re-analysis is quiet again.
    h.controller.documentChanged(FILE);
    h.fireTimers();
    await h.requests(3);
    expect(h.sent[2]?.request.userAction).toBe(false);
  });

  it('lets a run finish before a Git change analyzes again', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    h.controller.changesChanged();
    h.controller.changesChanged();
    expect(h.sent[0]?.cancelled).toBe(false);
    expect(h.timers).toHaveLength(0);
    await answer(h, 0, documentOf('classAnatomy'));
    expect(h.timers).toHaveLength(1);
    h.fireTimers();
    await h.requests(2);
  });

  it('sends changed graph settings to the page and analyzes again', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    await answer(h, 0, documentOf('classAnatomy'));
    h.setSettings({ maxNodes: 120 });
    h.controller.settingsChanged({ settings: ['hearback.graph.maxNodes'] });
    expect(h.posts.at(-1)).toEqual({
      type: 'settings',
      settings: { maxNodes: 120, defaultHops: 2 },
    });
    h.controller.settingsChanged({ settings: ['hearback.engine.useJedi'] });
    expect(h.posts.filter((message) => message.type === 'settings')).toHaveLength(1);
    h.fireTimers();
    await h.requests(2);
    // A reloaded page gets the new settings with the document.
    h.controller.pageReady();
    expect(h.graphs().at(-1)?.settings.maxNodes).toBe(120);
  });

  it('analyzes again when the workspace becomes trusted', async () => {
    const h = harness();
    h.controller.trustGranted();
    expect(h.timers).toHaveLength(0);
    h.controller.show(ANATOMY);
    await h.requests(1);
    await answer(h, 0, documentOf('classAnatomy'));
    h.controller.trustGranted();
    h.fireTimers();
    await h.requests(2);
  });
});

describe('GraphController: the shown function deleted or renamed (D-M5-1)', () => {
  // The engine's answers are those that engine/tests/test_changes.py pins for these edits: the
  // lost symbol's ghost or its symbol-not-found, the function at the old name's position with its
  // change status, and renamedFrom where the engine pairs a rename (a control flow's entry carries
  // it too). The old name was at line 30, character 4.
  const AT = { line: 30, character: 4 };
  const M = 'py:retrying_client';

  /** A node of a function (a control flow's entry when the id ends in '@entry') at line 30. */
  function at(
    id: string,
    options: { change?: Node['change']; renamedFrom?: string; ghost?: boolean } = {},
  ): Node {
    const revision = options.ghost === true ? { revision: REVISION } : {};
    const change = options.ghost === true ? 'deleted' : options.change;
    return {
      id,
      kind: id.endsWith('@entry') ? 'entry' : 'function',
      label: id,
      range: {
        file: FILE,
        start: { line: 30, character: 0 },
        end: { line: 32, character: 0 },
        ...revision,
      },
      selectionRange: { file: FILE, start: AT, end: { line: 30, character: 10 }, ...revision },
      ...(change === undefined ? {} : { change }),
      ...(options.renamedFrom === undefined
        ? {}
        : { changeDetail: { renamedFrom: options.renamedFrom } }),
    };
  }

  function gone(symbol: string): Diagnostic {
    return {
      severity: 'warning',
      code: 'symbol-not-found',
      message: `The file has no function or method with the id ${symbol}.`,
      args: { symbol },
    };
  }

  /** A document that focuses `focus` (none: nothing found), compared unless said otherwise. */
  function answerOf(
    view: GraphDocument['view'],
    options: { focus?: Node; diagnostics?: Diagnostic[]; compared?: boolean } = {},
  ): GraphDocument {
    return documentOf(view, {
      ...(options.focus === undefined ? {} : { focus: options.focus.id }),
      nodes: options.focus === undefined ? [] : [options.focus],
      diagnostics: options.diagnostics ?? [],
      ...(options.compared === false ? {} : { baseRevision: REVISION }),
    });
  }

  /** Shows a control flow opened at the cursor, which the engine answers with `shown`. */
  async function controlFlowOf(shown: Node, compared = true): Promise<Harness> {
    const h = harness();
    h.controller.show({ view: 'controlFlow', root: ROOT, file: FILE, position: AT });
    await h.requests(1);
    await answer(h, 0, answerOf('controlFlow', { focus: shown, compared }));
    return h;
  }

  /**
   * One edit of a shown control flow: the request names `symbol`, the engine answers `first`, and
   * where the function is lost, the host asks quietly at the old name's position for `second`.
   */
  async function editFlow(
    h: Harness,
    symbol: string,
    first: GraphDocument,
    second?: GraphDocument,
  ): Promise<GraphDocument | null | undefined> {
    const asked = h.sent.length;
    h.controller.documentChanged(FILE);
    h.fireTimers();
    await h.requests(asked + 1);
    expect(h.params(asked)).toEqual({
      source: { file: FILE },
      symbol,
      workspace: { root: ROOT },
    });
    if (second === undefined) {
      await answer(h, asked, first);
    } else {
      h.sent[asked]?.settle({ status: 'ok', result: first, hostDiagnostics: [] });
      await h.requests(asked + 2);
      expect(h.params(asked + 1)).toEqual({
        source: { file: FILE },
        position: AT,
        workspace: { root: ROOT },
      });
      expect(h.sent[asked + 1]?.request.userAction).toBe(false);
      await answer(h, asked + 1, second);
    }
    expect(h.sent).toHaveLength(asked + (second === undefined ? 1 : 2));
    return h.graphs().at(-1)?.document;
  }

  /** Shows a call graph or class anatomy of `shown`, as the engine first answers it. */
  async function viewOf(
    view: 'callGraph' | 'classAnatomy',
    shown: Node,
    compared = true,
  ): Promise<Harness> {
    const h = harness();
    h.controller.show({ view, root: ROOT, file: FILE, symbol: shown.id });
    if (view === 'callGraph') {
      await h.indexed(1);
      h.indexing[0]?.settle({ status: 'ok', files: 2, parsed: 2, reused: 0, diagnostics: [] });
    }
    await h.requests(1);
    await answer(h, 0, answerOf(view, { focus: shown, compared }));
    return h;
  }

  /**
   * One edit of a shown call graph or class anatomy: the request names `symbol` with the old
   * name's position, where the engine falls back by itself; it answers `found`.
   */
  async function edit(
    h: Harness,
    symbol: string,
    found: GraphDocument,
  ): Promise<GraphDocument | null | undefined> {
    const asked = h.sent.length;
    const indexed = h.indexing.length;
    h.controller.documentChanged(FILE);
    h.fireTimers();
    if (found.view === 'callGraph') {
      await h.indexed(indexed + 1);
      h.indexing[indexed]?.settle({
        status: 'ok',
        files: 2,
        parsed: 1,
        reused: 1,
        diagnostics: [],
      });
    }
    await h.requests(asked + 1);
    expect(h.params(asked)).toMatchObject({ symbol, position: AT });
    await answer(h, asked, found);
    expect(h.sent).toHaveLength(asked + 1);
    return h.graphs().at(-1)?.document;
  }

  it('(i) shows a new function that moved up to a deleted one with the notice, as long as it follows the position', async () => {
    const helper = `${M}.helper`;
    const fresh = `${M}.fresh`;
    const h = await controlFlowOf(at(`${helper}@entry`, { change: 'unchanged' }));
    // Deleted with the blank lines after it: the base has it (its ghost), and the function after
    // it, new in the working tree, is now at its name's position.
    const ghost = answerOf('controlFlow', { focus: at(`${helper}@entry`, { ghost: true }) });
    const moved = answerOf('controlFlow', { focus: at(`${fresh}@entry`, { change: 'added' }) });
    let shown = await editFlow(h, helper, ghost, moved);
    expect(shown?.focus).toBe(`${fresh}@entry`);
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(helper, fresh)]);
    expect(h.graphs().at(-1)?.target).toEqual({ root: ROOT, nodeId: `${fresh}@entry` });
    // The entry keeps asking for its own function, so the notice stays while the view follows the
    // position.
    shown = await editFlow(h, helper, ghost, moved);
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(helper, fresh)]);
    // Undone: the function is back by its id, without the notice and without a second question.
    shown = await editFlow(h, helper, answerOf('controlFlow', { focus: at(`${helper}@entry`) }));
    expect(shown?.focus).toBe(`${helper}@entry`);
    expect(shown?.diagnostics).toEqual([]);

    // The call graph falls back to the position by itself: the notice replaces the old name's
    // symbol-not-found, ahead of the engine's other diagnostics, so that the page never folds it.
    const calls = await viewOf('callGraph', at(helper, { change: 'unchanged' }));
    const jedi: Diagnostic = {
      severity: 'warning',
      code: 'jedi-unavailable',
      message: 'Jedi failed.',
      args: { detail: 'ImportError' },
    };
    shown = await edit(
      calls,
      helper,
      answerOf('callGraph', {
        focus: at(fresh, { change: 'added' }),
        diagnostics: [jedi, gone(helper)],
      }),
    );
    expect(shown?.focus).toBe(fresh);
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(helper, fresh), jedi]);
  });

  it('(ii) shows the next new function in place of a deleted new one with the notice', async () => {
    const n1 = `${M}.n1`;
    const n2 = `${M}.n2`;
    // n1 and n2 are new in the working tree (in a file the branch added, too): no ghost of n1,
    // and n2 is new, as a function renamed past what the engine pairs would be.
    const h = await controlFlowOf(at(`${n1}@entry`, { change: 'added' }));
    const shown = await editFlow(
      h,
      n1,
      answerOf('controlFlow', { diagnostics: [gone(n1)] }),
      answerOf('controlFlow', { focus: at(`${n2}@entry`, { change: 'added' }) }),
    );
    expect(shown?.focus).toBe(`${n2}@entry`);
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(n1, n2)]);
    // Without the notice the old rules took any added function over silently.
    const calls = await viewOf('callGraph', at(n1, { change: 'added' }));
    const graph = await edit(
      calls,
      n1,
      answerOf('callGraph', { focus: at(n2, { change: 'added' }), diagnostics: [gone(n1)] }),
    );
    expect(graph?.diagnostics).toEqual([symbolReplacedDiagnostic(n1, n2)]);
  });

  it('(iii) shows the same-named method of the next class with the notice, not silently', async () => {
    const lost = `${M}.A.__init__`;
    const next = `${M}.B.__init__`;
    // A new class A deleted while its __init__ is shown; class B, which the base has, moves up.
    const h = await controlFlowOf(at(`${lost}@entry`, { change: 'added' }));
    const shown = await editFlow(
      h,
      lost,
      answerOf('controlFlow', { diagnostics: [gone(lost)] }),
      answerOf('controlFlow', { focus: at(`${next}@entry`, { change: 'unchanged' }) }),
    );
    expect(shown?.focus).toBe(`${next}@entry`);
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(lost, next)]);
    const anatomy = await viewOf('classAnatomy', at(lost, { change: 'added' }));
    const card = await edit(
      anatomy,
      lost,
      answerOf('classAnatomy', {
        focus: at(next, { change: 'unchanged' }),
        diagnostics: [gone(lost)],
      }),
    );
    expect(card?.focus).toBe(next);
    expect(card?.diagnostics).toEqual([symbolReplacedDiagnostic(lost, next)]);
  });

  it('follows a rename the engine confirms silently, also renamed again and with its class', async () => {
    const helper = `${M}.helper`;
    const h = await controlFlowOf(at(`${helper}@entry`, { change: 'unchanged' }));
    // Renamed: no ghost, and the function at the position names the old id.
    const renamed = at(`${M}.helper2@entry`, { change: 'modified', renamedFrom: helper });
    let shown = await editFlow(
      h,
      helper,
      answerOf('controlFlow', { diagnostics: [gone(helper)] }),
      answerOf('controlFlow', { focus: renamed }),
    );
    expect(shown?.focus).toBe(renamed.id);
    expect(shown?.diagnostics).toEqual([]);
    // The entry follows the new name: the next edit names it. Renamed again, the function names
    // the base's id, which the entry remembers (a rename typed in several steps).
    const again = at(`${M}.helper23@entry`, { change: 'modified', renamedFrom: helper });
    shown = await editFlow(
      h,
      `${M}.helper2`,
      answerOf('controlFlow', { diagnostics: [gone(`${M}.helper2`)] }),
      answerOf('controlFlow', { focus: again }),
    );
    expect(shown?.focus).toBe(again.id);
    expect(shown?.diagnostics).toEqual([]);
    await editFlow(h, `${M}.helper23`, answerOf('controlFlow', { focus: again }));
    // Shown before the base was known (Git reports it after the first request): the entry has no
    // base id, and the old id that the engine names confirms the rename.
    const early = await controlFlowOf(at(`${helper}@entry`), false);
    shown = await editFlow(
      early,
      helper,
      answerOf('controlFlow', { diagnostics: [gone(helper)] }),
      answerOf('controlFlow', { focus: renamed }),
    );
    expect(shown?.focus).toBe(renamed.id);
    expect(shown?.diagnostics).toEqual([]);

    // A method whose class was renamed keeps its header: its entry is unchanged and names the old
    // id.
    const method = await controlFlowOf(at(`${M}.A.f@entry`, { change: 'unchanged' }));
    shown = await editFlow(
      method,
      `${M}.A.f`,
      answerOf('controlFlow', { diagnostics: [gone(`${M}.A.f`)] }),
      answerOf('controlFlow', {
        focus: at(`${M}.B.f@entry`, { change: 'unchanged', renamedFrom: `${M}.A.f` }),
      }),
    );
    expect(shown?.focus).toBe(`${M}.B.f@entry`);
    expect(shown?.diagnostics).toEqual([]);

    // The call graph: the old name's symbol-not-found goes.
    const calls = await viewOf('callGraph', at(helper, { change: 'unchanged' }));
    const graph = await edit(
      calls,
      helper,
      answerOf('callGraph', {
        focus: at(`${M}.fetch`, { change: 'added', renamedFrom: helper }),
        diagnostics: [gone(helper)],
      }),
    );
    expect(graph?.diagnostics).toEqual([]);
    expect(calls.graphs().at(-1)?.target).toEqual({ root: ROOT, nodeId: `${M}.fetch` });
  });

  it('follows the undo of a rename silently, also of one the working tree made', async () => {
    const helper = `${M}.helper`;
    // Opened on fetch, which the working tree renamed from helper: its entry names the old id.
    const h = await controlFlowOf(
      at(`${M}.fetch@entry`, { change: 'modified', renamedFrom: helper }),
    );
    // Renamed back: fetch is in neither version, and helper is the base's own again.
    let shown = await editFlow(
      h,
      `${M}.fetch`,
      answerOf('controlFlow', { diagnostics: [gone(`${M}.fetch`)] }),
      answerOf('controlFlow', { focus: at(`${helper}@entry`, { change: 'unchanged' }) }),
    );
    expect(shown?.focus).toBe(`${helper}@entry`);
    expect(shown?.diagnostics).toEqual([]);
    await editFlow(h, helper, answerOf('controlFlow', { focus: at(`${helper}@entry`) }));

    // Renamed by the user and back again, in the call graph.
    const calls = await viewOf('callGraph', at(helper, { change: 'unchanged' }));
    const load = at(`${M}.load`, { change: 'added', renamedFrom: helper });
    shown = await edit(
      calls,
      helper,
      answerOf('callGraph', { focus: load, diagnostics: [gone(helper)] }),
    );
    expect(shown?.diagnostics).toEqual([]);
    shown = await edit(
      calls,
      load.id,
      answerOf('callGraph', {
        focus: at(helper, { change: 'unchanged' }),
        diagnostics: [gone(load.id)],
      }),
    );
    expect(shown?.focus).toBe(helper);
    expect(shown?.diagnostics).toEqual([]);
  });

  it('shows a rename in a file without a base with the notice, until the name comes back', async () => {
    const helper = `${M}.helper`;
    // Without a base nothing can confirm a rename: the position decides, with the notice.
    const h = await controlFlowOf(at(`${helper}@entry`), false);
    const renamed = answerOf('controlFlow', { focus: at(`${M}.helper2@entry`), compared: false });
    const lost = answerOf('controlFlow', { diagnostics: [gone(helper)], compared: false });
    let shown = await editFlow(h, helper, lost, renamed);
    expect(shown?.focus).toBe(`${M}.helper2@entry`);
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(helper, `${M}.helper2`)]);
    shown = await editFlow(h, helper, lost, renamed);
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(helper, `${M}.helper2`)]);
    // The old name typed back.
    shown = await editFlow(
      h,
      helper,
      answerOf('controlFlow', { focus: at(`${helper}@entry`), compared: false }),
    );
    expect(shown?.diagnostics).toEqual([]);

    const calls = await viewOf('callGraph', at(helper), false);
    shown = await edit(
      calls,
      helper,
      answerOf('callGraph', {
        focus: at(`${M}.helper2`),
        diagnostics: [gone(helper)],
        compared: false,
      }),
    );
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(helper, `${M}.helper2`)]);
  });

  it('keeps the ghost or the symbol-not-found when nothing is at the position', async () => {
    const last = `${M}.last`;
    // The last function deleted: the base draws its ghost, and nothing is at its name's position.
    const ghost = answerOf('controlFlow', { focus: at(`${last}@entry`, { ghost: true }) });
    const h = await controlFlowOf(at(`${last}@entry`, { change: 'unchanged' }));
    let shown = await editFlow(
      h,
      last,
      ghost,
      answerOf('controlFlow', { diagnostics: [gone(last)] }),
    );
    expect(shown).toEqual(ghost);
    // The ghost has no working position: later edits ask for it by its id alone.
    await editFlow(h, last, ghost);
    // Without a base: the symbol-not-found.
    const plain = await controlFlowOf(at(`${last}@entry`), false);
    const lost = answerOf('controlFlow', { diagnostics: [gone(last)], compared: false });
    shown = await editFlow(plain, last, lost, lost);
    expect(shown?.diagnostics).toEqual([gone(last)]);
    // The call graph without a base: its symbol-not-found, nothing shown.
    const calls = await viewOf('callGraph', at(last), false);
    shown = await edit(
      calls,
      last,
      answerOf('callGraph', { diagnostics: [gone(last)], compared: false }),
    );
    expect(shown?.diagnostics).toEqual([gone(last)]);
    expect(shown?.focus).toBeUndefined();
    // A symbol the user asked for, which no shown function stands for yet, keeps its warning.
    const asked = harness();
    asked.controller.show({ view: 'classAnatomy', root: ROOT, file: FILE, symbol: GET.id });
    await asked.requests(1);
    await answer(
      asked,
      0,
      documentOf('classAnatomy', { nodes: [GET], diagnostics: [gone(GET.id)] }),
    );
    expect(asked.graphs().at(-1)?.document?.diagnostics).toEqual([gone(GET.id)]);
  });

  it('keeps the function it follows by position when an edit above moves it', async () => {
    const helper = `${M}.helper`;
    const fresh = `${M}.fresh`;
    const other = `${M}.other`;
    /** A node `lines` lines further down. */
    const down = (node: Node, lines: number): Node => {
      const move = (range: Range): Range => ({
        ...range,
        start: { ...range.start, line: range.start.line + lines },
        end: { ...range.end, line: range.end.line + lines },
      });
      return {
        ...node,
        ...(node.range === undefined ? {} : { range: move(node.range) }),
        ...(node.selectionRange === undefined ? {} : { selectionRange: move(node.selectionRange) }),
      };
    };
    const below = { line: AT.line + 7, character: AT.character };

    // The call graph without a base: helper deleted, fresh moved up to its place.
    const calls = await viewOf('callGraph', at(helper), false);
    let shown = await edit(
      calls,
      helper,
      answerOf('callGraph', { focus: at(fresh), diagnostics: [gone(helper)], compared: false }),
    );
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(helper, fresh)]);
    // Seven lines typed above it: nothing is at the position any more. The host asks quietly for
    // the function it follows by its id, and keeps it in view with the notice.
    let asked = calls.sent.length;
    calls.controller.documentChanged(FILE);
    calls.fireTimers();
    await calls.indexed(3);
    calls.indexing[2]?.settle({ status: 'ok', files: 2, parsed: 1, reused: 1, diagnostics: [] });
    await calls.requests(asked + 1);
    expect(calls.params(asked)).toMatchObject({ symbol: helper, position: AT });
    calls.sent[asked]?.settle({
      status: 'ok',
      result: answerOf('callGraph', { diagnostics: [gone(helper)], compared: false }),
      hostDiagnostics: [],
    });
    await calls.requests(asked + 2);
    expect(calls.params(asked + 1)).toMatchObject({ symbol: fresh });
    expect(calls.params(asked + 1)).not.toHaveProperty('position');
    expect(calls.sent[asked + 1]?.request.userAction).toBe(false);
    await answer(calls, asked + 1, answerOf('callGraph', { focus: down(at(fresh), 7) }));
    shown = calls.graphs().at(-1)?.document;
    expect(shown?.focus).toBe(fresh);
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(helper, fresh)]);
    // From now on the entry asks for helper at fresh's new position, where the engine finds it.
    asked = calls.sent.length;
    calls.controller.documentChanged(FILE);
    calls.fireTimers();
    await calls.indexed(4);
    calls.indexing[3]?.settle({ status: 'ok', files: 2, parsed: 1, reused: 1, diagnostics: [] });
    await calls.requests(asked + 1);
    expect(calls.params(asked)).toMatchObject({ symbol: helper, position: below });
    await answer(
      calls,
      asked,
      answerOf('callGraph', {
        focus: down(at(fresh), 7),
        diagnostics: [gone(helper)],
        compared: false,
      }),
    );
    expect(calls.sent).toHaveLength(asked + 1);
    expect(calls.graphs().at(-1)?.document?.diagnostics).toEqual([
      symbolReplacedDiagnostic(helper, fresh),
    ]);

    // The control flow with a base: helper's ghost, and another function at the position after
    // the edit above. The followed function wins over what slid under the position.
    const h = await controlFlowOf(at(`${helper}@entry`, { change: 'unchanged' }));
    const ghost = answerOf('controlFlow', { focus: at(`${helper}@entry`, { ghost: true }) });
    shown = await editFlow(
      h,
      helper,
      ghost,
      answerOf('controlFlow', { focus: at(`${fresh}@entry`, { change: 'added' }) }),
    );
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(helper, fresh)]);
    asked = h.sent.length;
    h.controller.documentChanged(FILE);
    h.fireTimers();
    await h.requests(asked + 1);
    h.sent[asked]?.settle({ status: 'ok', result: ghost, hostDiagnostics: [] });
    await h.requests(asked + 2);
    expect(h.params(asked + 1)).toMatchObject({ position: AT });
    h.sent[asked + 1]?.settle({
      status: 'ok',
      result: answerOf('controlFlow', { focus: at(`${other}@entry`, { change: 'added' }) }),
      hostDiagnostics: [],
    });
    await h.requests(asked + 3);
    expect(h.params(asked + 2)).toEqual({
      source: { file: FILE },
      symbol: fresh,
      workspace: { root: ROOT },
    });
    expect(h.sent[asked + 2]?.request.userAction).toBe(false);
    await answer(
      h,
      asked + 2,
      answerOf('controlFlow', { focus: down(at(`${fresh}@entry`, { change: 'added' }), 7) }),
    );
    shown = h.graphs().at(-1)?.document;
    expect(shown?.focus).toBe(`${fresh}@entry`);
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(helper, fresh)]);
    // The lost function back by its id ends the following, without the notice.
    shown = await editFlow(h, helper, answerOf('controlFlow', { focus: at(`${helper}@entry`) }));
    expect(shown?.focus).toBe(`${helper}@entry`);
    expect(shown?.diagnostics).toEqual([]);
  });

  it('drops the notice when the user makes an explicit choice, and adopts what the entry showed', async () => {
    const helper = `${M}.helper`;
    const next = `${M}.next`;
    const h = await controlFlowOf(at(`${helper}@entry`, { change: 'unchanged' }));
    const lost = answerOf('controlFlow', { focus: at(`${helper}@entry`, { ghost: true }) });
    const moved = answerOf('controlFlow', { focus: at(`${next}@entry`, { change: 'unchanged' }) });
    await editFlow(h, helper, lost, moved);
    // Back at the first entry moves nothing, and the entry keeps following the position.
    h.controller.pageRequest({ type: 'navigate', direction: 'back' });
    let shown = await editFlow(h, helper, lost, moved);
    expect(shown?.diagnostics).toEqual([symbolReplacedDiagnostic(helper, next)]);
    // The view switcher opens the call graph of the function shown.
    h.controller.pageRequest({ type: 'requestView', view: 'callGraph', nodeId: `${next}@entry` });
    await h.indexed(1);
    h.indexing[0]?.settle({ status: 'ok', files: 2, parsed: 2, reused: 0, diagnostics: [] });
    const asked = h.sent.length;
    await h.requests(asked + 1);
    expect(h.params(asked)).toMatchObject({ symbol: next, position: AT });
    await answer(h, asked, answerOf('callGraph', { focus: at(next, { change: 'unchanged' }) }));
    // Back: the control flow's entry adopted the function it showed, which it asks for now.
    h.controller.pageRequest({ type: 'navigate', direction: 'back' });
    await h.requests(asked + 2);
    expect(h.params(asked + 1)).toEqual({
      source: { file: FILE },
      symbol: next,
      workspace: { root: ROOT },
    });
    expect(h.sent[asked + 1]?.request.userAction).toBe(true);
    await answer(h, asked + 1, moved);
    shown = h.graphs().at(-1)?.document;
    expect(shown?.focus).toBe(`${next}@entry`);
    expect(shown?.diagnostics).toEqual([]);

    // A Show command does the same for the entry it leaves.
    const shows = await controlFlowOf(at(`${helper}@entry`, { change: 'unchanged' }));
    await editFlow(shows, helper, lost, moved);
    shows.controller.show(ANATOMY);
    await shows.requests(shows.sent.length + 1);
    await answer(shows, shows.sent.length - 1, documentOf('classAnatomy'));
    shows.controller.pageRequest({ type: 'navigate', direction: 'back' });
    await shows.requests(shows.sent.length + 1);
    expect(shows.params(shows.sent.length - 1)).toMatchObject({ symbol: next });
  });
});

describe('GraphController: a file that does not parse (P1-025)', () => {
  it('sends the unparsed document with the shown target, and replays both to a new page', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    const good = documentOf('classAnatomy', { focus: GET.id, nodes: [GET] });
    await answer(h, 0, good);
    h.controller.documentChanged(FILE);
    h.fireTimers();
    await h.requests(2);
    const broken = documentOf('classAnatomy', { nodes: [], diagnostics: [SYNTAX_ERROR] });
    await answer(h, 1, broken);
    const sent = h.graphs();
    expect(sent).toHaveLength(2);
    expect(sent[1]).toMatchObject({
      document: broken,
      target: { root: ROOT, nodeId: GET.id },
      serial: 2,
    });
    expect(h.controller.lastGraph()).toBe(sent[1]);
    expect(h.controller.state().target).toEqual({ root: ROOT, nodeId: GET.id });
    // "Go to the Error" points into the unparsed document's diagnostics.
    h.controller.pageRequest({ type: 'openDiagnostic', index: 0 });
    expect(h.ports.user.reveal).toHaveBeenCalledWith(
      { file: FILE, range: { start: SYNTAX_ERROR.range?.start, end: SYNTAX_ERROR.range?.end } },
      true,
    );
    // The page still shows the last graph: a click on one of its nodes reveals it.
    h.controller.pageRequest({ type: 'openNode', nodeId: GET.id, focusEditor: false });
    expect(h.ports.user.reveal).toHaveBeenLastCalledWith(
      { file: FILE, range: { start: GET.selectionRange?.start, end: GET.selectionRange?.end } },
      false,
    );
    h.posts.length = 0;
    h.controller.pageReady();
    expect(h.graphs().map((message) => message.serial)).toEqual([1, 2]);
  });

  it('shows an unparsed document of another target as it is', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    await answer(h, 0, documentOf('classAnatomy', { focus: GET.id, nodes: [GET] }));
    h.controller.show({ ...ANATOMY, file: OTHER, position: { line: 0, character: 0 } });
    await h.requests(2);
    const broken = documentOf('classAnatomy', { nodes: [], diagnostics: [SYNTAX_ERROR] });
    await answer(h, 1, broken);
    expect(h.graphs()[1]?.target).toEqual({ root: ROOT });
    expect(h.controller.lastGraph().serial).toBe(2);
  });
});

describe("GraphController: the page's requests", () => {
  async function shown(h: Harness, target: GraphTarget, document: GraphDocument) {
    h.controller.show(target);
    await h.requests(h.sent.length + 1);
    await answer(h, h.sent.length - 1, document);
  }

  it('switches the view of the anchor and goes back and forward through the history', async () => {
    const h = harness();
    await shown(h, ANATOMY, documentOf('classAnatomy', { focus: GET.id, nodes: [GET] }));
    h.controller.pageRequest({ type: 'requestView', view: 'callGraph', nodeId: GET.id, hops: 3 });
    await h.indexed(1);
    h.indexing[0]?.settle({ status: 'ok', files: 2, parsed: 0, reused: 2, diagnostics: [] });
    await h.requests(2);
    expect(h.params(1)).toMatchObject({
      symbol: GET.id,
      position: { line: 17, character: 8 },
      hops: 3,
    });
    expect(h.sent[1]?.request.userAction).toBe(true);
    await answer(h, 1, documentOf('callGraph', { focus: GET.id, nodes: [GET] }));
    expect(h.controller.state().history).toEqual({ index: 1, length: 2 });
    h.controller.pageRequest({ type: 'navigate', direction: 'back' });
    await h.requests(3);
    expect(h.sent[2]?.request.type.method).toBe('python/classAnatomy');
    // The entry remembers the symbol its first analysis focused.
    expect(h.params(2)).toMatchObject({ symbol: GET.id });
    h.controller.pageRequest({ type: 'navigate', direction: 'back' });
    h.controller.pageRequest({ type: 'navigate', direction: 'forward' });
    await h.indexed(2);
    expect(h.controller.state().history).toEqual({ index: 1, length: 2 });
    h.controller.pageRequest({ type: 'navigate', direction: 'forward' });
    expect(h.controller.state().history.index).toBe(1);
  });

  it('ignores an unknown node in openNode and requestView (P1-101)', async () => {
    const h = harness();
    await shown(h, ANATOMY, documentOf('classAnatomy', { focus: GET.id, nodes: [GET] }));
    h.controller.pageRequest({ type: 'openNode', nodeId: 'py:nowhere', focusEditor: true });
    expect(h.ports.user.reveal).not.toHaveBeenCalled();
    h.controller.pageRequest({ type: 'requestView', view: 'controlFlow', nodeId: 'py:nowhere' });
    await h.requests(2);
    // The current symbol, not the unknown id.
    expect(h.params(1)).toMatchObject({ symbol: GET.id });
  });

  it('reveals a node at its name, a ghost in its revision, an unresolved call at its evidence', async () => {
    const h = harness();
    const ghost: Node = {
      ...GET,
      id: 'py:retrying_client.RetryingClient.old',
      range: { ...GET.range, revision: REVISION } as Node['range'],
      selectionRange: undefined,
      change: 'deleted',
    };
    const external: Node = { id: 'py:json', kind: 'external', label: 'json' };
    const unresolved: Node = {
      id: 'unresolved:py:retrying_client.RetryingClient.get/handlers[key]',
      kind: 'unresolved',
      label: 'handlers[key]()',
      reason: 'subscript call',
    };
    const exit: Node = { id: `${GET.id}@exit`, kind: 'exit', label: 'end' };
    const evidence = {
      file: FILE,
      start: { line: 20, character: 15 },
      end: { line: 20, character: 30 },
    };
    await shown(h, ANATOMY, {
      ...documentOf('classAnatomy', {
        focus: GET.id,
        nodes: [GET, ghost, external, unresolved, exit],
      }),
      edges: [
        {
          id: 'calls:get->handlers',
          kind: 'calls',
          source: GET.id,
          target: unresolved.id,
          confidence: 'unresolved',
          evidence: [evidence],
        },
      ],
    });
    h.controller.pageRequest({ type: 'openNode', nodeId: GET.id, focusEditor: true });
    expect(h.ports.user.reveal).toHaveBeenLastCalledWith(
      {
        file: FILE,
        range: { start: { line: 17, character: 8 }, end: { line: 17, character: 11 } },
      },
      true,
    );
    h.controller.pageRequest({ type: 'openNode', nodeId: ghost.id, focusEditor: false });
    expect(h.ports.user.reveal).toHaveBeenLastCalledWith(
      {
        file: FILE,
        range: { start: { line: 17, character: 4 }, end: { line: 17, character: 4 } },
        revision: REVISION,
      },
      false,
    );
    h.controller.pageRequest({ type: 'openNode', nodeId: unresolved.id, focusEditor: false });
    expect(h.ports.user.reveal).toHaveBeenLastCalledWith(
      { file: FILE, range: { start: evidence.start, end: evidence.end } },
      false,
    );
    // External packages explain why there is nothing to open; an exit has nothing to open.
    h.controller.pageRequest({ type: 'openNode', nodeId: external.id, focusEditor: false });
    expect(h.ports.user.explainExternal).toHaveBeenCalledWith('json');
    h.controller.pageRequest({ type: 'openNode', nodeId: exit.id, focusEditor: true });
    expect(h.ports.user.reveal).toHaveBeenCalledTimes(3);
    expect(h.ports.user.explainExternal).toHaveBeenCalledOnce();
  });

  it("compares a ghost's base version with its working file, or opens a deleted file's alone", async () => {
    const gone = '/work/gone.py';
    const h = harness({ missing: [gone] });
    const container: Node = { ...GET, id: 'py:retrying_client.RetryingClient', kind: 'class' };
    const ghost: Node = {
      id: 'py:retrying_client.RetryingClient.old',
      kind: 'method',
      label: 'old',
      parent: container.id,
      change: 'deleted',
      range: {
        file: FILE,
        start: { line: 40, character: 4 },
        end: { line: 44, character: 0 },
        revision: REVISION,
      },
    };
    const orphan: Node = { ...ghost, id: 'py:retrying_client.old_function', parent: undefined };
    const deleted: Node = {
      ...ghost,
      id: 'py:gone.f',
      parent: undefined,
      range: {
        file: gone,
        start: { line: 0, character: 0 },
        end: { line: 1, character: 0 },
        revision: REVISION,
      },
    };
    await shown(
      h,
      ANATOMY,
      documentOf('classAnatomy', { nodes: [container, ghost, orphan, deleted, GET] }),
    );
    const base = (node: Node) => ({
      file: node.range?.file,
      range: { start: node.range?.start, end: node.range?.start },
      revision: REVISION,
    });
    h.controller.pageRequest({ type: 'openDiff', nodeId: ghost.id });
    await vi.waitFor(() => {
      expect(h.ports.user.diff).toHaveBeenCalledWith(base(ghost), FILE);
    });
    // Without a container in the document: the ghost's own file, which still exists.
    h.controller.pageRequest({ type: 'openDiff', nodeId: orphan.id });
    await vi.waitFor(() => {
      expect(h.ports.user.diff).toHaveBeenLastCalledWith(base(orphan), FILE);
    });
    // A deleted file has nothing to compare with: its base version opens alone.
    h.controller.pageRequest({ type: 'openDiff', nodeId: deleted.id });
    await vi.waitFor(() => {
      expect(h.ports.user.reveal).toHaveBeenCalledWith(base(deleted), false);
    });
    // Not a ghost, or not in the document: nothing.
    h.controller.pageRequest({ type: 'openDiff', nodeId: GET.id });
    h.controller.pageRequest({ type: 'openDiff', nodeId: 'py:nowhere' });
    await Promise.resolve();
    expect(h.ports.user.diff).toHaveBeenCalledTimes(2);
    expect(h.ports.user.reveal).toHaveBeenCalledOnce();
  });

  it('opens the file of a whole-file diagnostic and ignores an index it does not have', async () => {
    const h = harness();
    const tooLarge: Diagnostic = {
      severity: 'error',
      code: 'file-too-large',
      message: 'too large',
      args: { size: 2, limit: 1 },
      file: OTHER,
    };
    await shown(h, ANATOMY, documentOf('classAnatomy', { diagnostics: [tooLarge] }));
    h.controller.pageRequest({ type: 'openDiagnostic', index: 5 });
    expect(h.ports.user.reveal).not.toHaveBeenCalled();
    h.controller.pageRequest({ type: 'openDiagnostic', index: 0 });
    expect(h.ports.user.reveal).toHaveBeenCalledWith(
      { file: OTHER, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } } },
      true,
    );
  });

  it('leaves export to WP25 and ignores a comparison without a call graph', async () => {
    const h = harness();
    h.controller.pageRequest({ type: 'compareWithLanguageServer' });
    h.controller.pageRequest({ type: 'copyText', text: 'x' });
    expect(h.sent).toHaveLength(0);
    expect(h.ports.log.debug).toHaveBeenCalledTimes(2);
    expect(await h.controller.compareWithLanguageServer()).toBeUndefined();
    expect(h.posts).toHaveLength(0);
  });

  it('says that the module graph needs a folder when the page asks for it outside one', async () => {
    const h = harness();
    await shown(
      h,
      { view: 'classAnatomy', root: '', file: '/tmp/x.py' },
      documentOf('classAnatomy'),
    );
    h.controller.pageRequest({ type: 'requestView', view: 'moduleGraph' });
    expect(h.ports.user.moduleGraphUnavailable).toHaveBeenCalledWith('/tmp/x.py');
    expect(h.sent).toHaveLength(1);
  });
});

function cursorAt(line: number, character: number, file = FILE): EditorCursor {
  const position = { line, character };
  return { file, selection: { start: position, end: position }, active: position };
}

describe('GraphController: cursor sync (P1-103)', () => {
  const ATTRIBUTE: Node = {
    id: 'py:retrying_client.RetryingClient._cache',
    kind: 'attribute',
    label: '_cache',
    range: { file: FILE, start: { line: 11, character: 8 }, end: { line: 11, character: 40 } },
  };

  async function shownWith(h: Harness) {
    h.controller.show(ANATOMY);
    await h.requests(1);
    await answer(h, 0, documentOf('classAnatomy', { focus: GET.id, nodes: [GET, ATTRIBUTE] }));
  }

  it('highlights the node at the cursor once a document is shown, and follows the cursor', async () => {
    const h = harness();
    // Nothing shown yet: nothing to highlight.
    h.controller.cursorMoved(cursorAt(19, 12));
    expect(h.highlights()).toEqual([]);
    h.state.cursor = cursorAt(19, 12);
    await shownWith(h);
    expect(h.highlights()).toEqual([GET.id]);
    expect(h.controller.state().highlight).toBe(GET.id);
    h.advance(200);
    h.controller.cursorMoved(cursorAt(11, 10));
    expect(h.highlights()).toEqual([GET.id, ATTRIBUTE.id]);
    // The same node again posts nothing; another file clears the highlight.
    h.advance(200);
    h.controller.cursorMoved(cursorAt(11, 12));
    h.advance(200);
    h.controller.cursorMoved(cursorAt(11, 12, OTHER));
    expect(h.highlights()).toEqual([GET.id, ATTRIBUTE.id, null]);
    expect(h.controller.state().highlight).toBeNull();
  });

  it('replays the highlight to a page that loads', async () => {
    const h = harness();
    h.state.cursor = cursorAt(19, 12);
    await shownWith(h);
    h.posts.length = 0;
    h.controller.pageReady();
    expect(h.posts.map((message) => message.type)).toEqual(['setGraph', 'highlight']);
    expect(h.highlights()).toEqual([GET.id]);
  });

  it("does not echo its own reveal of a node's name back as a highlight", async () => {
    const h = harness();
    h.state.cursor = cursorAt(11, 10);
    await shownWith(h);
    expect(h.highlights()).toEqual([ATTRIBUTE.id]);
    h.controller.pageRequest({ type: 'openNode', nodeId: GET.id, focusEditor: false });
    const name = GET.selectionRange;
    h.advance(200);
    h.controller.cursorMoved({
      file: FILE,
      selection: {
        start: name?.start ?? { line: 0, character: 0 },
        end: name?.end ?? { line: 0, character: 0 },
      },
      active: name?.end ?? { line: 0, character: 0 },
    });
    expect(h.highlights()).toEqual([ATTRIBUTE.id]);
    // The user's own move afterwards highlights again.
    h.advance(200);
    h.controller.cursorMoved(cursorAt(19, 12));
    expect(h.highlights()).toEqual([ATTRIBUTE.id, GET.id]);
  });

  it('keeps the highlight when a newer document does not parse, and forgets it on close', async () => {
    const h = harness();
    h.state.cursor = cursorAt(19, 12);
    await shownWith(h);
    h.controller.documentSaved(FILE);
    h.fireTimers();
    await h.requests(2);
    h.state.cursor = cursorAt(11, 10);
    await answer(h, 1, documentOf('classAnatomy', { nodes: [], diagnostics: [SYNTAX_ERROR] }));
    // The page keeps the last graph (P1-025), and so does the highlight.
    expect(h.highlights()).toEqual([GET.id]);
    h.controller.closed();
    expect(h.controller.state().highlight).toBeNull();
    h.controller.cursorMoved(cursorAt(11, 10));
    expect(h.highlights()).toEqual([GET.id]);
  });
});

describe('GraphController: test documents and closing', () => {
  it('shows a test document without the engine and forgets the history', async () => {
    const h = harness();
    await (async () => {
      h.controller.show(ANATOMY);
      await h.requests(1);
    })();
    const document = documentOf('callGraph', { focus: GET.id, nodes: [GET] });
    expect(h.controller.showDocument(document)).toBe(1);
    expect(h.sent[0]?.cancelled).toBe(true);
    expect(h.graphs().at(-1)).toEqual({
      type: 'setGraph',
      document,
      target: { root: '', nodeId: GET.id },
      compare: null,
      settings: { maxNodes: 300, defaultHops: 2 },
      serial: 1,
    });
    expect(h.controller.state().history.length).toBe(0);
    // Nothing analyzes a test document again.
    h.controller.documentSaved(FILE);
    h.controller.changesChanged();
    h.controller.pageRequest({ type: 'navigate', direction: 'back' });
    expect(h.timers).toHaveLength(0);
    expect(h.sent).toHaveLength(1);
  });

  it('cancels its requests and forgets what it showed when the panel closes', async () => {
    const h = harness();
    h.controller.show(ANATOMY);
    await h.requests(1);
    h.controller.closed();
    expect(h.sent[0]?.cancelled).toBe(true);
    expect(h.ports.analysis.cancelOwner).toHaveBeenCalledWith(PANEL_OWNER);
    expect(h.controller.lastGraph()).toBe(EMPTY_GRAPH_MESSAGE);
    expect(h.controller.state()).toEqual({
      view: undefined,
      target: undefined,
      busy: false,
      banner: null,
      history: { index: -1, length: 0 },
      stale: false,
      highlight: null,
      languageServer: null,
    });
    // A late answer changes nothing.
    h.sent[0]?.settle({ status: 'ok', result: documentOf('classAnatomy'), hostDiagnostics: [] });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(h.graphs()).toHaveLength(0);
  });
});

describe('GraphController: the language-server comparison (WP24)', () => {
  const CALL_GRAPH: GraphTarget = {
    view: 'callGraph',
    root: ROOT,
    file: FILE,
    position: { line: 18, character: 8 },
  };
  const SEND: Node = {
    id: 'py:retrying_client.RetryingClient._send',
    kind: 'method',
    label: '_send',
    range: { file: FILE, start: { line: 32, character: 4 }, end: { line: 33, character: 71 } },
    selectionRange: {
      file: FILE,
      start: { line: 32, character: 8 },
      end: { line: 32, character: 13 },
    },
  };
  const CALL_DOCUMENT: GraphDocument = {
    ...documentOf('callGraph', { focus: GET.id, nodes: [GET, SEND] }),
    edges: [
      {
        id: `e:calls:${GET.id}->${SEND.id}`,
        kind: 'calls',
        source: GET.id,
        target: SEND.id,
        confidence: 'certain',
        evidence: [
          { file: FILE, start: { line: 20, character: 15 }, end: { line: 20, character: 30 } },
        ],
      },
    ],
  };

  function portItem(node: Node): PortItem {
    const range = node.range ?? GET.range;
    const name = node.selectionRange ?? GET.selectionRange;
    return {
      item: {
        file: FILE,
        name: node.label,
        kind: 'method',
        range: {
          start: range?.start ?? { line: 0, character: 0 },
          end: range?.end ?? { line: 0, character: 0 },
        },
        selectionRange: {
          start: name?.start ?? { line: 0, character: 0 },
          end: name?.end ?? { line: 0, character: 0 },
        },
      },
      handle: node.id,
    };
  }

  /** A language server that confirms get's call of _send, and can be held back. */
  function fakeServer(outgoing: readonly PortCall[] = [{ other: portItem(SEND), sites: [] }]) {
    let release: () => void = () => undefined;
    let held = Promise.resolve();
    const port = {
      prepare: vi.fn(async () => {
        await held;
        return [portItem(GET)];
      }),
      outgoing: vi.fn((item: PortItem) => Promise.resolve(item.handle === GET.id ? outgoing : [])),
      incoming: vi.fn(() => Promise.resolve([] as PortCall[])),
    } satisfies CallHierarchyPort;
    return {
      port,
      hold() {
        held = new Promise((resolve) => {
          release = resolve;
        });
      },
      release: () => {
        release();
      },
    };
  }

  async function shownCallGraph(h: Harness, target: GraphTarget = CALL_GRAPH) {
    h.controller.show(target);
    await h.indexed(h.indexing.length + 1);
    h.indexing.at(-1)?.settle({ status: 'ok', files: 2, parsed: 0, reused: 2, diagnostics: [] });
    await h.requests(h.sent.length + 1);
    await answer(h, h.sent.length - 1, structuredClone(CALL_DOCUMENT));
  }

  it('shows the merged call graph for the same target and then the result', async () => {
    const server = fakeServer();
    const h = harness({ languageServer: server.port });
    await shownCallGraph(h);
    const before = h.graphs().at(-1);
    h.posts.length = 0;
    const result = await h.controller.compareWithLanguageServer();
    expect(result).toEqual({
      outcome: 'compared',
      complete: true,
      confirmed: 1,
      notReported: 0,
      resolved: 0,
      added: 0,
    });
    expect(server.port.prepare).toHaveBeenCalledWith(FILE, { line: 17, character: 8 });
    expect(h.posts.map((message) => message.type)).toEqual([
      'setBusy',
      'setBusy',
      'setGraph',
      'languageServer',
    ]);
    const merged = h.graphs().at(-1);
    expect(merged?.target).toEqual(before?.target);
    expect(merged?.compare).toEqual(before?.compare);
    expect(merged?.serial).toBe((before?.serial ?? 0) + 1);
    expect(merged?.document?.edges[0]?.props).toEqual({ languageServer: 'confirmed' });
    expect(h.posts.at(-1)).toEqual({ type: 'languageServer', comparison: result });
    expect(h.controller.state().languageServer).toEqual(result);
    expect(h.controller.lastGraph()).toBe(merged);
    // A reloaded page gets the merged graph and then the result again.
    h.posts.length = 0;
    h.controller.pageReady();
    expect(h.posts.map((message) => message.type)).toEqual(['setGraph', 'languageServer']);
  });

  it('asks the language server for the hops the call graph has, and starts no engine request', async () => {
    const server = fakeServer([
      { other: portItem(SEND), sites: [] },
      { other: { ...portItem(SEND), handle: 'deeper' }, sites: [] },
    ]);
    const h = harness({ languageServer: server.port });
    await shownCallGraph(h, { ...CALL_GRAPH, hops: 1 });
    const requests = h.sent.length;
    await h.controller.compareWithLanguageServer();
    // k = 1: only the function itself is asked.
    expect(server.port.outgoing).toHaveBeenCalledTimes(1);
    expect(h.sent).toHaveLength(requests);
    expect(h.ports.notifier.notify).not.toHaveBeenCalled();
  });

  it('runs for the page request and says why there is nothing to compare', async () => {
    const server = fakeServer();
    server.port.prepare.mockResolvedValueOnce([]);
    const h = harness({ languageServer: server.port });
    await shownCallGraph(h);
    const graphs = h.graphs().length;
    h.controller.pageRequest({ type: 'compareWithLanguageServer' });
    await vi.waitFor(() => {
      expect(h.posts.at(-1)?.type).toBe('languageServer');
    });
    expect(h.posts.at(-1)).toMatchObject({ comparison: { outcome: 'unavailable' } });
    // No new document: the shown one stays.
    expect(h.graphs()).toHaveLength(graphs);
  });

  it('drops the result when a newer document replaced the call graph meanwhile', async () => {
    const server = fakeServer();
    const h = harness({ languageServer: server.port });
    await shownCallGraph(h);
    server.hold();
    const comparing = h.controller.compareWithLanguageServer();
    h.controller.pageRequest({ type: 'retry' });
    await h.indexed(2);
    h.indexing[1]?.settle({ status: 'ok', files: 2, parsed: 0, reused: 2, diagnostics: [] });
    await h.requests(2);
    await answer(h, 1, structuredClone(CALL_DOCUMENT));
    server.release();
    // The user clicked: the page says that the graph changed and nothing was merged.
    const graphChanged = {
      outcome: 'graphChanged',
      complete: false,
      confirmed: 0,
      notReported: 0,
      resolved: 0,
      added: 0,
    };
    expect(await comparing).toEqual(graphChanged);
    expect(h.posts.at(-1)).toEqual({ type: 'languageServer', comparison: graphChanged });
    expect(h.controller.state().languageServer).toEqual(graphChanged);
    expect(
      h
        .graphs()
        .at(-1)
        ?.document?.edges.every((edge) => edge.props === undefined),
    ).toBe(true);
    expect(h.controller.state().busy).toBe(false);
    // A reloaded page gets it again; the next document drops it.
    h.posts.length = 0;
    h.controller.pageReady();
    expect(h.posts).toContainEqual({ type: 'languageServer', comparison: graphChanged });
  });

  it('answers nothing when the user moved on to another view while comparing', async () => {
    const server = fakeServer();
    const h = harness({ languageServer: server.port });
    await shownCallGraph(h);
    server.hold();
    const comparing = h.controller.compareWithLanguageServer();
    h.controller.show({ view: 'classAnatomy', root: ROOT, file: FILE, symbol: GET.id });
    await h.requests(2);
    await answer(h, 1, documentOf('classAnatomy', { focus: GET.id, nodes: [GET] }));
    server.release();
    expect(await comparing).toBeUndefined();
    expect(h.posts.some((message) => message.type === 'languageServer')).toBe(false);
    expect(h.controller.state().languageServer).toBeNull();
  });

  it('forgets the result with the next document, and a later comparison replaces an earlier one', async () => {
    const server = fakeServer();
    const h = harness({ languageServer: server.port });
    await shownCallGraph(h);
    server.hold();
    const first = h.controller.compareWithLanguageServer();
    const second = h.controller.compareWithLanguageServer();
    server.release();
    expect(await first).toBeUndefined();
    expect((await second)?.outcome).toBe('compared');
    expect(h.posts.filter((message) => message.type === 'languageServer')).toHaveLength(1);
    // Comparing again merges into the engine's document, not into the merged one.
    await h.controller.compareWithLanguageServer();
    expect(h.graphs().at(-1)?.document?.edges).toHaveLength(1);
    h.controller.pageRequest({ type: 'retry' });
    await h.indexed(2);
    h.indexing[1]?.settle({ status: 'ok', files: 2, parsed: 0, reused: 2, diagnostics: [] });
    await h.requests(2);
    await answer(h, 1, structuredClone(CALL_DOCUMENT));
    expect(h.controller.state().languageServer).toBeNull();
    h.posts.length = 0;
    h.controller.pageReady();
    expect(h.posts.map((message) => message.type)).toEqual(['setGraph']);
  });

  it('keeps a newer unparsed document over the merged graph (P1-025)', async () => {
    const server = fakeServer();
    const h = harness({ languageServer: server.port });
    await shownCallGraph(h);
    h.controller.documentChanged(FILE);
    h.fireTimers();
    await h.indexed(2);
    h.indexing[1]?.settle({ status: 'ok', files: 2, parsed: 0, reused: 2, diagnostics: [] });
    await h.requests(2);
    await answer(h, 1, documentOf('callGraph', { nodes: [], diagnostics: [SYNTAX_ERROR] }));
    const broken = h.controller.lastGraph();
    h.posts.length = 0;
    await h.controller.compareWithLanguageServer();
    const graphs = h.graphs();
    expect(graphs).toHaveLength(2);
    expect(graphs[0]?.document?.edges[0]?.props).toEqual({ languageServer: 'confirmed' });
    expect(graphs[1]).toBe(broken);
    expect(h.controller.lastGraph()).toBe(broken);
  });

  it('forgets a comparison under way when the panel closes', async () => {
    const server = fakeServer();
    const h = harness({ languageServer: server.port });
    await shownCallGraph(h);
    server.hold();
    const comparing = h.controller.compareWithLanguageServer();
    h.controller.closed();
    server.release();
    expect(await comparing).toBeUndefined();
    expect(h.controller.state().languageServer).toBeNull();
  });
});
