// Exercises the thin VS Code adapter against fake panels; the message logic itself is covered by
// graphPanelState.test.ts, what the panel shows and asks for by graphController.test.ts.
import type * as vscode from 'vscode';
import { EventEmitter, Uri } from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_ANALYSIS_SETTINGS } from '../engine/settings';
import type { GraphDocument } from '../shared/generated/graph';
import {
  EMPTY_GRAPH_MESSAGE,
  type GraphPanelState,
  type SetGraphMessage,
  type WebviewBootData,
} from '../shared/webviewProtocol';
import type { GraphControllerState } from './graphController';
import {
  FOCUS_GRAPH_SEARCH_COMMAND,
  GRAPH_VIEW_TYPE,
  OPEN_GRAPH_VIEW_COMMAND,
  registerGraphPanel,
  type GraphPanelHandle,
} from './graphPanel';

const fake = vi.hoisted(() => {
  type Listener = (value: unknown) => void;

  class Emitter {
    private readonly listeners = new Set<Listener>();
    readonly event = (listener: Listener): { dispose(): void } => {
      this.listeners.add(listener);
      return {
        dispose: () => {
          this.listeners.delete(listener);
        },
      };
    };
    get listenerCount(): number {
      return this.listeners.size;
    }
    fire(value: unknown): void {
      for (const listener of [...this.listeners]) {
        listener(value);
      }
    }
  }

  class FakeWebview {
    html = '';
    readonly cspSource = "'self' https://csp.test";
    readonly received = new Emitter();
    readonly onDidReceiveMessage = this.received.event;
    readonly postMessage = vi.fn((_message: unknown) => Promise.resolve(true));
    asWebviewUri(uri: { path: string }): { toString(): string } {
      return { toString: () => `https://webview.test${uri.path}` };
    }
  }

  class FakeWebviewPanel {
    readonly webview = new FakeWebview();
    readonly disposed = new Emitter();
    readonly onDidDispose = this.disposed.event;
    readonly viewState = new Emitter();
    readonly onDidChangeViewState = this.viewState.event;
    visible = true;
    viewColumn: number | undefined = 1;
    readonly reveal = vi.fn(() => {
      this.setVisible(true);
    });
    isDisposed = false;
    /** Shows or hides the panel the way VS Code reports it. */
    setVisible(visible: boolean): void {
      if (this.visible !== visible) {
        this.visible = visible;
        this.viewState.fire({ webviewPanel: this });
      }
    }
    constructor(
      readonly viewType: string,
      readonly title: string,
      readonly showOptions: unknown,
      readonly options: Record<string, unknown>,
    ) {}
    dispose(): void {
      if (!this.isDisposed) {
        this.isDisposed = true;
        this.disposed.fire(undefined);
      }
    }
  }

  /** A text editor as the panel reads it: its column, its document and its selection. */
  interface FakeEditor {
    viewColumn: number | undefined;
    document: { uri: { scheme: string; fsPath: string; toString(): string } };
    readonly revealRange: ReturnType<typeof vi.fn>;
  }

  return {
    FakeWebviewPanel,
    Emitter,
    editors: [] as FakeEditor[],
    groups: [] as (number | undefined)[],
    shown: vi.fn(
      (
        uri: { scheme: string; fsPath: string; toString(): string },
        options: { viewColumn: number; selection?: unknown },
      ): Promise<FakeEditor> =>
        Promise.resolve({
          viewColumn: options.viewColumn,
          document: { uri },
          revealRange: vi.fn(),
        }),
    ),
    statusBar: vi.fn((_text: string, _ms: number) => ({ dispose: vi.fn() })),
    information: vi.fn((_text: string) => Promise.resolve(undefined)),
    executed: vi.fn((..._args: unknown[]) => Promise.resolve(undefined)),
    panels: [] as FakeWebviewPanel[],
    commands: new Map<string, (...args: unknown[]) => unknown>(),
    activeTextEditor: undefined as object | undefined,
    changed: new Emitter(),
    saved: new Emitter(),
    trusted: new Emitter(),
    selection: new Emitter(),
    activeEditor: new Emitter(),
    // The export's VS Code calls (WP25).
    showSaveDialog: vi.fn<(options: unknown) => Promise<unknown>>(),
    writeFile: vi.fn<(uri: unknown, content: Uint8Array) => Promise<void>>(),
    writeClipboard: vi.fn<(text: string) => Promise<void>>(),
  };
});

vi.mock('vscode', async (importOriginal) => {
  const stub = await importOriginal<typeof import('../../test/stubs/vscode')>();
  return {
    ...stub,
    ViewColumn: { Active: -1, Beside: -2 },
    Range: class {
      constructor(
        readonly startLine: number,
        readonly startCharacter: number,
        readonly endLine: number,
        readonly endCharacter: number,
      ) {}
    },
    TextEditorRevealType: { Default: 0, InCenter: 1, InCenterIfOutsideViewport: 2, AtTop: 3 },
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    env: {
      ...stub.env,
      clipboard: { writeText: (text: string) => fake.writeClipboard(text) },
    },
    workspace: {
      ...stub.workspace,
      onDidChangeTextDocument: fake.changed.event,
      onDidSaveTextDocument: fake.saved.event,
      onDidGrantWorkspaceTrust: fake.trusted.event,
      fs: { writeFile: (uri: unknown, content: Uint8Array) => fake.writeFile(uri, content) },
    },
    window: {
      ...stub.window,
      showSaveDialog: (options: unknown) => fake.showSaveDialog(options),
      get activeTextEditor() {
        return fake.activeTextEditor;
      },
      get visibleTextEditors() {
        return fake.editors;
      },
      tabGroups: {
        get all() {
          return fake.groups.map((viewColumn) => ({ viewColumn }));
        },
      },
      showTextDocument: fake.shown,
      setStatusBarMessage: fake.statusBar,
      showInformationMessage: fake.information,
      onDidChangeTextEditorSelection: fake.selection.event,
      onDidChangeActiveTextEditor: fake.activeEditor.event,
      createWebviewPanel: (
        viewType: string,
        title: string,
        showOptions: unknown,
        options: Record<string, unknown>,
      ) => {
        const panel = new fake.FakeWebviewPanel(viewType, title, showOptions, options);
        fake.panels.push(panel);
        return panel;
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

function createLog() {
  return { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
}

function run(command: string, ...args: unknown[]): unknown {
  const handler = fake.commands.get(command);
  if (!handler) {
    throw new Error(`${command} is not registered`);
  }
  return handler(...args);
}

function panelState(): GraphPanelState & GraphControllerState {
  return handle.state();
}

function onlyPanel() {
  expect(fake.panels).toHaveLength(1);
  const [panel] = fake.panels;
  if (!panel) {
    throw new Error('no panel');
  }
  return panel;
}

function bootDataOf(html: string): WebviewBootData {
  const match = /data-boot="([^"]*)"/.exec(html);
  const encoded = match?.[1] ?? '';
  const decoded = encoded
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
  return JSON.parse(decoded) as WebviewBootData;
}

const PRODUCTION = 1;
const TEST = 3;

const DOCUMENT: GraphDocument = {
  schemaVersion: 2,
  view: 'classAnatomy',
  focus: 'py:m.A',
  nodes: [{ id: 'py:m.A', kind: 'class', label: 'A' }],
  edges: [],
  diagnostics: [],
  meta: { engineVersion: '0.0.1', durationMs: 1 },
};

let log: ReturnType<typeof createLog>;
let registration: { dispose(): void };
let handle: GraphPanelHandle;
let services: ReturnType<typeof createServices>;

function createServices() {
  return {
    analysis: {
      request: vi.fn(),
      cancelOwner: vi.fn(),
      settings: () => DEFAULT_ANALYSIS_SETTINGS,
      onDidChangeSettings: new EventEmitter<{ settings: readonly string[] }>(),
    },
    changes: {
      start: vi.fn(),
      baseFor: vi.fn(),
      comparison: vi.fn(),
      toGitUri: vi.fn(),
      onDidChange: new EventEmitter<void>(),
    },
    indexer: { index: vi.fn() },
    notifier: { notify: vi.fn() },
  };
}

function register(extensionMode: number): void {
  registration.dispose();
  fake.commands.clear();
  const context = {
    extensionUri: Uri.file('/ext'),
    extensionMode,
  } as unknown as vscode.ExtensionContext;
  services = createServices();
  handle = registerGraphPanel(context, log as unknown as vscode.LogOutputChannel, {
    analysis: {
      ...services.analysis,
      onDidChangeSettings: services.analysis.onDidChangeSettings.event,
    },
    changes: { ...services.changes, onDidChange: services.changes.onDidChange.event },
    indexer: services.indexer,
    notifier: services.notifier,
    engineVersion: '0.0.1',
  });
  registration = handle;
}

beforeEach(() => {
  fake.panels.length = 0;
  fake.editors.length = 0;
  fake.groups.length = 0;
  fake.shown.mockClear();
  fake.statusBar.mockClear();
  fake.information.mockClear();
  fake.executed.mockClear();
  fake.commands.clear();
  fake.activeTextEditor = undefined;
  fake.showSaveDialog.mockReset();
  fake.writeFile.mockReset().mockResolvedValue(undefined);
  fake.writeClipboard.mockReset().mockResolvedValue(undefined);
  log = createLog();
  registration = { dispose: () => undefined };
  register(PRODUCTION);
});

afterEach(() => {
  registration.dispose();
});

describe('registerGraphPanel', () => {
  it("registers the open command and the keybinding's command, and no test command", () => {
    expect([...fake.commands.keys()].sort()).toEqual(
      [FOCUS_GRAPH_SEARCH_COMMAND, OPEN_GRAPH_VIEW_COMMAND].sort(),
    );
    expect(panelState().open).toBe(false);
  });

  it("moves the focus into the page's search: the panel takes the focus, then the page", () => {
    // Without a panel the keybinding has nothing to do.
    run(FOCUS_GRAPH_SEARCH_COMMAND);
    expect(fake.panels).toHaveLength(0);
    run(OPEN_GRAPH_VIEW_COMMAND);
    const panel = onlyPanel();
    panel.webview.received.fire({ type: 'ready' });
    run(FOCUS_GRAPH_SEARCH_COMMAND);
    expect(panel.reveal).toHaveBeenLastCalledWith(undefined, false);
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith({ type: 'focusSearch' });
  });

  it('focuses the search of a hidden panel once its new page is ready', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const panel = onlyPanel();
    panel.webview.received.fire({ type: 'ready' });
    panel.setVisible(false);
    panel.webview.postMessage.mockClear();
    run(FOCUS_GRAPH_SEARCH_COMMAND);
    expect(panel.reveal).toHaveBeenLastCalledWith(undefined, false);
    expect(panel.webview.postMessage).not.toHaveBeenCalled();
    panel.webview.received.fire({ type: 'ready' });
    expect(panel.webview.postMessage.mock.calls.map(([message]) => message)).toEqual([
      EMPTY_GRAPH_MESSAGE,
      { type: 'focusSearch' },
    ]);
    // Once.
    panel.webview.received.fire({ type: 'ready' });
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith(EMPTY_GRAPH_MESSAGE);
  });

  it('sends a test action to a ready page and says whether it could', () => {
    register(TEST);
    const action = { kind: 'setViewport', viewport: { x: 1, y: 2, zoom: 1 } };
    expect(handle.testAction(action)).toBe(false);
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    expect(handle.testAction(action)).toBe(false);
    webview.received.fire({ type: 'ready' });
    expect(handle.testAction(action)).toBe(true);
    expect(webview.postMessage).toHaveBeenLastCalledWith({ type: 'test', action });
    expect(() => handle.testAction({ kind: 'formatDisk' })).toThrow(/needs a test action/);
  });

  it('opens one locked-down panel beside the code without taking the focus', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const panel = onlyPanel();
    expect(panel.viewType).toBe(GRAPH_VIEW_TYPE);
    expect(panel.title).toBe('Hearback');
    // In the active group when no editor is open.
    expect(panel.showOptions).toEqual({ viewColumn: -1, preserveFocus: true });
    const { localResourceRoots, ...flags } = panel.options;
    expect(flags).toEqual({
      enableScripts: true,
      enableForms: false,
      enableCommandUris: false,
      retainContextWhenHidden: false,
    });
    expect(localResourceRoots).toEqual([Uri.joinPath(Uri.file('/ext'), 'dist', 'webview')]);
    expect(panelState()).toMatchObject({ open: true, ready: false });
    expect(log.info).toHaveBeenCalledWith('Graph view opened.');
  });

  it('opens beside the active editor', () => {
    fake.activeTextEditor = {};
    run(OPEN_GRAPH_VIEW_COMMAND);
    expect(onlyPanel().showOptions).toEqual({ viewColumn: -2, preserveFocus: true });
  });

  it('reveals the existing panel where it is, without taking the focus, instead of opening a second one', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    run(OPEN_GRAPH_VIEW_COMMAND);
    expect(onlyPanel().reveal).toHaveBeenCalledExactlyOnceWith(undefined, true);
  });

  it('moves the panel beside the active editor when it would hide its code', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const panel = onlyPanel();
    fake.activeTextEditor = { viewColumn: 1 };
    run(OPEN_GRAPH_VIEW_COMMAND);
    expect(panel.reveal).toHaveBeenLastCalledWith(-2, true);
    fake.activeTextEditor = { viewColumn: 2 };
    run(OPEN_GRAPH_VIEW_COMMAND);
    expect(panel.reveal).toHaveBeenLastCalledWith(undefined, true);
  });

  it('renders the page with webview URIs, the CSP source, the title and the boot data', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { html, cspSource } = onlyPanel().webview;
    expect(html).toContain(`style-src ${cspSource.replaceAll("'", '&#39;')};`);
    expect(html).toContain('href="https://webview.test/ext/dist/webview/main.css"');
    expect(html).toContain('src="https://webview.test/ext/dist/webview/main.js"');
    expect(html).toContain('<title>Hearback graph view</title>');
    expect(bootDataOf(html)).toEqual({
      view: 'graph',
      locale: 'en',
      workerUri: 'https://webview.test/ext/dist/webview/layout.worker.js',
      elkUri: 'https://webview.test/ext/dist/webview/elkjs/elk.bundled.js',
      testMode: false,
    });
  });

  it('turns on the page test hooks only in ExtensionMode.Test', () => {
    register(TEST);
    run(OPEN_GRAPH_VIEW_COMMAND);
    expect(bootDataOf(onlyPanel().webview.html).testMode).toBe(true);
  });

  it('answers ready with an empty graph and exposes the recorded state', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    webview.received.fire({ type: 'ready' });
    webview.received.fire({ type: 'workerReady', roundTripMs: 8 });
    expect(webview.postMessage).toHaveBeenCalledExactlyOnceWith(EMPTY_GRAPH_MESSAGE);
    expect(panelState()).toMatchObject({
      ready: true,
      workerReady: true,
      workerRoundTripMs: 8,
      busy: false,
      banner: null,
      view: undefined,
    });
  });

  it('records layout reports and the banners a page in test mode reports', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    webview.received.fire({ type: 'ready' });
    webview.received.fire({ type: 'layoutDone', layoutMs: 42, cached: false, longTasks: [60] });
    webview.received.fire({ type: 'banners', banners: ['diagnostic:syntax-error'] });
    expect(panelState()).toMatchObject({
      layouts: 1,
      lastLayout: { layoutMs: 42, cached: false, longTasks: [60] },
      banners: ['diagnostic:syntax-error'],
    });
  });

  it('counts layouts across reloads of the page', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    webview.received.fire({ type: 'ready' });
    webview.received.fire({ type: 'layoutDone', layoutMs: 42, cached: false });
    webview.received.fire({ type: 'ready' });
    expect(panelState()).toMatchObject({ ready: true, layouts: 1, lastLayout: undefined });
    webview.received.fire({ type: 'layoutDone', layoutMs: 0, cached: true });
    expect(panelState()).toMatchObject({ layouts: 2, lastLayout: { layoutMs: 0, cached: true } });
  });

  it('knows that a hidden panel has lost its page until it reports ready again', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const panel = onlyPanel();
    panel.webview.received.fire({ type: 'ready' });
    panel.webview.received.fire({ type: 'workerReady', roundTripMs: 8 });
    panel.setVisible(false);
    expect(panelState()).toMatchObject({ open: true, ready: false, workerReady: false });
    expect(log.debug).toHaveBeenCalledWith(
      'Graph view hidden: its page is gone until the panel is shown again.',
    );
    panel.setVisible(true);
    expect(panelState().ready).toBe(false);
    panel.webview.received.fire({ type: 'ready' });
    expect(panelState().ready).toBe(true);
  });

  it('logs CSP violations as warnings and errors as errors', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    webview.received.fire({
      type: 'cspViolation',
      directive: 'connect-src',
      blockedUri: 'https://x',
    });
    webview.received.fire({ type: 'error', message: 'boom' });
    expect(log.warn).toHaveBeenCalledWith(
      'Graph view: the Content Security Policy blocked https://x (connect-src).',
    );
    expect(log.error).toHaveBeenCalledWith('Graph view: boom');
    expect(panelState()).toMatchObject({
      cspViolations: [{ directive: 'connect-src', blockedUri: 'https://x' }],
      errors: ['boom'],
    });
  });

  it('drops invalid messages', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    const before = panelState();
    webview.received.fire(EMPTY_GRAPH_MESSAGE);
    expect(panelState()).toEqual(before);
    expect(webview.postMessage).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'Graph view: dropped an invalid message (type "setGraph").',
    );
  });

  it("hands the page's requests to the controller", () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    webview.received.fire({ type: 'ready' });
    const requested = vi.spyOn(handle.controller, 'pageRequest');
    const message = { type: 'navigate', direction: 'back' };
    webview.received.fire(message);
    expect(requested).toHaveBeenCalledExactlyOnceWith(message);
    expect(log.debug).toHaveBeenCalledWith("Graph view: the page asks for 'navigate'.");
  });

  it('tells the controller about edits and saves of Python files on disk, Git, settings and trust', () => {
    const { controller } = handle;
    const changed = vi.spyOn(controller, 'documentChanged');
    const saved = vi.spyOn(controller, 'documentSaved');
    const git = vi.spyOn(controller, 'changesChanged');
    const settings = vi.spyOn(controller, 'settingsChanged');
    const trust = vi.spyOn(controller, 'trustGranted');
    const document = (scheme: string, languageId: string) => ({
      uri: { scheme, fsPath: '/work/m.py' },
      languageId,
    });
    fake.changed.fire({ document: document('file', 'python'), contentChanges: [{}] });
    // Only the dirty flag changed, a Git document, or another language: nothing to analyze.
    fake.changed.fire({ document: document('file', 'python'), contentChanges: [] });
    fake.changed.fire({ document: document('git', 'python'), contentChanges: [{}] });
    fake.changed.fire({ document: document('file', 'markdown'), contentChanges: [{}] });
    fake.saved.fire(document('file', 'python'));
    fake.saved.fire(document('untitled', 'python'));
    services.changes.onDidChange.fire();
    services.analysis.onDidChangeSettings.fire({ settings: ['hearback.graph.maxNodes'] });
    fake.trusted.fire(undefined);
    expect(changed).toHaveBeenCalledExactlyOnceWith('/work/m.py');
    expect(saved).toHaveBeenCalledExactlyOnceWith('/work/m.py');
    expect(git).toHaveBeenCalledOnce();
    expect(settings).toHaveBeenCalledExactlyOnceWith({ settings: ['hearback.graph.maxNodes'] });
    expect(trust).toHaveBeenCalledOnce();
  });

  it('logs a failed post without throwing', async () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    webview.postMessage.mockRejectedValueOnce(new Error('gone'));
    webview.received.fire({ type: 'ready' });
    await vi.waitFor(() => {
      expect(log.warn).toHaveBeenCalledWith("Graph view: posting 'setGraph' failed: Error: gone");
    });
  });

  // VS Code drops a message only when the panel's page is gone (hidden, moved or reloading); the
  // page that replaces it reports ready and gets the panel's state again (ADR 017).
  describe('undelivered messages', () => {
    const NOT_DELIVERED =
      "was not delivered (the page is gone); its next page gets the panel's state when it reports ready.";

    function logged(calls: unknown[][], text: string): string[] {
      return calls.map(([line]) => String(line)).filter((line) => line.includes(text));
    }

    function graphsPosted(calls: unknown[][]): number[] {
      return calls
        .map(([message]) => message as { type: string; serial?: number })
        .filter((message) => message.type === 'setGraph')
        .map((message) => message.serial ?? -1);
    }

    it('warns once per lost page, and its successor gets the latest graph exactly once', async () => {
      register(TEST);
      handle.showDocument(DOCUMENT);
      const { webview } = onlyPanel();
      webview.received.fire({ type: 'ready' });
      // The page is gone: VS Code drops what the host posts to it.
      webview.postMessage.mockClear().mockResolvedValue(false);
      handle.showDocument(DOCUMENT);
      handle.showDocument(DOCUMENT);
      const lost = webview.postMessage.mock.calls.length;
      expect(lost).toBeGreaterThan(2);
      await vi.waitFor(() => {
        expect(logged(log.debug.mock.calls, 'was not delivered either')).toHaveLength(lost - 1);
      });
      // setBusy went first; the other lost messages of the same page are debug lines.
      expect(logged(log.warn.mock.calls, 'was not delivered')).toEqual([
        `Graph view: 'setBusy' ${NOT_DELIVERED}`,
      ]);
      // Its successor reports ready and gets the newest graph, once.
      webview.postMessage.mockClear().mockResolvedValue(true);
      webview.received.fire({ type: 'ready' });
      expect(graphsPosted(webview.postMessage.mock.calls)).toEqual([3]);
      // A page lost after that warns again.
      webview.postMessage.mockResolvedValue(false);
      handle.showDocument(DOCUMENT);
      await vi.waitFor(() => {
        expect(logged(log.warn.mock.calls, 'was not delivered')).toHaveLength(2);
      });
    });

    it('posts nothing to a hidden panel and the newest graph once its new page is ready', () => {
      register(TEST);
      handle.showDocument(DOCUMENT);
      const panel = onlyPanel();
      panel.webview.received.fire({ type: 'ready' });
      panel.setVisible(false);
      panel.webview.postMessage.mockClear();
      // The test hook reveals the panel; its new page has not reported ready yet.
      handle.showDocument(DOCUMENT);
      handle.showDocument(DOCUMENT);
      expect(panel.webview.postMessage).not.toHaveBeenCalled();
      panel.webview.received.fire({ type: 'ready' });
      expect(graphsPosted(panel.webview.postMessage.mock.calls)).toEqual([3]);
    });

    it('logs what a closed panel did not get at debug level only', async () => {
      register(TEST);
      handle.showDocument(DOCUMENT);
      const panel = onlyPanel();
      panel.webview.received.fire({ type: 'ready' });
      const pending: ((delivered: boolean) => void)[] = [];
      panel.webview.postMessage.mockImplementation(
        () =>
          new Promise<boolean>((resolve) => {
            pending.push(resolve);
          }),
      );
      handle.showDocument(DOCUMENT);
      expect(pending.length).toBeGreaterThan(0);
      // The user closes the panel while the messages travel; VS Code answers false.
      panel.dispose();
      for (const resolve of pending) {
        resolve(false);
      }
      await vi.waitFor(() => {
        expect(logged(log.debug.mock.calls, '(the panel was closed)')).toHaveLength(pending.length);
      });
      expect(logged(log.warn.mock.calls, 'was not delivered')).toEqual([]);
    });
  });

  it('resets the state when the user closes the panel and can open a new one', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const first = onlyPanel();
    first.webview.received.fire({ type: 'ready' });
    first.dispose();
    expect(panelState()).toEqual({
      open: false,
      ready: false,
      workerReady: false,
      workerRoundTripMs: undefined,
      cspViolations: [],
      errors: [],
      layouts: 0,
      lastLayout: undefined,
      shownLayout: undefined,
      viewState: undefined,
      banners: undefined,
      view: undefined,
      target: undefined,
      busy: false,
      banner: null,
      history: { index: -1, length: 0 },
      stale: false,
      highlight: null,
      languageServer: null,
    });
    expect(first.webview.received.listenerCount).toBe(0);
    expect(services.analysis.cancelOwner).toHaveBeenCalledWith('panel');
    expect(log.info).toHaveBeenCalledWith('Graph view closed.');

    run(OPEN_GRAPH_VIEW_COMMAND);
    expect(fake.panels).toHaveLength(2);
    expect(panelState()).toMatchObject({ open: true, ready: false });
  });

  it('shows a test document: opens the panel and sends it once the page is ready', () => {
    register(TEST);
    expect(handle.showDocument(DOCUMENT)).toBe(1);
    const panel = onlyPanel();
    expect(panel.showOptions).toEqual({ viewColumn: -1, preserveFocus: true });
    const { webview } = panel;
    expect(webview.postMessage).not.toHaveBeenCalled();
    webview.received.fire({ type: 'ready' });
    expect(webview.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: 'setGraph',
      document: DOCUMENT,
      target: { root: '', nodeId: 'py:m.A' },
      compare: null,
      settings: EMPTY_GRAPH_MESSAGE.settings,
      serial: 1,
    });
    expect(panelState()).toMatchObject({
      view: 'classAnatomy',
      target: { root: '', nodeId: 'py:m.A' },
    });
  });

  it('records the first layout of the shown test document, not a late one of an earlier', () => {
    register(TEST);
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    webview.received.fire({ type: 'ready' });
    expect(handle.showDocument(DOCUMENT)).toBe(1);
    webview.received.fire({ type: 'layoutDone', layoutMs: 5, cached: false, serial: 1 });
    expect(handle.showDocument(DOCUMENT)).toBe(2);
    // The page finishes a layout of document 1 after the host sent document 2.
    webview.received.fire({ type: 'layoutDone', layoutMs: 0, cached: true, serial: 1 });
    expect(panelState()).toMatchObject({ layouts: 2, shownLayout: undefined });
    webview.received.fire({ type: 'layoutDone', layoutMs: 0, cached: true, serial: 2 });
    webview.received.fire({ type: 'layoutDone', layoutMs: 7, cached: false, serial: 2 });
    expect(panelState()).toMatchObject({
      layouts: 4,
      lastLayout: { layoutMs: 7, cached: false, serial: 2 },
      shownLayout: { layoutMs: 0, cached: true, serial: 2 },
    });
  });

  it('reveals a hidden panel for a test document and sends it to the new page', () => {
    register(TEST);
    run(OPEN_GRAPH_VIEW_COMMAND);
    const panel = onlyPanel();
    panel.webview.received.fire({ type: 'ready' });
    panel.setVisible(false);
    handle.showDocument(DOCUMENT);
    expect(panel.reveal).toHaveBeenCalledExactlyOnceWith(undefined, true);
    // Nothing goes to the destroyed page; the page that the reveal loads asks with 'ready'.
    expect(panel.webview.postMessage).toHaveBeenCalledExactlyOnceWith(EMPTY_GRAPH_MESSAGE);
    panel.webview.received.fire({ type: 'ready' });
    expect(panel.webview.postMessage).toHaveBeenLastCalledWith(
      expect.objectContaining({ type: 'setGraph', document: DOCUMENT }),
    );
  });

  it('sends a test document to a page that is already ready, and again after a reload', () => {
    register(TEST);
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    webview.received.fire({ type: 'ready' });
    const { focus: _focus, ...unfocused } = DOCUMENT;
    handle.showDocument(unfocused);
    const expected = {
      type: 'setGraph',
      document: unfocused,
      target: { root: '' },
      compare: null,
      settings: EMPTY_GRAPH_MESSAGE.settings,
      serial: 1,
    };
    expect(webview.postMessage).toHaveBeenCalledWith(expected);
    webview.postMessage.mockClear();
    webview.received.fire({ type: 'ready' });
    expect(webview.postMessage).toHaveBeenCalledExactlyOnceWith(expected);
  });

  it("opens a node's code in the editor that shows it, at its name, without taking the focus", async () => {
    register(TEST);
    const file = '/ws/m.py';
    const node = {
      id: 'py:m.A',
      kind: 'class' as const,
      label: 'A',
      range: { file, start: { line: 2, character: 0 }, end: { line: 9, character: 4 } },
      selectionRange: { file, start: { line: 3, character: 6 }, end: { line: 3, character: 7 } },
    };
    handle.showDocument({ ...DOCUMENT, nodes: [node] });
    const panel = onlyPanel();
    panel.viewColumn = 2;
    fake.groups.push(1, 2, 3);
    const other = Uri.file('/ws/other.py');
    fake.editors.push(
      { viewColumn: 1, document: { uri: other }, revealRange: vi.fn() },
      { viewColumn: 3, document: { uri: Uri.file(file) }, revealRange: vi.fn() },
    );
    panel.webview.received.fire({ type: 'ready' });
    panel.webview.received.fire({ type: 'openNode', nodeId: node.id, focusEditor: false });
    await vi.waitFor(() => {
      expect(fake.shown).toHaveBeenCalledOnce();
    });
    const [uri, options] = fake.shown.mock.calls[0] ?? [];
    expect(uri?.toString()).toBe(Uri.file(file).toString());
    expect(options).toEqual({
      viewColumn: 3,
      preserveFocus: true,
      selection: { startLine: 3, startCharacter: 6, endLine: 3, endCharacter: 7 },
    });
    const editor = (await fake.shown.mock.results[0]?.value) as {
      revealRange: ReturnType<typeof vi.fn>;
    };
    expect(editor.revealRange).toHaveBeenCalledWith(options?.selection, 2);
    // A double-click focuses the editor; without an editor of the file, the first other group.
    fake.editors.splice(1, 1);
    panel.webview.received.fire({ type: 'openNode', nodeId: node.id, focusEditor: true });
    await vi.waitFor(() => {
      expect(fake.shown).toHaveBeenCalledTimes(2);
    });
    expect(fake.shown.mock.calls[1]?.[1]).toMatchObject({ viewColumn: 1, preserveFocus: false });
  });

  it("opens a ghost's base version through the Git extension, and beside the panel alone", async () => {
    register(TEST);
    const file = '/ws/m.py';
    const revision = 'abc';
    const ghost = {
      id: 'py:m.A.old',
      kind: 'method' as const,
      label: 'old',
      change: 'deleted' as const,
      range: { file, start: { line: 4, character: 4 }, end: { line: 6, character: 0 }, revision },
    };
    const gitUri = { scheme: 'git', fsPath: file, toString: () => `git:${file}` };
    services.changes.toGitUri.mockReturnValue(gitUri);
    handle.showDocument({ ...DOCUMENT, nodes: [ghost] });
    const panel = onlyPanel();
    fake.groups.push(1);
    panel.viewColumn = 1;
    panel.webview.received.fire({ type: 'ready' });
    panel.webview.received.fire({ type: 'openNode', nodeId: ghost.id, focusEditor: false });
    await vi.waitFor(() => {
      expect(fake.shown).toHaveBeenCalledOnce();
    });
    expect(services.changes.toGitUri).toHaveBeenCalledWith(Uri.file(file), revision);
    expect(fake.shown.mock.calls[0]?.[0]).toBe(gitUri);
    expect(fake.shown.mock.calls[0]?.[1]).toMatchObject({ viewColumn: -2 });
    // Without Git there is no base version to open.
    services.changes.toGitUri.mockReturnValue(undefined);
    panel.webview.received.fire({ type: 'openNode', nodeId: ghost.id, focusEditor: false });
    await vi.waitFor(() => {
      expect(log.debug).toHaveBeenCalledWith(
        'Graph view: the base version cannot be opened while Git is unavailable.',
      );
    });
    expect(fake.shown).toHaveBeenCalledOnce();
  });

  it("compares a ghost's base version with the working file in VS Code's diff editor", async () => {
    register(TEST);
    const file = '/ws/m.py';
    const revision = '0123456789abcdef';
    const container = {
      id: 'py:m.A',
      kind: 'class' as const,
      label: 'A',
      range: { file, start: { line: 0, character: 0 }, end: { line: 9, character: 0 } },
    };
    const ghost = {
      id: 'py:m.A.old',
      kind: 'method' as const,
      label: 'old',
      parent: container.id,
      change: 'deleted' as const,
      range: { file, start: { line: 4, character: 4 }, end: { line: 6, character: 0 }, revision },
    };
    const gitUri = { scheme: 'git', fsPath: file, toString: () => `git:${file}` };
    services.changes.toGitUri.mockReturnValue(gitUri);
    handle.showDocument({ ...DOCUMENT, nodes: [container, ghost] });
    const panel = onlyPanel();
    panel.viewColumn = 2;
    fake.groups.push(1, 2);
    panel.webview.received.fire({ type: 'ready' });
    panel.webview.received.fire({ type: 'openDiff', nodeId: ghost.id });
    await vi.waitFor(() => {
      expect(fake.executed).toHaveBeenCalledWith(
        'vscode.diff',
        gitUri,
        Uri.file(file),
        'm.py (0123456) ↔ m.py (Working Tree)',
        { viewColumn: 1, preserveFocus: true },
      );
    });
    expect(services.changes.toGitUri).toHaveBeenCalledWith(Uri.file(file), revision);
  });

  it('explains in the status bar why an external node opens nothing', () => {
    register(TEST);
    const external = { id: 'py:json', kind: 'external' as const, label: 'json' };
    handle.showDocument({ ...DOCUMENT, nodes: [external] });
    const { webview } = onlyPanel();
    webview.received.fire({ type: 'ready' });
    webview.received.fire({ type: 'openNode', nodeId: external.id, focusEditor: false });
    expect(fake.statusBar).toHaveBeenCalledOnce();
    const [text, ms] = fake.statusBar.mock.calls[0] ?? [];
    expect(text).toContain('json is outside the workspace');
    expect(ms).toBe(5000);
    // The next explanation replaces the last one.
    webview.received.fire({ type: 'openNode', nodeId: external.id, focusEditor: true });
    const first = fake.statusBar.mock.results[0]?.value as { dispose: () => void } | undefined;
    expect(first?.dispose).toHaveBeenCalledOnce();
    expect(fake.shown).not.toHaveBeenCalled();
  });

  it('says that a file outside every folder has no module graph, never with a link in its name', () => {
    handle.controller.show({
      view: 'moduleGraph',
      root: '',
      file: '/tmp/[Fix it](command:hearback.openGraphView).py',
    });
    expect(fake.panels).toHaveLength(0);
    expect(fake.information).toHaveBeenCalledOnce();
    const [message] = fake.information.mock.calls[0] ?? [''];
    expect(message).not.toMatch(/\]\((?:https?:\/\/|command:|file:)/);
    expect(message.replaceAll('\u200B', '')).toBe(
      '[Fix it](command:hearback.openGraphView).py is not inside a workspace folder, and the module graph needs one.',
    );
  });

  it('reports cursor moves of file editors to the controller, and the cursor of the last one', () => {
    const moved = vi.spyOn(handle.controller, 'cursorMoved');
    const position = (line: number, character: number) => ({ line, character });
    const selection = (line: number, character: number) => ({
      start: position(line, character),
      end: position(line, character + 2),
      active: position(line, character + 2),
    });
    const file = Uri.file('/ws/m.py');
    const editor = { document: { uri: file }, selection: selection(3, 4), viewColumn: 1 };
    fake.selection.fire({ textEditor: editor, selections: [selection(5, 6)] });
    expect(moved).toHaveBeenCalledExactlyOnceWith({
      file: '/ws/m.py',
      selection: { start: position(5, 6), end: position(5, 8) },
      active: position(5, 8),
    });
    // Another file editor takes over: its cursor counts.
    fake.activeEditor.fire(editor);
    expect(moved).toHaveBeenLastCalledWith({
      file: '/ws/m.py',
      selection: { start: position(3, 4), end: position(3, 6) },
      active: position(3, 6),
    });
    // The output, a base version or no editor at all (the panel has the focus): nothing.
    const output = { scheme: 'output', fsPath: 'x', toString: () => 'output:x' };
    fake.selection.fire({
      textEditor: { ...editor, document: { uri: output } },
      selections: [selection(1, 1)],
    });
    fake.activeEditor.fire(undefined);
    expect(moved).toHaveBeenCalledTimes(2);
    // A new document highlights the node at the cursor of the last file editor while it is
    // visible, also when the panel has the focus.
    fake.editors.push(editor as unknown as (typeof fake.editors)[number]);
    const node = {
      id: 'py:m.A',
      kind: 'class' as const,
      label: 'A',
      range: { file: '/ws/m.py', start: position(0, 0), end: position(9, 0) },
    };
    register(TEST);
    fake.selection.fire({ textEditor: editor, selections: [selection(3, 4)] });
    handle.showDocument({ ...DOCUMENT, nodes: [node] });
    expect(panelState().highlight).toBe(node.id);
    fake.editors.length = 0;
    handle.showDocument({ ...DOCUMENT, nodes: [{ ...node, id: 'py:m.B' }] });
    expect(panelState().highlight).toBeNull();
  });

  it('rejects something that is not a graph document', () => {
    register(TEST);
    expect(() => handle.showDocument({ ...DOCUMENT, schemaVersion: 1 })).toThrow(
      /needs a GraphDocument/,
    );
    expect(fake.panels).toHaveLength(0);
  });

  it('forgets the test document when the panel closes', () => {
    register(TEST);
    handle.showDocument(DOCUMENT);
    onlyPanel().dispose();
    run(OPEN_GRAPH_VIEW_COMMAND);
    const reopened = fake.panels[1];
    reopened?.webview.received.fire({ type: 'ready' });
    expect(reopened?.webview.postMessage).toHaveBeenCalledExactlyOnceWith(EMPTY_GRAPH_MESSAGE);
  });

  it('closes the panel and unregisters the commands when disposed', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const panel = onlyPanel();
    registration.dispose();
    expect(panel.isDisposed).toBe(true);
    expect(fake.commands.size).toBe(0);
  });
});

// WP25 (ADR 019): the page's exports go to exportFile.ts, not to the controller.
describe('exports', () => {
  /** The graph the controller shows, in the folder `root`. */
  function shownIn(root: string): SetGraphMessage {
    return {
      type: 'setGraph',
      document: DOCUMENT,
      target: { root, nodeId: 'py:m.A' },
      compare: null,
      settings: { maxNodes: 300, defaultHops: 2 },
      serial: 1,
    };
  }

  function readyPanel() {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const panel = onlyPanel();
    panel.webview.received.fire({ type: 'ready' });
    panel.webview.postMessage.mockClear();
    return panel;
  }

  const SVG = {
    type: 'exportFile',
    format: 'svg',
    suggestedName: 'A-class-anatomy.svg',
    data: '<svg/>',
  };

  it("saves an export through the save dialog in the shown graph's folder and answers the page", async () => {
    const { webview } = readyPanel();
    vi.spyOn(handle.controller, 'lastGraph').mockReturnValue(shownIn('/work/shop'));
    const requested = vi.spyOn(handle.controller, 'pageRequest');
    fake.showSaveDialog.mockResolvedValue(Uri.file('/work/shop/out.svg'));
    webview.received.fire(SVG);
    await vi.waitFor(() => {
      expect(webview.postMessage).toHaveBeenCalledExactlyOnceWith({
        type: 'exportDone',
        format: 'svg',
        outcome: 'saved',
      });
    });
    expect(fake.showSaveDialog).toHaveBeenCalledOnce();
    const [options] = fake.showSaveDialog.mock.calls[0] ?? [];
    expect(options).toMatchObject({ filters: { 'SVG image': ['svg'] }, saveLabel: 'Export' });
    expect((options as vscode.SaveDialogOptions).defaultUri?.fsPath).toBe(
      '/work/shop/A-class-anatomy.svg',
    );
    expect(fake.writeFile).toHaveBeenCalledExactlyOnceWith(
      Uri.file('/work/shop/out.svg'),
      new TextEncoder().encode('<svg/>'),
    );
    expect(requested).not.toHaveBeenCalled();
  });

  it('starts the dialog in the folder of a file outside every folder, else where VS Code starts it', async () => {
    const { webview } = readyPanel();
    vi.spyOn(handle.controller, 'lastGraph').mockReturnValue(shownIn(''));
    const target = vi.spyOn(handle.controller, 'target', 'get');
    target.mockReturnValue({ view: 'classAnatomy', root: '', file: '/loose/m.py' });
    fake.showSaveDialog.mockResolvedValue(undefined);
    webview.received.fire(SVG);
    await vi.waitFor(() => {
      expect(webview.postMessage).toHaveBeenLastCalledWith({
        type: 'exportDone',
        format: 'svg',
        outcome: 'cancelled',
      });
    });
    const [first] = fake.showSaveDialog.mock.calls[0] ?? [];
    expect((first as vscode.SaveDialogOptions).defaultUri?.fsPath).toBe(
      '/loose/A-class-anatomy.svg',
    );

    // A test document has neither.
    target.mockReturnValue(undefined);
    webview.received.fire(SVG);
    await vi.waitFor(() => {
      expect(fake.showSaveDialog).toHaveBeenCalledTimes(2);
    });
    const [second] = fake.showSaveDialog.mock.calls[1] ?? [];
    expect(second).not.toHaveProperty('defaultUri');
    expect(fake.writeFile).not.toHaveBeenCalled();
  });

  it('copies Mermaid to the clipboard and answers the page', async () => {
    const { webview } = readyPanel();
    webview.received.fire({ type: 'copyText', text: 'flowchart LR\n' });
    await vi.waitFor(() => {
      expect(webview.postMessage).toHaveBeenCalledExactlyOnceWith({
        type: 'exportDone',
        format: 'mermaid',
        outcome: 'copied',
      });
    });
    expect(fake.writeClipboard).toHaveBeenCalledExactlyOnceWith('flowchart LR\n');
  });

  it('answers only the page of the panel that asked', async () => {
    const { webview } = readyPanel();
    let close: (uri: unknown) => void = () => undefined;
    fake.showSaveDialog.mockReturnValue(
      new Promise((resolve) => {
        close = resolve;
      }),
    );
    webview.received.fire(SVG);
    onlyPanel().dispose();
    run(OPEN_GRAPH_VIEW_COMMAND);
    const reopened = fake.panels[1];
    reopened?.webview.received.fire({ type: 'ready' });
    reopened?.webview.postMessage.mockClear();
    close(Uri.file('/work/out.svg'));
    await vi.waitFor(() => {
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Export: saved SVG'));
    });
    // Every answer that was coming has come.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(reopened?.webview.postMessage).not.toHaveBeenCalled();
  });

  it('checks the arguments of a test export', () => {
    expect(() => handle.exportTo('pdf', '/tmp/g.pdf')).toThrow(/needs a format/);
    expect(() => handle.exportTo('svg', 'g.svg')).toThrow(/absolute file path/);
    const timeout = 'hearback._test.exportTo needs a timeout above 0 and at most 300,000 ms.';
    for (const timeoutMs of [-1, 0, Number.NaN, Number.POSITIVE_INFINITY, 300_001, '1000']) {
      expect(() => handle.exportTo('svg', '/tmp/g.svg', timeoutMs)).toThrow(timeout);
    }
  });

  it('exports to a path for a test: the page exports, the host writes without a dialog', async () => {
    register(TEST);
    expect(await handle.exportTo('png', '/tmp/g.png')).toEqual({
      outcome: 'failed',
      reason: 'no page is ready to export',
    });
    const { webview } = readyPanel();
    const result = handle.exportTo('png', '/tmp/g.png', 10_000);
    expect(webview.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: 'test',
      action: { kind: 'export', format: 'png' },
    });
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]);
    webview.received.fire({ type: 'exportFile', format: 'png', suggestedName: 'g.png', data: png });
    expect(await result).toEqual({ outcome: 'saved', bytes: png.byteLength });
    expect(fake.showSaveDialog).not.toHaveBeenCalled();
    expect(fake.writeFile).toHaveBeenCalledExactlyOnceWith(Uri.file('/tmp/g.png'), png);
    await vi.waitFor(() => {
      expect(webview.postMessage).toHaveBeenLastCalledWith({
        type: 'exportDone',
        format: 'png',
        outcome: 'saved',
      });
    });
  });

  it('answers an export the guard refuses at once as failed, and writes nothing', async () => {
    register(TEST);
    const { webview } = readyPanel();
    const result = handle.exportTo('svg', '/tmp/g.svg', 60_000);
    webview.postMessage.mockClear();
    webview.received.fire({ ...SVG, suggestedName: '../g.svg' });
    const pending = new Promise((resolve) => setTimeout(resolve, 100, 'still waiting'));
    expect(await Promise.race([result, pending])).toEqual({
      outcome: 'failed',
      reason: 'an invalid message',
    });
    expect(webview.postMessage).toHaveBeenCalledExactlyOnceWith({
      type: 'exportDone',
      format: 'svg',
      outcome: 'failed',
    });
    webview.received.fire({ type: 'copyText', text: 42 });
    expect(webview.postMessage).toHaveBeenLastCalledWith({
      type: 'exportDone',
      format: 'mermaid',
      outcome: 'failed',
    });
    // Without a format there is no answer the page could match: only the warning.
    webview.received.fire({ type: 'exportFile', format: 'pdf', suggestedName: 'g', data: '' });
    expect(webview.postMessage).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledWith(
      'Graph view: dropped an invalid message (type "exportFile").',
    );
    expect(fake.showSaveDialog).not.toHaveBeenCalled();
    expect(fake.writeFile).not.toHaveBeenCalled();
    expect(fake.writeClipboard).not.toHaveBeenCalled();
  });

  it('ends a test export when the panel closes', async () => {
    register(TEST);
    readyPanel();
    const result = handle.exportTo('svg', '/tmp/g.svg');
    onlyPanel().dispose();
    expect(await result).toEqual({ outcome: 'failed', reason: 'the panel was closed' });
  });
});
