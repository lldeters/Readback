// The view state across hiding and showing the graph panel (WP23, P1-117) in the real webview:
// VS Code destroys the page of a hidden panel (no retainContextWhenHidden), so the page keeps its
// filters and viewport with setState and a new page reads them back with getState. The test sets
// both through the test hook hearback._test.webviewAction (as the filter menu and panning would),
// hides the panel behind an editor, shows it again and reads what the new page reports (viewState,
// test mode only).
import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { GraphDocument } from '../../src/shared/generated/graph';
import type { GraphPanelState, TestFilters, TestViewport } from '../../src/shared/webviewProtocol';
import { command, extension, waitFor } from './helpers';

async function panelState(): Promise<GraphPanelState> {
  return command<GraphPanelState>('hearback._test.graphPanelState');
}

/** A tab of the Hearback graph panel; VS Code prefixes the view type of extension panels. */
function isGraphTab(tab: vscode.Tab): boolean {
  return (
    tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith('hearback.graph')
  );
}

/** The engine's class anatomy of retrying_client.py with a node of its own (no cached layout). */
function uniqueDocument(): GraphDocument {
  const file = path.join(
    extension().extensionPath,
    'engine',
    'tests',
    'snapshots',
    'test_class_anatomy',
    'retrying_client.json',
  );
  const document = JSON.parse(readFileSync(file, 'utf8')) as GraphDocument;
  const id = `py:view_state_test.f${String(Date.now())}`;
  return { ...document, nodes: [...document.nodes, { id, kind: 'function', label: id }] };
}

/** Waits until the page reports a view state that satisfies `check`. */
async function reported(
  check: (state: NonNullable<GraphPanelState['viewState']>) => boolean,
  description: string,
): Promise<NonNullable<GraphPanelState['viewState']>> {
  return waitFor(
    async () => {
      const { viewState } = await panelState();
      return viewState !== undefined && check(viewState) ? viewState : undefined;
    },
    30_000,
    description,
  );
}

function sameViewport(a: TestViewport | null, b: TestViewport): boolean {
  return (
    a !== null &&
    Math.abs(a.x - b.x) < 0.01 &&
    Math.abs(a.y - b.y) < 0.01 &&
    Math.abs(a.zoom - b.zoom) < 1e-6
  );
}

suite('View state', function () {
  this.timeout(120_000);

  test('hiding and showing the panel keeps the filters and the viewport (P1-117)', async () => {
    await command('hearback.openGraphView');
    await waitFor(
      async () => ((await panelState()).ready ? true : undefined),
      30_000,
      'the graph view to report ready',
    );
    const before = (await panelState()).layouts;
    await command('hearback._test.showDocument', uniqueDocument());
    await waitFor(
      async () => ((await panelState()).layouts > before ? true : undefined),
      30_000,
      'the first layout',
    );

    const filters: TestFilters = {
      showPrivate: true,
      showDunder: false,
      hiddenEdgeKinds: ['reads'],
      minConfidence: 'inferred',
      changedOnly: false,
    };
    assert.strictEqual(
      await command<boolean>('hearback._test.webviewAction', { kind: 'setFilters', filters }),
      true,
    );
    await reported(
      (state) => JSON.stringify(state.filters) === JSON.stringify(filters),
      'the page to report the filters',
    );
    const viewport: TestViewport = { x: 37, y: -21, zoom: 0.8 };
    assert.strictEqual(
      await command<boolean>('hearback._test.webviewAction', { kind: 'setViewport', viewport }),
      true,
    );
    await reported(
      (state) => sameViewport(state.viewport, viewport),
      'the page to report the viewport',
    );
    // The page saves a change of the view state at most every 500 ms (SAVE_INTERVAL_MS), without
    // waiting for idle time, so at most 500 ms after the change. The save the page attempts when
    // it is hidden does not reach VS Code 1.149, so the test waits twice the interval and then
    // hides the panel: a save that waited for idle time (up to 1.5 s) would fail it.
    await new Promise((resolve) => setTimeout(resolve, 1000));

    // An editor in front of the panel hides it; VS Code destroys its page.
    const group = vscode.window.tabGroups.all.find((candidate) => candidate.tabs.some(isGraphTab));
    assert.ok(group, 'the graph panel has a tab');
    const file = vscode.Uri.file(path.join(extension().extensionPath, 'package.json'));
    await vscode.window.showTextDocument(file, { viewColumn: group.viewColumn, preview: false });
    await waitFor(
      async () => ((await panelState()).ready ? undefined : true),
      10_000,
      'the hidden panel to lose its page',
    );

    // Shown again: a new page, which restores both from the state VS Code kept.
    await command('hearback.openGraphView');
    const restored = await reported(
      (state) => sameViewport(state.viewport, viewport),
      'the new page to restore the viewport',
    );
    assert.deepStrictEqual(restored.filters, filters);
    const state = await panelState();
    assert.strictEqual(state.ready, true);
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);

    const editors = vscode.window.tabGroups.all
      .flatMap((candidate) => candidate.tabs)
      .filter(
        (tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === file.fsPath,
      );
    await vscode.window.tabGroups.close(editors);
  });
});
