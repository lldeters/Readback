// The editor side of the analysis layer: settings, the workspace's Python files, dirty documents,
// configuration changes and the one notification of a failed user action. Thin adapters over the
// vscode API; the logic lives in the vscode-free modules next to this one.
import * as vscode from 'vscode';
import { notificationText } from '../../shared/text';
import { MANAGE_TRUST_COMMAND } from '../failureUi';
import { describeFailure, describeRequestFailure } from '../messages';
import type { Logger } from '../../util/log';
import { SETTING_SECTION } from '../settings';
import type { AnalysisClient, FailureNotifier, SettingsSource } from './analysisClient';
import type { AnalysisFailure } from './failureState';
import type { RulesFileRestriction } from './rulesFile';
import {
  EXCLUDED_DIRECTORIES,
  MAX_FILES_PER_ROOT,
  selectPythonFiles,
  type DirtyDocument,
  type FileSet,
} from './fileSet';

/**
 * findFiles results before filtering. Generous, because directories such as build or venv are
 * filtered afterwards (only those that are no package); it bounds time and memory in huge folders.
 */
export const MAX_FIND_RESULTS = 20 * MAX_FILES_PER_ROOT;

/**
 * What findFiles leaves out: the files inside hidden directories and inside EXCLUDED_DIRECTORIES,
 * at any depth, so that ripgrep does not walk environments and their files cannot push the
 * folder's own files beyond MAX_FIND_RESULTS. Hidden files themselves stay (the trailing '/**\/*'
 * needs a path below the directory). VS Code's globs do not nest braces.
 */
export const FIND_EXCLUDE = `**/{.*,${EXCLUDED_DIRECTORIES.filter((name) => !name.startsWith('.')).join(',')}}/**/*`;

/** hearback.* settings; resource-scoped ones (the rules file) for the given folder. */
export const vscodeSettings: SettingsSource = {
  get: (key, folder) =>
    vscode.workspace
      .getConfiguration(SETTING_SECTION, folder === undefined ? undefined : vscode.Uri.file(folder))
      .get<unknown>(key),
};

/**
 * Restricted Mode: the workspace folders, inside which a rules file is ignored, as is a relative
 * rules-file path (ADR 014). Undefined while the workspace is trusted.
 */
export function vscodeRulesRestriction(): RulesFileRestriction | undefined {
  if (vscode.workspace.isTrusted) {
    return undefined;
  }
  // The local folders, as interpreter/sources.ts's workspaceFolderPaths() (not imported: it loads
  // @vscode/python-extension).
  const folders = (vscode.workspace.workspaceFolders ?? [])
    .filter((folder) => folder.uri.scheme === 'file')
    .map((folder) => folder.uri.fsPath);
  return { workspaceFolders: folders };
}

/** Makes open views request again when an analysis setting changes, without a reload. */
export function watchAnalysisSettings(client: AnalysisClient): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((event) => {
    client.configurationChanged((setting) => event.affectsConfiguration(setting));
  });
}

/**
 * The Python files of a workspace folder: findFiles honors files.exclude and FIND_EXCLUDE, then
 * selectPythonFiles filters environments and build output and caps the set at 5,000 files. A
 * search that reached MAX_FIND_RESULTS may have missed files: the set is marked capped.
 */
export async function findPythonFiles(
  folder: vscode.WorkspaceFolder,
  options: { readonly token?: vscode.CancellationToken; readonly log?: Logger } = {},
): Promise<FileSet> {
  // A string exclude keeps files.exclude: findFiles drops the default excludes only for null
  // (extHostWorkspace.findFiles, the same in release/1.85, 1.94 and 1.105). search.exclude and
  // .gitignore do not apply.
  const found = await vscode.workspace.findFiles(
    new vscode.RelativePattern(folder, '**/*.py'),
    FIND_EXCLUDE,
    MAX_FIND_RESULTS,
    options.token,
  );
  const searchLimited = found.length >= MAX_FIND_RESULTS;
  if (searchLimited) {
    options.log?.warn(
      `The file search in ${folder.uri.fsPath} stopped at ${String(MAX_FIND_RESULTS)} results; some Python files may be missing from the workspace-wide views.`,
    );
  }
  return selectPythonFiles(
    folder.uri.fsPath,
    found.filter((uri) => uri.scheme === 'file').map((uri) => uri.fsPath),
    { searchLimited },
  );
}

/** Open Python documents with unsaved changes: only these are sent as overlays. */
export function dirtyDocuments(): DirtyDocument[] {
  return vscode.workspace.textDocuments
    .filter(
      (document) =>
        document.isDirty && document.uri.scheme === 'file' && document.languageId === 'python',
    )
    .map((document) => ({ file: document.uri.fsPath, text: document.getText() }));
}

/** The localized headline of a failure, for notifications and banner details. */
export function describeAnalysisFailure(failure: AnalysisFailure): string {
  if (failure.engineFailure) {
    return describeFailure(failure.engineFailure);
  }
  switch (failure.kind) {
    case 'timeout':
      return failure.timeoutMs === undefined
        ? vscode.l10n.t('The Hearback analysis did not finish in time.')
        : vscode.l10n.t(
            'The Hearback analysis did not finish within {0} ms (hearback.engine.timeoutMs).',
            failure.timeoutMs,
          );
    case 'crashed':
      return vscode.l10n.t('The Hearback engine stopped during the analysis.');
    case 'cancelled':
      return vscode.l10n.t('The Hearback analysis was cancelled.');
    case 'noInterpreter':
    case 'crashLoop':
    case 'engineError':
      if (failure.tooLarge) {
        return vscode.l10n.t(
          'The Hearback analysis was not sent: the request takes {0} bytes, more than the limit of {1} bytes.',
          failure.tooLarge.bytes,
          failure.tooLarge.limit,
        );
      }
      return failure.requestFailure
        ? vscode.l10n.t(
            'The Hearback analysis failed: {0}',
            describeRequestFailure(failure.requestFailure),
          )
        : vscode.l10n.t('The Hearback analysis failed: {0}', failure.message);
  }
}

/** Shows the one notification of a failed user action, with the actions that can fix it. */
export class FailureNotifications implements FailureNotifier {
  constructor(private readonly log: vscode.LogOutputChannel) {}

  notify(failure: AnalysisFailure, retry: (() => void) | undefined): void {
    void this.show(failure, retry).catch((error: unknown) => {
      this.log.error(`Notification failed: ${String(error)}`);
    });
  }

  private async show(failure: AnalysisFailure, retry: (() => void) | undefined): Promise<void> {
    const select = vscode.l10n.t('Select Interpreter…');
    const manageTrust = vscode.l10n.t('Manage Workspace Trust');
    const restart = vscode.l10n.t('Restart Engine');
    const again = vscode.l10n.t('Retry');
    const showLog = vscode.l10n.t('Show Log');
    const actions: string[] = [];
    switch (failure.kind) {
      case 'noInterpreter':
        actions.push(select, ...(vscode.workspace.isTrusted ? [] : [manageTrust]));
        break;
      case 'crashLoop':
        actions.push(restart);
        break;
      case 'crashed':
      case 'timeout':
      case 'cancelled':
        if (retry) {
          actions.push(again);
        }
        break;
      case 'engineError':
        // A broken installation (engine files, protocol) does not get better by retrying, nor
        // does a request that is too large to send.
        if (retry && failure.engineFailure === undefined && failure.tooLarge === undefined) {
          actions.push(again);
        }
        break;
    }
    actions.push(showLog);
    // Paths and engine output are the workspace's: never a link in the notification.
    const choice = await vscode.window.showErrorMessage(
      notificationText(describeAnalysisFailure(failure)),
      ...actions,
    );
    if (choice === select) {
      await vscode.commands.executeCommand('hearback.selectInterpreter');
    } else if (choice === manageTrust) {
      await vscode.commands.executeCommand(MANAGE_TRUST_COMMAND);
    } else if (choice === restart) {
      await vscode.commands.executeCommand('hearback.restartEngine');
    } else if (choice === again) {
      retry?.();
    } else if (choice === showLog) {
      this.log.show();
    }
  }
}
