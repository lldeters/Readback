// The Show commands of the graph panel (P1-091, P1-092, ADR 017) and Refresh Changes. They run
// from the Command Palette (no argument), the editor's and the Explorer's Hearback submenu (the
// document's Uri; the Explorer's Uri and its selection) and the Changes tree (a SymbolReference),
// read the editor, the selection and the user's Quick Pick choices, and hand a plain target to the
// panel controller (graphController.ts), which analyzes it. Only files on disk are analyzed, and
// no stub file (.pyi): each entry point says so in an information message instead (D20).
import path from 'node:path';
import * as vscode from 'vscode';
import { ENGINE_FILE_LIMIT } from '../engine/analysis/fileSet';
import { readRulesFile } from '../engine/analysis/rulesFile';
import type { TextPosition } from '../shared/generated/engineProtocol';
import { notificationText } from '../shared/text';
import type { PanelView } from '../shared/webviewProtocol';
import type { GraphController } from './graphController';
import { scanPythonDefinitions, type PythonDefinition } from './pythonDefinitions';
import {
  DEFINITION_KINDS,
  definitionChoices,
  functionAt,
  isStubFile,
  isSymbolReference,
  rootOf,
  scopesIn,
  type GraphTarget,
} from './targets';

/** The Show commands, one per view the Command Palette offers (the state matrix is a page view). */
export const SHOW_COMMANDS = {
  classAnatomy: 'hearback.showClassAnatomy',
  callGraph: 'hearback.showCallGraph',
  controlFlow: 'hearback.showControlFlow',
  moduleGraph: 'hearback.showModuleGraph',
} as const satisfies Partial<Record<PanelView, string>>;

export type ShowView = keyof typeof SHOW_COMMANDS;

/** Hearback: Refresh Changes. */
export const REFRESH_CHANGES_COMMAND = 'hearback.refreshChanges';

/** The local workspace folders, as paths: the roots of targets (also of the CodeLenses'). */
export function workspaceFolderPaths(): string[] {
  return (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => folder.uri.fsPath);
}

/**
 * Says that 0.1.0 shows no stub file (D20, owner decision of 2026-12-15): VS Code opens .pyi files
 * as Python, so the Command Palette, a keybinding or another extension can still ask for one.
 */
export function showStubFileMessage(): void {
  void vscode.window.showInformationMessage(
    vscode.l10n.t('Hearback does not support stub files (.pyi) in this version.'),
  );
}

function positionOf(position: vscode.Position): TextPosition {
  return { line: position.line, character: position.character };
}

async function isDirectory(uri: vscode.Uri): Promise<boolean> {
  try {
    const stat = await vscode.workspace.fs.stat(uri);
    return (stat.type & vscode.FileType.Directory) !== 0;
  } catch {
    return false;
  }
}

/**
 * The definitions of a file: of its open document, else of its saved text read with the bounded
 * reader. Undefined above the engine's limit or when the file cannot be read: the engine then
 * reports why.
 */
async function definitionsOf(file: string): Promise<PythonDefinition[] | undefined> {
  const open = vscode.workspace.textDocuments.find(
    (document) => document.uri.scheme === 'file' && document.uri.fsPath === file,
  );
  let text = open?.getText();
  if (text === undefined) {
    const read = await readRulesFile(file);
    text = 'text' in read ? read.text : undefined;
  }
  if (text === undefined || Buffer.byteLength(text, 'utf8') > ENGINE_FILE_LIMIT) {
    return undefined;
  }
  return scanPythonDefinitions(text);
}

/**
 * Registers the Show commands and Refresh Changes. changes refreshes the change tracker and the
 * Changes view (src/views/changesTree.ts).
 */
export function registerViewCommands(
  controller: GraphController,
  changes: { refresh(): void },
  log: vscode.LogOutputChannel,
): vscode.Disposable {
  // Targets resolve asynchronously (a stat, a file read, a Quick Pick): the command the user ran
  // last wins, even when an earlier one resolves after it.
  let invocations = 0;
  const show = (view: ShowView) => async (argument?: unknown, selection?: unknown) => {
    const invocation = ++invocations;
    try {
      const target = await targetOf(view, argument, selection, controller);
      if (target !== undefined && invocation === invocations) {
        controller.show(target);
      }
    } catch (error) {
      log.error(`Hearback: showing the ${view} failed: ${String(error)}`);
    }
  };
  return vscode.Disposable.from(
    ...(Object.entries(SHOW_COMMANDS) as [ShowView, string][]).map(([view, command]) =>
      vscode.commands.registerCommand(command, show(view)),
    ),
    vscode.commands.registerCommand(REFRESH_CHANGES_COMMAND, () => {
      // A user action: acquires Git if needed, then recomputes every repository's changes and the
      // symbols of the files expanded in the Changes view; an open panel analyzes again when the
      // changes differ (ChangeTracker.onDidChange).
      changes.refresh();
    }),
  );
}

/** The target of a Show command for its arguments, or undefined when there is none to show. */
async function targetOf(
  view: ShowView,
  argument: unknown,
  selection: unknown,
  controller: GraphController,
): Promise<GraphTarget | undefined> {
  const folders = workspaceFolderPaths();
  if (isSymbolReference(argument)) {
    // A symbol of the Changes tree, ghosts included. The tree lists .py files only.
    if (isStubFile(argument.file)) {
      showStubFileMessage();
      return undefined;
    }
    const root = rootOf(argument.file, folders);
    return view === 'moduleGraph'
      ? { view, root, file: argument.file }
      : { view, root, file: argument.file, symbol: argument.nodeId };
  }
  if (argument instanceof vscode.Uri) {
    return targetOfUri(view, argument, selection, folders);
  }
  // The Command Palette: the active editor, else what the panel shows, else a folder.
  const editor = vscode.window.activeTextEditor;
  if (editor !== undefined && editor.document.uri.scheme !== 'file' && view === 'moduleGraph') {
    // An untitled document, a git: version or the output names no folder; the module graph needs
    // no file.
    const root = await pickFolder(folders);
    return root === undefined ? undefined : { view, root };
  }
  if (editor !== undefined) {
    const { document } = editor;
    if (document.uri.scheme !== 'file') {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Hearback shows only Python files that are saved on disk.'),
      );
      return undefined;
    }
    if (isStubFile(document.uri.fsPath)) {
      // Not even the module graph: it reads .py files only, so it could not focus the stub.
      showStubFileMessage();
      return undefined;
    }
    return targetOfFile(view, document.uri.fsPath, positionOf(editor.selection.active), folders);
  }
  const current = controller.target;
  if (current !== undefined) {
    // The graph panel has the focus: another view of what it shows, as its view switcher does.
    return controller.switchView(view);
  }
  if (view === 'moduleGraph') {
    const root = await pickFolder(folders);
    return root === undefined ? undefined : { view, root };
  }
  void vscode.window.showInformationMessage(
    vscode.l10n.t('Open a Python file to show its class anatomy, call graph or control flow.'),
  );
  return undefined;
}

/** The target of a Show command from the editor's or the Explorer's context menu. */
async function targetOfUri(
  view: ShowView,
  uri: vscode.Uri,
  selection: unknown,
  folders: readonly string[],
): Promise<GraphTarget | undefined> {
  if (uri.scheme !== 'file') {
    void vscode.window.showInformationMessage(
      vscode.l10n.t('Hearback shows only Python files that are saved on disk.'),
    );
    return undefined;
  }
  if (isStubFile(uri.fsPath)) {
    // The submenus leave stub files out; a keybinding or another extension may still pass one.
    showStubFileMessage();
    return undefined;
  }
  const folder = await isDirectory(uri);
  if (view === 'moduleGraph') {
    // Stub files in a wider selection are left out: the module graph has no module for them.
    const selected = (Array.isArray(selection) ? selection : [uri]).filter(
      (entry): entry is vscode.Uri =>
        entry instanceof vscode.Uri && entry.scheme === 'file' && !isStubFile(entry.fsPath),
    );
    const root = rootOf(uri.fsPath, folders);
    if (root === '' || (selected.length <= 1 && !folder)) {
      // A file: the whole folder, focused on its module.
      return { view, root, file: uri.fsPath };
    }
    const scopes = scopesIn(
      root,
      selected.map((entry) => entry.fsPath),
    );
    return {
      view,
      root,
      ...(folder ? {} : { file: uri.fsPath }),
      ...(scopes.length === 0 ? {} : { scopes }),
    };
  }
  if (folder) {
    // The submenu offers only the module graph for folders.
    return undefined;
  }
  // The editor's context menu passes the document of the active editor: its cursor counts. The
  // Explorer passes its selection too, and a file chosen there has no cursor, even when it is open.
  const editor = vscode.window.activeTextEditor;
  const position =
    !Array.isArray(selection) && editor?.document.uri.toString() === uri.toString()
      ? positionOf(editor.selection.active)
      : undefined;
  return targetOfFile(view, uri.fsPath, position, folders);
}

/**
 * The target of a view of a file: the class anatomy at the cursor; the call graph and the control
 * flow of the function at the cursor, otherwise of the one the user picks; the module graph of the
 * file's folder, focused on its module.
 */
async function targetOfFile(
  view: ShowView,
  file: string,
  position: TextPosition | undefined,
  folders: readonly string[],
): Promise<GraphTarget | undefined> {
  const root = rootOf(file, folders);
  switch (view) {
    case 'classAnatomy':
      return { view, root, file, ...(position === undefined ? {} : { position }) };
    case 'moduleGraph':
      return { view, root, file };
    case 'callGraph':
    case 'controlFlow': {
      const definitions = await definitionsOf(file);
      if (definitions === undefined) {
        // Unreadable or too large: the engine reports it.
        return { view, root, file, position: position ?? { line: 0, character: 0 } };
      }
      if (position !== undefined && functionAt(definitions, position, view) !== undefined) {
        return { view, root, file, position };
      }
      const choices = definitionChoices(definitions, DEFINITION_KINDS[view]);
      if (choices.length === 0) {
        // The file's name is the workspace's: never a link in the notification.
        void vscode.window.showInformationMessage(
          notificationText(
            vscode.l10n.t('{0} has no function or method to show.', path.basename(file)),
          ),
        );
        return undefined;
      }
      const picked = await vscode.window.showQuickPick(
        choices.map((choice) => ({ label: choice.label, choice })),
        {
          placeHolder:
            view === 'callGraph'
              ? vscode.l10n.t('Select the function or method whose call graph to show')
              : vscode.l10n.t('Select the function or method whose control flow to show'),
        },
      );
      return picked === undefined
        ? undefined
        : { view, root, file, position: picked.choice.definition.selectionRange.start };
    }
  }
}

/** The workspace folder of a module graph: the only one, or the one the user picks. */
async function pickFolder(folders: readonly string[]): Promise<string | undefined> {
  if (folders.length === 0) {
    void vscode.window.showInformationMessage(
      vscode.l10n.t('The module graph needs a workspace folder. Open a folder first.'),
    );
    return undefined;
  }
  if (folders.length === 1) {
    return folders[0];
  }
  const picked = await vscode.window.showWorkspaceFolderPick({
    placeHolder: vscode.l10n.t('Select the workspace folder whose module graph to show'),
  });
  return picked?.uri.scheme === 'file' ? picked.uri.fsPath : undefined;
}
