// The hidden hearback._test.* commands of the integration and Restricted Mode tests (D19,
// ADR 017). None is contributed in package.json, so none appears in the Command Palette, and
// calling one does not activate the extension. Those that only report state are registered in
// every mode; those that act (show a document, drive the page, start, restart or probe the engine,
// reset its crash history) exist only in ExtensionMode.Test, which VS Code sets when it runs an
// extension's tests (--extensionTestsPath).
import * as vscode from 'vscode';
import type { ChangeTracker } from '../changes/changeTracker';
import { changeTrackerTestState, type ChangeTrackerTestOptions } from '../changes/testState';
import type { EngineService } from '../engine/engineService';
import type { ChangesTreeHandle, ChangesTreeTestOptions } from '../views/changesTree';
import type { GraphPanelHandle } from '../views/graphPanel';

/** The panel's recorded state and what the host shows (GraphPanelState & GraphControllerState). */
export const GRAPH_PANEL_STATE_COMMAND = 'hearback._test.graphPanelState';
/** The last setGraph message the host sent to the page (its document, target and serial). */
export const LAST_GRAPH_COMMAND = 'hearback._test.lastGraph';
/** The engine's state, such as idle or running; starts nothing. */
export const ENGINE_STATE_COMMAND = 'hearback._test.engineState';
/**
 * The change tracker's state. In ExtensionMode.Test only, { start: true } also acquires Git like a
 * view request does and waits for it to settle, and { baseOf, dirty } adds that file's base.
 */
export const CHANGE_TRACKER_STATE_COMMAND = 'hearback._test.changeTrackerState';

/**
 * The Changes view: its state, message, description and items, with the symbols of the files
 * computed so far. In ExtensionMode.Test only, { expand: [file, …] } first expands those files
 * as the user does (TreeView.reveal) and waits for their symbols, which runs diff/compare.
 */
export const CHANGES_TREE_COMMAND = 'hearback._test.changesTree';

/** Test mode only: shows a GraphDocument without the engine; returns its serial. */
export const SHOW_DOCUMENT_COMMAND = 'hearback._test.showDocument';
/**
 * Test mode only: sends a test action to the page (clickNode, setFilters, setViewport, export);
 * returns whether a page was there to receive it.
 */
export const WEBVIEW_ACTION_COMMAND = 'hearback._test.webviewAction';
/**
 * Test mode only (WP25): the page exports the shown graph as svg, png, mermaid or json, and the
 * host writes it to the given absolute path without a save dialog. Arguments (format, path,
 * timeoutMs?); returns {outcome, bytes?, reason?}.
 */
export const EXPORT_TO_COMMAND = 'hearback._test.exportTo';
/** Test mode only: kill tests reset it, so later suites get a usable engine. */
export const RESET_RESTART_POLICY_COMMAND = 'hearback._test.resetRestartPolicy';
/** Test mode only: restarts the engine without a notification; returns the engine's status. */
export const RESTART_ENGINE_COMMAND = 'hearback._test.restartEngine';
/** Test mode only: pings the engine, starting it if needed; returns its status. */
export const ENGINE_STATUS_COMMAND = 'hearback._test.engineStatus';
/** Test mode only: resolves an interpreter without asking, probing the candidates. */
export const RESOLVE_INTERPRETER_COMMAND = 'hearback._test.resolveInterpreter';
/**
 * Test mode only (WP24): compares the shown call graph with the language server, as the page's
 * "Compare with language server" does; returns the result once the panel shows it (null when the
 * panel shows no call graph, or a newer comparison or another view took over).
 */
export const COMPARE_WITH_LANGUAGE_SERVER_COMMAND = 'hearback._test.compareWithLanguageServer';

/** JSON-safe copies for the test commands (Error objects do not survive executeCommand). */
export function plain(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_key, inner: unknown) =>
      inner instanceof Error
        ? { ...Object.fromEntries(Object.entries(inner)), name: inner.name, message: inner.message }
        : inner,
    ),
  ) as unknown;
}

export interface TestCommandServices {
  readonly engine: EngineService;
  readonly changes: ChangeTracker;
  readonly panel: GraphPanelHandle;
  readonly changesTree: ChangesTreeHandle;
}

/** Registers the hidden test commands; the acting ones only in ExtensionMode.Test. */
export function registerTestCommands(
  context: vscode.ExtensionContext,
  services: TestCommandServices,
): vscode.Disposable {
  const testMode = context.extensionMode === vscode.ExtensionMode.Test;
  const { engine, changes, panel, changesTree } = services;
  const registrations = [
    vscode.commands.registerCommand(GRAPH_PANEL_STATE_COMMAND, () => panel.state()),
    vscode.commands.registerCommand(LAST_GRAPH_COMMAND, () => panel.controller.lastGraph()),
    vscode.commands.registerCommand(ENGINE_STATE_COMMAND, () => engine.state),
    vscode.commands.registerCommand(
      CHANGE_TRACKER_STATE_COMMAND,
      (options?: ChangeTrackerTestOptions) => changeTrackerTestState(changes, options, testMode),
    ),
    // The tree honors { expand } only in Test mode as well; outside it, the command only reports.
    vscode.commands.registerCommand(CHANGES_TREE_COMMAND, (options?: ChangesTreeTestOptions) =>
      changesTree.testState(testMode ? options : undefined),
    ),
  ];
  if (testMode) {
    registrations.push(
      vscode.commands.registerCommand(SHOW_DOCUMENT_COMMAND, (document: unknown) =>
        panel.showDocument(document),
      ),
      vscode.commands.registerCommand(WEBVIEW_ACTION_COMMAND, (action: unknown) =>
        panel.testAction(action),
      ),
      vscode.commands.registerCommand(
        EXPORT_TO_COMMAND,
        (format: unknown, file: unknown, timeoutMs?: unknown) =>
          panel.exportTo(format, file, timeoutMs),
      ),
      vscode.commands.registerCommand(RESET_RESTART_POLICY_COMMAND, () => {
        engine.resetRestartPolicy();
        const { state, recentCrashes } = engine.status();
        return { state, recentCrashes };
      }),
      vscode.commands.registerCommand(RESOLVE_INTERPRETER_COMMAND, async () =>
        plain(await engine.resolve({ interactive: false })),
      ),
      vscode.commands.registerCommand(ENGINE_STATUS_COMMAND, async () => {
        let pingMs: number | undefined;
        try {
          pingMs = await engine.ping({ interactive: false });
        } catch {
          // The failure is part of the status.
        }
        return plain({ ...engine.status(), pingMs });
      }),
      vscode.commands.registerCommand(RESTART_ENGINE_COMMAND, async () => {
        try {
          await engine.restart({ interactive: false });
        } catch {
          // The failure is part of the status.
        }
        return plain(engine.status());
      }),
      vscode.commands.registerCommand(
        COMPARE_WITH_LANGUAGE_SERVER_COMMAND,
        async () => (await panel.controller.compareWithLanguageServer()) ?? null,
      ),
    );
  }
  return vscode.Disposable.from(...registrations);
}
