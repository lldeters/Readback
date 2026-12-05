// Exercises the thin VS Code adapter against fake panels; the message logic itself is covered by
// graphPanelState.test.ts.
import type * as vscode from 'vscode';
import { Uri } from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GraphDocument } from '../shared/generated/graph';
import {
  EMPTY_GRAPH_MESSAGE,
  type GraphPanelState,
  type WebviewBootData,
} from '../shared/webviewProtocol';
import {
  FOCUS_GRAPH_SEARCH_COMMAND,
  GRAPH_PANEL_STATE_COMMAND,
  GRAPH_VIEW_TYPE,
  OPEN_GRAPH_VIEW_COMMAND,
  SHOW_DOCUMENT_COMMAND,
  WEBVIEW_ACTION_COMMAND,
  registerGraphPanel,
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

  return {
    FakeWebviewPanel,
    panels: [] as FakeWebviewPanel[],
    commands: new Map<string, (...args: unknown[]) => unknown>(),
    activeTextEditor: undefined as object | undefined,
  };
});

vi.mock('vscode', async (importOriginal) => {
  const stub = await importOriginal<typeof import('../../test/stubs/vscode')>();
  return {
    ...stub,
    ViewColumn: { Active: -1, Beside: -2 },
    ExtensionMode: { Production: 1, Development: 2, Test: 3 },
    window: {
      ...stub.window,
      get activeTextEditor() {
        return fake.activeTextEditor;
      },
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

function panelState(): GraphPanelState {
  return run(GRAPH_PANEL_STATE_COMMAND) as GraphPanelState;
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
let registration: vscode.Disposable;

function register(extensionMode: number): void {
  registration.dispose();
  fake.commands.clear();
  const context = {
    extensionUri: Uri.file('/ext'),
    extensionMode,
  } as unknown as vscode.ExtensionContext;
  registration = registerGraphPanel(context, log as unknown as vscode.LogOutputChannel);
}

beforeEach(() => {
  fake.panels.length = 0;
  fake.commands.clear();
  fake.activeTextEditor = undefined;
  log = createLog();
  registration = { dispose: () => undefined };
  register(PRODUCTION);
});

afterEach(() => {
  registration.dispose();
});

describe('registerGraphPanel', () => {
  it("registers the open command, the keybinding's command and the hidden state command", () => {
    expect([...fake.commands.keys()].sort()).toEqual(
      [FOCUS_GRAPH_SEARCH_COMMAND, GRAPH_PANEL_STATE_COMMAND, OPEN_GRAPH_VIEW_COMMAND].sort(),
    );
    expect(panelState().open).toBe(false);
  });

  it('registers the acting test commands only in ExtensionMode.Test', () => {
    register(TEST);
    expect([...fake.commands.keys()].sort()).toEqual(
      [
        FOCUS_GRAPH_SEARCH_COMMAND,
        GRAPH_PANEL_STATE_COMMAND,
        OPEN_GRAPH_VIEW_COMMAND,
        SHOW_DOCUMENT_COMMAND,
        WEBVIEW_ACTION_COMMAND,
      ].sort(),
    );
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
    expect(run(WEBVIEW_ACTION_COMMAND, action)).toBe(false);
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    expect(run(WEBVIEW_ACTION_COMMAND, action)).toBe(false);
    webview.received.fire({ type: 'ready' });
    expect(run(WEBVIEW_ACTION_COMMAND, action)).toBe(true);
    expect(webview.postMessage).toHaveBeenLastCalledWith({ type: 'test', action });
    expect(() => run(WEBVIEW_ACTION_COMMAND, { kind: 'formatDisk' })).toThrow(
      /needs a test action/,
    );
  });

  it('opens one locked-down panel that only loads the bundled webview assets', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const panel = onlyPanel();
    expect(panel.viewType).toBe(GRAPH_VIEW_TYPE);
    expect(panel.title).toBe('Hearback');
    expect(panel.showOptions).toBe(-1);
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
    expect(onlyPanel().showOptions).toBe(-2);
  });

  it('reveals the existing panel instead of opening a second one', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    run(OPEN_GRAPH_VIEW_COMMAND);
    expect(onlyPanel().reveal).toHaveBeenCalledTimes(1);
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
    expect(panelState()).toMatchObject({ ready: true, workerReady: true, workerRoundTripMs: 8 });
  });

  it('records layout reports', () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    webview.received.fire({ type: 'ready' });
    webview.received.fire({ type: 'layoutDone', layoutMs: 42, cached: false, longTasks: [60] });
    expect(panelState()).toMatchObject({
      layouts: 1,
      lastLayout: { layoutMs: 42, cached: false, longTasks: [60] },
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
    expect(panelState()).toBe(before);
    expect(webview.postMessage).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      'Graph view: dropped an invalid message (type "setGraph").',
    );
  });

  it('logs a failed reply without throwing', async () => {
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    webview.postMessage.mockRejectedValueOnce(new Error('gone'));
    webview.received.fire({ type: 'ready' });
    await vi.waitFor(() => {
      expect(log.warn).toHaveBeenCalledWith("Graph view: posting 'setGraph' failed: Error: gone");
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
    });
    expect(first.webview.received.listenerCount).toBe(0);
    expect(log.info).toHaveBeenCalledWith('Graph view closed.');

    run(OPEN_GRAPH_VIEW_COMMAND);
    expect(fake.panels).toHaveLength(2);
    expect(panelState()).toMatchObject({ open: true, ready: false });
  });

  it('shows a test document: opens the panel and sends it once the page is ready', () => {
    register(TEST);
    expect(run(SHOW_DOCUMENT_COMMAND, DOCUMENT)).toBe(1);
    const { webview } = onlyPanel();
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
  });

  it('records the first layout of the shown test document, not a late one of an earlier', () => {
    register(TEST);
    run(OPEN_GRAPH_VIEW_COMMAND);
    const { webview } = onlyPanel();
    webview.received.fire({ type: 'ready' });
    expect(run(SHOW_DOCUMENT_COMMAND, DOCUMENT)).toBe(1);
    webview.received.fire({ type: 'layoutDone', layoutMs: 5, cached: false, serial: 1 });
    expect(run(SHOW_DOCUMENT_COMMAND, DOCUMENT)).toBe(2);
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
    run(SHOW_DOCUMENT_COMMAND, DOCUMENT);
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
    run(SHOW_DOCUMENT_COMMAND, unfocused);
    const expected = {
      type: 'setGraph',
      document: unfocused,
      target: { root: '' },
      compare: null,
      settings: EMPTY_GRAPH_MESSAGE.settings,
      serial: 1,
    };
    expect(webview.postMessage).toHaveBeenLastCalledWith(expected);
    webview.received.fire({ type: 'ready' });
    expect(webview.postMessage).toHaveBeenCalledTimes(3);
    expect(webview.postMessage).toHaveBeenLastCalledWith(expected);
  });

  it('rejects something that is not a graph document', () => {
    register(TEST);
    expect(() => run(SHOW_DOCUMENT_COMMAND, { ...DOCUMENT, schemaVersion: 1 })).toThrow(
      /needs a GraphDocument/,
    );
    expect(fake.panels).toHaveLength(0);
  });

  it('forgets the test document when the panel closes', () => {
    register(TEST);
    run(SHOW_DOCUMENT_COMMAND, DOCUMENT);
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
