// The Changes view of the Hearback sidebar (WP19, D17, ADR 017): a TreeView over the model in
// changesTreeModel.ts, which decides what the tree lists and when the engine runs. This file only
// words the items and adapts the VS Code API: the view, its visibility and expansion events, the
// context keys of the welcome content, its message and description, and the hidden command
// hearback.openChangedSymbol that an item's click runs.
//
// Text from analyzed code (names, paths) is never Markdown: labels and descriptions are plain
// strings, tooltips too (a string tooltip is plain text in a tree), and bidirectional controls are
// shown as escapes. Icons are theme icons in the core charts.* colors; the view has no badge.
import path from 'node:path';
import * as vscode from 'vscode';
import type { ResolvedBase } from '../changes/baseResolver';
import { describeBaseProblem } from '../changes/changeText';
import type { FileChange } from '../changes/changeSet';
import type { AnalysisClient } from '../engine/analysis/analysisClient';
import { describeAnalysisFailure, dirtyDocuments } from '../engine/analysis/editorAdapters';
import { samePath } from '../shared/pathKey';
import { escapeBidi } from '../shared/text';
import { errorMessage } from '../util/log';
import {
  changedSymbolTarget,
  changeMarker,
  ChangesTreeModel,
  isChangedSymbolArgument,
  type ChangedSymbolArgument,
  type ChangedSymbolKind,
  type ChangesElement,
  type ChangesState,
  type ChangesTracker,
  type ChangesView,
  type FileElement,
  type NoteElement,
  type RepositoryElement,
  type SymbolChange,
  type SymbolElement,
} from './changesTreeModel';
import { showStubFileMessage, workspaceFolderPaths } from './commands';
import { diagnosticMessage } from './diagnosticText';
import type { GraphController } from './graphController';
import { isStubFile } from './targets';

/** The view in the Hearback container (package.json views.hearback). */
export const CHANGES_VIEW_ID = 'hearback.changes';
/** The command that opens the Hearback container (viewsContainers.activitybar id hearback). */
export const CHANGES_CONTAINER_COMMAND = 'workbench.view.extension.hearback';
/** Hidden (not contributed): the command of every symbol item. */
export const OPEN_CHANGED_SYMBOL_COMMAND = 'hearback.openChangedSymbol';
/** The context key of the welcome content: why the tree is empty (ChangesState). */
export const CHANGES_STATE_CONTEXT = 'hearback.changes.state';
/** The base problem of the only repository, which its welcome content explains. */
export const CHANGES_BASE_PROBLEM_CONTEXT = 'hearback.changes.baseProblem';
/** The length of a revision in the view, as Git abbreviates it. */
const SHORT_REVISION = 7;

type ChartColor = 'charts.green' | 'charts.yellow' | 'charts.red' | 'charts.blue';

const SYMBOL_COLORS: Readonly<Record<SymbolChange, ChartColor>> = {
  added: 'charts.green',
  modified: 'charts.yellow',
  deleted: 'charts.red',
};

const FILE_ICONS: Readonly<Record<FileChange['kind'], readonly [string, ChartColor]>> = {
  added: ['diff-added', 'charts.green'],
  modified: ['diff-modified', 'charts.yellow'],
  deleted: ['diff-removed', 'charts.red'],
  renamed: ['diff-renamed', 'charts.blue'],
};

const SYMBOL_ICONS: Readonly<Record<ChangedSymbolKind, string>> = {
  module: 'symbol-module',
  class: 'symbol-class',
  function: 'symbol-function',
  method: 'symbol-method',
  property: 'symbol-property',
};

function kindText(kind: ChangedSymbolKind): string {
  switch (kind) {
    case 'module':
      return vscode.l10n.t('Module');
    case 'class':
      return vscode.l10n.t('Class');
    case 'function':
      return vscode.l10n.t('Function');
    case 'method':
      return vscode.l10n.t('Method');
    case 'property':
      return vscode.l10n.t('Property');
  }
}

function symbolStatusText(change: SymbolChange): string {
  switch (change) {
    case 'added':
      return vscode.l10n.t('Added since the base');
    case 'modified':
      return vscode.l10n.t('Modified since the base');
    case 'deleted':
      return vscode.l10n.t('Deleted since the base');
  }
}

function fileStatusText(kind: FileChange['kind']): string {
  switch (kind) {
    case 'added':
      return vscode.l10n.t('Added since the base');
    case 'modified':
      return vscode.l10n.t('Modified since the base');
    case 'deleted':
      return vscode.l10n.t('Deleted since the base');
    case 'renamed':
      return vscode.l10n.t('Renamed since the base');
  }
}

/** How a repository is compared, for the view's and the repository's description. */
export function baseText(base: ResolvedBase): string {
  const revision = base.revision.slice(0, SHORT_REVISION);
  return base.kind === 'HEAD'
    ? vscode.l10n.t('vs HEAD ({0})', revision)
    : vscode.l10n.t(
        'vs the merge base with {0} ({1})',
        escapeBidi(base.mainBranch ?? ''),
        revision,
      );
}

/** The short note of a symbol's change detail, for its description. */
function detailText(element: SymbolElement): string | undefined {
  if (element.renamedFrom !== undefined) {
    return vscode.l10n.t('renamed from {name}', { name: escapeBidi(element.renamedFrom) });
  }
  const detail = element.detail;
  if (detail?.docstringOnly === true) {
    return vscode.l10n.t('docstring only');
  }
  if (detail?.importsReorderedOnly === true) {
    return vscode.l10n.t('imports reordered only');
  }
  if (detail?.membersReorderedOnly === true) {
    return vscode.l10n.t('members reordered only');
  }
  return undefined;
}

/** The sentence of a symbol's change detail, for its tooltip. */
function detailSentence(element: SymbolElement): string | undefined {
  if (element.renamedFrom !== undefined) {
    return vscode.l10n.t('Renamed from {0}.', escapeBidi(element.renamedFrom));
  }
  const detail = element.detail;
  if (detail?.docstringOnly === true) {
    return vscode.l10n.t('Only its docstring changed.');
  }
  if (detail?.importsReorderedOnly === true) {
    return vscode.l10n.t('Only the order of its imports changed.');
  }
  if (detail?.membersReorderedOnly === true) {
    return vscode.l10n.t('Only the order of its members changed.');
  }
  return undefined;
}

/** What a note under a file says, in the display language. */
export function noteText(element: NoteElement, file: string): string {
  const { note } = element;
  switch (note.kind) {
    case 'diagnostic':
      return diagnosticMessage(note.diagnostic, { root: note.folder, shownFile: file });
    case 'failure':
      // The engine's message can carry text from the workspace.
      return escapeBidi(describeAnalysisFailure(note.failure));
    case 'noSymbols':
      return vscode.l10n.t('No class, function, method or property changed.');
    case 'pending':
      return vscode.l10n.t('Git has not reported this repository yet. Press Refresh to try again.');
    case 'expand':
      return vscode.l10n.t('Collapse and expand the file, or press Refresh, to show its changes.');
  }
}

function noteIcon(element: NoteElement): vscode.ThemeIcon {
  const { note } = element;
  const warning =
    note.kind === 'failure' ||
    (note.kind === 'diagnostic' && note.diagnostic.severity !== 'information');
  return new vscode.ThemeIcon(warning ? 'warning' : 'info');
}

function repositoryItem(element: RepositoryElement): vscode.TreeItem {
  const item = new vscode.TreeItem(
    escapeBidi(path.basename(element.root) || element.root),
    vscode.TreeItemCollapsibleState.Expanded,
  );
  item.id = element.id;
  item.description = baseText(element.base);
  item.tooltip = [escapeBidi(element.root), baseText(element.base)].join('\n');
  item.iconPath = new vscode.ThemeIcon('repo');
  item.contextValue = 'hearback.repository';
  return item;
}

function fileItem(element: FileElement): vscode.TreeItem {
  const { change } = element;
  const directory = path.posix.dirname(change.path);
  const item = new vscode.TreeItem(
    escapeBidi(path.posix.basename(change.path)),
    vscode.TreeItemCollapsibleState.Collapsed,
  );
  item.id = element.id;
  const marker = changeMarker(change.kind);
  item.description = directory === '.' ? marker : `${marker} ${escapeBidi(directory)}`;
  const status = fileStatusText(change.kind);
  item.tooltip = [
    escapeBidi(change.path),
    status,
    ...(change.basePath === undefined
      ? []
      : [vscode.l10n.t('Renamed from {0}.', escapeBidi(change.basePath))]),
    ...(change.conflict === true ? [vscode.l10n.t('It has merge conflicts.')] : []),
  ].join('\n');
  const [icon, color] = FILE_ICONS[change.kind];
  item.iconPath = new vscode.ThemeIcon(icon, new vscode.ThemeColor(color));
  item.contextValue = `hearback.file.${change.kind}`;
  item.accessibilityInformation = {
    label: vscode.l10n.t('{path}, {status}', { path: escapeBidi(change.path), status }),
  };
  return item;
}

function symbolItem(element: SymbolElement): vscode.TreeItem {
  const name = escapeBidi(element.name);
  const item = new vscode.TreeItem(name, vscode.TreeItemCollapsibleState.None);
  item.id = element.id;
  const marker = changeMarker(element.change);
  const detail = detailText(element);
  item.description = detail === undefined ? marker : `${marker} ${detail}`;
  const status = symbolStatusText(element.change);
  const sentence = detailSentence(element);
  item.tooltip = [
    vscode.l10n.t('{kind} {name}', { kind: kindText(element.kind), name }),
    status,
    ...(sentence === undefined ? [] : [sentence]),
  ].join('\n');
  item.iconPath = new vscode.ThemeIcon(
    SYMBOL_ICONS[element.kind],
    new vscode.ThemeColor(SYMBOL_COLORS[element.change]),
  );
  item.contextValue = `hearback.symbol.${element.kind}.${element.change}`;
  const argument: ChangedSymbolArgument = {
    file: element.file,
    nodeId: element.nodeId,
    kind: element.kind,
  };
  item.command = {
    command: OPEN_CHANGED_SYMBOL_COMMAND,
    title: vscode.l10n.t('Show Changed Symbol'),
    arguments: [argument],
  };
  item.accessibilityInformation = {
    label: vscode.l10n.t('{kind} {name}, {status}', {
      kind: kindText(element.kind),
      name,
      status,
    }),
  };
  return item;
}

function noteItem(element: NoteElement, file: string): vscode.TreeItem {
  const text = noteText(element, file);
  const item = new vscode.TreeItem(text, vscode.TreeItemCollapsibleState.None);
  item.id = element.id;
  item.tooltip = text;
  item.iconPath = noteIcon(element);
  item.contextValue = 'hearback.note';
  return item;
}

/** The TreeItem of an element. file: the file a note belongs to (its diagnostics name others). */
export function treeItemOf(element: ChangesElement, file = ''): vscode.TreeItem {
  switch (element.type) {
    case 'repository':
      return repositoryItem(element);
    case 'file':
      return fileItem(element);
    case 'symbol':
      return symbolItem(element);
    case 'note':
      return noteItem(element, file);
  }
}

/**
 * The view's message: the base problems by repository, when more than one repository is followed
 * or the tree lists changes besides them; undefined otherwise (a single repository's problem is
 * its welcome content, which shows only without a message).
 */
export function viewMessage(view: ChangesView): string | undefined {
  if (view.problems.length === 0 || view.baseProblem !== undefined) {
    return undefined;
  }
  const several = view.repositories > 1;
  return view.problems
    .map(({ root, problem }) => {
      // A base problem can name hearback.diff.mainBranch, a workspace setting.
      const text = escapeBidi(describeBaseProblem(problem));
      return several
        ? vscode.l10n.t('{repository}: {message}', {
            repository: escapeBidi(path.basename(root) || root),
            message: text,
          })
        : text;
    })
    .join(' ');
}

/** What the test state reports of an item. */
export interface ChangesTestItem {
  readonly id: string | undefined;
  readonly label: string;
  readonly description?: string;
  readonly tooltip?: string;
  readonly contextValue?: string;
  readonly icon?: { readonly id: string; readonly color?: string };
  readonly collapsible: vscode.TreeItemCollapsibleState | undefined;
  readonly command?: { readonly command: string; readonly arguments: readonly unknown[] };
  /** A file's children once computed; a repository's files. */
  readonly children?: readonly ChangesTestItem[];
}

/** hearback._test.changesTree: what the view shows. */
export interface ChangesTreeTestState {
  readonly visible: boolean;
  readonly state: ChangesState;
  readonly baseProblem?: string;
  readonly message?: string;
  readonly description?: string;
  readonly items: readonly ChangesTestItem[];
}

/** Test mode only: what the test command does before it reports. */
export interface ChangesTreeTestOptions {
  /** Expand these files as the user does (TreeView.reveal) and wait for their symbols. */
  readonly expand?: unknown;
}

function testItem(item: vscode.TreeItem, children?: readonly ChangesTestItem[]): ChangesTestItem {
  const label = typeof item.label === 'string' ? item.label : (item.label?.label ?? '');
  const icon = item.iconPath instanceof vscode.ThemeIcon ? item.iconPath : undefined;
  return {
    id: item.id,
    label,
    ...(typeof item.description === 'string' ? { description: item.description } : {}),
    ...(typeof item.tooltip === 'string' ? { tooltip: item.tooltip } : {}),
    ...(item.contextValue === undefined ? {} : { contextValue: item.contextValue }),
    ...(icon === undefined
      ? {}
      : { icon: { id: icon.id, ...(icon.color === undefined ? {} : { color: icon.color.id }) } }),
    collapsible: item.collapsibleState,
    ...(item.command === undefined
      ? {}
      : {
          command: { command: item.command.command, arguments: item.command.arguments ?? [] },
        }),
    ...(children === undefined ? {} : { children }),
  };
}

/** The tree's data provider: the model's elements, worded by treeItemOf(). */
export class ChangesTreeProvider
  implements vscode.TreeDataProvider<ChangesElement>, vscode.Disposable
{
  private readonly changed = new vscode.EventEmitter<ChangesElement | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(private readonly model: ChangesTreeModel) {}

  /** The items under element changed; undefined: the whole tree. */
  fire(element: ChangesElement | undefined): void {
    this.changed.fire(element);
  }

  getTreeItem(element: ChangesElement): vscode.TreeItem {
    return treeItemOf(element, element.type === 'note' ? this.fileOf(element) : '');
  }

  async getChildren(element?: ChangesElement): Promise<ChangesElement[]> {
    return [...(await this.model.children(element))];
  }

  getParent(element: ChangesElement): ChangesElement | undefined {
    return this.model.parent(element);
  }

  dispose(): void {
    this.changed.dispose();
  }

  private fileOf(element: NoteElement): string {
    const parent = this.model.parent(element);
    return parent?.type === 'file' ? parent.file : '';
  }
}

/** The Changes view as the extension and the test commands use it. */
export interface ChangesTreeHandle {
  /** Refresh Changes: the tracker and the expanded files' symbols. */
  refresh(): void;
  /** hearback._test.changesTree; acting options only in Test mode. */
  testState(options: ChangesTreeTestOptions | undefined): Promise<ChangesTreeTestState>;
  /** Disposes the view, its model and everything it registered. */
  dispose(): void;
}

export interface ChangesTreeServices {
  readonly tracker: ChangesTracker;
  readonly analysis: Pick<AnalysisClient, 'request' | 'cancelOwner'>;
}

/**
 * Registers the Changes view and hearback.openChangedSymbol. Registering acquires nothing: the
 * view acquires Git once it is shown, and only an expansion or Refresh starts the engine (D10).
 */
export function registerChangesTree(
  controller: Pick<GraphController, 'show'>,
  services: ChangesTreeServices,
  log: vscode.LogOutputChannel,
  testMode: boolean,
): ChangesTreeHandle {
  const model = new ChangesTreeModel({
    tracker: services.tracker,
    analysis: services.analysis,
    folders: workspaceFolderPaths,
    dirtyDocuments,
    log,
  });
  const provider = new ChangesTreeProvider(model);
  const view = vscode.window.createTreeView(CHANGES_VIEW_ID, {
    treeDataProvider: provider,
    showCollapseAll: true,
  });
  const context = new Map<string, string | undefined>();
  const setContext = (key: string, value: string | undefined) => {
    if (context.has(key) && context.get(key) === value) {
      return;
    }
    context.set(key, value);
    void vscode.commands
      .executeCommand('setContext', key, value)
      .then(undefined, (error: unknown) => {
        log.debug(`Changes: setting ${key} failed: ${errorMessage(error)}`);
      });
  };
  const apply = () => {
    const shown = model.view();
    setContext(CHANGES_STATE_CONTEXT, shown.state);
    setContext(CHANGES_BASE_PROBLEM_CONTEXT, shown.baseProblem);
    view.message = viewMessage(shown);
    view.description = shown.base === undefined ? undefined : baseText(shown.base);
  };
  apply();
  const changes = model.onDidChange((element) => {
    provider.fire(element);
    if (element === undefined) {
      apply();
    }
  });
  const registrations = [
    view.onDidChangeVisibility(({ visible }) => {
      model.visibilityChanged(visible);
    }),
    view.onDidExpandElement(({ element }) => {
      model.expandedElement(element);
    }),
    view.onDidCollapseElement(({ element }) => {
      model.collapsedElement(element);
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      model.foldersChanged();
    }),
    vscode.commands.registerCommand(OPEN_CHANGED_SYMBOL_COMMAND, (argument: unknown) => {
      if (!isChangedSymbolArgument(argument)) {
        log.debug('Hearback: Open Changed Symbol got no symbol argument; nothing to show.');
        return;
      }
      if (isStubFile(argument.file)) {
        // The tree lists .py files only, but anyone can run the command (D20).
        showStubFileMessage();
        return;
      }
      try {
        controller.show(changedSymbolTarget(argument, workspaceFolderPaths()));
      } catch (error) {
        log.error(`Hearback: showing a changed symbol failed: ${errorMessage(error)}`);
      }
    }),
  ];
  if (view.visible) {
    model.visibilityChanged(true);
  }

  const itemsOf = (): ChangesTestItem[] =>
    model.repositories().map((repository) =>
      testItem(
        treeItemOf(repository),
        model
          .fileElements()
          .filter((file) => samePath(file.repository, repository.root, process.platform))
          .map((file) => {
            const computed = model.computed(file);
            return testItem(
              treeItemOf(file),
              computed?.map((child) => testItem(treeItemOf(child, file.file))),
            );
          }),
      ),
    );

  return {
    refresh: () => {
      model.refresh();
    },
    testState: async (options) => {
      if (testMode && Array.isArray(options?.expand)) {
        for (const wanted of options.expand) {
          if (typeof wanted !== 'string') {
            continue;
          }
          const element = model
            .fileElements()
            .find((file) => samePath(file.file, wanted, process.platform));
          if (element === undefined) {
            continue;
          }
          await view.reveal(element, { expand: true, select: false, focus: false });
          // The expansion event starts the computation; children() waits for it.
          await model.children(element);
        }
      }
      const shown = model.view();
      return {
        visible: view.visible,
        state: shown.state,
        ...(shown.baseProblem === undefined ? {} : { baseProblem: shown.baseProblem }),
        ...(view.message === undefined || view.message === '' ? {} : { message: view.message }),
        ...(view.description === undefined || view.description === ''
          ? {}
          : { description: view.description }),
        items: itemsOf(),
      };
    },
    dispose: () => {
      changes.dispose();
      for (const registration of registrations) {
        registration.dispose();
      }
      view.dispose();
      provider.dispose();
      model.dispose();
    },
  };
}
