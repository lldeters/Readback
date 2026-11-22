// The "Hearback" graph panel: a single webview panel that hosts the React app from webview/src.
// This file only adapts the VS Code API; message handling and state live in graphPanelState.ts.
import * as vscode from 'vscode';
import {
  DEFAULT_WEBVIEW_SETTINGS,
  EMPTY_GRAPH_MESSAGE,
  isGraphDocument,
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
  ];
  if (testMode) {
    registrations.push(
      vscode.commands.registerCommand(SHOW_DOCUMENT_COMMAND, (document: unknown) => {
        panel.showDocument(document);
      }),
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

  /** Test hook: shows the given document, opening or revealing the panel as needed. */
  showDocument(document: unknown): void {
    if (!isGraphDocument(document)) {
      throw new Error(`${SHOW_DOCUMENT_COMMAND} needs a GraphDocument (schema version 2).`);
    }
    this.graph = {
      type: 'setGraph',
      document,
      target: { root: '', ...(document.focus === undefined ? {} : { nodeId: document.focus }) },
      compare: null,
      settings: DEFAULT_WEBVIEW_SETTINGS,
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
