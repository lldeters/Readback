// The views of the graph panel in the real webview (WP21): the class anatomy and the state matrix
// of the engine's own output render their cards, rows, badges and details pane, are laid out in the
// blob worker, and cause no CSP violations or page errors. The documents are the engine's snapshots
// of the class anatomy fixtures, so the page gets what the engine really returns. Showing the views
// through the engine (Hearback: Show Class Anatomy) follows with WP16's commands.
import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { GraphDocument, ViewKind } from '../../src/shared/generated/graph';
import type { GraphPanelState } from '../../src/shared/webviewProtocol';
import { command, extension, waitFor } from './helpers';

let documents = 0;

/**
 * An engine snapshot of engine/tests/snapshots/test_class_anatomy, shown as `view`, with one node of
 * its own so that no layout cache of an earlier test can answer it.
 */
function snapshot(name: string, view: ViewKind = 'classAnatomy'): GraphDocument {
  const file = path.join(
    extension().extensionPath,
    'engine',
    'tests',
    'snapshots',
    'test_class_anatomy',
    `${name}.json`,
  );
  const document = JSON.parse(readFileSync(file, 'utf8')) as GraphDocument;
  documents += 1;
  const id = `py:views_test.f${String(documents)}_${String(Date.now())}`;
  return {
    ...document,
    view,
    nodes: [...document.nodes, { id, kind: 'function', label: id }],
  };
}

async function panelState(): Promise<GraphPanelState> {
  return command<GraphPanelState>('hearback._test.graphPanelState');
}

/** Shows a document and waits for the page's next layoutDone. */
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

suite('Graph views', function () {
  this.timeout(60_000);

  suiteSetup(async () => {
    await command('hearback.openGraphView');
    await waitFor(
      async () => ((await panelState()).ready ? true : undefined),
      30_000,
      'the graph view to report ready',
    );
  });

  test('lays out the class anatomy of retrying_client.py without CSP violations', async () => {
    const state = await show(snapshot('retrying_client'));
    assert.strictEqual(state.lastLayout?.cached, false);
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
  });

  test('lays out the class anatomy cases: nested members, MRO conflicts, context cards', async () => {
    const state = await show(snapshot('anatomy_cases'));
    assert.strictEqual(state.lastLayout?.cached, false);
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
  });

  test('draws change markers, ghosts included', async () => {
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
    const state = await show(marked);
    assert.strictEqual(state.lastLayout?.cached, false);
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
  });

  test('lays out the state matrix view', async () => {
    const state = await show(snapshot('retrying_client', 'stateMatrix'));
    assert.strictEqual(state.lastLayout?.cached, false);
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
  });
});
