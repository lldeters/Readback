// The 'changes' label: the Changes view against the fixture repository (WP19, P1-094, P1-095).
// Showing the view lists the repository and its changed files from Git alone; expanding a file
// (hearback._test.changesTree's expand, which reveals it as the user expands it) computes its
// symbols with diff/compare; a click on a symbol, ghosts included, runs its item's command and
// shows its view in the graph panel, whose view and focused node id the test state reports.
import * as assert from 'node:assert';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { ChangesTestItem, ChangesTreeTestState } from '../../src/views/changesTree';
import {
  command,
  extension,
  graphPanelState,
  serialNow,
  shownAfter,
  waitFor,
} from '../integration/helpers';

interface Fixture {
  readonly root: string;
  readonly head: string;
  readonly mergeBase?: string;
}

interface Snapshot {
  readonly root: string;
  readonly base?: { readonly base?: { readonly kind?: string } };
}

const STATE = 'hearback._test.changeTrackerState';
const TREE = 'hearback._test.changesTree';
const CONTAINER = 'workbench.view.extension.hearback';

function fixture(): Fixture {
  const description = process.env.HEARBACK_GIT_FIXTURE;
  assert.ok(description, 'HEARBACK_GIT_FIXTURE is not set; run this label through vscode-test');
  return JSON.parse(description) as Fixture;
}

function samePath(a: string, b: string): boolean {
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  return fold ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** sample.py with greet changed and a class with a method added. */
const EDITED = `"""Fixture workspace for the VS Code integration tests."""


def greet(name: str) -> str:
    return f"Hello, {name}!"


class Greeter:
    def hello(self) -> str:
        return greet("you")
`;

suite('Changes: the Changes view', function () {
  this.timeout(180_000);
  const { root, head, mergeBase } = fixture();
  const sample = path.join(root, 'sample.py');
  const settings = () => vscode.workspace.getConfiguration('hearback');
  let original = '';

  async function trackerBase(kind: string): Promise<void> {
    await waitFor(
      async () => {
        const state = await command<{ repositories: readonly Snapshot[] }>(STATE, { start: true });
        const found = state.repositories.find((candidate) => samePath(candidate.root, root));
        return found?.base?.base?.kind === kind ? true : undefined;
      },
      60_000,
      `the snapshot against ${kind}`,
    );
  }

  /** The view once accept() holds for its state. */
  async function view(
    accept: (state: ChangesTreeTestState) => boolean,
    description: string,
    expand?: readonly string[],
  ): Promise<ChangesTreeTestState> {
    let last: ChangesTreeTestState | undefined;
    try {
      return await waitFor(
        async () => {
          last = await command<ChangesTreeTestState>(TREE, expand === undefined ? {} : { expand });
          return accept(last) ? last : undefined;
        },
        90_000,
        description,
      );
    } catch (error) {
      throw new Error(`${String(error)}; last: ${JSON.stringify(last)}`, { cause: error });
    }
  }

  function fileItem(state: ChangesTreeTestState, file: string): ChangesTestItem | undefined {
    return state.items[0]?.children?.find((item) => item.label === file);
  }

  function symbolItems(state: ChangesTreeTestState, file: string): readonly ChangesTestItem[] {
    return (fileItem(state, file)?.children ?? []).filter((item) =>
      (item.contextValue ?? '').startsWith('hearback.symbol.'),
    );
  }

  /** Clicks an item: runs its command with its arguments, as VS Code does. */
  async function click(item: ChangesTestItem | undefined): Promise<void> {
    assert.ok(item?.command, JSON.stringify(item));
    await command(item.command.command, ...item.command.arguments);
  }

  async function refreshGit(): Promise<void> {
    await vscode.commands.executeCommand('git.refresh', vscode.Uri.file(root));
  }

  suiteSetup(async () => {
    await extension().activate();
    original = readFileSync(sample, 'utf8');
    await command(CONTAINER);
  });

  suiteTeardown(async () => {
    writeFileSync(sample, original);
    await refreshGit();
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await settings().update('diff.base', undefined, vscode.ConfigurationTarget.Global);
    await trackerBase('HEAD');
    await command('workbench.view.explorer');
  });

  test('lists nothing but its welcome content while nothing changed since HEAD', async () => {
    await trackerBase('HEAD');
    // Shown by suiteSetup; VS Code reports the visibility a moment later.
    const state = await view(
      (candidate) => candidate.state === 'noChanges' && candidate.visible,
      'the Changes view without changes',
    );
    assert.deepStrictEqual(state.items, []);
    assert.strictEqual(state.message, undefined);
    assert.strictEqual(state.description, `vs HEAD (${head.slice(0, 7)})`);
  });

  test('lists a changed file, its symbols on expansion, and shows them on a click (P1-094, P1-095)', async () => {
    writeFileSync(sample, EDITED);
    await refreshGit();
    const listed = await view(
      (candidate) =>
        candidate.state === 'changes' && fileItem(candidate, 'sample.py') !== undefined,
      'sample.py in the Changes view',
    );
    const [repository] = listed.items;
    assert.ok(repository);
    assert.strictEqual(repository.contextValue, 'hearback.repository');
    assert.strictEqual(repository.description, `vs HEAD (${head.slice(0, 7)})`);
    const file = fileItem(listed, 'sample.py');
    assert.strictEqual(file?.description, '~');
    assert.strictEqual(file.contextValue, 'hearback.file.modified');
    // Listing the file computed nothing: its symbols come with its expansion.
    assert.strictEqual(file.children, undefined);

    const expanded = await view(
      (candidate) => symbolItems(candidate, 'sample.py').length > 0,
      'the symbols of sample.py',
      [sample],
    );
    assert.deepStrictEqual(
      symbolItems(expanded, 'sample.py').map((item) => [
        item.label,
        item.description,
        item.contextValue,
      ]),
      [
        // The module's own part gained a class.
        ['sample', '~', 'hearback.symbol.module.modified'],
        ['greet', '~', 'hearback.symbol.function.modified'],
        ['Greeter', '+', 'hearback.symbol.class.added'],
        ['Greeter.hello', '+', 'hearback.symbol.method.added'],
      ],
    );
    const [, greet, , hello] = symbolItems(expanded, 'sample.py');

    let after = await serialNow();
    await click(hello);
    let shown = await shownAfter(
      after,
      (document) =>
        document.view === 'classAnatomy' && document.focus === 'py:sample.Greeter.hello',
      'the class anatomy focused on Greeter.hello',
    );
    assert.strictEqual(shown.state.view, 'classAnatomy');
    assert.strictEqual(shown.state.target?.nodeId, 'py:sample.Greeter.hello');

    after = await serialNow();
    await click(greet);
    shown = await shownAfter(
      after,
      (document) => document.view === 'controlFlow' && document.focus !== undefined,
      'the control flow of greet',
    );
    assert.strictEqual(shown.state.view, 'controlFlow');
    assert.ok(
      shown.state.target?.nodeId?.startsWith('py:sample.greet'),
      JSON.stringify(shown.state.target),
    );
  });

  test('lists ghosts against the merge base and shows a deleted function on a click (P1-095)', async () => {
    assert.ok(mergeBase !== undefined, 'the fixture has no merge base');
    writeFileSync(sample, original);
    await refreshGit();
    await settings().update('diff.base', 'mergeBase', vscode.ConfigurationTarget.Global);
    await trackerBase('mergeBase');
    const deleted = path.join(root, 'deleted_on_branch.py');
    const listed = await view(
      (candidate) =>
        candidate.state === 'changes' &&
        fileItem(candidate, 'deleted_on_branch.py') !== undefined &&
        candidate.description === `vs the merge base with main (${mergeBase.slice(0, 7)})`,
      'the files of the branch against the merge base',
    );
    assert.deepStrictEqual(
      listed.items[0]?.children?.map((item) => [item.label, item.description]),
      [
        ['branch_only.py', '~'],
        ['deleted_on_branch.py', '−'],
        ['feature_added.py', '+'],
        ['renamed_new.py', '~'],
      ],
    );
    const expanded = await view(
      (candidate) => symbolItems(candidate, 'deleted_on_branch.py').length > 0,
      'the ghosts of deleted_on_branch.py',
      [deleted],
    );
    const ghosts = symbolItems(expanded, 'deleted_on_branch.py');
    assert.deepStrictEqual(
      ghosts.map((item) => [item.label, item.description, item.contextValue]),
      [
        ['deleted_on_branch', '−', 'hearback.symbol.module.deleted'],
        ['legacy', '−', 'hearback.symbol.function.deleted'],
      ],
    );
    const after = await serialNow();
    await click(ghosts[1]);
    const shown = await shownAfter(
      after,
      (document) =>
        document.view === 'controlFlow' && document.nodes.some((node) => node.change === 'deleted'),
      'the control flow of the deleted function legacy',
    );
    assert.strictEqual(shown.state.view, 'controlFlow');
    assert.ok(
      shown.state.target?.nodeId?.startsWith('py:deleted_on_branch.legacy'),
      JSON.stringify(shown.state.target),
    );
    const state = await graphPanelState();
    assert.deepStrictEqual(state.errors, []);
  });
});
