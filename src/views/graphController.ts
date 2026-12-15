// The graph panel's controller (WP16, ADR 017): turns a target into analysis requests, sends the
// results, the busy state and the failure banner to the page, keeps the back and forward history,
// re-analyzes after edits, saves, Git changes and setting changes, and carries out what the page
// asks for (another view, back and forward, retry, a node or diagnostic to reveal). vscode-free:
// the analysis client, the indexer, the change tracker, the workspace and the page come in through
// small ports that src/views/graphPanel.ts and src/extension.ts fill.
//
// One run at a time: a newer target or re-analysis cancels the run before it (its index batches,
// its request), and only the current run posts. Every request of the panel has the same key, so
// the analysis client drops a superseded one before it is sent. Requests are foreground work: the
// panel is visible whenever it asks. A hidden panel only remembers that it is stale and analyzes
// again once its page is back (no engine work for a panel nobody sees). Only commands, the page's
// requests and Retry are user actions (D10): re-analysis never starts the engine interactively and
// never shows a notification, except where it replaces a user action's run that has not answered
// yet, which it then answers. The page's "Compare with language server" merges what the language
// server reports into the shown call graph (WP24, callHierarchyCompare.ts).
import path from 'node:path';
import { CancellationTokenSource, type CancellationToken } from 'vscode-jsonrpc/node';
import type { BaseLookup, ComparisonLookup } from '../changes/changeTracker';
import type {
  AnalysisClient,
  AnalysisHandle,
  AnalysisOutcome,
  FailureNotifier,
  RequestKey,
  SettingsChange,
} from '../engine/analysis/analysisClient';
import {
  classifyFailure,
  failureBanner,
  type AnalysisFailure,
} from '../engine/analysis/failureState';
import {
  ENGINE_FILE_LIMIT,
  MAX_FILES_PER_ROOT,
  fileTooLargeDiagnostic,
  utf8Length,
  workspaceFiles,
  type DirtyDocument,
  type FileSet,
} from '../engine/analysis/fileSet';
import {
  CallGraphRequest,
  ClassAnatomyRequest,
  ControlFlowRequest,
  ModuleGraphRequest,
} from '../engine/analysis/requests';
import type { WorkspaceIndexer } from '../engine/analysis/workspaceIndexer';
import type { AnalysisSettings, DiffBase } from '../engine/settings';
import type {
  BaseVersion,
  CallGraphParams,
  ClassAnatomyParams,
  ControlFlowParams,
  ModuleGraphParams,
  SourceFile,
  TextPosition,
  WorkspaceFiles,
} from '../shared/generated/engineProtocol';
import type { Diagnostic, GraphDocument, Node, ViewKind } from '../shared/generated/graph';
import { pathKey } from '../shared/pathKey';
import {
  EMPTY_GRAPH_MESSAGE,
  type FailureBanner,
  type HostToWebviewMessage,
  type LanguageServerComparison,
  type PanelView,
  type SetBusyMessage,
  type SetGraphMessage,
  type ViewTarget,
  type WebviewSettings,
  type WebviewToHostMessage,
} from '../shared/webviewProtocol';
import { errorMessage, safeLogger, type Logger } from '../util/log';
import { compareCallGraph, type CallHierarchyPort } from './callHierarchyCompare';
import { GraphSession, type HistoryState } from './graphSession';
import {
  baseUnavailableDiagnostic,
  filesCappedDiagnostic,
  gitUnavailableDiagnostic,
  hostDocument,
  isUnparsed,
  sourceChangesPartialDiagnostic,
  symbolReplacedDiagnostic,
  withDiagnostics,
} from './hostDiagnostics';
import { EditorSync, type EditorCursor } from './editorSync';
import {
  diagnosticLocation,
  ghostDiff,
  nodeNavigation,
  type GhostDiff,
  type SourceLocation,
} from './navigation';
import { isInside, retarget, sameTarget, workingPosition, type GraphTarget } from './targets';

export type { SourceLocation } from './navigation';

/** The owner of the panel's requests (AnalysisClient.cancelOwner). */
export const PANEL_OWNER = 'panel';
/** One key for every request of the panel: a newer one supersedes any earlier one. */
export const PANEL_REQUEST_KEY: RequestKey = { owner: PANEL_OWNER, view: 'graph' };
/** Unsaved edits are analyzed this long after the last one (spec 5.4). */
export const EDIT_DELAY_MS = 500;
/** The suffix of a control flow's entry node, whose id is its function's id plus it (ADR 013). */
const ENTRY_SUFFIX = '@entry';

/** The page as the controller uses it; src/views/graphPanel.ts implements it. */
export interface PagePort {
  /** Opens the panel beside the editor, or reveals it, without taking the focus. */
  reveal(): void;
  /** Whether the panel is open and visible, so that its page exists or is loading. */
  isVisible(): boolean;
  /** Posts to a loaded page; a page that loads later gets the state from pageReady(). */
  post(message: HostToWebviewMessage): void;
}

/** The workspace as the controller reads it; src/views/graphPanel.ts implements it. */
export interface WorkspacePort {
  /** The Python files of a workspace folder (findPythonFiles). */
  fileSet(root: string, token: CancellationToken): Promise<FileSet>;
  /** The open Python documents with unsaved changes. */
  dirtyDocuments(): readonly DirtyDocument[];
  /** A file's saved text, read with the bounded reader; undefined when it cannot be read. */
  savedText(file: string): Promise<string | undefined>;
  /** Whether a file exists in the working tree. */
  exists(file: string): Promise<boolean>;
  /** hearback.diff.base for a folder, or for a file outside every folder. */
  diffBase(resource: string): DiffBase;
}

/** What only the user's own action does; src/views/graphPanel.ts implements it. */
export interface UserPort {
  /** Hearback: Restart Engine. */
  restartEngine(): Promise<void>;
  /** Hearback: Select Python Interpreter. */
  selectInterpreter(): Promise<void>;
  /** Says that the module graph needs a workspace folder (file: the file outside every folder). */
  moduleGraphUnavailable(file: string | undefined): void;
  /**
   * Shows a location in an editor and selects it (openNode, openDiagnostic): a base revision
   * read-only, in the column columnChoice.ts picks, without taking the focus unless focusEditor.
   */
  reveal(location: SourceLocation, focusEditor: boolean): void;
  /** Says why an external node has no location (a status bar message, never a notification). */
  explainExternal(name: string): void;
  /**
   * Opens VS Code's diff of a ghost's base version with the working file (vscode.diff), without
   * taking the focus.
   */
  diff(base: GhostDiff['base'], working: string): void;
}

/** The editors as cursor sync reads them; src/views/graphPanel.ts implements it. */
export interface EditorPort {
  /** The cursor of the file editor the user works in (the active one, else the last one). */
  cursor(): EditorCursor | undefined;
}

export interface GraphControllerPorts {
  readonly analysis: Pick<AnalysisClient, 'request' | 'cancelOwner' | 'settings'>;
  readonly indexer: Pick<WorkspaceIndexer, 'index'>;
  readonly changes: {
    /** Acquires Git once (D10: on the first view request). */
    start(): void;
    baseFor(
      file: string,
      options: { readonly dirty: boolean; readonly token?: CancellationToken },
    ): Promise<BaseLookup>;
    comparison(
      folder: string,
      files: readonly string[],
      dirty: readonly string[],
      options?: { readonly token?: CancellationToken },
    ): Promise<ComparisonLookup>;
  };
  readonly workspace: WorkspacePort;
  readonly page: PagePort;
  readonly user: UserPort;
  /** Cursor sync; without it, only cursor moves the adapter reports count. */
  readonly editor?: EditorPort;
  /**
   * VS Code's call hierarchy for the language-server comparison (WP24); without it the page's
   * compareWithLanguageServer is ignored.
   */
  readonly languageServer?: CallHierarchyPort;
  /** The one notification of a failed user action the client did not show itself. */
  readonly notifier: FailureNotifier;
  /** The extension's version, which is the engine's, for the documents the host makes itself. */
  readonly engineVersion: string;
  readonly log: Logger;
  readonly platform?: NodeJS.Platform;
  readonly setTimeout?: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
  readonly now?: () => number;
}

/** What the controller shows, for hearback._test.graphPanelState and lastGraph. */
export interface GraphControllerState {
  /** The view of the last document sent to the page (P1-090). */
  readonly view: ViewKind | undefined;
  /** Its target: the folder and the focused node id (P1-090). */
  readonly target: ViewTarget | undefined;
  readonly busy: boolean;
  readonly banner: FailureBanner | null;
  readonly history: HistoryState;
  /** Whether a hidden panel waits to be analyzed again when it is shown. */
  readonly stale: boolean;
  /** The node cursor sync highlights (P1-103), or null. */
  readonly highlight: string | null;
  /** The language-server comparison of the shown call graph (WP24), or null. */
  readonly languageServer: LanguageServerComparison | null;
}

interface Run {
  readonly id: number;
  readonly target: GraphTarget;
  readonly tokens: CancellationTokenSource;
  readonly userAction: boolean;
  /** 2 for the module graph's one repetition after a timeout. */
  readonly attempt: number;
  cancel?: () => void;
}

/** What a request sends besides its view's own params, gathered before it is queued. */
interface Gathered {
  readonly source?: SourceFile;
  readonly base?: BaseVersion;
  readonly workspace?: WorkspaceFiles;
  readonly diagnostics: readonly Diagnostic[];
}

function webviewSettings(settings: AnalysisSettings): WebviewSettings {
  return { maxNodes: settings.maxNodes, defaultHops: settings.defaultHops };
}

export class GraphController {
  private readonly session: GraphSession;
  private readonly log: Logger;
  private readonly platform: NodeJS.Platform;
  /** The last document the page lays out. */
  private shown: SetGraphMessage = EMPTY_GRAPH_MESSAGE;
  /** The history entry the shown document is for. */
  private shownFor: GraphTarget | undefined;
  /** A newer document of the shown view and target without a syntax tree (P1-025). */
  private broken: SetGraphMessage | undefined;
  private banner: FailureBanner | null = null;
  private busy: SetBusyMessage = { type: 'setBusy', busy: false };
  private running: Run | undefined;
  private runs = 0;
  private serials = 0;
  private stale = false;
  /** A Git change arrived during a run: analyze again once it ends. */
  private again = false;
  private timer: unknown;
  /** A test document is shown (hearback._test.showDocument): nothing to analyze again. */
  private testDocument = false;
  /** The node cursor sync highlights; a reloaded page gets it again. */
  private highlighted: string | null = null;
  /** The language-server comparison of the shown document; a reloaded page gets it again. */
  private comparison: LanguageServerComparison | null = null;
  /** Counts the comparisons, so that only the last one shows its result. */
  private comparisons = 0;
  /**
   * The history entry whose shown function the panel took by position alone (inPlaceOf()), and
   * the entry as it would be with that function adopted, which an explicit choice makes it.
   */
  private following: { readonly entry: GraphTarget; readonly adopted: GraphTarget } | undefined;
  private readonly sync: EditorSync;

  constructor(private readonly ports: GraphControllerPorts) {
    this.platform = ports.platform ?? process.platform;
    this.session = new GraphSession(this.platform);
    this.log = safeLogger(ports.log);
    this.sync = new EditorSync({
      document: () => this.shown.document,
      highlight: (nodeId) => {
        this.highlight(nodeId);
      },
      cursor: () => ports.editor?.cursor(),
      platform: this.platform,
      ...(ports.now === undefined ? {} : { now: ports.now }),
      ...(ports.setTimeout === undefined ? {} : { setTimeout: ports.setTimeout }),
      ...(ports.clearTimeout === undefined ? {} : { clearTimeout: ports.clearTimeout }),
    });
  }

  /** The current target, if the panel shows one. */
  get target(): GraphTarget | undefined {
    return this.session.current;
  }

  state(): GraphControllerState {
    const shown = this.broken ?? this.shown;
    return {
      view: shown.document?.view,
      target: shown.target ?? undefined,
      busy: this.busy.busy,
      banner: this.banner,
      history: this.session.state,
      stale: this.stale,
      highlight: this.highlighted,
      languageServer: this.comparison,
    };
  }

  /** The last document sent to the page, the unparsed one under P1-025 included. */
  lastGraph(): SetGraphMessage {
    return this.broken ?? this.shown;
  }

  /**
   * Shows a target: a Show command, a CodeLens, a Changes tree item (user actions). It opens a
   * history entry after the current one and reveals the panel without taking the focus.
   */
  show(target: GraphTarget): void {
    if (target.view === 'moduleGraph' && target.root === '') {
      this.ports.user.moduleGraphUnavailable(target.file);
      return;
    }
    this.testDocument = false;
    this.adoptFollowed();
    this.session.open(target);
    this.ports.page.reveal();
    this.start(target, true);
  }

  /**
   * An explicit choice (a Show command, a CodeLens, a tree item, the view switcher, Back or
   * Forward) ends following by position (inPlaceOf()): the entry the user leaves adopts the
   * function it showed, so that it shows that function, without the notice, when the user comes
   * back to it.
   */
  private adoptFollowed(): void {
    const following = this.following;
    this.following = undefined;
    if (following !== undefined && this.session.current === following.entry) {
      this.session.update(following.adopted);
    }
  }

  /**
   * Test hook (hearback._test.showDocument): shows a document without the engine and forgets the
   * history, so that nothing analyzes it again. Returns its serial.
   */
  showDocument(document: GraphDocument): number {
    this.cancelRun();
    this.clearTimer();
    this.session.clear();
    this.following = undefined;
    this.testDocument = true;
    this.stale = false;
    const message: SetGraphMessage = {
      type: 'setGraph',
      document,
      target: { root: '', ...(document.focus === undefined ? {} : { nodeId: document.focus }) },
      compare: null,
      settings: webviewSettings(this.ports.analysis.settings(undefined)),
      serial: ++this.serials,
    };
    this.shown = message;
    this.shownFor = undefined;
    this.broken = undefined;
    this.comparison = null;
    this.setBanner(null);
    this.setBusy({ type: 'setBusy', busy: false });
    this.ports.page.reveal();
    this.ports.page.post(message);
    this.sync.documentShown();
    return message.serial ?? 0;
  }

  /** A page loaded (reported 'ready'): it gets what the panel shows, then a stale panel refreshes. */
  pageReady(): void {
    const { page } = this.ports;
    page.post(this.shown);
    if (this.broken !== undefined) {
      page.post(this.broken);
    }
    if (this.banner !== null) {
      page.post({ type: 'setBanner', banner: this.banner });
    }
    if (this.busy.busy) {
      page.post(this.busy);
    }
    if (this.highlighted !== null) {
      page.post({ type: 'highlight', nodeId: this.highlighted });
    }
    if (this.comparison !== null) {
      page.post({ type: 'languageServer', comparison: this.comparison });
    }
    if (this.stale) {
      this.stale = false;
      this.refreshNow();
    }
  }

  /** The user closed the panel: everything it showed and asked for is gone. */
  closed(): void {
    this.cancelRun();
    this.clearTimer();
    this.ports.analysis.cancelOwner(PANEL_OWNER);
    this.session.clear();
    this.following = undefined;
    this.shown = EMPTY_GRAPH_MESSAGE;
    this.shownFor = undefined;
    this.broken = undefined;
    this.banner = null;
    this.busy = { type: 'setBusy', busy: false };
    this.stale = false;
    this.again = false;
    this.testDocument = false;
    this.highlighted = null;
    this.comparison = null;
    this.comparisons += 1;
    this.sync.reset();
  }

  dispose(): void {
    this.closed();
  }

  /** A request of the page (untrusted, already validated): carries it out. */
  pageRequest(message: WebviewToHostMessage): void {
    switch (message.type) {
      case 'requestView':
        this.requestView(message);
        return;
      case 'navigate':
        this.navigate(message.direction);
        return;
      case 'openNode':
        this.openNode(message.nodeId, message.focusEditor);
        return;
      case 'openDiagnostic':
        this.openDiagnostic(message.index);
        return;
      case 'retry':
        void this.retry();
        return;
      case 'selectInterpreter':
        void this.selectInterpreter();
        return;
      case 'openDiff':
        void this.openDiff(message.nodeId);
        return;
      case 'compareWithLanguageServer':
        void this.compareWithLanguageServer();
        return;
      default:
        this.log.debug(`Graph view: '${message.type}' is not handled by the panel controller.`);
    }
  }

  /** Analyzes the current target again, as a user action (the banner's and notification's Retry). */
  async retry(): Promise<void> {
    if (this.banner?.retry === 'restartEngine' && this.session.current !== undefined) {
      // A crash loop paused the automatic restarts: restarting clears the crash history.
      await this.ports.user.restartEngine();
    }
    // What the panel shows once the restart is done: the user may have moved on meanwhile.
    const target = this.session.current;
    if (target !== undefined && !this.testDocument) {
      this.start(target, true);
    }
  }

  /** A Python document changed (unsaved text): analyze again 500 ms after the last edit. */
  documentChanged(file: string): void {
    if (this.concerns(file)) {
      this.schedule(EDIT_DELAY_MS);
    }
  }

  /** A Python document was saved: analyze again at once. */
  documentSaved(file: string): void {
    if (this.concerns(file)) {
      this.schedule(0);
    }
  }

  /**
   * Git reported other changes or a new base (ChangeTracker.onDidChange). A run that is under way
   * finishes first, then the panel analyzes again: its own lookups make Git report while it
   * starts, and cancelling it each time would delay the first result.
   */
  changesChanged(): void {
    if (this.session.current === undefined || this.testDocument) {
      return;
    }
    if (this.running !== undefined) {
      this.again = true;
      return;
    }
    this.schedule(0);
  }

  /** An analysis setting changed: the page applies the graph settings, the panel analyzes again. */
  settingsChanged(change: SettingsChange): void {
    if (
      change.settings.some(
        (name) => name === 'hearback.graph.maxNodes' || name === 'hearback.graph.defaultHops',
      ) &&
      this.shown.document !== null
    ) {
      const root = this.shown.target?.root;
      const settings = webviewSettings(
        this.ports.analysis.settings(root === undefined || root === '' ? undefined : root),
      );
      this.shown = { ...this.shown, settings };
      if (this.broken !== undefined) {
        this.broken = { ...this.broken, settings };
      }
      this.ports.page.post({ type: 'settings', settings });
    }
    this.schedule(0);
  }

  /** The workspace became trusted: the rules file and Git may apply now (ADR 014). */
  trustGranted(): void {
    this.schedule(0);
  }

  /** The cursor moved in an editor of a file: cursor sync highlights the node there (P1-103). */
  cursorMoved(cursor: EditorCursor): void {
    if (this.shown.document !== null) {
      this.sync.cursorMoved(cursor);
    }
  }

  /** Highlights a node of the shown document, or nothing; the page maps it to its box. */
  private highlight(nodeId: string | null): void {
    if (nodeId === this.highlighted) {
      return;
    }
    this.highlighted = nodeId;
    this.ports.page.post({ type: 'highlight', nodeId });
  }

  // --- The page's requests ---------------------------------------------------------------------

  /**
   * The target of another view of what the panel shows, for the node the page anchors it on, as
   * the view switcher asks for it; undefined without a target, or without a file to show.
   */
  switchView(view: PanelView, nodeId?: string, hops?: number): GraphTarget | undefined {
    const current = this.session.current;
    if (current === undefined) {
      return undefined;
    }
    const anchor = nodeId ?? this.shown.target?.nodeId;
    const target = retarget(
      current,
      {
        view,
        ...(anchor === undefined ? {} : { nodeId: anchor }),
        ...(hops === undefined ? {} : { hops }),
      },
      this.shown.document ?? undefined,
      this.platform,
    );
    if (target.view !== 'moduleGraph' && target.file === undefined) {
      this.log.debug(`Graph view: no file to show the ${target.view} of.`);
      return undefined;
    }
    return target;
  }

  private requestView(request: Extract<WebviewToHostMessage, { type: 'requestView' }>): void {
    if (this.session.current === undefined) {
      this.log.debug('Graph view: requestView without a target (a test document) is ignored.');
      return;
    }
    const target = this.switchView(request.view, request.nodeId, request.hops);
    if (target !== undefined) {
      this.show(target);
    }
  }

  private navigate(direction: 'back' | 'forward'): void {
    const { index, length } = this.session.state;
    if (this.testDocument || (direction === 'back' ? index <= 0 : index >= length - 1)) {
      // At the first or last entry: the page's buttons stay enabled, nothing happens.
      return;
    }
    this.adoptFollowed();
    const target = direction === 'back' ? this.session.back() : this.session.forward();
    if (target === undefined) {
      return;
    }
    this.ports.page.reveal();
    this.start(target, true);
  }

  /** A click or Enter (focusEditor false), a double-click or Shift+Enter (true) on a node. */
  private openNode(nodeId: string, focusEditor: boolean): void {
    // The document the page lays out: also under a newer unparsed one (P1-025).
    const navigation = nodeNavigation(this.shown.document, nodeId);
    switch (navigation.kind) {
      case 'location':
        // Selecting it moves the editor's cursor: that echo must not move the highlight.
        this.sync.revealed(navigation.location);
        this.ports.user.reveal(navigation.location, focusEditor);
        return;
      case 'external':
        this.ports.user.explainExternal(navigation.name);
        return;
      case 'none':
        // An unknown id (P1-101): the page cannot have offered it. Otherwise a node without a
        // location, such as a control flow's exit or a package directory.
        this.log.debug(
          navigation.reason === 'unknown'
            ? 'Graph view: openNode for a node the shown document does not have.'
            : 'Graph view: the node has no location to show.',
        );
        return;
    }
  }

  private openDiagnostic(index: number): void {
    const location = diagnosticLocation((this.broken ?? this.shown).document, index);
    if (location === undefined) {
      this.log.debug('Graph view: openDiagnostic for a diagnostic without a location.');
      return;
    }
    this.sync.revealed(location);
    this.ports.user.reveal(location, true);
  }

  /**
   * The details pane's comparison of a ghost: its base version against the file that holds it in
   * the working tree. A ghost of a file the working tree no longer has opens alone, read-only.
   */
  private async openDiff(nodeId: string): Promise<void> {
    const diff = ghostDiff(this.shown.document, nodeId);
    if (diff === undefined) {
      this.log.debug('Graph view: openDiff for a node that is not a ghost of the shown document.');
      return;
    }
    const working =
      diff.working ??
      ((await this.ports.workspace.exists(diff.base.file)) ? diff.base.file : undefined);
    if (working === undefined) {
      this.ports.user.reveal(diff.base, false);
      return;
    }
    this.ports.user.diff(diff.base, working);
  }

  private async selectInterpreter(): Promise<void> {
    await this.ports.user.selectInterpreter();
    const target = this.session.current;
    if (target !== undefined && !this.testDocument) {
      this.start(target, true);
    }
  }

  /**
   * The page's "Compare with language server" (WP24): asks the language server for the calls
   * within the shown call graph's hops, then shows the merged document for the same target and
   * the result, which the page shows as a banner. A user action that starts no engine and shows no
   * notification: a failure is part of the result, and so is a re-analysis that showed a newer
   * call graph of the same entry meanwhile (graphChanged: nothing is merged). Resolves with the
   * result the page shows, or with undefined when the panel shows no call graph, or when a newer
   * comparison or another entry took over meanwhile.
   */
  async compareWithLanguageServer(): Promise<LanguageServerComparison | undefined> {
    const shown = this.shown;
    const { document } = shown;
    const port = this.ports.languageServer;
    if (document?.view !== 'callGraph' || port === undefined) {
      this.log.debug('Graph view: compareWithLanguageServer without a call graph is ignored.');
      return undefined;
    }
    const id = ++this.comparisons;
    const comparedFor = this.shownFor;
    const root = shown.target?.root ?? '';
    const settings = this.ports.analysis.settings(root === '' ? undefined : root);
    const hops =
      (this.shownFor?.view === 'callGraph' ? this.shownFor.hops : undefined) ??
      settings.defaultHops;
    if (this.running === undefined) {
      this.setBusy({ type: 'setBusy', busy: true });
    }
    const result = await compareCallGraph(
      port,
      { document, root, hops, maxNodes: settings.maxNodes, platform: this.platform },
      {
        log: this.log,
        ...(this.ports.now === undefined || this.ports.setTimeout === undefined
          ? {}
          : {
              clock: {
                now: this.ports.now,
                setTimeout: this.ports.setTimeout,
                clearTimeout: this.ports.clearTimeout ?? (() => undefined),
              },
            }),
      },
    );
    if (id !== this.comparisons) {
      // A newer comparison, or the panel closed: that one decides about the busy state.
      return undefined;
    }
    if (this.running === undefined && this.busy.busy) {
      this.setBusy({ type: 'setBusy', busy: false });
    }
    if (this.shown !== shown) {
      this.log.debug('Graph view: a newer document replaced the compared call graph.');
      const now = this.shownFor;
      if (
        this.shown.document?.view !== 'callGraph' ||
        now === undefined ||
        comparedFor === undefined ||
        !sameTarget(now, comparedFor, this.platform)
      ) {
        // The user moved on to another view or entry: the click has nothing to answer there.
        return undefined;
      }
      // The same call graph again, newer: the user clicked, so say why nothing was merged.
      const dropped: LanguageServerComparison = {
        outcome: 'graphChanged',
        complete: false,
        confirmed: 0,
        notReported: 0,
        resolved: 0,
        added: 0,
      };
      this.comparison = dropped;
      this.ports.page.post({ type: 'languageServer', comparison: dropped });
      return dropped;
    }
    if (result.document !== undefined) {
      const message: SetGraphMessage = {
        ...shown,
        document: result.document,
        serial: ++this.serials,
      };
      this.shown = message;
      this.ports.page.post(message);
      if (this.broken !== undefined) {
        // A newer unparsed document stays over the merged graph (P1-025).
        this.ports.page.post(this.broken);
      }
      this.sync.documentShown();
    }
    this.comparison = result.comparison;
    this.ports.page.post({ type: 'languageServer', comparison: result.comparison });
    return result.comparison;
  }

  // --- Re-analysis ------------------------------------------------------------------------------

  /** Whether an edit of file can change what the panel shows. */
  private concerns(file: string): boolean {
    const target = this.session.current;
    if (target === undefined || this.testDocument) {
      return false;
    }
    const sameFile =
      target.file !== undefined &&
      pathKey(target.file, this.platform) === pathKey(file, this.platform);
    // A control flow draws one function; the other views read the folder's files.
    if (target.view === 'controlFlow' || target.root === '') {
      return sameFile;
    }
    return sameFile || isInside(target.root, file, this.platform);
  }

  private schedule(delayMs: number): void {
    if (this.session.current === undefined || this.testDocument) {
      return;
    }
    this.clearTimer();
    const set = this.ports.setTimeout ?? ((callback, ms) => setTimeout(callback, ms));
    this.timer = set(() => {
      this.timer = undefined;
      this.refreshNow();
    }, delayMs);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) {
      const clear =
        this.ports.clearTimeout ??
        ((handle: unknown) => {
          clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
        });
      clear(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * Analyzes the current target again, or marks a hidden panel stale. A user action whose run has
   * not answered yet stays one: the run that replaces it answers it, with its interactive engine
   * start and its one notification (D10, P1-018).
   */
  private refreshNow(): void {
    const target = this.session.current;
    if (target === undefined || this.testDocument) {
      return;
    }
    if (!this.ports.page.isVisible()) {
      this.stale = true;
      return;
    }
    this.start(target, this.running?.userAction === true);
  }

  // --- Runs -------------------------------------------------------------------------------------

  private start(target: GraphTarget, userAction: boolean, attempt = 1): void {
    this.cancelRun();
    this.clearTimer();
    this.again = false;
    // Every run reads the current state: a page that loads meanwhile has nothing to refresh.
    this.stale = false;
    const run: Run = {
      id: ++this.runs,
      target,
      tokens: new CancellationTokenSource(),
      userAction,
      attempt,
    };
    this.running = run;
    if (!this.busy.busy || this.busy.progress !== undefined) {
      this.setBusy({ type: 'setBusy', busy: true });
    }
    void this.execute(run).catch((error: unknown) => {
      if (this.running !== run) {
        return;
      }
      this.log.error(`Graph view: the analysis failed: ${errorMessage(error)}`);
      this.finish(run, failureBanner(classifyFailure(error)));
    });
  }

  private cancelRun(): void {
    const run = this.running;
    this.running = undefined;
    if (run !== undefined) {
      run.tokens.cancel();
      run.cancel?.();
      run.tokens.dispose();
    }
  }

  private live(run: Run): boolean {
    return this.running === run && !run.tokens.token.isCancellationRequested;
  }

  private async execute(run: Run): Promise<void> {
    const { target } = run;
    const token = run.tokens.token;
    const folder = target.root === '' ? undefined : target.root;
    const dirty = this.ports.workspace.dirtyDocuments();
    const needsFolder = target.view !== 'controlFlow' && folder !== undefined;
    let fileSet: FileSet | undefined;
    if (needsFolder) {
      fileSet = await this.ports.workspace.fileSet(folder, token);
      if (!this.live(run)) {
        return;
      }
    }
    // The workspace index first: the call graph and the module graph read its summaries, and its
    // batches keep every request within hearback.engine.timeoutMs (D21).
    if (
      fileSet !== undefined &&
      (target.view === 'callGraph' || target.view === 'moduleGraph') &&
      !(await this.index(run, fileSet, dirty))
    ) {
      return;
    }
    const gathered = await this.gather(run, fileSet, dirty);
    if (gathered === undefined || !this.live(run)) {
      return;
    }
    if (gathered.source === undefined && target.view !== 'moduleGraph') {
      // A dirty source above the engine's limit that the request cannot withhold (ADR 012).
      this.showResult(
        run,
        hostDocument(target.view, gathered.diagnostics, this.ports.engineVersion),
      );
      return;
    }
    const lookup = lookupOf(target);
    let outcome = await this.request(run, gathered, lookup);
    if (outcome === undefined || this.running !== run) {
      return;
    }
    const lost = outcome.status === 'ok' ? lostSymbol(target, lookup, outcome.result) : undefined;
    if (lost !== undefined && target.view === 'controlFlow' && target.focusAt !== undefined) {
      // Unlike the other views, the control flow does not fall back to the position by itself
      // (control_flow.py find_function), and a base that still has the lost function answers with
      // its ghost: ask once more where its name was (inPlaceOf() decides what the answer is worth).
      // The question is quiet: the first answer stands if it fails, so the user action did not.
      this.log.debug('Graph view: the shown function is gone; asking at its last position.');
      const again = await this.request(run, gathered, { position: target.focusAt }, true);
      if (again === undefined || this.running !== run) {
        return;
      }
      if (again.status === 'ok' && again.result.focus !== undefined) {
        outcome = again;
      } else {
        this.log.debug('Graph view: no function is at the position of the shown one.');
      }
    }
    const followed = this.following?.entry === target ? this.following.adopted.focus : undefined;
    if (
      lost !== undefined &&
      followed !== undefined &&
      outcome.status === 'ok' &&
      !answersFollowing(target, lost, outcome.result, followed)
    ) {
      // The view follows a function by position (inPlaceOf()), and an edit above it moved it away
      // from the position the entry asks at: ask once more for that function by its id, quietly.
      // Found, it stays in view with the notice; else the first answer stands.
      this.log.debug('Graph view: the followed function moved; asking for it by its id.');
      const again = await this.request(run, gathered, { symbol: followed }, true);
      if (again === undefined || this.running !== run) {
        return;
      }
      if (
        again.status === 'ok' &&
        focusSymbol(again.result) === followed &&
        focusNode(again.result)?.change !== 'deleted'
      ) {
        outcome = again;
      }
    }
    switch (outcome.status) {
      case 'ok': {
        const shown =
          lost === undefined
            ? { document: outcome.result, byPosition: false }
            : inPlaceOf(target, lost, outcome.result);
        this.showResult(
          run,
          withDiagnostics(shown.document, [...outcome.hostDiagnostics, ...gathered.diagnostics]),
          shown.byPosition,
        );
        return;
      }
      case 'dropped':
        // Not by this controller, which forgets a run before it cancels it: the client closed.
        this.finish(run, this.banner);
        return;
      case 'failed':
        this.failed(run, outcome.failure);
        return;
    }
  }

  /** Runs the folder's index batches; false when the run ended (failed, cancelled). */
  private async index(
    run: Run,
    fileSet: FileSet,
    dirty: readonly DirtyDocument[],
  ): Promise<boolean> {
    const files = new Set(fileSet.files.map((file) => pathKey(file, this.platform)));
    const indexing = this.ports.indexer.index(
      {
        root: fileSet.root,
        files: fileSet.files,
        overlays: dirty
          .filter((document) => files.has(pathKey(document.file, this.platform)))
          .map(({ file, text }) => ({ file, text })),
      },
      {
        userAction: run.userAction,
        onProgress: ({ done, total }) => {
          if (this.running === run && total > 0) {
            this.setBusy({ type: 'setBusy', busy: true, progress: { done, total } });
          }
        },
      },
    );
    run.cancel = () => {
      indexing.cancel();
    };
    const outcome = await indexing.outcome;
    run.cancel = undefined;
    if (this.running !== run) {
      return false;
    }
    this.setBusy({ type: 'setBusy', busy: true });
    switch (outcome.status) {
      case 'ok':
        // The view request reports the files it could not read or parse itself.
        return true;
      case 'dropped':
        this.finish(run, this.banner);
        return false;
      case 'failed':
        this.finish(run, failureBanner(outcome.failure));
        return false;
    }
  }

  /** The source, its base and the folder's files and bases, with the host's own diagnostics. */
  private async gather(
    run: Run,
    fileSet: FileSet | undefined,
    dirty: readonly DirtyDocument[],
  ): Promise<Gathered | undefined> {
    const { target } = run;
    const token = run.tokens.token;
    const { changes, workspace } = this.ports;
    const diagnostics: Diagnostic[] = [];
    if (fileSet?.capped === true) {
      diagnostics.push(filesCappedDiagnostic(fileSet, MAX_FILES_PER_ROOT));
    }
    // D10: Git is acquired on the first view request.
    changes.start();
    const file = target.view === 'moduleGraph' ? undefined : target.file;
    const dirtyText =
      file === undefined
        ? undefined
        : dirty.find(
            (document) => pathKey(document.file, this.platform) === pathKey(file, this.platform),
          )?.text;
    const [baseLookup, comparison] = await Promise.all([
      file === undefined
        ? Promise.resolve(undefined)
        : changes.baseFor(file, { dirty: dirtyText !== undefined, token }),
      fileSet === undefined
        ? Promise.resolve(undefined)
        : changes.comparison(
            fileSet.root,
            fileSet.files,
            dirty.map((document) => document.file),
            { token },
          ),
    ]);
    if (!this.live(run) || baseLookup?.kind === 'cancelled' || comparison?.kind === 'cancelled') {
      return undefined;
    }
    for (const lookup of [comparison, baseLookup]) {
      if (lookup?.kind === 'problem') {
        diagnostics.push(baseUnavailableDiagnostic(lookup.problem));
        break;
      }
      if (lookup?.kind === 'unavailable') {
        diagnostics.push(gitUnavailableDiagnostic(lookup.reason));
        break;
      }
    }
    // The folder's files, overlays and bases (classAnatomy, callGraph, moduleGraph).
    let workspaceParam: WorkspaceFiles | undefined =
      fileSet === undefined
        ? undefined
        : workspaceFiles(
            fileSet,
            dirty,
            comparison?.kind === 'compared' ? comparison.comparison : undefined,
            this.platform,
          ).workspace;
    if (file === undefined) {
      return { ...(workspaceParam ? { workspace: workspaceParam } : {}), diagnostics };
    }
    const size = dirtyText === undefined ? 0 : utf8Length(dirtyText);
    const oversized = size > ENGINE_FILE_LIMIT;
    if (target.view === 'callGraph' && workspaceParam === undefined) {
      // A file outside every folder: its folder with only the file in it, so that its module is
      // named by its stem (ADR 013) and the call graph stays within the file.
      workspaceParam = {
        root: parentOf(file, this.platform),
        files: [file],
        ...(oversized
          ? { withheld: [{ file, size }] }
          : dirtyText === undefined
            ? {}
            : { overlays: [{ file, text: dirtyText }] }),
      };
    }
    if (oversized && workspaceParam === undefined) {
      // python/controlFlow and a class anatomy without a folder cannot withhold the source.
      diagnostics.push(fileTooLargeDiagnostic(file, size));
      return { diagnostics };
    }
    let source: SourceFile;
    if (oversized) {
      // Withheld through workspace.withheld: the engine reports file-too-large itself.
      source = { file };
    } else if (dirtyText !== undefined) {
      source = { file, text: dirtyText };
    } else if (await workspace.exists(file)) {
      source = { file };
    } else {
      // Deleted in the working tree: its nodes come from the base as ghosts (a ghost's view).
      source = { file, text: null };
    }
    if (!this.live(run)) {
      return undefined;
    }
    // Only the source is compared through params.base where the workspace cannot compare it.
    const alone = workspaceParam === undefined || fileSet === undefined;
    let base: BaseVersion | undefined;
    switch (baseLookup?.kind) {
      case 'base':
        base = oversized ? undefined : baseLookup.base;
        break;
      case 'unchanged':
        if (alone && !oversized && source.text !== null) {
          // Two equal texts are unchanged without a second parse (ADR 016), and the document
          // carries meta.baseRevision like the other views of the file.
          const text = dirtyText ?? (await workspace.savedText(file));
          if (!this.live(run)) {
            return undefined;
          }
          if (text !== undefined) {
            base = { revision: baseLookup.revision, text };
          }
        }
        break;
      case 'omitted':
        if (alone) {
          diagnostics.push(sourceChangesPartialDiagnostic());
        }
        break;
      default:
        break;
    }
    if (base !== undefined && workspaceParam !== undefined) {
      workspaceParam = withoutBaseOf(workspaceParam, file, this.platform);
    }
    return {
      source,
      ...(base === undefined ? {} : { base }),
      ...(workspaceParam === undefined ? {} : { workspace: workspaceParam }),
      diagnostics,
    };
  }

  /**
   * Sends the view's request for what lookup names; undefined when the run ended before. A quiet
   * request is never a user action, whatever the run is.
   */
  private async request(
    run: Run,
    gathered: Gathered,
    lookup: Lookup,
    quiet = false,
  ): Promise<AnalysisOutcome<GraphDocument> | undefined> {
    const { target } = run;
    const folder = target.root === '' ? undefined : target.root;
    // The module graph's first attempt stays quiet: after a timeout it asks once more, and only
    // the outcome of the attempt that counts may notify (P1-018).
    const repeats = target.view === 'moduleGraph' && run.attempt === 1;
    const userAction = run.userAction && !repeats && !quiet;
    const common = {
      key: PANEL_REQUEST_KEY,
      priority: 'foreground' as const,
      userAction,
      ...(folder === undefined ? {} : { folder }),
      retry: () => {
        void this.retry();
      },
    };
    const { symbol, position } = lookup;
    const at = {
      ...(symbol === undefined ? {} : { symbol }),
      ...(position === undefined ? {} : { position }),
    };
    const base = gathered.base === undefined ? {} : { base: gathered.base };
    let handle: AnalysisHandle<GraphDocument>;
    switch (target.view) {
      case 'classAnatomy':
      case 'stateMatrix':
        handle = this.ports.analysis.request({
          ...common,
          type: ClassAnatomyRequest,
          params: (): Omit<ClassAnatomyParams, 'options'> => ({
            source: required(gathered.source),
            ...at,
            ...base,
            ...(gathered.workspace === undefined ? {} : { workspace: gathered.workspace }),
          }),
        });
        break;
      case 'callGraph':
        handle = this.ports.analysis.request({
          ...common,
          type: CallGraphRequest,
          params: (settings): Omit<CallGraphParams, 'options'> => ({
            source: required(gathered.source),
            ...at,
            hops: target.hops ?? settings.defaultHops,
            direction: 'both',
            workspace: required(gathered.workspace),
            ...base,
          }),
        });
        break;
      case 'controlFlow':
        handle = this.ports.analysis.request({
          ...common,
          type: ControlFlowRequest,
          // A symbol wins without a fallback to the position (control_flow.py find_function).
          params: (): Omit<ControlFlowParams, 'options'> => ({
            source: required(gathered.source),
            ...(symbol === undefined ? (position === undefined ? {} : { position }) : { symbol }),
            ...base,
            ...(folder === undefined ? {} : { workspace: { root: folder } }),
          }),
        });
        break;
      case 'moduleGraph':
        handle = this.ports.analysis.request({
          ...common,
          type: ModuleGraphRequest,
          params: (): Omit<ModuleGraphParams, 'options'> => ({
            workspace: required(gathered.workspace),
            ...(target.scopes === undefined || target.scopes.length === 0
              ? {}
              : { scopes: [...target.scopes] }),
            ...(target.file === undefined ? {} : { focusFile: target.file }),
          }),
        });
        break;
    }
    run.cancel = () => {
      handle.cancel();
    };
    const outcome = await handle.outcome;
    run.cancel = undefined;
    if (
      outcome.status === 'failed' &&
      repeats &&
      run.userAction &&
      outcome.failure.kind !== 'timeout' &&
      outcome.failure.kind !== 'cancelled' &&
      this.running === run
    ) {
      // The quiet attempt failed for good: the user action's one notification.
      this.ports.notifier.notify(outcome.failure, () => {
        void this.retry();
      });
    }
    return outcome;
  }

  private failed(run: Run, failure: AnalysisFailure): void {
    if (run.target.view === 'moduleGraph' && run.attempt === 1 && failure.kind === 'timeout') {
      // The engine keeps the summaries it built before the deadline, so a second request answers
      // where the first ran out of time (ADR 013).
      this.log.info('Graph view: the module graph timed out; asking once more.');
      this.start(run.target, run.userAction, 2);
      return;
    }
    this.finish(run, failureBanner(failure));
  }

  /**
   * Sends a result and remembers the symbol it focused for the history entry, except for a result
   * that shows a function by position alone (byPosition, inPlaceOf()): the entry then keeps asking
   * for its own symbol, at that function's position, and only remembers what to adopt when the
   * user moves on.
   */
  private showResult(run: Run, result: GraphDocument, byPosition = false): void {
    const { target } = run;
    const document: GraphDocument =
      target.view === 'stateMatrix' ? { ...result, view: 'stateMatrix' } : result;
    const resource = target.root !== '' ? target.root : target.file;
    const revision = document.meta.baseRevision;
    // A newer document of the shown entry that does not parse goes to the page with the shown
    // target: the page keeps the last graph and shows the syntax error over it (P1-025).
    const keepsLast =
      isUnparsed(document) &&
      this.shown.document !== null &&
      this.shown.document.view === document.view &&
      this.shownFor !== undefined &&
      sameTarget(this.shownFor, target, this.platform);
    const nodeId = document.focus ?? target.focus ?? target.symbol;
    const message: SetGraphMessage = {
      type: 'setGraph',
      document,
      target:
        keepsLast && this.shown.target !== null
          ? this.shown.target
          : { root: target.root, ...(nodeId === undefined ? {} : { nodeId }) },
      compare:
        revision === undefined || resource === undefined
          ? null
          : { base: this.ports.workspace.diffBase(resource), revision },
      settings: webviewSettings(
        this.ports.analysis.settings(target.root === '' ? undefined : target.root),
      ),
      serial: ++this.serials,
    };
    if (keepsLast) {
      this.broken = message;
    } else {
      this.shown = message;
      this.shownFor = target;
      this.broken = undefined;
    }
    // The page drops the comparison's banner with every document; the edges carry its results.
    this.comparison = null;
    const focus = focusSymbol(document);
    if (!keepsLast && this.session.current === target) {
      const adopted =
        focus === undefined ? undefined : withFocus(target, document, focus, this.platform);
      if (byPosition && adopted !== undefined) {
        // The entry keeps asking for its own symbol, at the position of the function it follows:
        // an edit above that function moves both, so the view keeps showing it.
        const entry = followingAt(target, adopted.focusAt);
        this.session.update(entry);
        this.following = { entry, adopted };
      } else {
        this.following = undefined;
        if (adopted !== undefined) {
          this.session.update(adopted);
        }
      }
    }
    this.ports.page.post(message);
    if (!keepsLast) {
      this.sync.documentShown();
    }
    this.finish(run, null);
  }

  private finish(run: Run, banner: FailureBanner | null): void {
    if (this.running !== run) {
      return;
    }
    this.running = undefined;
    run.tokens.dispose();
    this.setBanner(banner);
    this.setBusy({ type: 'setBusy', busy: false });
    if (this.again) {
      this.again = false;
      this.schedule(0);
    }
  }

  private setBanner(banner: FailureBanner | null): void {
    if (JSON.stringify(banner) === JSON.stringify(this.banner)) {
      return;
    }
    this.banner = banner;
    this.ports.page.post({ type: 'setBanner', banner });
  }

  private setBusy(message: SetBusyMessage): void {
    this.busy = message;
    this.ports.page.post(message);
  }
}

/** What a request names: a symbol, else or as the fallback a position (ADR 012). */
interface Lookup {
  readonly symbol?: string;
  readonly position?: TextPosition;
}

/**
 * What a request of a target names: the symbol its last analysis focused, else the one it was
 * opened for; the position of the focus's name then, else the position it was opened for.
 */
function lookupOf(target: GraphTarget): Lookup {
  const symbol = target.focus ?? target.symbol;
  const position = target.focusAt ?? target.position;
  return {
    ...(symbol === undefined ? {} : { symbol }),
    ...(position === undefined ? {} : { position }),
  };
}

/**
 * The symbol its entry focused, when the engine no longer finds it where the request named it: it
 * reports symbol-not-found for it (the call graph and the class anatomy then fall back to the
 * position by themselves), or, in a control flow, answers with its ghost, which a base that still
 * has the function draws. The class anatomy finds a deleted method's ghost by its id too, and never
 * looks at the position then: it keeps showing the ghost in its class.
 */
function lostSymbol(
  target: GraphTarget,
  lookup: Lookup,
  document: GraphDocument,
): string | undefined {
  const lost = target.focus;
  if (lost === undefined || lookup.symbol !== lost) {
    return undefined;
  }
  if (document.diagnostics.some((diagnostic) => notFound(diagnostic, lost))) {
    return lost;
  }
  const ghost = target.view === 'controlFlow' && focusNode(document)?.change === 'deleted';
  return ghost ? lost : undefined;
}

/** The node a document focuses. */
function focusNode(document: GraphDocument): Node | undefined {
  return document.nodes.find((node) => node.id === document.focus);
}

/**
 * The id the base version has for a document's focus `symbol` (its node `node`): the id the
 * engine says it was renamed from (a control flow's entry carries it too, ADR 016), else its own
 * id where the base has it (unchanged, modified); none for a new function and without change
 * statuses (no base).
 */
function baseIdOf(node: Node, symbol: string): string | undefined {
  const renamedFrom = node.changeDetail?.renamedFrom;
  if (renamedFrom !== undefined) {
    return renamedFrom;
  }
  return node.change === 'unchanged' || node.change === 'modified' ? symbol : undefined;
}

/**
 * What the panel shows when the engine no longer finds the entry's focus `lost` (owner decision
 * D-M5-1, ADR 017 "History"): the one rule of the panel for a function that was deleted or
 * renamed under it.
 * - Nothing at the position of its name (no focus, or only its ghost): the engine's answer as it
 *   is, the ghost or the symbol-not-found.
 * - The engine confirms that the function there is the lost one: its renamedFrom is the lost id,
 *   or its base id is the one the entry remembers (focusBase: renamed again, or renamed back, an
 *   undo). The panel follows it silently: the old name's symbol-not-found goes, and the entry
 *   takes the function over.
 * - Any other function there (new, modified, unchanged, of the same own name, or any function
 *   without change statuses, where nothing can confirm a rename): shown by position alone, with
 *   the symbol-replaced notice instead of the old name's symbol-not-found. The entry keeps asking
 *   for its own symbol (byPosition), at the shown function's position, so the notice stays while
 *   the view follows that function (asked by its id when an edit above moved it, execute()), and
 *   goes when the lost function, or a confirmed rename of it, comes back, or when the user chooses
 *   something else (adoptFollowed()).
 */
function inPlaceOf(
  target: GraphTarget,
  lost: string,
  document: GraphDocument,
): { readonly document: GraphDocument; readonly byPosition: boolean } {
  const node = focusNode(document);
  const symbol = focusSymbol(document);
  if (node === undefined || symbol === undefined || symbol === lost || node.change === 'deleted') {
    return { document, byPosition: false };
  }
  const diagnostics = document.diagnostics.filter((diagnostic) => !notFound(diagnostic, lost));
  const base = baseIdOf(node, symbol);
  if (
    node.changeDetail?.renamedFrom === lost ||
    (base !== undefined && base === target.focusBase)
  ) {
    return { document: { ...document, diagnostics }, byPosition: false };
  }
  // The notice comes first, ahead of the engine's diagnostics and of the host's that follow them
  // (withDiagnostics()): the page never folds it away (Banner.tsx, pinned).
  return {
    document: {
      ...document,
      diagnostics: [symbolReplacedDiagnostic(lost, symbol), ...diagnostics],
    },
    byPosition: true,
  };
}

/**
 * The entry with a document's focus `symbol` as its own: later requests name it, with its name's
 * working position as the fallback and its base id (baseIdOf()) to confirm a rename. A ghost of
 * the entry's own focus keeps the base id the entry knew.
 */
function withFocus(
  target: GraphTarget,
  document: GraphDocument,
  symbol: string,
  platform: NodeJS.Platform,
): GraphTarget {
  const node = focusNode(document);
  const at = focusPosition(document, target.file, platform);
  const base =
    (node === undefined ? undefined : baseIdOf(node, symbol)) ??
    (symbol === target.focus ? target.focusBase : undefined);
  const { focusAt: _focusAt, focusBase: _focusBase, ...rest } = target;
  return {
    ...rest,
    focus: symbol,
    ...(at === undefined ? {} : { focusAt: at }),
    ...(base === undefined ? {} : { focusBase: base }),
  };
}

/**
 * Whether an answer settles an entry that follows the function `followed` by position, while its
 * own focus `lost` is gone: it shows `followed` at the position, or the engine confirms that the
 * function there is the lost one (a rename or an undo of one, inPlaceOf()). Nothing at the
 * position (no focus, the lost function's ghost) or another function there does not.
 */
function answersFollowing(
  target: GraphTarget,
  lost: string,
  document: GraphDocument,
  followed: string,
): boolean {
  const node = focusNode(document);
  const symbol = focusSymbol(document);
  if (node === undefined || symbol === undefined || symbol === lost || node.change === 'deleted') {
    return false;
  }
  return symbol === followed || !inPlaceOf(target, lost, document).byPosition;
}

/**
 * The entry while it follows a function by position (inPlaceOf()): it keeps its own focus and base
 * id, so that the lost function's return, or a confirmed rename of it, still ends the notice, and
 * asks at the working position of the followed function's name, where an edit above it moved it.
 */
function followingAt(target: GraphTarget, at: TextPosition | undefined): GraphTarget {
  return at === undefined ? target : { ...target, focusAt: at };
}

/** Whether a diagnostic says that the engine did not find the symbol. */
function notFound(diagnostic: Diagnostic, symbol: string | undefined): boolean {
  const args: unknown = diagnostic.args;
  return (
    diagnostic.code === 'symbol-not-found' &&
    typeof args === 'object' &&
    args !== null &&
    (args as { readonly symbol?: unknown }).symbol === symbol
  );
}

/** The working position of the name of a document's focus in the target's file, if it has one. */
function focusPosition(
  document: GraphDocument,
  file: string | undefined,
  platform: NodeJS.Platform,
): TextPosition | undefined {
  const node = document.nodes.find((candidate) => candidate.id === document.focus);
  const range = node?.selectionRange ?? node?.range;
  if (
    node === undefined ||
    range === undefined ||
    file === undefined ||
    pathKey(range.file, platform) !== pathKey(file, platform)
  ) {
    return undefined;
  }
  return workingPosition(node);
}

function required<T>(value: T | undefined): T {
  if (value === undefined) {
    throw new Error('A request was built without the part its view needs.');
  }
  return value;
}

/**
 * The symbol a document focused, for later requests of its history entry: the class anatomy's and
 * the call graph's focus, a control flow's function (its entry's id without '@entry').
 */
function focusSymbol(document: GraphDocument): string | undefined {
  const focus = document.focus;
  if (focus === undefined) {
    return undefined;
  }
  switch (document.view) {
    case 'classAnatomy':
    case 'stateMatrix':
    case 'callGraph':
      return focus;
    case 'controlFlow':
      return focus.endsWith(ENTRY_SUFFIX) ? focus.slice(0, -ENTRY_SUFFIX.length) : undefined;
    default:
      return undefined;
  }
}

/** The folder a file lies in. */
function parentOf(file: string, platform: NodeJS.Platform): string {
  return (platform === 'win32' ? path.win32 : path.posix).dirname(file);
}

/** WorkspaceFiles without the source's base: params.base carries it (ADR 012). */
function withoutBaseOf(
  workspace: WorkspaceFiles,
  file: string,
  platform: NodeJS.Platform,
): WorkspaceFiles {
  const key = pathKey(file, platform);
  const bases = workspace.bases?.filter((entry) => pathKey(entry.file, platform) !== key);
  const omitted = workspace.omittedBases?.filter((entry) => pathKey(entry, platform) !== key);
  const { bases: _bases, omittedBases: _omitted, ...rest } = workspace;
  return {
    ...rest,
    ...(bases === undefined || bases.length === 0 ? {} : { bases }),
    ...(omitted === undefined || omitted.length === 0 ? {} : { omittedBases: omitted }),
  };
}
