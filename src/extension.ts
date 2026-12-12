import * as vscode from 'vscode';
import { ChangeTracker } from './changes/changeTracker';
import { VscodeGitSource, watchChangeSettings } from './changes/gitAccess';
import { AnalysisClient } from './engine/analysis/analysisClient';
import {
  FailureNotifications,
  vscodeRulesRestriction,
  vscodeSettings,
  watchAnalysisSettings,
} from './engine/analysis/editorAdapters';
import { IndexFilesRequest } from './engine/analysis/requests';
import { WorkspaceIndexer } from './engine/analysis/workspaceIndexer';
import { registerEngineCommands } from './engine/commands';
import { EngineService } from './engine/engineService';
import { readChangeSettings } from './engine/settings';
import { registerTestCommands } from './testing/testCommands';
import { registerChangesTree } from './views/changesTree';
import { registerCodeLenses } from './views/codeLens';
import { registerViewCommands } from './views/commands';
import { rulesFileProblemText } from './views/diagnosticText';
import { registerGraphPanel } from './views/graphPanel';

let engine: EngineService | undefined;
let log: vscode.LogOutputChannel | undefined;

/**
 * Activation (on the first Python document, on a contributed command or on the Changes view) only
 * registers commands, listeners, the CodeLens provider and the Changes view; the engine starts on
 * first use, Git on the first view request or once the Changes view is shown (spec 2.6, 8, D10).
 */
export function activate(context: vscode.ExtensionContext): void {
  // Not in context.subscriptions: VS Code disposes those synchronously while deactivate() is still
  // stopping the engine, and the engine logs until it has exited.
  log = vscode.window.createOutputChannel('Hearback', { log: true });
  const service = new EngineService(context, log);
  engine = service;
  // The one request layer of the views; creating it starts nothing.
  const notifier = new FailureNotifications(log);
  const analysis = new AnalysisClient({
    engine: service,
    settings: vscodeSettings,
    notifier,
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
  const version = (context.extension.packageJSON as { readonly version?: unknown }).version;
  const panel = registerGraphPanel(context, log, {
    analysis,
    indexer: new WorkspaceIndexer(analysis, IndexFilesRequest),
    changes,
    notifier,
    engineVersion: typeof version === 'string' ? version : '0.0.0',
  });
  // The Changes view acquires Git once it is shown; only an expansion or Refresh runs the engine.
  const changesTree = registerChangesTree(
    panel.controller,
    { tracker: changes, analysis },
    log,
    context.extensionMode === vscode.ExtensionMode.Test,
  );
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
    registerEngineCommands(service, log),
    panel,
    changesTree,
    registerViewCommands(panel.controller, changesTree, log),
    // The Visualize lenses come from the host scanner; only a click starts the engine (D10).
    registerCodeLenses(panel.controller, log),
    registerTestCommands(context, { engine: service, changes, panel, changesTree }),
  );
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
