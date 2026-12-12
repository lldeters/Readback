// The Changes tree of the Hearback sidebar (WP19, D10, D17, ADR 017): the changed symbols since
// the diff base, grouped by repository and file. vscode-free; src/views/changesTree.ts adapts it
// to a TreeView and words its items.
//
// Repository and file levels come from the change tracker alone (src/changes/changeTracker.ts):
// the view acquires Git when it is shown, never the engine. Symbols come from diff/compare only
// when the user expands a file or presses Refresh, never eagerly, even while the engine runs:
// getChildren of a file never starts a request by itself, because VS Code also asks for the
// children of an expanded file when the tree refreshes. A file's symbols are kept until Refresh,
// or until its change or base differs; then the file gets a new item id, so VS Code shows it
// collapsed and the next expansion computes them anew.
//
// Welcome states: the context key hearback.changes.state names why the tree is empty (the Git
// reasons, a missing base, no changes), and hearback.changes.baseProblem the base problem of a
// single repository; the welcome content is static, so values such as branch names go into the
// TreeView message, which a multi-root workspace with several repositories needs anyway.
import {
  CancellationTokenSource,
  Emitter,
  type CancellationToken,
  type Event,
} from 'vscode-jsonrpc/node';
import type { BaseProblem, ResolvedBase } from '../changes/baseResolver';
import type { FileChange } from '../changes/changeSet';
import type {
  BaseLookup,
  ChangeTrackerState,
  RepositoryLookup,
  RepositorySnapshot,
} from '../changes/changeTracker';
import type { AnalysisClient, RequestKey } from '../engine/analysis/analysisClient';
import type { AnalysisFailure } from '../engine/analysis/failureState';
import {
  ENGINE_FILE_LIMIT,
  fileTooLargeDiagnostic,
  utf8Length,
  type DirtyDocument,
} from '../engine/analysis/fileSet';
import { DiffCompareRequest } from '../engine/analysis/requests';
import type {
  BaseVersion,
  DiffCompareParams,
  SourceFile,
} from '../shared/generated/engineProtocol';
import type {
  ChangeDetail,
  ChangeSummary,
  Diagnostic,
  DiagnosticCode,
  Node,
} from '../shared/generated/graph';
import { pathKey, samePath } from '../shared/pathKey';
import { errorMessage, safeLogger, type Logger } from '../util/log';
import {
  baseUnavailableDiagnostic,
  gitUnavailableDiagnostic,
  sourceChangesPartialDiagnostic,
} from './hostDiagnostics';
import { rootOf, type GraphTarget } from './targets';

/** The owner of the tree's requests (AnalysisClient.cancelOwner). */
export const CHANGES_OWNER = 'changes';
/**
 * How long the children of a file wait for its expansion event (VS Code may ask for them first)
 * before they tell how to show the symbols.
 */
export const EXPAND_WAIT_MS = 1_000;

/**
 * Why the tree is empty, or that it lists changes: the values of the context key
 * hearback.changes.state, which selects the welcome content (package.json viewsWelcome).
 * - loading: Git is being acquired, or has not reported the repositories yet;
 * - untrusted, extensionDisabled, gitDisabled, gitMissing: why Git is unavailable;
 * - noRepository, notOpened: no workspace folder is in a repository the Git extension opened;
 * - baseNotFound: every repository lacks a diff base (BaseProblem);
 * - noChanges: no Python file changed since the base;
 * - changes: the tree lists changes.
 */
export const CHANGES_STATES = [
  'loading',
  'untrusted',
  'extensionDisabled',
  'gitDisabled',
  'gitMissing',
  'noRepository',
  'notOpened',
  'baseNotFound',
  'noChanges',
  'changes',
] as const;

export type ChangesState = (typeof CHANGES_STATES)[number];

/** The symbol kinds of diff/compare's outline. */
export type ChangedSymbolKind = 'module' | 'class' | 'function' | 'method' | 'property';
/** The statuses the tree lists; unchanged symbols are not listed. */
export type SymbolChange = 'added' | 'modified' | 'deleted';

const SYMBOL_KINDS: ReadonlySet<string> = new Set<ChangedSymbolKind>([
  'module',
  'class',
  'function',
  'method',
  'property',
]);
const LISTED_CHANGES: ReadonlySet<string> = new Set<SymbolChange>(['added', 'modified', 'deleted']);

/**
 * The diagnostics that explain why a file's symbols lack change information; the tree shows them
 * under the file. Others (such as duplicate-definition) concern the views, not the changes.
 */
const FILE_NOTE_CODES: ReadonlySet<DiagnosticCode> = new Set<DiagnosticCode>([
  'syntax-error',
  'newer-syntax',
  'base-syntax-error',
  'file-too-large',
  'file-unreadable',
  'changes-partial',
  'git-unavailable',
  'base-unavailable',
]);

/** A repository with changed Python files. */
export interface RepositoryElement {
  readonly type: 'repository';
  readonly id: string;
  /** The repository root, as the Git extension reports it. */
  readonly root: string;
  readonly base: ResolvedBase;
  readonly files: number;
}

/** A changed Python file of a repository. */
export interface FileElement {
  readonly type: 'file';
  /** Changes when the file's change or base changes, so VS Code shows the new item collapsed. */
  readonly id: string;
  readonly repository: string;
  /** The innermost workspace folder that holds the file; '' outside every folder. */
  readonly folder: string;
  /** Absolute path in the working tree; for a deleted file, its last path. */
  readonly file: string;
  readonly change: FileChange;
  /** The base revision the file is compared with. */
  readonly revision: string;
}

/**
 * A changed symbol of a file. It is a SymbolReference ({file, nodeId}), which the Show commands of
 * the item's context menu take.
 */
export interface SymbolElement {
  readonly type: 'symbol';
  /** [repository, file, node id] as JSON: paths may hold any character but '\0'. */
  readonly id: string;
  /** The id of the file element. */
  readonly parent: string;
  readonly repository: string;
  readonly file: string;
  readonly nodeId: string;
  readonly kind: ChangedSymbolKind;
  readonly change: SymbolChange;
  /** The qualified name inside its module (a module: its dotted name). */
  readonly name: string;
  /** The qualified name of the symbol it was renamed from, when diff/compare says so. */
  readonly renamedFrom?: string;
  readonly detail?: ChangeDetail;
}

/** What a note under a file says. */
export type FileNote =
  /** A diagnostic of diff/compare or of the host (git-unavailable, base-unavailable, …). */
  | { readonly kind: 'diagnostic'; readonly diagnostic: Diagnostic; readonly folder: string }
  /** The analysis failed. */
  | { readonly kind: 'failure'; readonly failure: AnalysisFailure }
  /** The file changed, but no class, function, method or property did (formatting, comments). */
  | { readonly kind: 'noSymbols' }
  /** Git has not reported the file's repository yet. */
  | { readonly kind: 'pending' }
  /** VS Code asked for the children without an expansion or Refresh: how to show them. */
  | { readonly kind: 'expand' };

export interface NoteElement {
  readonly type: 'note';
  readonly id: string;
  /** The id of the file element. */
  readonly parent: string;
  readonly note: FileNote;
}

export type ChangesElement = RepositoryElement | FileElement | SymbolElement | NoteElement;

/** The children of a file: its notes, then its changed symbols in source order. */
export type FileChild = NoteElement | SymbolElement;

/** A repository without a diff base. */
export interface RepositoryProblem {
  readonly root: string;
  readonly problem: BaseProblem;
}

/** What the view shows besides its items. */
export interface ChangesView {
  readonly state: ChangesState;
  /** The base problem when the tree is empty because the only repository has none. */
  readonly baseProblem?: BaseProblem['kind'];
  /** Repositories without a base; the message names them when there is more than one repository. */
  readonly problems: readonly RepositoryProblem[];
  /** How many repositories the tree considered (with a snapshot). */
  readonly repositories: number;
  /** The base all listed repositories share, for the view's description. */
  readonly base?: ResolvedBase;
}

/** A command argument of hearback.openChangedSymbol, checked like any argument. */
export interface ChangedSymbolArgument {
  readonly file: string;
  readonly nodeId: string;
  readonly kind: ChangedSymbolKind;
}

export function isChangedSymbolArgument(value: unknown): value is ChangedSymbolArgument {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { file, nodeId, kind } = value as Record<string, unknown>;
  return (
    typeof file === 'string' &&
    file !== '' &&
    typeof nodeId === 'string' &&
    nodeId !== '' &&
    typeof kind === 'string' &&
    SYMBOL_KINDS.has(kind)
  );
}

/**
 * The view a click on a changed symbol opens (D23, as the CodeLenses do): a class, method or
 * property in the class anatomy focused on it, a function in its control flow, a module in the
 * class anatomy of its file. Ghosts too: the views look their ids up in the base version.
 */
export function changedSymbolTarget(
  argument: ChangedSymbolArgument,
  folders: readonly string[],
  platform: NodeJS.Platform = process.platform,
): GraphTarget {
  const root = rootOf(argument.file, folders, platform);
  switch (argument.kind) {
    case 'function':
      return { view: 'controlFlow', root, file: argument.file, symbol: argument.nodeId };
    case 'module':
      return { view: 'classAnatomy', root, file: argument.file };
    case 'class':
    case 'method':
    case 'property':
      return { view: 'classAnatomy', root, file: argument.file, symbol: argument.nodeId };
  }
}

/** The marker of a change in the item's description (spec 5.5): + ~ −. */
export function changeMarker(change: SymbolChange | FileChange['kind']): string {
  switch (change) {
    case 'added':
      return '+';
    case 'deleted':
      return '−';
    case 'modified':
    case 'renamed':
      return '~';
  }
}

/** Where the tracker is followed from: its state, lookups and bases. */
export interface ChangesTracker {
  /** Acquires Git once; the view calls it when it is shown (D10: never the engine). */
  start(): void;
  state(): ChangeTrackerState;
  lookup(file: string, options?: { readonly token?: CancellationToken }): Promise<RepositoryLookup>;
  baseFor(
    file: string,
    options: { readonly dirty: boolean; readonly token?: CancellationToken },
  ): Promise<BaseLookup>;
  /** Refresh Changes: recomputes the snapshots now. */
  refresh(): void;
  /** Waits until every repository has an up-to-date snapshot (or Git is unavailable). */
  ready(waitMs?: number, token?: CancellationToken): Promise<boolean>;
  readonly onDidChange: Event<void>;
}

export interface ChangesTreePorts {
  readonly tracker: ChangesTracker;
  readonly analysis: Pick<AnalysisClient, 'request' | 'cancelOwner'>;
  /** The local workspace folders, as paths. */
  folders(): readonly string[];
  /** Open Python documents with unsaved changes. */
  dirtyDocuments(): readonly DirtyDocument[];
  readonly log: Logger;
  readonly platform?: NodeJS.Platform;
  readonly expandWaitMs?: number;
  readonly setTimeout?: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

/** Fired when the items under an element changed; undefined: the whole tree. */
export type ChangesTreeChange = FileElement | undefined;

interface Computation {
  /** Settles with the children; never rejects. */
  children: Promise<readonly FileChild[]>;
  /** The children once settled. */
  settled?: readonly FileChild[];
  cancel(): void;
}

interface Waiter {
  readonly id: string;
  readonly started: (computation: Computation) => void;
  /** Ends the wait without a computation. */
  readonly finish: () => void;
}

/** What a file's symbols depend on besides its text: its base revision and its change. */
function stampOf(revision: string, change: FileChange): string {
  return JSON.stringify([revision, change.kind, change.baseFile ?? null, change.conflict === true]);
}

function byPath(a: FileChange, b: FileChange): number {
  return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
}

function sameBase(a: ResolvedBase, b: ResolvedBase): boolean {
  return a.kind === b.kind && a.revision === b.revision && a.mainBranch === b.mainBranch;
}

/**
 * The changed symbols of a summary in diff/compare's order (each ghost after its parent's
 * children), with their qualified names: the labels of their chain of parents inside the module,
 * ghosts included. Symbols with the same id are listed once (VS Code rejects duplicate ids).
 */
export function changedSymbols(
  summary: Pick<ChangeSummary, 'symbols'>,
  repository: string,
  file: string,
  parent: string,
): SymbolElement[] {
  const byId = new Map<string, Node>();
  for (const node of summary.symbols) {
    if (!byId.has(node.id)) {
      byId.set(node.id, node);
    }
  }
  const nameOf = (node: Node): string => {
    const parts: string[] = [];
    const seen = new Set<string>();
    let current: Node | undefined = node;
    while (current !== undefined && !seen.has(current.id)) {
      seen.add(current.id);
      if (current.kind === 'module' && current !== node) {
        break;
      }
      parts.unshift(current.label);
      current = current.parent === undefined ? undefined : byId.get(current.parent);
    }
    return parts.join('.');
  };
  const qualified = (id: string): string => {
    const node = byId.get(id);
    return node === undefined ? id.replace(/^py:/, '') : nameOf(node);
  };
  const listed = new Set<string>();
  const symbols: SymbolElement[] = [];
  for (const node of summary.symbols) {
    if (
      listed.has(node.id) ||
      !SYMBOL_KINDS.has(node.kind) ||
      node.change === undefined ||
      !LISTED_CHANGES.has(node.change)
    ) {
      continue;
    }
    listed.add(node.id);
    const renamedFrom = node.changeDetail?.renamedFrom;
    symbols.push({
      type: 'symbol',
      id: JSON.stringify([repository, file, node.id]),
      parent,
      repository,
      file,
      nodeId: node.id,
      kind: node.kind as ChangedSymbolKind,
      change: node.change as SymbolChange,
      name: nameOf(node),
      ...(renamedFrom === undefined ? {} : { renamedFrom: qualified(renamedFrom) }),
      ...(node.changeDetail === undefined ? {} : { detail: node.changeDetail }),
    });
  }
  return symbols;
}

/**
 * The model of the Changes tree. It follows the tracker, keeps the symbols of the files the user
 * expanded, and runs their diff/compare requests: on an expansion and on Refresh only.
 */
export class ChangesTreeModel {
  private readonly log: Logger;
  private readonly platform: NodeJS.Platform;
  private readonly emitter = new Emitter<ChangesTreeChange>();
  /** Fired when items changed (a file's children, or the whole tree) or the view's state did. */
  readonly onDidChange: Event<ChangesTreeChange> = this.emitter.event;
  private readonly subscription: { dispose(): unknown };
  private shown: ChangesView = { state: 'loading', problems: [], repositories: 0 };
  private roots: RepositoryElement[] = [];
  private readonly files = new Map<string, FileElement[]>();
  /** The file elements by id, kept while their id is listed. */
  private readonly elements = new Map<string, FileElement>();
  /** Per file key (repository, path): the stamp its id was made for, and the id's generation. */
  private readonly stamps = new Map<
    string,
    { readonly stamp: string; readonly generation: number }
  >();
  /** The symbols computed or being computed, by file id. */
  private readonly computations = new Map<string, Computation>();
  /** File ids VS Code reports expanded. */
  private readonly expanded = new Set<string>();
  private readonly waiters = new Set<Waiter>();
  /** File ids whose children VS Code got before their computation started (the 'expand' note). */
  private readonly unanswered = new Set<string>();
  /** Counts updates, so that a slow lookup of an older one does not overwrite a newer one. */
  private updates = 0;
  private disposed = false;

  constructor(private readonly ports: ChangesTreePorts) {
    this.log = safeLogger(ports.log);
    this.platform = ports.platform ?? process.platform;
    this.subscription = ports.tracker.onDidChange(() => {
      void this.update();
    });
  }

  /** What the view shows besides its items. */
  view(): ChangesView {
    return this.shown;
  }

  /** The top level: the repositories with changed Python files, sorted by root. */
  repositories(): readonly RepositoryElement[] {
    return this.roots;
  }

  /**
   * The children of an element. A file's are its computed symbols, or those being computed; VS Code
   * also asks for them on its own (a refresh of an expanded file), so a file that is neither waits
   * EXPAND_WAIT_MS for its expansion event and otherwise says how to show them. Nothing here
   * starts the engine (P1-096).
   */
  async children(element: ChangesElement | undefined): Promise<readonly ChangesElement[]> {
    if (element === undefined) {
      // The view asks only while it is shown: Git is needed now (D10).
      this.ports.tracker.start();
      return this.roots;
    }
    switch (element.type) {
      case 'repository':
        return this.files.get(element.id) ?? [];
      case 'file':
        return this.fileChildren(element);
      case 'symbol':
      case 'note':
        return [];
    }
  }

  /** The parent of an element (TreeView.reveal). */
  parent(element: ChangesElement): ChangesElement | undefined {
    switch (element.type) {
      case 'repository':
        return undefined;
      case 'file':
        return this.roots.find((root) => samePath(root.root, element.repository, this.platform));
      case 'symbol':
      case 'note':
        return this.fileById(element.parent);
    }
  }

  /** The file elements, for the test state and reveal. */
  fileElements(): readonly FileElement[] {
    return this.roots.flatMap((root) => this.files.get(root.id) ?? []);
  }

  /** The children of a file once computed, without waiting; undefined before. */
  computed(element: FileElement): readonly FileChild[] | undefined {
    return this.computations.get(element.id)?.settled;
  }

  /** The view was shown or hidden. Shown, it needs Git: the tracker starts (never the engine). */
  visibilityChanged(visible: boolean): void {
    if (visible && !this.disposed) {
      this.ports.tracker.start();
      void this.update();
    }
  }

  /** The user expanded an element: a file computes its symbols, as a user action. */
  expandedElement(element: ChangesElement): void {
    if (element.type !== 'file' || this.disposed) {
      return;
    }
    this.expanded.add(element.id);
    if (!this.computations.has(element.id) && this.isCurrent(element)) {
      this.compute(element, true);
    }
  }

  collapsedElement(element: ChangesElement): void {
    if (element.type === 'file') {
      this.expanded.delete(element.id);
    }
  }

  /**
   * Refresh Changes: the tracker recomputes its snapshots, and the expanded files their symbols
   * once it has; the first request carries the user action (one notification at most).
   */
  refresh(): void {
    if (this.disposed) {
      return;
    }
    this.ports.tracker.refresh();
    for (const computation of this.computations.values()) {
      computation.cancel();
    }
    this.computations.clear();
    let first = true;
    for (const element of this.fileElements()) {
      if (this.expanded.has(element.id)) {
        this.compute(element, first, true);
        first = false;
      }
    }
    this.emitter.fire(undefined);
    void this.update();
  }

  /** Workspace folders changed: the file's folders and the empty states may differ. */
  foldersChanged(): void {
    void this.update();
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.updates++;
    this.subscription.dispose();
    for (const computation of this.computations.values()) {
      computation.cancel();
    }
    this.computations.clear();
    for (const waiter of [...this.waiters]) {
      waiter.finish();
    }
    this.ports.analysis.cancelOwner(CHANGES_OWNER);
    this.emitter.dispose();
  }

  /** Recomputes the repositories, files and view state from the tracker's state. */
  async update(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const sequence = ++this.updates;
    const state = this.ports.tracker.state();
    let view: ChangesView;
    if (state.status === 'unavailable') {
      view = { state: state.reason ?? 'gitMissing', problems: [], repositories: 0 };
      this.setRoots([]);
    } else if (state.status !== 'ready') {
      view = { state: 'loading', problems: [], repositories: 0 };
      this.setRoots([]);
    } else if (state.repositories.length === 0) {
      // No repository: why, for the workspace folders.
      const reason = await this.folderReason();
      if (sequence !== this.updates) {
        // A newer update, or dispose(), came meanwhile.
        return;
      }
      view = { state: reason, problems: [], repositories: 0 };
      this.setRoots([]);
    } else {
      view = this.listRepositories(state.repositories);
    }
    this.shown = view;
    this.emitter.fire(undefined);
  }

  private listRepositories(snapshots: readonly RepositorySnapshot[]): ChangesView {
    const roots: RepositoryElement[] = [];
    const files = new Map<string, FileElement[]>();
    const problems: RepositoryProblem[] = [];
    let waiting = false;
    const bases: ResolvedBase[] = [];
    const folders = this.ports.folders();
    for (const snapshot of snapshots) {
      const resolution = snapshot.base;
      if (resolution === undefined) {
        waiting = true;
        continue;
      }
      if (resolution.status === 'problem') {
        problems.push({ root: snapshot.root, problem: resolution.problem });
        continue;
      }
      bases.push(resolution.base);
      if (snapshot.changes.length === 0) {
        continue;
      }
      const id = JSON.stringify(['repository', snapshot.root]);
      const elements = [...snapshot.changes]
        .sort(byPath)
        .map((change) =>
          this.fileElement(snapshot.root, resolution.base.revision, change, folders),
        );
      roots.push({
        type: 'repository',
        id,
        root: snapshot.root,
        base: resolution.base,
        files: elements.length,
      });
      files.set(id, elements);
    }
    this.setRoots(roots, files);
    const [first] = bases;
    const shared =
      first !== undefined && bases.every((base) => sameBase(base, first)) ? first : undefined;
    const considered = snapshots.length;
    let state: ChangesState;
    if (roots.length > 0) {
      state = 'changes';
    } else if (problems.length > 0 && bases.length === 0 && !waiting) {
      state = 'baseNotFound';
    } else if (waiting && bases.length === 0) {
      state = 'loading';
    } else {
      state = 'noChanges';
    }
    const [only] = problems;
    return {
      state,
      ...(state === 'baseNotFound' && considered === 1 && only !== undefined
        ? { baseProblem: only.problem.kind }
        : {}),
      problems,
      repositories: considered,
      ...(shared === undefined ? {} : { base: shared }),
    };
  }

  /** The element of a changed file, with a new id when its change or base differs. */
  private fileElement(
    repository: string,
    revision: string,
    change: FileChange,
    folders: readonly string[],
  ): FileElement {
    const key = JSON.stringify([
      pathKey(repository, this.platform),
      pathKey(change.file, this.platform),
    ]);
    const stamp = stampOf(revision, change);
    const known = this.stamps.get(key);
    const generation =
      known === undefined ? 0 : known.stamp === stamp ? known.generation : known.generation + 1;
    if (known?.stamp !== stamp) {
      this.stamps.set(key, { stamp, generation });
    }
    const id = JSON.stringify(['file', repository, change.file, generation]);
    const folder = rootOf(change.file, folders, this.platform);
    // The same object while the id stays: VS Code refreshes and reveals elements by identity.
    const kept = this.elements.get(id);
    if (kept?.folder === folder) {
      return kept;
    }
    const element: FileElement = {
      type: 'file',
      id,
      repository,
      folder,
      file: change.file,
      change,
      revision,
    };
    this.elements.set(id, element);
    return element;
  }

  /** Takes the new items and forgets the symbols of files that are gone or got a new id. */
  private setRoots(
    roots: RepositoryElement[],
    files: ReadonlyMap<string, FileElement[]> = new Map(),
  ): void {
    this.roots = roots;
    this.files.clear();
    const current = new Set<string>();
    for (const [id, elements] of files) {
      this.files.set(id, elements);
      for (const element of elements) {
        current.add(element.id);
      }
    }
    for (const [id, computation] of [...this.computations]) {
      if (!current.has(id)) {
        computation.cancel();
        this.computations.delete(id);
      }
    }
    for (const id of [...this.expanded]) {
      if (!current.has(id)) {
        this.expanded.delete(id);
      }
    }
    for (const id of [...this.elements.keys()]) {
      if (!current.has(id)) {
        this.elements.delete(id);
        this.unanswered.delete(id);
      }
    }
  }

  /** Why no repository is listed: a folder in a repository the Git extension did not open, else none. */
  private async folderReason(): Promise<ChangesState> {
    const folders = this.ports.folders();
    if (folders.length === 0) {
      return 'noRepository';
    }
    const found = await Promise.all(
      folders.map((folder) =>
        this.ports.tracker.lookup(folder).catch((error: unknown) => {
          this.log.debug(`Changes: the repository of ${folder} is unknown: ${errorMessage(error)}`);
          return { kind: 'pending' } as const;
        }),
      ),
    );
    if (found.some((lookup) => lookup.kind === 'pending' || lookup.kind === 'repository')) {
      // A snapshot is on its way: the tracker reports it.
      return 'loading';
    }
    for (const lookup of found) {
      if (lookup.kind === 'unavailable' && lookup.reason === 'notOpened') {
        return 'notOpened';
      }
    }
    for (const lookup of found) {
      if (lookup.kind === 'unavailable' && lookup.reason !== 'noRepository') {
        return lookup.reason;
      }
    }
    return 'noRepository';
  }

  private fileById(id: string): FileElement | undefined {
    return this.elements.get(id);
  }

  private isCurrent(element: FileElement): boolean {
    return this.elements.has(element.id);
  }

  private async fileChildren(element: FileElement): Promise<readonly FileChild[]> {
    if (!this.isCurrent(element)) {
      return [];
    }
    const computation =
      this.computations.get(element.id) ?? (await this.waitForComputation(element.id));
    if (computation === undefined) {
      this.unanswered.add(element.id);
      return [this.note(element, 0, { kind: 'expand' })];
    }
    const children = await computation.children;
    // A newer computation of the same file (Refresh) replaced this one meanwhile.
    const latest = this.computations.get(element.id);
    return latest !== undefined && latest !== computation ? latest.children : children;
  }

  /** Waits up to EXPAND_WAIT_MS for an expansion or Refresh to start computing a file. */
  private waitForComputation(id: string): Promise<Computation | undefined> {
    const wait = this.ports.expandWaitMs ?? EXPAND_WAIT_MS;
    const setTimer = this.ports.setTimeout ?? ((callback, ms) => setTimeout(callback, ms));
    const clearTimer =
      this.ports.clearTimeout ??
      ((handle) => {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      });
    if (this.disposed) {
      return Promise.resolve(undefined);
    }
    return new Promise((resolve) => {
      const timers: unknown[] = [];
      const end = (computation: Computation | undefined) => {
        for (const timer of timers) {
          clearTimer(timer);
        }
        this.waiters.delete(waiter);
        resolve(computation);
      };
      const waiter: Waiter = {
        id,
        started: end,
        finish: () => {
          end(undefined);
        },
      };
      this.waiters.add(waiter);
      timers.push(
        setTimer(() => {
          end(undefined);
        }, wait),
      );
    });
  }

  private note(file: FileElement, index: number, note: FileNote): NoteElement {
    return { type: 'note', id: JSON.stringify(['note', file.id, index]), parent: file.id, note };
  }

  /**
   * Starts computing a file's symbols: its base from the tracker, its text from the open document
   * when it has unsaved changes, then diff/compare. Refresh first waits for the tracker's new
   * snapshot. The result is kept until Refresh or until the file gets a new id.
   */
  private compute(element: FileElement, userAction: boolean, afterRefresh = false): Computation {
    this.computations.get(element.id)?.cancel();
    const source = new CancellationTokenSource();
    let cancelRequest: (() => void) | undefined;
    const computation: Computation = {
      children: Promise.resolve([]),
      cancel: () => {
        source.cancel();
        cancelRequest?.();
      },
    };
    const run = async (): Promise<readonly FileChild[]> => {
      if (afterRefresh) {
        await this.ports.tracker.ready(undefined, source.token);
      }
      if (source.token.isCancellationRequested) {
        return [];
      }
      return this.summarize(element, userAction, source.token, (cancel) => {
        cancelRequest = cancel;
      });
    };
    computation.children = run()
      .catch((error: unknown): readonly FileChild[] => {
        this.log.error(`Changes: the symbols of ${element.file} failed: ${errorMessage(error)}`);
        const failure: AnalysisFailure = { kind: 'engineError', message: errorMessage(error) };
        return [this.note(element, 0, { kind: 'failure', failure })];
      })
      .then((result) => {
        computation.settled = result;
        source.dispose();
        if (
          this.computations.get(element.id) === computation &&
          this.unanswered.delete(element.id)
        ) {
          // VS Code asked before this computation started and got the note: show the result.
          this.emitter.fire(this.fileById(element.id) ?? element);
        }
        return result;
      });
    this.computations.set(element.id, computation);
    for (const waiter of [...this.waiters]) {
      if (waiter.id === element.id) {
        waiter.started(computation);
      }
    }
    return computation;
  }

  /** The children of a file: diff/compare against its base, or the reason there is none. */
  private async summarize(
    element: FileElement,
    userAction: boolean,
    token: CancellationToken,
    onRequest: (cancel: () => void) => void,
  ): Promise<readonly FileChild[]> {
    const { file, folder } = element;
    const notes = (diagnostics: readonly Diagnostic[]): FileChild[] =>
      diagnostics.map((diagnostic, index) =>
        this.note(element, index, { kind: 'diagnostic', diagnostic, folder }),
      );
    const dirty = this.ports
      .dirtyDocuments()
      .find((document) => samePath(document.file, file, this.platform));
    if (dirty !== undefined && utf8Length(dirty.text) > ENGINE_FILE_LIMIT) {
      // diff/compare cannot withhold its source (ADR 012).
      return notes([fileTooLargeDiagnostic(file, utf8Length(dirty.text))]);
    }
    const lookup = await this.ports.tracker.baseFor(file, { dirty: dirty !== undefined, token });
    if (token.isCancellationRequested) {
      return [];
    }
    let base: BaseVersion;
    switch (lookup.kind) {
      case 'base':
        base = lookup.base;
        break;
      case 'unchanged':
        return [this.note(element, 0, { kind: 'noSymbols' })];
      case 'omitted':
        return notes([sourceChangesPartialDiagnostic()]);
      case 'problem':
        return notes([baseUnavailableDiagnostic(lookup.problem)]);
      case 'unavailable':
        return notes([gitUnavailableDiagnostic(lookup.reason)]);
      case 'pending':
        return [this.note(element, 0, { kind: 'pending' })];
      case 'cancelled':
        return [];
    }
    const source: SourceFile =
      dirty !== undefined
        ? { file, text: dirty.text }
        : element.change.kind === 'deleted'
          ? { file, text: null }
          : { file };
    const key: RequestKey = {
      owner: CHANGES_OWNER,
      view: 'diffCompare',
      root: element.repository,
      file,
    };
    const handle = this.ports.analysis.request({
      type: DiffCompareRequest,
      key,
      priority: 'expanded',
      userAction,
      ...(folder === '' ? {} : { folder }),
      params: (): Omit<DiffCompareParams, 'options'> => ({
        language: 'python',
        source,
        base,
        ...(folder === '' ? {} : { workspace: { root: folder } }),
      }),
      retry: () => {
        const current = this.fileById(element.id);
        if (current !== undefined && !this.disposed) {
          this.compute(current, true);
          this.emitter.fire(current);
        }
      },
    });
    onRequest(() => {
      handle.cancel();
    });
    const outcome = await handle.outcome;
    switch (outcome.status) {
      case 'dropped':
        return [];
      case 'failed':
        return [this.note(element, 0, { kind: 'failure', failure: outcome.failure })];
      case 'ok': {
        const summary = outcome.result;
        const shown = [...summary.diagnostics, ...outcome.hostDiagnostics].filter((diagnostic) =>
          FILE_NOTE_CODES.has(diagnostic.code),
        );
        const children: FileChild[] = [
          ...notes(shown),
          ...changedSymbols(summary, element.repository, file, element.id),
        ];
        return children.length === 0 ? [this.note(element, 0, { kind: 'noSymbols' })] : children;
      }
    }
  }
}
