import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { GraphDocument } from '../../src/shared/generated/graph';
import type { GraphPanelState } from '../../src/shared/webviewProtocol';
import { command, extension, waitFor } from './helpers';

let documents = 0;

/**
 * The shared class anatomy example (schema v2) with one node of its own, so that no layout cache
 * of an earlier test can answer it.
 */
function uniqueDocument(): GraphDocument {
  const file = path.join(
    extension().extensionPath,
    'shared',
    'examples',
    'graph-class-anatomy.json',
  );
  const example = JSON.parse(readFileSync(file, 'utf8')) as GraphDocument;
  documents += 1;
  const id = `py:graph_view_test.f${String(documents)}_${String(Date.now())}`;
  return { ...example, nodes: [...example.nodes, { id, kind: 'function', label: id }] };
}

async function panelState(): Promise<GraphPanelState> {
  return command<GraphPanelState>('hearback._test.graphPanelState');
}

/** A tab of the Hearback graph panel; VS Code prefixes the view type of extension panels. */
function isGraphTab(tab: vscode.Tab): boolean {
  return (
    tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith('hearback.graph')
  );
}

/** Closes a graph panel that another suite left open, without touching other editors. */
async function closeGraphPanel(): Promise<void> {
  const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs.filter(isGraphTab));
  if (tabs.length > 0) {
    await vscode.window.tabGroups.close(tabs);
  }
  await waitFor(
    async () => ((await panelState()).open ? undefined : true),
    10_000,
    'the graph view to close',
  );
}

/**
 * Shows a document (hearback._test.showDocument exists only in ExtensionMode.Test) and waits for
 * the next layout. The hook reveals a hidden panel, whose page VS Code destroyed, and the layout
 * count goes on across reloads of the page.
 */
async function show(document: GraphDocument): Promise<GraphPanelState> {
  const before = (await panelState()).layouts;
  await command('hearback._test.showDocument', document);
  return waitFor(
    async () => {
      const current = await panelState();
      return current.layouts > before && current.lastLayout !== undefined ? current : undefined;
    },
    30_000,
    'layoutDone from the page',
  );
}

suite('Graph view', function () {
  this.timeout(60_000);

  test('lays out a document in the real blob worker without CSP violations', async () => {
    // A new page: no worker yet, and no first view from another suite.
    await closeGraphPanel();
    await command('hearback.openGraphView');
    await waitFor(
      async () => ((await panelState()).ready ? true : undefined),
      30_000,
      'the graph view to report ready',
    );
    const state = await show(uniqueDocument());
    // The worker started from the blob of elk.bundled.js and layout.worker.js and laid out.
    assert.strictEqual(state.workerReady, true);
    assert.ok((state.workerRoundTripMs ?? -1) >= 0);
    assert.strictEqual(state.lastLayout?.cached, false);
    assert.ok(state.lastLayout.layoutMs >= 0);
    // The first graph of a page reports its first view, the worker start included.
    assert.ok((state.lastLayout.firstViewMs ?? -1) >= 0);
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
  });

  test('takes a document it has laid out before from the layout cache', async () => {
    const document = uniqueDocument();
    const first = await show(document);
    assert.strictEqual(first.lastLayout?.cached, false);
    const again = await show(document);
    assert.strictEqual(again.lastLayout?.cached, true);
    assert.strictEqual(again.lastLayout.layoutMs, 0);
    assert.deepStrictEqual(again.cspViolations, []);
    assert.deepStrictEqual(again.errors, []);
  });

  test('reuses the open panel', async () => {
    await command('hearback.openGraphView');
    const state = await panelState();
    assert.strictEqual(state.open, true);
  });

  test('reveals a panel that an editor hides and lays the document out in its new page', async () => {
    await show(uniqueDocument());
    const group = vscode.window.tabGroups.all.find((candidate) => candidate.tabs.some(isGraphTab));
    assert.ok(group, 'the graph panel has a tab');
    // A file of the extension, opened in front of the panel: the panel is hidden, its page gone.
    const file = vscode.Uri.file(path.join(extension().extensionPath, 'package.json'));
    await vscode.window.showTextDocument(file, { viewColumn: group.viewColumn, preview: false });
    await waitFor(
      async () => ((await panelState()).ready ? undefined : true),
      10_000,
      'the hidden panel to lose its page',
    );
    const state = await show(uniqueDocument());
    assert.strictEqual(state.ready, true);
    assert.strictEqual(state.lastLayout?.cached, false);
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
    // The editor now lies behind the panel; close it without touching other editors.
    const editors = vscode.window.tabGroups.all
      .flatMap((candidate) => candidate.tabs)
      .filter(
        (tab) => tab.input instanceof vscode.TabInputText && tab.input.uri.fsPath === file.fsPath,
      );
    await vscode.window.tabGroups.close(editors);
  });
});
