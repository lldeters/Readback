import * as vscode from 'vscode';
import { ChangeTracker } from './changes/changeTracker';
import { VscodeGitSource, watchChangeSettings } from './changes/gitAccess';
import { changeTrackerTestState, type ChangeTrackerTestOptions } from './changes/testState';
import { AnalysisClient } from './engine/analysis/analysisClient';
import {
  FailureNotifications,
  vscodeRulesRestriction,
  vscodeSettings,
  watchAnalysisSettings,
} from './engine/analysis/editorAdapters';
import { registerEngineCommands } from './engine/commands';
import { EngineService } from './engine/engineService';
import { readChangeSettings } from './engine/settings';
import { rulesFileProblemText } from './views/diagnosticText';
import { registerGraphPanel } from './views/graphPanel';

/** Not contributed, Test mode only: kill tests reset it, so later suites get a usable engine. */
const RESET_RESTART_POLICY_COMMAND = 'hearback._test.resetRestartPolicy';
/**
 * Not contributed: the change tracker's state. In ExtensionMode.Test only, { start: true } also
 * acquires Git like a view request does and waits for it to settle, and { baseOf, dirty } adds
 * that file's base (D19: acting test hooks exist in Test mode only).
 */
const CHANGE_TRACKER_STATE_COMMAND = 'hearback._test.changeTrackerState';

let engine: EngineService | undefined;
let log: vscode.LogOutputChannel | undefined;

/** Activation only registers commands; the engine starts on first use (spec 2.6, 8). */
export function activate(context: vscode.ExtensionContext): void {
  // Not in context.subscriptions: VS Code disposes those synchronously while deactivate() is still
  // stopping the engine, and the engine logs until it has exited.
  log = vscode.window.createOutputChannel('Hearback', { log: true });
  const service = new EngineService(context, log);
  engine = service;
  // The one request layer of the views; creating it starts nothing.
  const analysis = new AnalysisClient({
    engine: service,
    settings: vscodeSettings,
    notifier: new FailureNotifications(log),
    log,
    rulesProblemText: rulesFileProblemText,
    rulesRestriction: vscodeRulesRestriction,
  });
  // Change detection; creating it acquires nothing, Git is reached on the first start() (D10).
  const git = new VscodeGitSource(log);
  const changes = new ChangeTracker({
    git,
    settings: (root) => readChangeSettings((key) => vscodeSettings.get(key, root)),
    log,
  });
  context.subscriptions.push(
    service,
    {
      dispose: () => {
        analysis.dispose();
      },
    },
    watchAnalysisSettings(analysis),
    git,
    {
      dispose: () => {
        changes.dispose();
      },
    },
    watchChangeSettings(changes),
    vscode.commands.registerCommand(
      CHANGE_TRACKER_STATE_COMMAND,
      (options?: ChangeTrackerTestOptions) =>
        changeTrackerTestState(
          changes,
          options,
          context.extensionMode === vscode.ExtensionMode.Test,
        ),
    ),
    registerEngineCommands(service, log),
    registerGraphPanel(context, log),
  );
  if (context.extensionMode === vscode.ExtensionMode.Test) {
    context.subscriptions.push(
      vscode.commands.registerCommand(RESET_RESTART_POLICY_COMMAND, () => {
        service.resetRestartPolicy();
        const { state, recentCrashes } = service.status();
        return { state, recentCrashes };
      }),
    );
  }
}

/** Stops the engine gracefully (shutdown, exit, kill after 2 s), then closes the log. */
export async function deactivate(): Promise<void> {
  try {
    await engine?.shutdown();
  } finally {
    engine = undefined;
    log?.dispose();
    log = undefined;
  }
}
