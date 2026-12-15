// The 'changes' label: Hearback's settings at runtime (P1-125, P1-040, WP26). The tests change
// settings only through ConfigurationTarget.Global, which writes the user's settings outside the
// repository, and restore every one of them in teardown. A shown view follows each change at once:
// hearback.diff.mainBranch names the main branch of the merge base, or the view and the Changes
// view explain why there is none; hearback.graph.defaultHops and hearback.graph.maxNodes reach a
// shown call graph and the page; hearback.sideEffects.rulesFile from the user's settings (a file
// outside the workspace) switches off a built-in rule, and an invalid file shows its banner while
// the built-in rules apply again. The switch between HEAD and the merge base is the scenario's
// (scenario.test.ts) and the merge base's (mergeBase.test.ts).
import * as assert from 'node:assert';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import type { GraphDocument } from '../../src/shared/generated/graph';
import type { ChangesTreeTestState } from '../../src/views/changesTree';
import {
  command,
  cursorAt,
  extension,
  graphPanelState,
  lastGraph,
  serialNow,
  shownAfter,
  waitFor,
} from '../integration/helpers';
import {
  CHANGES_CONTAINER,
  CHANGES_TREE,
  backToHead,
  fixture,
  settings,
  trackerSnapshot,
} from './fixture';

/** Every setting a test here changes; teardown resets each to its default. */
const CHANGED = [
  'diff.base',
  'diff.mainBranch',
  'graph.defaultHops',
  'graph.maxNodes',
  'sideEffects.rulesFile',
] as const;

const CLIENT = 'py:retrying_client.RetryingClient';
const GET = `${CLIENT}.get`;
const SEND = `${CLIENT}._send`;
const LOG_RETRY = `${CLIENT}._log_retry`;

/** The rule ids of a node's side effects (MemberProps.sideEffects). */
function sideEffectRules(document: GraphDocument, id: string): string[] {
  const node = document.nodes.find((candidate) => candidate.id === id);
  const props = (node as { props?: { sideEffects?: readonly { rule?: string }[] } } | undefined)
    ?.props;
  return (props?.sideEffects ?? []).map((effect) => effect.rule ?? '');
}

function codes(document: GraphDocument): string[] {
  return document.diagnostics.map((diagnostic) => diagnostic.code);
}

suite('Changes: settings at runtime (P1-125)', function () {
  this.timeout(300_000);
  const { root, head, mergeBase, mainBranch } = fixture();
  let folder = '';

  async function update(key: (typeof CHANGED)[number], value: unknown): Promise<void> {
    await settings().update(key, value, vscode.ConfigurationTarget.Global);
  }

  async function changesView(
    accept: (state: ChangesTreeTestState) => boolean,
    description: string,
  ): Promise<ChangesTreeTestState> {
    let last: ChangesTreeTestState | undefined;
    try {
      return await waitFor(
        async () => {
          last = await command<ChangesTreeTestState>(CHANGES_TREE);
          return accept(last) ? last : undefined;
        },
        60_000,
        description,
      );
    } catch (error) {
      throw new Error(`${String(error)}; last: ${JSON.stringify(last)}`, { cause: error });
    }
  }

  /** The page shows the banner of a diagnostic code. */
  async function banner(code: string): Promise<void> {
    await waitFor(
      async () => {
        const state = await graphPanelState();
        return state.banners?.includes(`diagnostic:${code}`) === true ? true : undefined;
      },
      30_000,
      `the page's banner for ${code}`,
    );
  }

  suiteSetup(async () => {
    await extension().activate();
    folder = mkdtempSync(path.join(os.tmpdir(), 'hearback-settings-'));
    await trackerSnapshot(
      root,
      (snapshot) => snapshot.base?.base?.kind === 'HEAD' && snapshot.changes.length === 0,
      'the clean work tree against HEAD',
    );
  });

  teardown(async () => {
    for (const key of CHANGED) {
      await update(key, undefined);
    }
    await backToHead(root);
  });

  suiteTeardown(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await command('workbench.view.explorer');
    rmSync(folder, { recursive: true, force: true });
  });

  test('hearback.diff.mainBranch names the main branch, or the views explain why it cannot (P1-040)', async () => {
    await cursorAt(0, 6, 'branch_only.py');
    let after = await serialNow();
    await command('hearback.showControlFlow');
    const atHead = await shownAfter(
      after,
      (document) =>
        document.view === 'controlFlow' &&
        document.focus === 'py:branch_only.greet@entry' &&
        document.meta.baseRevision === head,
      'the control flow of greet against HEAD',
    );
    await command(CHANGES_CONTAINER);

    // The setting names the branch the merge base comes from.
    after = atHead.graph.serial ?? 0;
    await update('diff.base', 'mergeBase');
    await update('diff.mainBranch', mainBranch);
    const named = await trackerSnapshot(
      root,
      (snapshot) => snapshot.base?.base?.source === 'setting',
      'the merge base with the main branch of the setting',
    );
    assert.deepStrictEqual(named.base?.base, {
      kind: 'mergeBase',
      revision: mergeBase,
      mainBranch,
      source: 'setting',
    });
    await shownAfter(
      after,
      (document) =>
        document.view === 'controlFlow' &&
        document.meta.baseRevision === mergeBase &&
        document.nodes.some((node) => node.change === 'modified'),
      'the control flow of greet against the merge base of the setting',
    );
    await changesView(
      (state) =>
        state.state === 'changes' &&
        state.description === `vs the merge base with ${mainBranch} (${mergeBase.slice(0, 7)})`,
      'the Changes view against the merge base of the setting',
    );

    // A branch that does not exist: no base, and both views say why.
    after = await serialNow();
    await update('diff.mainBranch', 'no-such-branch');
    const missing = await trackerSnapshot(
      root,
      (snapshot) => snapshot.base?.status === 'problem',
      'the problem of a missing main branch',
    );
    assert.deepStrictEqual(missing.base?.problem, {
      kind: 'mainBranchNotFound',
      mainBranch: 'no-such-branch',
    });
    const unavailable = await shownAfter(
      after,
      (document) => document.view === 'controlFlow' && codes(document).includes('base-unavailable'),
      'the control flow without a base',
    );
    const diagnostic = unavailable.graph.document.diagnostics.find(
      (candidate) => candidate.code === 'base-unavailable',
    );
    assert.deepStrictEqual(diagnostic?.args, {
      reason: 'mainBranchNotFound',
      mainBranch: 'no-such-branch',
    });
    // The working version is still shown, uncompared.
    assert.strictEqual(unavailable.graph.document.meta.baseRevision, undefined);
    assert.ok(unavailable.graph.document.nodes.length > 0);
    await banner('base-unavailable');
    const explained = await changesView(
      (state) => state.state === 'baseNotFound',
      'the Changes view without a base',
    );
    assert.strictEqual(explained.baseProblem, 'mainBranchNotFound');
    assert.deepStrictEqual(explained.items, []);

    // A name git does not accept for a branch.
    await update('diff.mainBranch', 'bad..name');
    const invalid = await trackerSnapshot(
      root,
      (snapshot) => snapshot.base?.problem?.kind === 'invalidMainBranch',
      'the problem of an invalid branch name',
    );
    assert.strictEqual(invalid.base?.status, 'problem');
    await changesView(
      (state) => state.state === 'baseNotFound' && state.baseProblem === 'invalidMainBranch',
      'the Changes view with an invalid branch name',
    );
    await command('workbench.view.explorer');
  });

  test('hearback.graph.defaultHops and hearback.graph.maxNodes reach a shown call graph', async () => {
    await cursorAt(17, 8, 'retrying_client.py');
    let after = await serialNow();
    await command('hearback.showCallGraph');
    const two = await shownAfter(
      after,
      (document) => document.view === 'callGraph' && document.focus === GET,
      'the call graph of get with the default hops',
    );
    // Two levels: _request_with_retry, then what it calls.
    const ids = (document: GraphDocument) => document.nodes.map((node) => node.id);
    assert.ok(ids(two.graph.document).includes(SEND), JSON.stringify(ids(two.graph.document)));
    assert.deepStrictEqual(two.graph.settings, { maxNodes: 300, defaultHops: 2 });

    after = two.graph.serial ?? 0;
    await update('graph.defaultHops', 1);
    const one = await shownAfter(
      after,
      (document) =>
        document.view === 'callGraph' && document.focus === GET && !ids(document).includes(SEND),
      'the call graph of get with one level',
    );
    assert.ok(
      ids(one.graph.document).includes(`${CLIENT}._request_with_retry`),
      JSON.stringify(ids(one.graph.document)),
    );
    assert.strictEqual(one.graph.settings.defaultHops, 1);

    after = one.graph.serial ?? 0;
    await update('graph.maxNodes', 50);
    const capped = await shownAfter(
      after,
      (document) => document.view === 'callGraph' && document.focus === GET,
      'the call graph of get with the new maxNodes',
    );
    assert.deepStrictEqual(capped.graph.settings, { maxNodes: 50, defaultHops: 1 });
    // The page took the settings: its last graph message carries them.
    assert.deepStrictEqual((await lastGraph()).settings, { maxNodes: 50, defaultHops: 1 });

    after = capped.graph.serial ?? 0;
    await update('graph.defaultHops', undefined);
    await update('graph.maxNodes', undefined);
    const back = await shownAfter(
      after,
      (document) =>
        document.view === 'callGraph' && document.focus === GET && ids(document).includes(SEND),
      'the call graph of get with the default hops again',
    );
    assert.deepStrictEqual(back.graph.settings, { maxNodes: 300, defaultHops: 2 });
  });

  test('hearback.sideEffects.rulesFile from the user settings applies at once; an invalid file shows a banner', async () => {
    const client = vscode.Uri.file(path.join(root, 'retrying_client.py'));
    let after = await serialNow();
    await command('hearback.showClassAnatomy', client, [client]);
    const builtIn = await shownAfter(
      after,
      (document) =>
        document.view === 'classAnatomy' &&
        sideEffectRules(document, LOG_RETRY).includes('output.print'),
      'the class anatomy with the built-in print rule',
    );

    // A rules file of the user's, outside the workspace, switches the print rule off.
    const rules = path.join(folder, 'rules.json');
    writeFileSync(rules, JSON.stringify({ version: 1, rules: [], disable: ['output.print'] }));
    after = builtIn.graph.serial ?? 0;
    await update('sideEffects.rulesFile', rules);
    const disabled = await shownAfter(
      after,
      (document) =>
        document.view === 'classAnatomy' &&
        document.nodes.some((node) => node.id === LOG_RETRY) &&
        !sideEffectRules(document, LOG_RETRY).includes('output.print'),
      'the class anatomy without the print rule',
    );
    assert.ok(!codes(disabled.graph.document).includes('rules-file-invalid'));
    // Other built-in rules still apply.
    assert.deepStrictEqual(sideEffectRules(disabled.graph.document, SEND), [
      ...sideEffectRules(builtIn.graph.document, SEND),
    ]);

    // An invalid file: its banner, and the built-in rules again.
    const broken = path.join(folder, 'broken.json');
    writeFileSync(broken, '{ "version": 1, ');
    after = disabled.graph.serial ?? 0;
    await update('sideEffects.rulesFile', broken);
    await shownAfter(
      after,
      (document) =>
        document.view === 'classAnatomy' &&
        codes(document).includes('rules-file-invalid') &&
        sideEffectRules(document, LOG_RETRY).includes('output.print'),
      'the class anatomy with the invalid rules file',
    );
    await banner('rules-file-invalid');
  });
});
