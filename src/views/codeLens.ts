// The CodeLens "Visualize" (P1-089, P1-090, P1-121, D10, D22, D23, ADR 017): one lens over every
// class, function and method of a Python file on disk (not of a stub file, D20), nested functions
// included, on the first line of the definition's range, which starts at its first decorator. The
// lenses come from the host scanner (pythonDefinitions.ts) and never from the engine: showing them
// starts nothing. Only a click does, through the hidden command hearback.visualize, which hands the
// panel controller a target like the Show commands do:
// - a class: its class anatomy, focused on the class;
// - a method or a property: the class anatomy focused on its row;
// - a module-level or nested function: its control flow.
// hearback.codeLens.enabled is read every time VS Code asks for lenses, and a change of it makes
// VS Code ask again. The logic sits in functions that do not use the VS Code API (lensesOf,
// visualizeTarget); the provider and the registration only adapt them.
import * as vscode from 'vscode';
import { ENGINE_FILE_LIMIT, utf8Length } from '../engine/analysis/fileSet';
import { CODE_LENS_SETTING, SETTING_SECTION, readCodeLensEnabled } from '../engine/settings';
import type { TextPosition } from '../shared/generated/engineProtocol';
import { samePath } from '../shared/pathKey';
import { showStubFileMessage, workspaceFolderPaths } from './commands';
import type { GraphController } from './graphController';
import {
  scanPythonDefinitions,
  type PythonDefinition,
  type PythonDefinitionKind,
} from './pythonDefinitions';
import { isStubFile, rootOf, type GraphTarget } from './targets';

/** Hidden (not contributed): the command of every lens. */
export const VISUALIZE_COMMAND = 'hearback.visualize';

/**
 * Python documents on disk only: untitled documents and notebook cells are not analyzed (D20).
 * VS Code opens stub files (.pyi) as Python too; the provider leaves them out (isStubFile).
 */
export const CODE_LENS_SELECTOR: vscode.DocumentFilter = { language: 'python', scheme: 'file' };

/** The views a lens opens. */
export type LensView = 'classAnatomy' | 'controlFlow';

/**
 * What a lens's click shows, as the argument of hearback.visualize: plain data, checked like any
 * command argument (isVisualizeArgument), since anyone can run a command.
 */
export interface VisualizeArgument {
  /** Absolute path of the document the lens is in. */
  readonly file: string;
  readonly view: LensView;
  /** The definition's local id (PythonDefinition.localId), to find it again after edits. */
  readonly localId: string;
  /** The start of the definition's name when VS Code asked for the lens. */
  readonly position: TextPosition;
}

/** A lens of a text: its line and what its click shows. */
export interface Lens {
  /** The first line of the definition's range: its first decorator, else its keyword (D22). */
  readonly line: number;
  readonly kind: PythonDefinitionKind;
  readonly argument: VisualizeArgument;
}

/** The view a definition's lens opens (D23). */
export function lensView(kind: PythonDefinitionKind): LensView {
  return kind === 'function' ? 'controlFlow' : 'classAnatomy';
}

/**
 * Whether a text is larger than the engine accepts (ENGINE_FILE_LIMIT bytes in UTF-8): no view
 * could show its definitions (the engine reports file-too-large), so it gets no lenses, and the
 * scanner does not run over it while the user types.
 */
export function tooLargeForLenses(text: string): boolean {
  // A UTF-16 code unit takes at least one byte in UTF-8: count the bytes only when it may matter.
  return text.length > ENGINE_FILE_LIMIT || utf8Length(text) > ENGINE_FILE_LIMIT;
}

/** The lenses of a Python text, one per definition in the scanner's order (P1-089). */
export function lensesOf(file: string, text: string): Lens[] {
  if (tooLargeForLenses(text)) {
    return [];
  }
  return scanPythonDefinitions(text).map((definition) => ({
    line: definition.range.start.line,
    kind: definition.kind,
    argument: argumentOf(file, definition),
  }));
}

function argumentOf(file: string, definition: PythonDefinition): VisualizeArgument {
  const { line, character } = definition.selectionRange.start;
  return {
    file,
    view: lensView(definition.kind),
    localId: definition.localId,
    position: { line, character },
  };
}

function isPosition(value: unknown): value is TextPosition {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { line, character } = value as Record<string, unknown>;
  return (
    typeof line === 'number' &&
    Number.isSafeInteger(line) &&
    line >= 0 &&
    typeof character === 'number' &&
    Number.isSafeInteger(character) &&
    character >= 0
  );
}

/** Whether a command argument is a lens's argument. */
export function isVisualizeArgument(value: unknown): value is VisualizeArgument {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const { file, view, localId, position } = value as Record<string, unknown>;
  return (
    typeof file === 'string' &&
    file !== '' &&
    (view === 'classAnatomy' || view === 'controlFlow') &&
    typeof localId === 'string' &&
    isPosition(position)
  );
}

/**
 * The target of a lens's click. VS Code moves a lens with the edits above it but not the
 * arguments of its command, so the definition is looked up again by its local id in the
 * document's current text (when it is open) and its name's position taken from there; a
 * definition that is gone, or now opens another view, keeps the position the lens was made with,
 * and the engine shows what is there. The folder is the innermost workspace folder that holds the
 * file, '' outside every folder (targets.ts).
 */
export function visualizeTarget(
  argument: VisualizeArgument,
  text: string | undefined,
  folders: readonly string[],
  platform: NodeJS.Platform = process.platform,
): GraphTarget {
  let position = argument.position;
  if (text !== undefined && !tooLargeForLenses(text)) {
    const current = scanPythonDefinitions(text).find(
      (definition) =>
        definition.localId === argument.localId && lensView(definition.kind) === argument.view,
    );
    if (current !== undefined) {
      const { line, character } = current.selectionRange.start;
      position = { line, character };
    }
  }
  return {
    view: argument.view,
    root: rootOf(argument.file, folders, platform),
    file: argument.file,
    position,
  };
}

/** The lens's hover text, by the kind of definition. */
function tooltipOf(kind: PythonDefinitionKind): string {
  switch (kind) {
    case 'class':
      return vscode.l10n.t('Show the class anatomy of this class');
    case 'method':
      return vscode.l10n.t('Show this method in the class anatomy of its class');
    case 'property':
      return vscode.l10n.t('Show this property in the class anatomy of its class');
    case 'function':
      return vscode.l10n.t('Show the control flow of this function');
  }
}

/**
 * The lens provider. It reads the document's text and the setting only, so VS Code can ask as
 * often as it likes: nothing reaches the engine, Git or the file system.
 */
export class VisualizeLensProvider implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changed.event;

  constructor(private readonly enabled: () => boolean) {}

  /** hearback.codeLens.enabled changed: VS Code asks for every document's lenses again. */
  settingChanged(): void {
    this.changed.fire();
  }

  provideCodeLenses(
    document: vscode.TextDocument,
    token?: vscode.CancellationToken,
  ): vscode.CodeLens[] {
    if (
      document.uri.scheme !== 'file' ||
      isStubFile(document.uri.fsPath) ||
      token?.isCancellationRequested === true
    ) {
      return [];
    }
    if (!this.enabled()) {
      return [];
    }
    const title = vscode.l10n.t('Visualize');
    return lensesOf(document.uri.fsPath, document.getText()).map(
      (lens) =>
        new vscode.CodeLens(new vscode.Range(lens.line, 0, lens.line, 0), {
          title,
          tooltip: tooltipOf(lens.kind),
          command: VISUALIZE_COMMAND,
          arguments: [lens.argument],
        }),
    );
  }

  dispose(): void {
    this.changed.dispose();
  }
}

/**
 * Registers the lens provider for Python files on disk, hearback.visualize and the listener of
 * hearback.codeLens.enabled. Registering starts nothing (D10).
 */
export function registerCodeLenses(
  controller: Pick<GraphController, 'show'>,
  log: Pick<vscode.LogOutputChannel, 'debug' | 'error'>,
): vscode.Disposable {
  const provider = new VisualizeLensProvider(() =>
    readCodeLensEnabled((key) => vscode.workspace.getConfiguration(SETTING_SECTION).get(key)),
  );
  return vscode.Disposable.from(
    provider,
    vscode.languages.registerCodeLensProvider(CODE_LENS_SELECTOR, provider),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(CODE_LENS_SETTING)) {
        provider.settingChanged();
      }
    }),
    vscode.commands.registerCommand(VISUALIZE_COMMAND, (argument: unknown) => {
      if (!isVisualizeArgument(argument)) {
        log.debug('Hearback: Visualize got no CodeLens argument; nothing to show.');
        return;
      }
      if (isStubFile(argument.file)) {
        // No lens leads there, but anyone can run the command.
        showStubFileMessage();
        return;
      }
      try {
        const open = vscode.workspace.textDocuments.find(
          (document) =>
            document.uri.scheme === 'file' &&
            samePath(document.uri.fsPath, argument.file, process.platform),
        );
        controller.show(visualizeTarget(argument, open?.getText(), workspaceFolderPaths()));
      } catch (error) {
        log.error(`Hearback: showing a CodeLens target failed: ${String(error)}`);
      }
    }),
  );
}
