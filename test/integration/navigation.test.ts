// Navigation in both directions (WP17, P1-102, P1-103, P1-158) in the real webview and the real
// engine: a click on a node (hearback._test.webviewAction clickNode, which posts openNode as a
// click does) selects the node's name in the editor that shows its file, an unresolved call's
// evidence after non-ASCII text on the same line lands at the right UTF-16 column, and moving the
// editor's cursor highlights the node there (GraphControllerState.highlight).
import * as assert from 'node:assert';
import * as vscode from 'vscode';
import type { Range } from '../../src/shared/generated/graph';
import {
  command,
  cursorAt,
  fixtureUri,
  graphPanelState,
  serialNow,
  shownAfter,
  waitFor,
} from './helpers';

const CLIENT = 'py:retrying_client.RetryingClient';
const GET = `${CLIENT}.get`;
const SEND = `${CLIENT}._send`;
const TIMEOUT = `${CLIENT}.timeout`;
const BASE_CLIENT = 'py:retrying_client.BaseClient';
const DISPATCH = 'py:non_ascii.dispatch';

/** The visible editor of a workspace file: with preserveFocus it need not be the active one. */
function editorOf(uri: vscode.Uri): vscode.TextEditor | undefined {
  return vscode.window.visibleTextEditors.find(
    (editor) => editor.document.uri.toString() === uri.toString(),
  );
}

function same(selection: vscode.Selection, range: Pick<Range, 'start' | 'end'>): boolean {
  return (
    selection.start.line === range.start.line &&
    selection.start.character === range.start.character &&
    selection.end.line === range.end.line &&
    selection.end.character === range.end.character
  );
}

/** Waits until the editor of uri selects range, and returns that editor. */
async function selected(
  uri: vscode.Uri,
  range: Pick<Range, 'start' | 'end'>,
  description: string,
): Promise<vscode.TextEditor> {
  return waitFor(
    () => {
      const editor = editorOf(uri);
      return Promise.resolve(
        editor !== undefined && same(editor.selection, range) ? editor : undefined,
      );
    },
    30_000,
    description,
  );
}

/** What the active tab group shows: 'panel' for the graph panel, else a text tab's Uri. */
function activeTab(): string | undefined {
  const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input;
  if (input instanceof vscode.TabInputWebview) {
    return input.viewType.endsWith('hearback.graph') ? 'panel' : input.viewType;
  }
  return input instanceof vscode.TabInputText ? input.uri.toString() : undefined;
}

async function highlighted(nodeId: string | null, description: string): Promise<void> {
  await waitFor(
    async () => ((await graphPanelState()).highlight === nodeId ? true : undefined),
    30_000,
    description,
  );
}

suite('Navigation and cursor sync', function () {
  this.timeout(180_000);

  suiteTeardown(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  test("a click selects the node's name in the editor of its file without taking the focus, a double-click takes it (P1-102)", async () => {
    await cursorAt(0, 0);
    const after = await serialNow();
    await command('hearback.showClassAnatomy');
    const { graph } = await shownAfter(
      after,
      (document) => document.view === 'classAnatomy',
      'the class anatomy of retrying_client.py',
    );
    const send = graph.document.nodes.find((node) => node.id === SEND);
    const name = send?.selectionRange;
    assert.ok(name, JSON.stringify(send));
    // The keyboard focus goes into the panel (its search): its group is the active one. VS Code
    // keeps activeTextEditor at the last text editor then, so the tab groups tell where it is.
    await command('hearback.focusGraphSearch');
    await waitFor(
      () => Promise.resolve(activeTab() === 'panel' ? true : undefined),
      30_000,
      'the focus in the graph panel',
    );
    assert.ok(
      await command<boolean>('hearback._test.webviewAction', {
        kind: 'clickNode',
        nodeId: SEND,
        focusEditor: false,
      }),
    );
    const editor = await selected(fixtureUri(), name, "the selection of _send's name");
    // A click keeps the keyboard focus in the panel.
    assert.strictEqual(activeTab(), 'panel');
    assert.strictEqual(editor.document.getText(editor.selection), '_send');
    assert.notStrictEqual(editor.viewColumn, undefined);
    // A double-click (focusEditor) selects it too, in the same editor.
    const timeout = graph.document.nodes.find((node) => node.id === TIMEOUT)?.selectionRange;
    assert.ok(timeout);
    await command('hearback._test.webviewAction', {
      kind: 'clickNode',
      nodeId: TIMEOUT,
      focusEditor: true,
    });
    const again = await selected(fixtureUri(), timeout, "the selection of timeout's name");
    assert.strictEqual(again.viewColumn, editor.viewColumn);
    assert.strictEqual(again.document.getText(again.selection), 'timeout');
    // The double-click moves the keyboard focus into the editor.
    await waitFor(
      () => Promise.resolve(activeTab() === fixtureUri().toString() ? true : undefined),
      30_000,
      'the focus in the editor after the double-click',
    );
    assert.strictEqual(
      vscode.window.activeTextEditor?.document.uri.toString(),
      fixtureUri().toString(),
    );
    const state = await graphPanelState();
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
  });

  test("an unresolved call opens at its evidence, after 'Größe 😀' on the same line (P1-102)", async () => {
    const source = await cursorAt(4, 6, 'non_ascii.py');
    const after = await serialNow();
    await command('hearback.showCallGraph');
    const { graph } = await shownAfter(
      after,
      (document) => document.view === 'callGraph' && document.focus === DISPATCH,
      'the call graph of non_ascii.dispatch',
    );
    const unresolved = graph.document.nodes.find((node) => node.kind === 'unresolved');
    assert.ok(unresolved, JSON.stringify(graph.document.nodes.map((node) => node.id)));
    // The columns the editor counts (UTF-16 code units), from the text itself: 'ö', 'ß' and the
    // emoji make UTF-8 bytes (37) and code points (30) differ from them (31).
    const line = source.document.lineAt(4).text;
    const call = 'handlers[key](größe)';
    const start = line.indexOf(call);
    assert.strictEqual(start, 31, line);
    await command('hearback._test.webviewAction', {
      kind: 'clickNode',
      nodeId: unresolved.id,
      focusEditor: false,
    });
    const editor = await selected(
      fixtureUri('non_ascii.py'),
      { start: { line: 4, character: start }, end: { line: 4, character: start + call.length } },
      'the selection of the call handlers[key](größe)',
    );
    assert.strictEqual(editor.document.getText(editor.selection), call);
  });

  test('a cursor inside get highlights RetryingClient.get, also from a decorator line (P1-103)', async () => {
    const editor = await cursorAt(0, 0);
    const after = await serialNow();
    await command('hearback.showClassAnatomy');
    await shownAfter(
      after,
      (document) => document.view === 'classAnatomy',
      'the class anatomy of retrying_client.py',
    );
    // A newly shown document highlights the node at the cursor.
    await highlighted(BASE_CLIENT, 'the highlight of BaseClient at the cursor');
    // A selection inside get's body.
    editor.selection = new vscode.Selection(19, 12, 20, 20);
    await highlighted(GET, 'the highlight of RetryingClient.get');
    // '@property' belongs to the definition below it (D22).
    editor.selection = new vscode.Selection(13, 5, 13, 5);
    await highlighted(TIMEOUT, 'the highlight of the property timeout');
    // Between the classes nothing is highlighted.
    editor.selection = new vscode.Selection(4, 0, 4, 0);
    await highlighted(null, 'no highlight between the classes');
    assert.deepStrictEqual((await graphPanelState()).errors, []);
  });
});
