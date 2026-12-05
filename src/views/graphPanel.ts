// The "Hearback" graph panel: a single webview panel that hosts the React app from webview/src.
// This file only adapts the VS Code API; message handling and state live in graphPanelState.ts.
import * as vscode from 'vscode';
import {
  DEFAULT_WEBVIEW_SETTINGS,
  EMPTY_GRAPH_MESSAGE,
  isGraphDocument,
  isHostToWebviewMessage,
  type GraphPanelState,
  type HostToWebviewMessage,
  type SetGraphMessage,
  type WebviewBootData,
} from '../shared/webviewProtocol';
import {
  CLOSED_PANEL_STATE,
  handleWebviewMessage,
  hiddenPanelState,
  openedPanelState,
  type LogLine,
} from './graphPanelState';
import { createNonce, renderWebviewHtml } from './webviewHtml';

export const GRAPH_VIEW_TYPE = 'hearback.graph';
export const OPEN_GRAPH_VIEW_COMMAND = 'hearback.openGraphView';
/** Not contributed in package.json: integration tests read the panel state through it. */
export const GRAPH_PANEL_STATE_COMMAND = 'hearback._test.graphPanelState';
/**
 * Not contributed, and registered only in ExtensionMode.Test: shows a GraphDocument given by the
 * test without the engine, for example a layout benchmark document.
 */
export const SHOW_DOCUMENT_COMMAND = 'hearback._test.showDocument';
/**
 * Not contributed: the Ctrl+F (Cmd+F) keybinding of the graph panel runs it (D14). It moves the
 * keyboard focus into the page's search.
 */
export const FOCUS_GRAPH_SEARCH_COMMAND = 'hearback.focusGraphSearch';
/**
 * Not contributed, and registered only in ExtensionMode.Test: sends a test action to the page
 * (clickNode, setFilters, setViewport); returns whether a page was there to receive it.
 */
export const WEBVIEW_ACTION_COMMAND = 'hearback._test.webviewAction';

/** Registers the graph panel commands. Disposing the result also closes an open panel. */
export function registerGraphPanel(
  context: vscode.ExtensionContext,
  log: vscode.LogOutputChannel,
): vscode.Disposable {
  const testMode = context.extensionMode === vscode.ExtensionMode.Test;
  const panel = new GraphPanel(context.extensionUri, log, testMode);
  const registrations = [
    vscode.commands.registerCommand(OPEN_GRAPH_VIEW_COMMAND, () => {
      panel.show();
    }),
    vscode.commands.registerCommand(GRAPH_PANEL_STATE_COMMAND, () => panel.state),
    vscode.commands.registerCommand(FOCUS_GRAPH_SEARCH_COMMAND, () => {
      panel.focusSearch();
    }),
  ];
  if (testMode) {
    registrations.push(
      vscode.commands.registerCommand(SHOW_DOCUMENT_COMMAND, (document: unknown) =>
        panel.showDocument(document),
      ),
      vscode.commands.registerCommand(WEBVIEW_ACTION_COMMAND, (action: unknown) =>
        panel.testAction(action),
      ),
    );
  }
  return vscode.Disposable.from(...registrations, panel);
}

interface OpenPanel {
  readonly panel: vscode.WebviewPanel;
  readonly subscriptions: readonly vscode.Disposable[];
}

class GraphPanel implements vscode.Disposable {
  private current: OpenPanel | undefined;
  private recorded: GraphPanelState = CLOSED_PANEL_STATE;
  /** What the page shows; a (re)loaded page receives it in reply to 'ready'. */
  private graph: SetGraphMessage = EMPTY_GRAPH_MESSAGE;
  /** The serial of the last document shown (SetGraphMessage.serial). */
  private serials = 0;
  /** The search was asked for while the page was loading: focus it once the page is ready. */
  private focusSearchWhenReady = false;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly log: vscode.LogOutputChannel,
    private readonly testMode: boolean,
  ) {}

  get state(): GraphPanelState {
    return this.recorded;
  }

  show(): void {
    if (this.current) {
      this.current.panel.reveal();
      return;
    }
    const assets = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
    const panel = vscode.window.createWebviewPanel(
      GRAPH_VIEW_TYPE,
      vscode.l10n.t('Hearback'),
      // Beside the code it visualizes; in the active group when no editor is open.
      vscode.window.activeTextEditor ? vscode.ViewColumn.Beside : vscode.ViewColumn.Active,
      {
        enableScripts: true,
        enableForms: false,
        enableCommandUris: false,
        // The page is cheap to rebuild; it re-announces itself with 'ready' after every reload.
        retainContextWhenHidden: false,
        // Only the bundled webview assets, never workspace files.
        localResourceRoots: [assets],
      },
    );
    this.recorded = openedPanelState();
    // Subscribe before setting the HTML so no message from the new page is missed.
    const subscriptions = [
      panel.webview.onDidReceiveMessage((message: unknown) => {
        this.receive(panel.webview, message);
      }),
      panel.onDidChangeViewState(() => {
        // Hidden, the panel loses its page; a new one reports 'ready' once the panel is visible.
        if (!panel.visible && this.recorded.ready) {
          this.recorded = hiddenPanelState(this.recorded);
          this.log.debug('Graph view hidden: its page is gone until the panel is shown again.');
        }
      }),
      panel.onDidDispose(() => {
        this.closed();
      }),
    ];
    this.current = { panel, subscriptions };
    panel.webview.html = renderPage(panel.webview, assets, this.testMode);
    this.log.info('Graph view opened.');
  }

  /**
   * Test hook: shows the given document, opening or revealing the panel as needed. Returns the
   * document's serial, which the page's layoutDone for it repeats (GraphPanelState.shownLayout).
   */
  showDocument(document: unknown): number {
    if (!isGraphDocument(document)) {
      throw new Error(`${SHOW_DOCUMENT_COMMAND} needs a GraphDocument (schema version 2).`);
    }
    this.serials += 1;
    this.graph = {
      type: 'setGraph',
      document,
      target: { root: '', ...(document.focus === undefined ? {} : { nodeId: document.focus }) },
      compare: null,
      settings: DEFAULT_WEBVIEW_SETTINGS,
      serial: this.serials,
    };
    if (this.current) {
      // A hidden panel has no page: revealing it loads one. A page that is still loading gets
      // the document in reply to its 'ready'.
      this.current.panel.reveal(undefined, true);
      if (this.recorded.ready) {
        this.post(this.current.panel.webview, this.graph);
      }
    } else {
      this.show();
    }
    return this.serials;
  }

  /**
   * Moves the keyboard focus into the page's search (hearback.focusGraphSearch): the panel takes
   * the focus, and the page focuses its search field, at once or once a hidden panel's new page
   * has loaded.
   */
  focusSearch(): void {
    if (!this.current) {
      return;
    }
    this.current.panel.reveal(undefined, false);
    if (this.recorded.ready) {
      this.post(this.current.panel.webview, { type: 'focusSearch' });
    } else {
      this.focusSearchWhenReady = true;
    }
  }

  /** Test hook: sends a test action to a page that is ready; returns whether it was sent. */
  testAction(action: unknown): boolean {
    const message: unknown = { type: 'test', action };
    if (!isHostToWebviewMessage(message)) {
      throw new Error(`${WEBVIEW_ACTION_COMMAND} needs a test action of the webview protocol.`);
    }
    if (!this.current || !this.recorded.ready) {
      return false;
    }
    this.post(this.current.panel.webview, message);
    return true;
  }

  dispose(): void {
    const current = this.current;
    this.closed();
    current?.panel.dispose();
  }

  private receive(webview: vscode.Webview, message: unknown): void {
    const outcome = handleWebviewMessage(this.recorded, message, this.graph);
    this.recorded = outcome.state;
    write(this.log, outcome.log);
    if (outcome.reply) {
      this.post(webview, outcome.reply);
    }
    if (this.focusSearchWhenReady && this.recorded.ready) {
      this.focusSearchWhenReady = false;
      this.post(webview, { type: 'focusSearch' });
    }
  }

  private post(webview: vscode.Webview, message: HostToWebviewMessage): void {
    const type = message.type;
    void webview.postMessage(message).then(
      (delivered) => {
        if (!delivered) {
          this.log.debug(`Graph view: '${type}' was not delivered (page not loaded).`);
        }
      },
      (error: unknown) => {
        this.log.warn(`Graph view: posting '${type}' failed: ${String(error)}`);
      },
    );
  }

  private closed(): void {
    if (!this.current) {
      return;
    }
    for (const subscription of this.current.subscriptions) {
      subscription.dispose();
    }
    this.current = undefined;
    this.recorded = CLOSED_PANEL_STATE;
    this.graph = EMPTY_GRAPH_MESSAGE;
    this.focusSearchWhenReady = false;
    this.log.info('Graph view closed.');
  }
}

function renderPage(webview: vscode.Webview, assets: vscode.Uri, testMode: boolean): string {
  const asset = (file: string): string =>
    webview.asWebviewUri(vscode.Uri.joinPath(assets, file)).toString();
  const boot: WebviewBootData = {
    view: 'graph',
    locale: vscode.env.language,
    l10nBundle: vscode.l10n.bundle,
    workerUri: asset('layout.worker.js'),
    elkUri: asset('elkjs/elk.bundled.js'),
    testMode,
  };
  return renderWebviewHtml({
    cspSource: webview.cspSource,
    nonce: createNonce(),
    scriptUri: asset('main.js'),
    styleUri: asset('main.css'),
    boot,
    lang: vscode.env.language,
    title: vscode.l10n.t('Hearback graph view'),
  });
}

function write(log: vscode.LogOutputChannel, line: LogLine): void {
  log[line.level](line.message);
}
