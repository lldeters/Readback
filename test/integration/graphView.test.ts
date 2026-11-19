import * as assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { GraphPanelState } from '../../src/shared/webviewProtocol';
import { command, extension, waitFor } from './helpers';

/** A schema v2 class anatomy document from the repository's shared examples. */
function exampleDocument(): unknown {
  const file = path.join(
    extension().extensionPath,
    'shared',
    'examples',
    'graph-class-anatomy.json',
  );
  return JSON.parse(readFileSync(file, 'utf8')) as unknown;
}

async function panelState(): Promise<GraphPanelState> {
  return command<GraphPanelState>('hearback._test.graphPanelState');
}

suite('Graph view', function () {
  this.timeout(60_000);

  test('lays out a document in the real blob worker without CSP violations', async () => {
    // A fresh page: no worker yet, no layout cache and no first view from another suite.
    await command('workbench.action.closeAllEditors');
    await waitFor(
      async () => ((await panelState()).open ? undefined : true),
      10_000,
      'the graph view to close',
    );
    await command('hearback.openGraphView');
    await waitFor(
      async () => ((await panelState()).ready ? true : undefined),
      30_000,
      'the graph view to report ready',
    );
    const before = (await panelState()).layouts;
    // Registered only in ExtensionMode.Test, which the integration tests run in.
    await command('hearback._test.showDocument', exampleDocument());
    const state = await waitFor(
      async () => {
        const current = await panelState();
        return current.layouts > before ? current : undefined;
      },
      30_000,
      'layoutDone from the page',
    );
    // The worker started from the blob of elk.bundled.js and layout.worker.js and answered.
    assert.strictEqual(state.workerReady, true);
    assert.ok((state.workerRoundTripMs ?? -1) >= 0);
    assert.strictEqual(state.lastLayout?.cached, false);
    assert.ok(state.lastLayout.layoutMs >= 0);
    // The first graph of the page reports its first view, the worker start included.
    assert.ok((state.lastLayout.firstViewMs ?? -1) >= 0);
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
  });

  test('takes the same document from the layout cache', async () => {
    const before = (await panelState()).layouts;
    await command('hearback._test.showDocument', exampleDocument());
    const state = await waitFor(
      async () => {
        const current = await panelState();
        return current.layouts > before ? current : undefined;
      },
      30_000,
      'layoutDone for the cached layout',
    );
    assert.strictEqual(state.lastLayout?.cached, true);
    assert.strictEqual(state.lastLayout.layoutMs, 0);
    assert.deepStrictEqual(state.cspViolations, []);
  });

  test('reuses the open panel', async () => {
    await command('hearback.openGraphView');
    const state = await panelState();
    assert.strictEqual(state.open, true);
  });
});
