// Restricted Mode end to end (WP26; P1-051, P1-126, D-M4-7, ADR 014, ADR 017): in the untrusted
// workspace of scripts/test-untrusted.mjs, which holds a copy of test/fixtures/workspace/nested.py,
// the Visualize lenses show (they run nothing), every view opens through the real engine with the
// banner that change detection is unavailable in Restricted Mode, the Changes view explains the
// same in its welcome state, the user's own rules file is ignored with a notice in the panel's
// banner when it is relative or inside the workspace, the language-server comparison runs, and the
// interpreter inside the workspace never runs.
import * as assert from 'node:assert';
import { existsSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { GraphDocument } from '../../src/shared/generated/graph';
import type { LanguageServerComparison } from '../../src/shared/webviewProtocol';
import type { ChangesTreeTestState } from '../../src/views/changesTree';
import {
  command,
  extension,
  graphPanelState,
  lastGraph,
  samePath,
  serialNow,
  shownAfter,
  waitFor,
  type Shown,
} from '../integration/helpers';

function required(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} is not set; run this suite through scripts/test-untrusted.mjs`);
  return value;
}

const marker = required('HEARBACK_UNTRUSTED_MARKER');
const workspaceFolder = required('HEARBACK_UNTRUSTED_WORKSPACE');
const workspaceRulesFile = required('HEARBACK_WORKSPACE_RULES_FILE');

const VISUALIZE_COMMAND = 'hearback.visualize';
const RESTRICTED_RULES =
  'In Restricted Mode, a rules file inside the workspace or given as a relative path is ignored.';

/** The workspace's copy of nested.py: its definitions' lines (test/repo/fixtures.test.ts pins them). */
const NESTED = {
  outer: 3,
  outerWeight: 4,
  ranking: 12,
  rankedWeight: 14,
  best: 19,
} as const;

function settings(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('hearback');
}

/** The Visualize lenses of the file, by line. */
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

/** Waits until the page reports a banner. */
async function bannerShown(key: string): Promise<readonly string[]> {
  return waitFor(
    async () => {
      const { banners } = await graphPanelState();
      return banners?.includes(key) === true ? banners : undefined;
    },
    30_000,
    `the page's banner ${key}`,
  );
}

/**
 * Asserts what Restricted Mode shows in a view: the change detection is unavailable because the
 * workspace is untrusted, as a diagnostic of the document and as a banner of the page, and nothing
 * is compared.
 */
async function assertUntrustedBanner(document: GraphDocument): Promise<void> {
  const unavailable = document.diagnostics.filter(
    (diagnostic) => diagnostic.code === 'git-unavailable',
  );
  assert.deepStrictEqual(
    unavailable.map((diagnostic) => diagnostic.args),
    [{ reason: 'untrusted' }],
    JSON.stringify(document.diagnostics),
  );
  assert.strictEqual(document.meta.baseRevision, undefined);
  assert.ok(document.nodes.every((node) => node.change === undefined));
  await bannerShown('diagnostic:git-unavailable');
}

suite('Restricted Mode: views, lenses and the Changes view', function () {
  this.timeout(120_000);
  const nested = vscode.Uri.file(path.join(workspaceFolder, 'nested.py'));

  // The hidden hearback._test.* commands are not contributed, so they do not activate the extension.
  suiteSetup(async () => {
    await extension().activate();
    assert.ok(existsSync(nested.fsPath), 'scripts/test-untrusted.mjs copies nested.py');
  });

  suiteTeardown(async () => {
    await settings().update('sideEffects.rulesFile', undefined, vscode.ConfigurationTarget.Global);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await command('workbench.view.explorer');
  });

  test('the Changes view explains that Git does not run in Restricted Mode (P1-051)', async () => {
    await command('workbench.view.extension.hearback');
    let last: ChangesTreeTestState | undefined;
    const state = await waitFor(
      async () => {
        last = await command<ChangesTreeTestState>('hearback._test.changesTree');
        return last.visible && last.state !== 'loading' ? last : undefined;
      },
      30_000,
      'the Changes view in Restricted Mode',
    ).catch((error: unknown) => {
      throw new Error(`${String(error)}; last: ${JSON.stringify(last)}`, { cause: error });
    });
    // The welcome content of the state 'untrusted' explains it; it shows only without items and
    // without a message.
    assert.strictEqual(state.state, 'untrusted', JSON.stringify(state));
    assert.deepStrictEqual(state.items, []);
    assert.strictEqual(state.message, undefined);
    const contributes = (
      extension().packageJSON as {
        contributes: { viewsWelcome: { view: string; when: string }[] };
      }
    ).contributes;
    assert.ok(
      contributes.viewsWelcome.some(
        (entry) =>
          entry.view === 'hearback.changes' && entry.when === 'hearback.changes.state == untrusted',
      ),
    );
    await command('workbench.view.explorer');
  });

  test('shows the Visualize lenses, nested functions included (WP18)', async () => {
    await vscode.window.showTextDocument(nested, { preview: false });
    const lenses = await visualizeLenses(nested);
    assert.deepStrictEqual(
      [...lenses.keys()].sort((a, b) => a - b),
      [NESTED.outer, NESTED.outerWeight, NESTED.ranking, 13, NESTED.rankedWeight, NESTED.best],
    );
  });

  test('every view opens, and its banner says change detection is unavailable in Restricted Mode (P1-126)', async () => {
    const shown: Shown[] = [];
    // A lens click: the class anatomy of a class, the control flow of a nested function.
    for (const [line, view, focus] of [
      [NESTED.ranking, 'classAnatomy', 'py:nested.Ranking'],
      [NESTED.outerWeight, 'controlFlow', 'py:nested.outer.weight@entry'],
    ] as const) {
      const lens = (await visualizeLenses(nested)).get(line);
      assert.ok(lens, `a Visualize lens on line ${String(line)}`);
      const after = await serialNow();
      const args: readonly unknown[] = lens.arguments ?? [];
      await command(lens.command, ...args);
      const result = await shownAfter(
        after,
        (document) => document.view === view && document.focus === focus,
        `the ${view} of ${focus}`,
      );
      shown.push(result);
      await assertUntrustedBanner(result.graph.document);
    }
    // The Show commands: the call graph at the cursor, the module graph of the folder.
    const editor = await vscode.window.showTextDocument(nested, { preview: false });
    editor.selection = new vscode.Selection(NESTED.best, 8, NESTED.best, 8);
    let after = await serialNow();
    await command('hearback.showCallGraph');
    const callGraph = await shownAfter(
      after,
      (document) => document.view === 'callGraph' && document.focus === 'py:nested.Ranking.best',
      'the call graph of Ranking.best',
    );
    assert.ok(
      callGraph.graph.document.edges.some(
        (edge) =>
          edge.kind === 'calls' &&
          edge.source === 'py:nested.Ranking.best' &&
          edge.target === 'py:nested.Ranking.ranked',
      ),
    );
    await assertUntrustedBanner(callGraph.graph.document);
    after = await serialNow();
    await command('hearback.showModuleGraph', nested, [nested]);
    const moduleGraph = await shownAfter(
      after,
      (document) => document.view === 'moduleGraph' && document.focus === 'py:nested',
      'the module graph of the workspace',
    );
    const modules = moduleGraph.graph.document.nodes
      .filter((node) => node.kind === 'module')
      .map((node) => node.id)
      .sort();
    assert.deepStrictEqual(modules, ['py:nested', 'py:sample']);
    await assertUntrustedBanner(moduleGraph.graph.document);
    for (const { state } of [...shown, callGraph, moduleGraph]) {
      assert.ok(
        state.target?.root !== undefined &&
          samePath(path.resolve(state.target.root), path.resolve(workspaceFolder)),
        JSON.stringify(state.target),
      );
    }
    assert.strictEqual(existsSync(marker), false);
  });

  // D-M4-7 (owner decision of 2026-12-06, ADR 014): the restricted rules file reaches the panel as
  // a rules-file-invalid banner (never a popup), and the built-in rules apply.
  test("the user's own rules file, relative or inside the workspace, is ignored with a banner in the panel", async () => {
    const editor = await vscode.window.showTextDocument(nested, { preview: false });
    editor.selection = new vscode.Selection(NESTED.best, 8, NESTED.best, 8);
    let after = await serialNow();
    await command('hearback.showClassAnatomy');
    await shownAfter(
      after,
      (document) => document.view === 'classAnatomy',
      'the class anatomy of nested.py',
    );
    const inside = path.join(workspaceFolder, workspaceRulesFile);
    for (const value of [workspaceRulesFile, inside]) {
      after = await serialNow();
      await settings().update('sideEffects.rulesFile', value, vscode.ConfigurationTarget.Global);
      // A setting change makes the open panel ask again (ADR 017).
      const { graph } = await shownAfter(
        after,
        (document) =>
          document.view === 'classAnatomy' &&
          document.diagnostics.some((diagnostic) => diagnostic.code === 'rules-file-invalid'),
        `the class anatomy with the rules file ${value}`,
      );
      const invalid = graph.document.diagnostics.find(
        (diagnostic) => diagnostic.code === 'rules-file-invalid',
      );
      assert.deepStrictEqual(invalid?.args, { path: value, detail: RESTRICTED_RULES });
      assert.strictEqual(invalid.severity, 'warning');
      await bannerShown('diagnostic:rules-file-invalid');
      // Change detection stays explained next to it.
      await assertUntrustedBanner(graph.document);
    }
    after = await serialNow();
    await settings().update('sideEffects.rulesFile', undefined, vscode.ConfigurationTarget.Global);
    const { graph } = await shownAfter(
      after,
      (document) =>
        document.view === 'classAnatomy' &&
        document.diagnostics.every((diagnostic) => diagnostic.code !== 'rules-file-invalid'),
      'the class anatomy without the rules file',
    );
    assert.ok(
      graph.document.diagnostics.some((diagnostic) => diagnostic.code === 'git-unavailable'),
    );
  });

  test('the language-server comparison runs and says that no provider answers (WP24)', async () => {
    const editor = await vscode.window.showTextDocument(nested, { preview: false });
    editor.selection = new vscode.Selection(NESTED.best, 8, NESTED.best, 8);
    const after = await serialNow();
    await command('hearback.showCallGraph');
    await shownAfter(
      after,
      (document) => document.view === 'callGraph' && document.focus === 'py:nested.Ranking.best',
      'the call graph of Ranking.best',
    );
    const before = await lastGraph();
    // Without extensions, no call hierarchy provider for Python is registered.
    const result = await command<LanguageServerComparison | null>(
      'hearback._test.compareWithLanguageServer',
    );
    assert.strictEqual(result?.outcome, 'unavailable', JSON.stringify(result));
    await bannerShown('languageServer:unavailable');
    assert.strictEqual((await lastGraph()).serial, before.serial);
  });

  test('the interpreter inside the workspace was never executed', () => {
    assert.strictEqual(existsSync(marker), false);
  });
});
