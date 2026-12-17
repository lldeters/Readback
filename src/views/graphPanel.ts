// The "Hearback" graph panel: a single webview panel that hosts the React app from webview/src
// (D09, ADR 017). This file only adapts the VS Code API: the panel, the workspace and the editor
// for the panel controller (graphController.ts), which decides what the panel shows, and the
// events that make it analyze again. Message handling and the recorded state live in
// graphPanelState.ts. The page's exports go to exportFile.ts (WP25, ADR 019).
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { ChangeTracker } from '../changes/changeTracker';
import type { AnalysisClient, FailureNotifier } from '../engine/analysis/analysisClient';
import { dirtyDocuments, findPythonFiles, vscodeSettings } from '../engine/analysis/editorAdapters';
import { readRulesFile } from '../engine/analysis/rulesFile';
import type { WorkspaceIndexer } from '../engine/analysis/workspaceIndexer';
import { readChangeSettings } from '../engine/settings';
import { notificationText } from '../shared/text';
import {
  isGraphDocument,
  isHostToWebviewMessage,
  type GraphPanelState,
  type HostToWebviewMessage,
  type WebviewBootData,
} from '../shared/webviewProtocol';
import { vscodeCallHierarchy } from './callHierarchyCommands';
import type { EditorCursor } from './editorSync';
import type { GhostDiff } from './navigation';
import { ExportFiles, vscodeExportPorts, type ExportResult } from './exportFile';
import { isExportFormat } from './exportPolicy';
import {
  GraphController,
  type EditorPort,
  type GraphControllerState,
  type PagePort,
  type SourceLocation,
  type UserPort,
  type WorkspacePort,
} from './graphController';
import {
  CLOSED_PANEL_STATE,
  handleWebviewMessage,
  hiddenPanelState,
  openedPanelState,
  type LogLine,
  type PageRequest,
} from './graphPanelState';
import { chooseColumn, type OpenTarget } from './columnChoice';
import { createNonce, renderWebviewHtml } from './webviewHtml';

export const GRAPH_VIEW_TYPE = 'hearback.graph';
export const OPEN_GRAPH_VIEW_COMMAND = 'hearback.openGraphView';
/**
 * Not contributed: the Ctrl+F (Cmd+F) keybinding of the graph panel runs it (D14). It moves the
 * keyboard focus into the page's search.
 */
export const FOCUS_GRAPH_SEARCH_COMMAND = 'hearback.focusGraphSearch';
/** How long the status bar explains why a node has no location. */
const EXPLANATION_MS = 5000;
/** The length of a revision in the title of a comparison, as Git abbreviates it. */
const SHORT_REVISION = 7;

/** How long hearback._test.exportTo waits for the page's export unless told otherwise. */
export const EXPORT_TEST_TIMEOUT_MS = 30_000;
const MAX_EXPORT_TEST_TIMEOUT_MS = 300_000;

/** What the panel needs besides VS Code: the analysis layer and change detection. */
export interface GraphPanelServices {
  readonly analysis: Pick<
    AnalysisClient,
    'request' | 'cancelOwner' | 'settings' | 'onDidChangeSettings'
  >;
  readonly indexer: Pick<WorkspaceIndexer, 'index'>;
  readonly changes: Pick<
    ChangeTracker,
    'start' | 'baseFor' | 'comparison' | 'toGitUri' | 'onDidChange'
  >;
  /** The one notification of a failed user action (the analysis client's notifier). */
  readonly notifier: FailureNotifier;
  /** The extension's version, which is the engine's (documents the host makes itself). */
  readonly engineVersion: string;
}

/** The panel's state and test hooks, for src/testing/testCommands.ts. */
export interface GraphPanelHandle {
  readonly controller: GraphController;
  /** What the page reported and what the host shows (hearback._test.graphPanelState). */
  state(): GraphPanelState & GraphControllerState;
  /** Test hook: shows a document without the engine; returns its serial. */
  showDocument(document: unknown): number;
  /** Test hook: sends a test action to a page that is ready; returns whether it was sent. */
  testAction(action: unknown): boolean;
  /**
   * Test hook (hearback._test.exportTo): the page exports the shown graph as the export menu does,
   * and the host writes it to the absolute path `file` without a save dialog.
   */
  exportTo(format: unknown, file: unknown, timeoutMs?: unknown): Promise<ExportResult>;
  /** Disposes the registrations and closes an open panel. */
  dispose(): void;
}

/**
 * Registers the graph panel, its commands (Open Graph View and the search keybinding's) and the
 * events that make an open panel analyze again: edits, saves, Git changes, setting changes and a
 * granted trust. Disposing the result also closes an open panel.
 */
export function registerGraphPanel(
  context: vscode.ExtensionContext,
  log: vscode.LogOutputChannel,
  services: GraphPanelServices,
): GraphPanelHandle {
  const testMode = context.extensionMode === vscode.ExtensionMode.Test;
  const editors = new FileEditors();
  const panel = new GraphPanel(context.extensionUri, log, testMode, services, editors);
  const { controller } = panel;
  const isPython = (document: vscode.TextDocument) =>
    document.uri.scheme === 'file' && document.languageId === 'python';
  const registrations: { dispose(): unknown }[] = [
    vscode.commands.registerCommand(OPEN_GRAPH_VIEW_COMMAND, () => {
      panel.reveal();
    }),
    vscode.commands.registerCommand(FOCUS_GRAPH_SEARCH_COMMAND, () => {
      panel.focusSearch();
    }),
    vscode.workspace.onDidChangeTextDocument((event) => {
      if (isPython(event.document) && event.contentChanges.length > 0) {
        controller.documentChanged(event.document.uri.fsPath);
      }
    }),
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (isPython(document)) {
        controller.documentSaved(document.uri.fsPath);
      }
    }),
    vscode.workspace.onDidGrantWorkspaceTrust(() => {
      controller.trustGranted();
    }),
    // Cursor sync (WP17): selection changes of file editors, and another file editor taking over.
    vscode.window.onDidChangeTextEditorSelection((event) => {
      const cursor = editors.moved(event.textEditor, event.selections[0]);
      if (cursor !== undefined) {
        controller.cursorMoved(cursor);
      }
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      // undefined when the focus moves to the panel or another non-editor: keep the highlight.
      const cursor = editor === undefined ? undefined : editors.moved(editor, editor.selection);
      if (cursor !== undefined) {
        controller.cursorMoved(cursor);
      }
    }),
    services.changes.onDidChange(() => {
      controller.changesChanged();
    }),
    services.analysis.onDidChangeSettings((change) => {
      controller.settingsChanged(change);
    }),
  ];
  const disposable = vscode.Disposable.from(...registrations, panel);
  return {
    controller,
    state: () => ({ ...panel.state, ...controller.state() }),
    showDocument: (document) => panel.showDocument(document),
    testAction: (action) => panel.testAction(action),
    exportTo: (format, file, timeoutMs) => panel.exportTo(format, file, timeoutMs),
    dispose: () => {
      disposable.dispose();
    },
  };
}

interface OpenPanel {
  readonly panel: vscode.WebviewPanel;
  readonly subscriptions: readonly vscode.Disposable[];
}

class GraphPanel implements vscode.Disposable, PagePort {
  private current: OpenPanel | undefined;
  private recorded: GraphPanelState = CLOSED_PANEL_STATE;
  /** The search was asked for while the page was loading: focus it once the page is ready. */
  private focusSearchWhenReady = false;
  /** A message to the panel's page was lost and logged as a warning, until a page is ready. */
  private lostPageWarned = false;
  /** The status bar message of the last explanation (explainExternal). */
  private explanation: vscode.Disposable | undefined;
  readonly controller: GraphController;
  /** Saves the page's exports and copies its Mermaid text (WP25, ADR 019). */
  private readonly exports: ExportFiles;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly log: vscode.LogOutputChannel,
    private readonly testMode: boolean,
    private readonly services: GraphPanelServices,
    editors: EditorPort,
  ) {
    this.controller = new GraphController({
      analysis: services.analysis,
      indexer: services.indexer,
      changes: services.changes,
      workspace: workspacePort(log),
      page: this,
      user: this.userPort(),
      editor: editors,
      languageServer: vscodeCallHierarchy(),
      notifier: services.notifier,
      engineVersion: services.engineVersion,
      log,
    });
    this.exports = new ExportFiles(vscodeExportPorts(), log);
  }

  get state(): GraphPanelState {
    return this.recorded;
  }

  /**
   * Opens the panel beside the active editor, or reveals it where it is (beside the active editor
   * when it shares its group), and leaves the keyboard focus where it was (ADR 017): a Show
   * command keeps the user in the code.
   */
  reveal(): void {
    if (this.current) {
      const { panel } = this.current;
      // In the group of the active editor it would hide the code it shows: move it beside.
      const editorColumn = vscode.window.activeTextEditor?.viewColumn;
      panel.reveal(
        editorColumn !== undefined && panel.viewColumn === editorColumn
          ? vscode.ViewColumn.Beside
          : undefined,
        true,
      );
      return;
    }
    const assets = vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview');
    const panel = vscode.window.createWebviewPanel(
      GRAPH_VIEW_TYPE,
      vscode.l10n.t('Hearback'),
      {
        // Beside the code it visualizes; in the active group when no editor is open.
        viewColumn: vscode.window.activeTextEditor
          ? vscode.ViewColumn.Beside
          : vscode.ViewColumn.Active,
        preserveFocus: true,
      },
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

  isVisible(): boolean {
    return this.current?.panel.visible === true;
  }

  /**
   * Posts to a page that is ready; a page that loads later asks with 'ready'. VS Code drops a
   * message (false) only when the page it was posted to is gone: hidden without
   * retainContextWhenHidden, moved to another group, or replaced while it loaded, or when the
   * panel was closed. The page that follows reports 'ready' and gets the panel's state again from
   * the controller (ADR 017), so nothing is resent here. The first message a page loses is a
   * warning, so that a lost page shows in the log; the others it loses, and those of a closed
   * panel, are debug lines.
   */
  post(message: HostToWebviewMessage): void {
    if (!this.current || !this.recorded.ready) {
      return;
    }
    const type = message.type;
    const webview = this.current.panel.webview;
    void webview.postMessage(message).then(
      (delivered) => {
        if (delivered) {
          return;
        }
        if (this.current?.panel.webview !== webview) {
          this.log.debug(`Graph view: '${type}' was not delivered (the panel was closed).`);
        } else if (this.lostPageWarned) {
          this.log.debug(`Graph view: '${type}' was not delivered either (the page is gone).`);
        } else {
          this.lostPageWarned = true;
          this.log.warn(
            `Graph view: '${type}' was not delivered (the page is gone); its next page gets the panel's state when it reports ready.`,
          );
        }
      },
      (error: unknown) => {
        this.log.warn(`Graph view: posting '${type}' failed: ${String(error)}`);
      },
    );
  }

  /**
   * Test hook: shows the given document, opening or revealing the panel as needed. Returns the
   * document's serial, which the page's layoutDone for it repeats (GraphPanelState.shownLayout).
   */
  showDocument(document: unknown): number {
    if (!isGraphDocument(document)) {
      throw new Error('hearback._test.showDocument needs a GraphDocument (schema version 2).');
    }
    return this.controller.showDocument(document);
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
      this.post({ type: 'focusSearch' });
    } else {
      this.focusSearchWhenReady = true;
    }
  }

  testAction(action: unknown): boolean {
    const message: unknown = { type: 'test', action };
    if (!isHostToWebviewMessage(message)) {
      throw new Error('hearback._test.webviewAction needs a test action of the webview protocol.');
    }
    if (!this.current || !this.recorded.ready) {
      return false;
    }
    this.post(message);
    return true;
  }

  /**
   * Test hook (hearback._test.exportTo): sends the page the test action that exports the shown
   * graph as the export menu does, and has the export written to `file` without a save dialog.
   * Resolves with the outcome and the bytes written; failed when no page is ready or no export
   * arrives within `timeoutMs`.
   */
  exportTo(
    format: unknown,
    file: unknown,
    timeoutMs: unknown = EXPORT_TEST_TIMEOUT_MS,
  ): Promise<ExportResult> {
    if (!isExportFormat(format)) {
      throw new Error('hearback._test.exportTo needs a format: svg, png, mermaid or json.');
    }
    if (typeof file !== 'string' || !path.isAbsolute(file)) {
      throw new Error('hearback._test.exportTo needs an absolute file path.');
    }
    if (
      typeof timeoutMs !== 'number' ||
      !Number.isFinite(timeoutMs) ||
      timeoutMs <= 0 ||
      timeoutMs > MAX_EXPORT_TEST_TIMEOUT_MS
    ) {
      throw new Error('hearback._test.exportTo needs a timeout above 0 and at most 300,000 ms.');
    }
    if (!this.current || !this.recorded.ready) {
      return Promise.resolve({ outcome: 'failed', reason: 'no page is ready to export' });
    }
    const result = this.exports.expect(format, vscode.Uri.file(file), timeoutMs);
    this.post({ type: 'test', action: { kind: 'export', format } });
    return result;
  }

  dispose(): void {
    const current = this.current;
    this.closed();
    current?.panel.dispose();
    this.explanation?.dispose();
    this.exports.dispose();
  }

  private receive(webview: vscode.Webview, message: unknown): void {
    if (this.current?.panel.webview !== webview) {
      return;
    }
    const outcome = handleWebviewMessage(this.recorded, message, this.controller.lastGraph());
    this.recorded = outcome.state;
    write(this.log, outcome.log);
    if (outcome.loaded === true) {
      this.lostPageWarned = false;
      this.controller.pageReady();
      if (this.focusSearchWhenReady) {
        this.focusSearchWhenReady = false;
        this.post({ type: 'focusSearch' });
      }
    }
    if (outcome.refusedExport !== undefined) {
      const { type, format } = outcome.refusedExport;
      this.post(this.exports.refused(type, format));
    }
    const { request } = outcome;
    if (request?.type === 'exportFile' || request?.type === 'copyText') {
      this.export(webview, request);
    } else if (request !== undefined) {
      this.controller.pageRequest(request);
    }
  }

  /**
   * Saves an export of the page through the save dialog, which starts in the shown graph's
   * folder, or copies its Mermaid text ("Copy as Mermaid", D14), and answers the page that asked
   * with exportDone (WP25, ADR 019).
   */
  private export(
    webview: vscode.Webview,
    request: Extract<PageRequest, { readonly type: 'exportFile' | 'copyText' }>,
  ): void {
    const done =
      request.type === 'copyText'
        ? this.exports.copy(request.text)
        : this.exports.save(
            request.format,
            request.suggestedName,
            request.data,
            this.exportFolder(),
          );
    void done.then(
      (reply) => {
        // Not to a page of another panel: the user may have closed this one meanwhile.
        if (this.current?.panel.webview === webview) {
          this.post(reply);
        }
      },
      (error: unknown) => {
        this.log.warn(`Graph view: the export failed: ${String(error)}`);
      },
    );
  }

  /**
   * Where the save dialog starts: the workspace folder of the shown graph; for a file outside
   * every folder, the file's own folder; else where VS Code starts it (a document of
   * hearback._test.showDocument).
   */
  private exportFolder(): vscode.Uri | undefined {
    const root = this.controller.lastGraph().target?.root;
    if (root !== undefined && root !== '') {
      return vscode.Uri.file(root);
    }
    const file = this.controller.target?.file;
    return file === undefined ? undefined : vscode.Uri.file(path.dirname(file));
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
    this.focusSearchWhenReady = false;
    this.lostPageWarned = false;
    this.exports.abandon('the panel was closed');
    this.controller.closed();
    this.log.info('Graph view closed.');
  }

  private userPort(): UserPort {
    return {
      restartEngine: async () => {
        await vscode.commands.executeCommand('hearback.restartEngine');
      },
      selectInterpreter: async () => {
        await vscode.commands.executeCommand('hearback.selectInterpreter');
      },
      moduleGraphUnavailable: (file) => {
        // The file's name is the workspace's: never a link in the notification.
        void vscode.window.showInformationMessage(
          file === undefined
            ? vscode.l10n.t('The module graph needs a workspace folder. Open a folder first.')
            : notificationText(
                vscode.l10n.t(
                  '{0} is not inside a workspace folder, and the module graph needs one.',
                  path.basename(file),
                ),
              ),
        );
      },
      reveal: (location, focusEditor) => {
        void this.revealLocation(location, focusEditor).catch((error: unknown) => {
          this.log.warn(`Graph view: the location could not be shown: ${String(error)}`);
        });
      },
      explainExternal: (name) => {
        // The user clicked it: a status bar message says why nothing opens, never a notification.
        this.explanation?.dispose();
        this.explanation = vscode.window.setStatusBarMessage(
          vscode.l10n.t(
            '{0} is outside the workspace (the standard library or an installed package), so Hearback has no location to show for it.',
            name,
          ),
          EXPLANATION_MS,
        );
      },
      diff: (base, working) => {
        void this.openDiff(base, working).catch((error: unknown) => {
          this.log.warn(`Graph view: the comparison could not be opened: ${String(error)}`);
        });
      },
    };
  }

  /**
   * Opens VS Code's diff editor: the base version (read-only, through the Git extension's git:
   * URI) on the left, the working file on the right, in the column chooseColumn() picks for the
   * working file, without taking the focus.
   */
  private async openDiff(base: GhostDiff['base'], working: string): Promise<void> {
    const left = this.services.changes.toGitUri(vscode.Uri.file(base.file), base.revision);
    if (left === undefined) {
      this.log.debug('Graph view: the base version cannot be opened while Git is unavailable.');
      return;
    }
    const right = vscode.Uri.file(working);
    const column = this.columnFor({ uri: right.toString(), file: working });
    const title = vscode.l10n.t(
      '{0} ({1}) ↔ {2} (Working Tree)',
      path.basename(base.file),
      base.revision.slice(0, SHORT_REVISION),
      path.basename(working),
    );
    await vscode.commands.executeCommand('vscode.diff', left, right, title, {
      viewColumn: column,
      preserveFocus: true,
    } satisfies vscode.TextDocumentShowOptions);
  }

  /** The column to open a document in (chooseColumn), as a ViewColumn. */
  private columnFor(target: OpenTarget): vscode.ViewColumn {
    const column = chooseColumn({
      editors: vscode.window.visibleTextEditors.map((editor) => ({
        column: editor.viewColumn,
        uri: editor.document.uri.toString(),
        file: editor.document.uri.fsPath,
      })),
      groups: vscode.window.tabGroups.all.map((group) => group.viewColumn),
      panelColumn: this.current?.panel.viewColumn,
      target,
      platform: process.platform,
    });
    return column === 'beside' ? vscode.ViewColumn.Beside : column;
  }

  /**
   * Shows a location in an editor and selects it (openNode, openDiagnostic): in the column
   * chooseColumn() picks (the editor that shows the file, else the first group without the panel,
   * else beside), centred if it is outside the viewport. A base revision opens read-only through
   * the Git extension's git: URI.
   */
  private async revealLocation(location: SourceLocation, focusEditor: boolean): Promise<void> {
    const file = vscode.Uri.file(location.file);
    const uri =
      location.revision === undefined
        ? file
        : this.services.changes.toGitUri(file, location.revision);
    if (uri === undefined) {
      this.log.debug('Graph view: the base version cannot be opened while Git is unavailable.');
      return;
    }
    const { start, end } = location.range;
    const range = new vscode.Range(start.line, start.character, end.line, end.character);
    const editor = await vscode.window.showTextDocument(uri, {
      viewColumn: this.columnFor({ uri: uri.toString(), file: location.file }),
      preserveFocus: !focusEditor,
      selection: range,
    });
    // showTextDocument has no reveal type: center the selection only when it is out of view.
    editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }
}

/**
 * The file editor the user works in, for cursor sync: the active text editor, or while the panel
 * (or another non-editor) has the focus, the last file editor that was active and is still
 * visible. Only editors of files on disk count: the output, a git: base version and untitled
 * documents never sync.
 */
class FileEditors implements EditorPort {
  private last: vscode.TextEditor | undefined;

  /** The cursor of an editor whose selection changed, if it shows a file; remembers the editor. */
  moved(
    editor: vscode.TextEditor,
    selection: vscode.Selection | undefined,
  ): EditorCursor | undefined {
    const cursor = cursorOf(editor, selection);
    if (cursor !== undefined) {
      this.last = editor;
    }
    return cursor;
  }

  cursor(): EditorCursor | undefined {
    const active = vscode.window.activeTextEditor;
    const editor =
      active?.document.uri.scheme === 'file'
        ? active
        : this.last !== undefined && vscode.window.visibleTextEditors.includes(this.last)
          ? this.last
          : undefined;
    return editor === undefined ? undefined : cursorOf(editor, editor.selection);
  }
}

function cursorOf(
  editor: vscode.TextEditor,
  selection: vscode.Selection | undefined,
): EditorCursor | undefined {
  if (editor.document.uri.scheme !== 'file' || selection === undefined) {
    return undefined;
  }
  const position = (at: vscode.Position) => ({ line: at.line, character: at.character });
  return {
    file: editor.document.uri.fsPath,
    selection: { start: position(selection.start), end: position(selection.end) },
    active: position(selection.active),
  };
}

/** The workspace as the controller reads it. */
function workspacePort(log: vscode.LogOutputChannel): WorkspacePort {
  return {
    fileSet: (root, token) => {
      const uri = vscode.Uri.file(root);
      const folder = vscode.workspace.getWorkspaceFolder(uri) ?? {
        uri,
        name: path.basename(root),
        index: 0,
      };
      return findPythonFiles(folder, { token, log });
    },
    dirtyDocuments,
    savedText: async (file) => {
      // The bounded regular-file reader of the rules file: at most 1 MiB, the engine's limit.
      const read = await readRulesFile(file);
      return 'text' in read ? read.text : undefined;
    },
    exists: async (file) => {
      try {
        await fsPromises.stat(file);
        return true;
      } catch {
        return false;
      }
    },
    diffBase: (resource) => readChangeSettings((key) => vscodeSettings.get(key, resource)).base,
  };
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
