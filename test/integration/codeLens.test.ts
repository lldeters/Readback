// The Visualize lenses in VS Code (WP18): the lens command shows the view of its definition in the
// graph panel, with the panel's view and focused node id in hearback._test.graphPanelState
// (P1-090): a method's and a property's class anatomy focused on their rows, a class's on the
// class, a module-level function's control flow. hearback.codeLens.enabled removes and restores
// the lenses at runtime (P1-089, P1-121, P1-125). A stub file (.pyi) gets no lens and no view
// (D20). The root hook in activation.test.ts shows that the lenses appear while the engine stays
// idle (P1-017).
import * as assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import type { GraphDocument } from '../../src/shared/generated/graph';
import {
  command,
  fixtureUri,
  graphPanelState,
  serialNow,
  shownAfter,
  waitFor,
  type PanelState,
} from './helpers';

const VISUALIZE_COMMAND = 'hearback.visualize';
const CLIENT = 'py:retrying_client.RetryingClient';

function settings(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('hearback');
}

/** The Visualize lenses of an open workspace file, by line. */
async function visualizeLenses(uri: vscode.Uri): Promise<Map<number, vscode.Command>> {
  await vscode.workspace.openTextDocument(uri);
  const lenses =
    (await command<vscode.CodeLens[] | undefined>('vscode.executeCodeLensProvider', uri)) ?? [];
  const byLine = new Map<number, vscode.Command>();
  for (const lens of lenses) {
    if (lens.command?.command === VISUALIZE_COMMAND) {
      byLine.set(lens.range.start.line, lens.command);
    }
  }
  return byLine;
}

/**
 * Clicks the lens on a line (runs its command with its arguments) and waits until the page laid
 * out the document it shows; returns the panel's state then.
 */
async function click(
  uri: vscode.Uri,
  line: number,
  check: (document: GraphDocument) => boolean,
  description: string,
) {
  const lens = (await visualizeLenses(uri)).get(line);
  assert.ok(lens, `a Visualize lens on line ${String(line)} of ${uri.fsPath}`);
  const after = await serialNow();
  const args: readonly unknown[] = lens.arguments ?? [];
  await command(lens.command, ...args);
  return shownAfter(after, check, description);
}

suite('CodeLens', function () {
  this.timeout(180_000);

  suiteTeardown(async () => {
    await settings().update('codeLens.enabled', undefined, vscode.ConfigurationTarget.Global);
  });

  test('a method lens shows the class anatomy focused on its row (P1-090)', async () => {
    await vscode.window.showTextDocument(fixtureUri(), { preview: false });
    const { state } = await click(
      fixtureUri(),
      17,
      (document) => document.view === 'classAnatomy' && document.focus === `${CLIENT}.get`,
      'the class anatomy focused on RetryingClient.get',
    );
    assert.strictEqual(state.view, 'classAnatomy');
    assert.strictEqual(state.target?.nodeId, `${CLIENT}.get`);
    // The panel shows beside the code without taking the focus.
    assert.strictEqual(
      vscode.window.activeTextEditor?.document.uri.toString(),
      fixtureUri().toString(),
    );
  });

  test("a property's lens sits on its decorator and focuses the property's row", async () => {
    const { state } = await click(
      fixtureUri(),
      13,
      (document) => document.view === 'classAnatomy' && document.focus === `${CLIENT}.timeout`,
      'the class anatomy focused on RetryingClient.timeout',
    );
    assert.strictEqual(state.target?.nodeId, `${CLIENT}.timeout`);
  });

  test("a class lens shows the class's anatomy focused on the class", async () => {
    const { state } = await click(
      fixtureUri(),
      5,
      (document) => document.view === 'classAnatomy' && document.focus === CLIENT,
      'the class anatomy focused on RetryingClient',
    );
    assert.strictEqual(state.view, 'classAnatomy');
    assert.strictEqual(state.target?.nodeId, CLIENT);
  });

  test("a module-level function's lens shows its control flow (P1-090)", async () => {
    const sample = fixtureUri('sample.py');
    const { state } = await click(
      sample,
      3,
      (document) => document.view === 'controlFlow' && document.focus === 'py:sample.greet@entry',
      'the control flow of greet',
    );
    assert.strictEqual(state.view, 'controlFlow');
    assert.strictEqual(state.target?.nodeId, 'py:sample.greet@entry');
  });

  test('a stub file (.pyi) gets no lenses, and a Show command shows nothing for it (D20)', async () => {
    const folder = mkdtempSync(path.join(os.tmpdir(), 'hearback-stub-'));
    try {
      const text = 'class Client:\n    def get(self, url: str) -> str: ...\n';
      const stub = vscode.Uri.file(path.join(folder, 'client.pyi'));
      const module = vscode.Uri.file(path.join(folder, 'client.py'));
      writeFileSync(stub.fsPath, text);
      writeFileSync(module.fsPath, text);
      // VS Code opens a stub file as Python, so only Hearback's own check keeps it out.
      assert.strictEqual((await vscode.workspace.openTextDocument(stub)).languageId, 'python');
      assert.strictEqual((await visualizeLenses(module)).size, 2);
      assert.strictEqual((await visualizeLenses(stub)).size, 0);
      // The command says so in an information message: no run starts, nothing is shown.
      const idle = (state: PanelState) => ({
        busy: state.busy,
        view: state.view,
        target: state.target,
        banner: state.banner,
        history: state.history,
      });
      const before = await waitFor(
        async () => {
          const state = await graphPanelState();
          return state.busy ? undefined : state;
        },
        60_000,
        'an idle panel',
      );
      await command('hearback.showClassAnatomy', stub);
      assert.deepStrictEqual(idle(await graphPanelState()), idle(before));
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  test('hearback.codeLens.enabled removes the lenses and brings them back (P1-121)', async () => {
    const uri = fixtureUri();
    assert.strictEqual((await visualizeLenses(uri)).size, 10);
    try {
      await settings().update('codeLens.enabled', false, vscode.ConfigurationTarget.Global);
      await waitFor(
        async () => ((await visualizeLenses(uri)).size === 0 ? true : undefined),
        10_000,
        'the lenses to go',
      );
    } finally {
      await settings().update('codeLens.enabled', undefined, vscode.ConfigurationTarget.Global);
    }
    await waitFor(
      async () => ((await visualizeLenses(uri)).size === 10 ? true : undefined),
      10_000,
      'the lenses to come back',
    );
  });
});
