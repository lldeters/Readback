// The views of the graph panel in the real webview (WP21, WP22, WP16): documents of the class
// anatomy, the state matrix, the call graph, the control flow and the module graph reach
// layoutDone in the real blob worker, with no CSP violations and no page or React Flow errors
// while the page renders them; every view of the panel does so on the engine's fixture (WP22). The
// documents are the engine's snapshots of its fixtures, so the page gets what the engine really
// returns. What the cards, rows, boxes, edges and labels show, the change markers of compared
// documents included, is checked by the webview's unit tests (ClassCard, StateMatrix, MroPanel,
// ClassAnatomyView, CallGraphView, ControlFlowView, ModuleGraphView). The suite 'Show commands'
// runs Hearback: Show Class Anatomy and the others through the engine on the workspace's copy of
// the fixture (P1-091, P1-092), and P1-025's "types an error and sees the banner".
import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { GraphDocument, ViewKind } from '../../src/shared/generated/graph';
import type { PanelView } from '../../src/shared/webviewProtocol';
import {
  command,
  cursorAt,
  extension,
  fixtureUri,
  graphPanelState,
  lastGraph,
  samePath,
  serialNow,
  showGraph as show,
  shownAfter,
  waitFor,
  type ShownState,
} from './helpers';

let documents = 0;

/**
 * An engine snapshot of engine/tests/snapshots/<folder> (test_class_anatomy unless given), shown as
 * `view`, with one node of its own so that no layout cache of an earlier test can answer it.
 */
function snapshot(
  name: string,
  view: ViewKind = 'classAnatomy',
  folder = 'test_class_anatomy',
): GraphDocument {
  const file = path.join(
    extension().extensionPath,
    'engine',
    'tests',
    'snapshots',
    folder,
    `${name}.json`,
  );
  const document = JSON.parse(readFileSync(file, 'utf8')) as GraphDocument;
  documents += 1;
  const id = `py:views_test.f${String(documents)}_${String(Date.now())}`;
  // A node of a kind the view draws anyway: a module in the module graph, else a function.
  const kind = view === 'moduleGraph' ? 'module' : 'function';
  return {
    ...document,
    view,
    nodes: [...document.nodes, { id, kind, label: id }],
  };
}

/** A copy of a document with the change status of some nodes and edges set, by id. */
function compared(
  document: GraphDocument,
  changes: Readonly<Record<string, 'added' | 'modified' | 'deleted'>>,
): GraphDocument {
  return {
    ...document,
    nodes: document.nodes.map((node) => {
      const change = changes[node.id];
      return change === undefined ? node : { ...node, change };
    }),
    edges: document.edges.map((edge) => {
      const change = changes[edge.id];
      return change === undefined ? edge : { ...edge, change };
    }),
  };
}

/**
 * Asserts that the page laid the shown document out in the worker, not from its layout cache,
 * and reported no problem.
 */
function assertCleanLayout(state: ShownState): void {
  assert.strictEqual(
    state.shownLayout.cached,
    false,
    `the first layout came from the cache: ${JSON.stringify(state.shownLayout)}`,
  );
  assert.deepStrictEqual(state.cspViolations, []);
  assert.deepStrictEqual(state.errors, []);
}

suite('Graph views', function () {
  this.timeout(60_000);

  suiteSetup(async () => {
    await command('hearback.openGraphView');
    await waitFor(
      async () => ((await graphPanelState()).ready ? true : undefined),
      30_000,
      'the graph view to report ready',
    );
  });

  test('lays out the class anatomy of retrying_client.py without CSP violations', async () => {
    assertCleanLayout(await show(snapshot('retrying_client')));
  });

  test('lays out the class anatomy cases: nested members, MRO conflicts, context cards', async () => {
    assertCleanLayout(await show(snapshot('anatomy_cases')));
  });

  test('lays out a compared class anatomy, ghosts included, without errors', async () => {
    const document = snapshot('retrying_client');
    const marked = {
      ...document,
      nodes: document.nodes.map((node) => {
        if (node.id === 'py:retrying_client.RetryingClient._log_retry') {
          return { ...node, change: 'deleted' as const };
        }
        if (node.id === 'py:retrying_client.RetryingClient._send') {
          return { ...node, change: 'modified' as const, changeDetail: { docstringOnly: true } };
        }
        return node;
      }),
    };
    assertCleanLayout(await show(marked));
  });

  test('lays out the state matrix view', async () => {
    assertCleanLayout(await show(snapshot('retrying_client', 'stateMatrix')));
  });

  test('lays out call graphs: an unresolved target with its reason, external packages', async () => {
    for (const name of ['place_order_both_2', 'retrying_client_get_both_2']) {
      assertCleanLayout(await show(snapshot(name, 'callGraph', 'test_call_graph')));
    }
  });

  test('lays out control flows: decisions, loops, handlers, finally, with and match', async () => {
    for (const name of [
      'classify',
      'gateway-_request_with_retry',
      'guarded',
      'locked',
      'dispatch',
    ]) {
      assertCleanLayout(await show(snapshot(name, 'controlFlow', 'test_control_flow')));
    }
  });

  test('lays out module graphs: packages, namespace packages, cycles and external packages', async () => {
    for (const name of ['ws_modgraph', 'retrying_client']) {
      assertCleanLayout(await show(snapshot(name, 'moduleGraph', 'test_module_graph')));
    }
  });

  // WP22: every view of the panel reaches layoutDone on the fixture retrying_client.py with zero
  // CSP violations, each from the engine's snapshot of the fixture (the control flow of
  // RetryingClient._request_with_retry from WP11's fixture snapshots). The record type makes a new
  // panel view fail to compile until it is added here.
  test('lays out every view of the panel on the fixture without CSP violations', async () => {
    const views: Readonly<Record<PanelView, GraphDocument>> = {
      classAnatomy: snapshot('retrying_client'),
      stateMatrix: snapshot('retrying_client', 'stateMatrix'),
      callGraph: snapshot('retrying_client_get_both_2', 'callGraph', 'test_call_graph'),
      controlFlow: snapshot(
        'control_flow-_request_with_retry',
        'controlFlow',
        'test_fixture_retrying_client',
      ),
      moduleGraph: snapshot('retrying_client', 'moduleGraph', 'test_module_graph'),
    };
    for (const [view, document] of Object.entries(views)) {
      assert.strictEqual(document.view, view);
      assertCleanLayout(await show(document));
    }
  });

  test('lays out compared call graphs and control flows without errors', async () => {
    const calls = snapshot('place_order_both_2', 'callGraph', 'test_call_graph');
    assertCleanLayout(
      await show(
        compared(calls, {
          'py:shop.pricing.total': 'added',
          'py:shop.pricing.validate': 'modified',
          'py:shop.client.Client.__init__': 'deleted',
          'e:calls:py:shop.orders.place_order->py:shop.pricing.total': 'added',
          'e:calls:py:shop.orders.place_order->py:shop.pricing.validate': 'modified',
          'e:calls:py:shop.orders.place_order->py:shop.client.Client.__init__': 'deleted',
        }),
      ),
    );
    const flow = snapshot('classify', 'controlFlow', 'test_control_flow');
    assertCleanLayout(
      await show(
        compared(flow, {
          'py:cfg_cases.classify@body/0': 'modified',
          'py:cfg_cases.classify@body/0/body/0': 'added',
          'e:flow:py:cfg_cases.classify@body/0->py:cfg_cases.classify@body/0/body/0': 'added',
        }),
      ),
    );
  });

  test('lays out a compared module graph, the edges of a cycle included, without errors', async () => {
    const modules = snapshot('ws_modgraph', 'moduleGraph', 'test_module_graph');
    assertCleanLayout(
      await show(
        compared(modules, {
          'py:shop.pricing': 'modified',
          'py:shop.audit': 'added',
          'py:requests': 'deleted',
          'e:imports:py:shop.pricing->py:ujson': 'modified',
          'e:imports:py:shop.audit->py:shop.orders': 'added',
          'e:imports:py:app->py:requests': 'deleted',
        }),
      ),
    );
  });
});

const GET = 'py:retrying_client.RetryingClient.get';
const REQUEST_WITH_RETRY = 'py:retrying_client.RetryingClient._request_with_retry';
const SEND = 'py:retrying_client.RetryingClient._send';

/** The symbol-replaced notices of a document (D-M5-1): the lost symbol and the one shown. */
function notices(document: GraphDocument): unknown[] {
  return document.diagnostics
    .filter((diagnostic) => diagnostic.code === 'symbol-replaced')
    .map((diagnostic) => diagnostic.args);
}

/**
 * Waits until the page shows the symbol-replaced notice (D-M5-1), or no longer shows it. The page
 * reports the banners it shows, not the ones it folds behind 'Show N more messages'.
 */
async function noticeOnPage(shown: boolean): Promise<void> {
  let last: readonly string[] | undefined;
  try {
    await waitFor(
      async () => {
        last = (await graphPanelState()).banners;
        return (last?.includes('diagnostic:symbol-replaced') ?? false) === shown ? true : undefined;
      },
      30_000,
      shown ? 'the notice on the page' : 'the page without the notice',
    );
  } catch (error) {
    throw new Error(`${String(error)}; last banners: ${JSON.stringify(last)}`, { cause: error });
  }
}

/** Whether a document still warns that _request_with_retry was not found. */
function lostWarning(document: GraphDocument): boolean {
  return document.diagnostics.some(
    (diagnostic) =>
      diagnostic.code === 'symbol-not-found' &&
      (diagnostic.args as { readonly symbol?: unknown } | undefined)?.symbol === REQUEST_WITH_RETRY,
  );
}

suite('Show commands', function () {
  this.timeout(180_000);

  suiteTeardown(async () => {
    // Leave the fixture as it is on disk, and no editor that could ask to save it.
    await vscode.window.showTextDocument(fixtureUri(), { preview: false });
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  });

  test('Show Class Anatomy shows the method at the cursor and keeps the focus in the editor', async () => {
    await cursorAt(18, 8);
    const after = await serialNow();
    await command('hearback.showClassAnatomy');
    const { graph, state } = await shownAfter(
      after,
      (document) => document.view === 'classAnatomy' && document.focus === GET,
      'the class anatomy of RetryingClient.get',
    );
    assert.deepStrictEqual(graph.target, {
      root: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath,
      nodeId: GET,
    });
    assert.strictEqual(state.view, 'classAnatomy');
    assert.strictEqual(state.target?.nodeId, GET);
    assert.ok(graph.document.nodes.some((node) => node.id === 'py:retrying_client.BaseClient'));
    // The panel opened beside the code without taking the focus (ADR 017).
    assert.strictEqual(
      vscode.window.activeTextEditor?.document.uri.toString(),
      fixtureUri().toString(),
    );
    // P1-017: the Show command started the engine.
    assert.strictEqual(await command<string>('hearback._test.engineState'), 'running');
  });

  test('Show Call Graph shows the callers and callees of the function at the cursor', async () => {
    await cursorAt(18, 8);
    const after = await serialNow();
    await command('hearback.showCallGraph');
    const { graph } = await shownAfter(
      after,
      (document) => document.view === 'callGraph' && document.focus === GET,
      'the call graph of RetryingClient.get',
    );
    assert.ok(graph.document.nodes.some((node) => node.id === REQUEST_WITH_RETRY));
  });

  test('Show Control Flow shows the flowchart of the function at the cursor', async () => {
    await cursorAt(25, 8);
    const after = await serialNow();
    await command('hearback.showControlFlow');
    await shownAfter(
      after,
      (document) =>
        document.view === 'controlFlow' && document.focus === `${REQUEST_WITH_RETRY}@entry`,
      'the control flow of RetryingClient._request_with_retry',
    );
  });

  test('renaming the shown function keeps its control flow in view, with a notice without a base', async () => {
    await cursorAt(25, 8);
    let after = await serialNow();
    await command('hearback.showControlFlow');
    const before = await shownAfter(
      after,
      (document) =>
        document.view === 'controlFlow' && document.focus === `${REQUEST_WITH_RETRY}@entry`,
      'the control flow of RetryingClient._request_with_retry',
    );
    // An unsaved rename: the function the view names is gone, a base may still have it.
    after = before.graph.serial ?? 0;
    const renamed = `${REQUEST_WITH_RETRY}_once`;
    const edit = new vscode.WorkspaceEdit();
    edit.insert(fixtureUri(), new vscode.Position(24, 27), '_once');
    assert.ok(await vscode.workspace.applyEdit(edit));
    const { graph } = await shownAfter(
      after,
      (document) => document.view === 'controlFlow' && document.focus === `${renamed}@entry`,
      'the control flow of the renamed function',
    );
    assert.ok(graph.document.nodes.length > 2, JSON.stringify(graph.document.nodes.length));
    assert.ok(!lostWarning(graph.document), JSON.stringify(graph.document.diagnostics));
    assert.ok(
      graph.document.nodes.every((node) => node.change !== 'deleted'),
      'the renamed function, not the ghost of its old name',
    );
    // With a base (VS Code stable opens the checkout's repository) the engine pairs the rename,
    // its entry names the old id, and the view follows silently (owner decision D-M5-1). Without
    // one (1.105 opens no repository for the workspace) nothing confirms the rename: the view shows
    // the function at the old name's position with the notice.
    const compared = graph.document.meta.baseRevision !== undefined;
    const entry = graph.document.nodes.find((node) => node.id === `${renamed}@entry`);
    assert.strictEqual(
      entry?.changeDetail?.renamedFrom,
      compared ? REQUEST_WITH_RETRY : undefined,
      JSON.stringify(entry),
    );
    const notice = compared ? [] : [{ symbol: REQUEST_WITH_RETRY, shown: renamed }];
    assert.deepStrictEqual(notices(graph.document), notice);
    await noticeOnPage(!compared);
    // A further edit: the view stays on the renamed function, the notice stays without a base.
    after = graph.serial ?? 0;
    const more = new vscode.WorkspaceEdit();
    more.insert(fixtureUri(), new vscode.Position(30, 0), '        pass\n');
    assert.ok(await vscode.workspace.applyEdit(more));
    const again = await shownAfter(
      after,
      (document) => document.view === 'controlFlow' && document.focus === `${renamed}@entry`,
      'the control flow of the renamed function after another edit',
    );
    assert.deepStrictEqual(notices(again.graph.document), notice);
    // Revert: the old name is back, as a confirmed undo of the rename, or as the function the
    // entry kept asking for. Either way without a notice.
    after = await serialNow();
    await vscode.window.showTextDocument(fixtureUri(), { preview: false });
    await vscode.commands.executeCommand('workbench.action.files.revert');
    const reverted = await shownAfter(
      after,
      (document) =>
        document.view === 'controlFlow' && document.focus === `${REQUEST_WITH_RETRY}@entry`,
      'the control flow after the revert',
    );
    assert.deepStrictEqual(notices(reverted.graph.document), []);
  });

  test('deleting the shown function shows the one now at its place with a notice (control flow)', async () => {
    await cursorAt(25, 8);
    let after = await serialNow();
    await command('hearback.showControlFlow');
    const before = await shownAfter(
      after,
      (document) =>
        document.view === 'controlFlow' && document.focus === `${REQUEST_WITH_RETRY}@entry`,
      'the control flow of RetryingClient._request_with_retry',
    );
    // Deleted with the blank line after it: _send moves up to the position of the old name. With a
    // base the first answer is the deleted function's ghost, without one its symbol-not-found; the
    // panel asks at the position and shows _send there, never silently (owner decision D-M5-1).
    after = before.graph.serial ?? 0;
    const edit = new vscode.WorkspaceEdit();
    edit.delete(fixtureUri(), new vscode.Range(24, 0, 32, 0));
    assert.ok(await vscode.workspace.applyEdit(edit));
    const { graph } = await shownAfter(
      after,
      (document) => document.view === 'controlFlow' && document.focus === `${SEND}@entry`,
      'the control flow after the deletion',
    );
    assert.deepStrictEqual(notices(graph.document), [{ symbol: REQUEST_WITH_RETRY, shown: SEND }]);
    assert.ok(!lostWarning(graph.document), JSON.stringify(graph.document.diagnostics));
    await noticeOnPage(true);
    // The entry kept asking for its function, which the revert brings back, without the notice.
    after = await serialNow();
    await vscode.window.showTextDocument(fixtureUri(), { preview: false });
    await vscode.commands.executeCommand('workbench.action.files.revert');
    const reverted = await shownAfter(
      after,
      (document) =>
        document.view === 'controlFlow' &&
        document.focus === `${REQUEST_WITH_RETRY}@entry` &&
        document.nodes.every((node) => node.change !== 'deleted'),
      'the control flow after the revert',
    );
    assert.deepStrictEqual(notices(reverted.graph.document), []);
    await noticeOnPage(false);
  });

  test('deleting the shown function shows the one now at its place with a notice (call graph)', async () => {
    await cursorAt(25, 8);
    let after = await serialNow();
    await command('hearback.showCallGraph');
    const before = await shownAfter(
      after,
      (document) => document.view === 'callGraph' && document.focus === REQUEST_WITH_RETRY,
      'the call graph of RetryingClient._request_with_retry',
    );
    after = before.graph.serial ?? 0;
    const edit = new vscode.WorkspaceEdit();
    edit.delete(fixtureUri(), new vscode.Range(24, 0, 32, 0));
    assert.ok(await vscode.workspace.applyEdit(edit));
    // The call graph falls back to the position by itself and finds _send there: the notice
    // replaces the old name's symbol-not-found, with a base or without one.
    const { graph } = await shownAfter(
      after,
      (document) => document.view === 'callGraph' && document.focus === SEND,
      'the call graph after the deletion',
    );
    assert.deepStrictEqual(notices(graph.document), [{ symbol: REQUEST_WITH_RETRY, shown: SEND }]);
    assert.ok(!lostWarning(graph.document), JSON.stringify(graph.document.diagnostics));
    await noticeOnPage(true);
    after = await serialNow();
    await vscode.window.showTextDocument(fixtureUri(), { preview: false });
    await vscode.commands.executeCommand('workbench.action.files.revert');
    // The entry kept its function, which the revert brings back.
    const reverted = await shownAfter(
      after,
      (document) => document.view === 'callGraph' && document.focus === REQUEST_WITH_RETRY,
      'the call graph after the revert',
    );
    assert.deepStrictEqual(notices(reverted.graph.document), []);
    await noticeOnPage(false);
  });

  test('Show Module Graph shows the folder, focused on the module of the editor', async () => {
    await cursorAt(0, 0);
    const after = await serialNow();
    await command('hearback.showModuleGraph');
    const { graph } = await shownAfter(
      after,
      (document) => document.view === 'moduleGraph' && document.focus === 'py:retrying_client',
      'the module graph of the workspace',
    );
    assert.ok(graph.document.nodes.some((node) => node.id === 'py:sample'));
  });

  test('takes the Uri of the Explorer and its folder selection (P1-092)', async () => {
    await cursorAt(18, 8);
    // A file that no editor shows: its whole class anatomy, without a cursor.
    let after = await serialNow();
    await command('hearback.showClassAnatomy', fixtureUri('sample.py'), [fixtureUri('sample.py')]);
    const sample = await shownAfter(
      after,
      (document) => document.view === 'classAnatomy' && document.focus === undefined,
      'the class anatomy of sample.py',
    );
    assert.strictEqual(sample.graph.target?.nodeId, undefined);
    // The folder itself: the whole folder's module graph, without a focus file.
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    assert.ok(folder);
    after = await serialNow();
    await command('hearback.showModuleGraph', folder, [folder]);
    const modules = await shownAfter(
      after,
      (document) => document.view === 'moduleGraph' && document.focus === undefined,
      'the module graph of the folder',
    );
    assert.ok(modules.graph.document.nodes.some((node) => node.id === 'py:retrying_client'));
    // A folder inside it scopes the module graph: its modules and the modules they import, in the
    // workspace folder's namespace (P1-092).
    const pkg = vscode.Uri.joinPath(folder, 'pkg');
    after = await serialNow();
    await command('hearback.showModuleGraph', pkg, [pkg]);
    const scoped = await shownAfter(
      after,
      (document) =>
        document.view === 'moduleGraph' &&
        document.nodes.some((node) => node.id === 'py:pkg.greeter'),
      'the module graph of the folder pkg',
    );
    const ids = scoped.graph.document.nodes.map((node) => node.id);
    assert.ok(ids.includes('py:sample'), JSON.stringify(ids));
    assert.ok(!ids.includes('py:retrying_client'), JSON.stringify(ids));
    assert.ok(!ids.includes('py:non_ascii'), JSON.stringify(ids));
    assert.ok(
      scoped.graph.document.edges.some(
        (edge) =>
          edge.kind === 'imports' &&
          edge.source === 'py:pkg.greeter' &&
          edge.target === 'py:sample',
      ),
      JSON.stringify(scoped.graph.document.edges.map((edge) => edge.id)),
    );
    assert.ok(
      samePath(scoped.graph.target?.root ?? '', folder.fsPath),
      JSON.stringify(scoped.graph.target),
    );
  });

  test('an edit that breaks the file shows its syntax error over the last graph (P1-025)', async () => {
    const editor = await cursorAt(18, 8);
    let after = await serialNow();
    await command('hearback.showClassAnatomy');
    const good = await shownAfter(
      after,
      (document) => document.view === 'classAnatomy' && document.focus === GET,
      'the class anatomy before the edit',
    );
    after = good.graph.serial ?? 0;
    const edit = new vscode.WorkspaceEdit();
    edit.insert(
      fixtureUri(),
      new vscode.Position(editor.document.lineCount - 1, 0),
      'def broken(:\n',
    );
    assert.ok(await vscode.workspace.applyEdit(edit));
    // The host sends the unparsed document with the shown target; the page keeps the last graph
    // (no new layout) and shows the syntax error as a banner.
    const broken = await waitFor(
      async () => {
        const graph = await lastGraph();
        return (graph.serial ?? 0) > after &&
          graph.document?.nodes.length === 0 &&
          graph.document.diagnostics.some((diagnostic) => diagnostic.code === 'syntax-error')
          ? graph
          : undefined;
      },
      60_000,
      'the unparsed document after the edit',
    );
    assert.deepStrictEqual(broken.target, good.graph.target);
    const state = await waitFor(
      async () => {
        const current = await graphPanelState();
        return current.banners?.includes('diagnostic:syntax-error') === true ? current : undefined;
      },
      30_000,
      'the page to show the syntax error as a banner',
    );
    assert.strictEqual(state.target?.nodeId, GET);
    // The page laid out no document since: it keeps the last graph under the banner.
    assert.ok(
      (state.lastLayout?.serial ?? 0) < (broken.serial ?? 0),
      JSON.stringify(state.lastLayout),
    );
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
    // Reverting the edit shows the class anatomy again.
    after = broken.serial ?? 0;
    await vscode.window.showTextDocument(fixtureUri(), { preview: false });
    await vscode.commands.executeCommand('workbench.action.files.revert');
    const fixed = await shownAfter(
      after,
      (document) =>
        document.view === 'classAnatomy' &&
        document.focus === GET &&
        !document.diagnostics.some((diagnostic) => diagnostic.code === 'syntax-error'),
      'the class anatomy after the revert',
    );
    assert.ok(
      !(fixed.state.banners ?? []).includes('diagnostic:syntax-error'),
      JSON.stringify(fixed.state.banners),
    );
  });
});
