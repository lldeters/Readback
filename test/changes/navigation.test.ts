// The 'changes' label: a ghost opens its base version (WP17, ADR 017). Against the merge base, the
// fixture repository's branch deleted deleted_on_branch.py, so the module graph of the folder
// draws its module as a ghost whose range refers to the merge base's text. A click on it (the test
// hook clickNode, which posts openNode as a click does) opens that text through the Git
// extension's git: URI, read-only, at the ghost's range.
import * as assert from 'node:assert';
import path from 'node:path';
import * as vscode from 'vscode';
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
  readonly mergeBase?: string;
}

interface Snapshot {
  readonly root: string;
  readonly base?: { readonly base?: { readonly kind?: string; readonly revision?: string } };
}

const STATE = 'hearback._test.changeTrackerState';
const DELETED = 'py:deleted_on_branch';

function fixture(): Fixture {
  const description = process.env.HEARBACK_GIT_FIXTURE;
  assert.ok(description, 'HEARBACK_GIT_FIXTURE is not set; run this label through vscode-test');
  return JSON.parse(description) as Fixture;
}

function samePath(a: string, b: string): boolean {
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  return fold ? a.toLowerCase() === b.toLowerCase() : a === b;
}

suite('Changes: navigation to the base version', function () {
  this.timeout(180_000);
  const { root, mergeBase } = fixture();
  const settings = () => vscode.workspace.getConfiguration('hearback');

  async function trackerBase(kind: string, description: string): Promise<void> {
    await waitFor(
      async () => {
        const state = await command<{ repositories: readonly Snapshot[] }>(STATE, { start: true });
        const found = state.repositories.find((candidate) => samePath(candidate.root, root));
        return found?.base?.base?.kind === kind ? true : undefined;
      },
      60_000,
      description,
    );
  }

  suiteSetup(async () => {
    await extension().activate();
    assert.ok(mergeBase !== undefined, 'the fixture has no merge base');
  });

  // Back to HEAD, and wait until the tracker took it, so that another file's suite sees HEAD.
  teardown(async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await settings().update('diff.base', undefined, vscode.ConfigurationTarget.Global);
    await trackerBase('HEAD', 'the snapshot against HEAD again');
  });

  test("a ghost module opens the merge base's text read-only at its range", async () => {
    await settings().update('diff.base', 'mergeBase', vscode.ConfigurationTarget.Global);
    await trackerBase('mergeBase', 'the snapshot against the merge base');
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri;
    assert.ok(folder);
    const after = await serialNow();
    await command('hearback.showModuleGraph', folder, [folder]);
    const { graph } = await shownAfter(
      after,
      (document) =>
        document.view === 'moduleGraph' &&
        document.nodes.some((node) => node.id === DELETED && node.change === 'deleted'),
      'the module graph with the deleted module as a ghost',
    );
    const ghost = graph.document.nodes.find((node) => node.id === DELETED);
    const range = ghost?.range;
    assert.ok(range, JSON.stringify(ghost));
    assert.strictEqual(range.revision, mergeBase);
    assert.ok(samePath(range.file, path.join(root, 'deleted_on_branch.py')), range.file);
    assert.ok(
      await command<boolean>('hearback._test.webviewAction', {
        kind: 'clickNode',
        nodeId: DELETED,
        focusEditor: false,
      }),
    );
    const editor = await waitFor(
      () =>
        Promise.resolve(
          vscode.window.visibleTextEditors.find(
            (candidate) =>
              candidate.document.uri.scheme === 'git' &&
              samePath(candidate.document.uri.fsPath, range.file),
          ),
        ),
      60_000,
      'the base version of deleted_on_branch.py in an editor',
    );
    assert.strictEqual(editor.document.getText(), 'def legacy() -> int:\n    return 1\n');
    // A module has no name range: the cursor goes to the start of its range.
    assert.strictEqual(editor.selection.start.line, range.start.line);
    assert.strictEqual(editor.selection.start.character, range.start.character);
    assert.ok(editor.selection.isEmpty);
    // Read-only: the Git extension's file system cannot write.
    assert.strictEqual(vscode.workspace.fs.isWritableFileSystem('git'), false);
    const state = await graphPanelState();
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
  });
});
