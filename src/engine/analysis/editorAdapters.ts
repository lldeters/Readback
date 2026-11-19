// The editor side of the analysis layer: settings, the workspace's Python files, dirty documents,
// configuration changes and the one notification of a failed user action. Thin adapters over the
// vscode API; the logic lives in the vscode-free modules next to this one.
import * as vscode from 'vscode';
import { MANAGE_TRUST_COMMAND } from '../failureUi';
import { describeFailure, describeRequestFailure } from '../messages';
import { SETTING_SECTION } from '../settings';
import type { AnalysisClient, FailureNotifier, SettingsSource } from './analysisClient';
import type { AnalysisFailure } from './failureState';
import { MAX_FILES_PER_ROOT, selectPythonFiles, type DirtyDocument, type FileSet } from './fileSet';

/**
 * findFiles results before filtering. Generous, because environments and dependencies that
 * files.exclude does not hide are only filtered afterwards; it bounds time and memory in huge
 * folders.
 */
const MAX_FIND_RESULTS = 20 * MAX_FILES_PER_ROOT;

/** hearback.* settings; resource-scoped ones (the rules file) for the given folder. */
export const vscodeSettings: SettingsSource = {
  get: (key, folder) =>
    vscode.workspace
      .getConfiguration(SETTING_SECTION, folder === undefined ? undefined : vscode.Uri.file(folder))
      .get<unknown>(key),
};

/** Makes open views request again when an analysis setting changes, without a reload. */
export function watchAnalysisSettings(client: AnalysisClient): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((event) => {
    client.configurationChanged((setting) => event.affectsConfiguration(setting));
  });
}

/**
 * The Python files of a workspace folder: findFiles honors files.exclude, then environments,
 * dependencies, build output and hidden directories are filtered out, at most 5,000 files.
 */
export async function findPythonFiles(
  folder: vscode.WorkspaceFolder,
  token?: vscode.CancellationToken,
): Promise<FileSet> {
  // Without an exclude argument, findFiles applies files.exclude (but not search.exclude).
  const found = await vscode.workspace.findFiles(
    new vscode.RelativePattern(folder, '**/*.py'),
    undefined,
    MAX_FIND_RESULTS,
    token,
  );
  return selectPythonFiles(
    folder.uri.fsPath,
    found.filter((uri) => uri.scheme === 'file').map((uri) => uri.fsPath),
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
        // A broken installation (engine files, protocol) does not get better by retrying.
        if (retry && failure.engineFailure === undefined) {
          actions.push(again);
        }
        break;
    }
    actions.push(showLog);
    const choice = await vscode.window.showErrorMessage(
      describeAnalysisFailure(failure),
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
