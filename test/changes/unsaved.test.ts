// The 'changes' label: an unsaved edit changes a view's change status (P1-050, host part). The
// fixture repository's sample.py is unchanged against HEAD, the default diff base. The call graph of
// greet shows its node unchanged; an unsaved edit of its body makes it modified (the host sends the
// dirty text and the base, the engine compares them), and reverting the edit makes it unchanged
// again. That committing an edit makes it unchanged is WP26's scenario.
import * as assert from 'node:assert';
import path from 'node:path';
import * as vscode from 'vscode';
import type { GraphDocument } from '../../src/shared/generated/graph';
import { command, extension, serialNow, shownAfter, waitFor } from '../integration/helpers';

interface Fixture {
  readonly root: string;
}

interface Snapshot {
  readonly root: string;
  readonly base?: { readonly base?: { readonly kind?: string } };
}

const STATE = 'hearback._test.changeTrackerState';
const GREET = 'py:sample.greet';

function fixture(): Fixture {
  const description = process.env.HEARBACK_GIT_FIXTURE;
  assert.ok(description, 'HEARBACK_GIT_FIXTURE is not set; run this label through vscode-test');
  return JSON.parse(description) as Fixture;
}

function samePath(a: string, b: string): boolean {
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  return fold ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The change status of greet's node in a call graph of it; undefined while there is none. */
function greetChange(document: GraphDocument): string | undefined {
  if (document.view !== 'callGraph' || document.focus !== GREET) {
    return undefined;
  }
  const node = document.nodes.find((candidate) => candidate.id === GREET);
  return node === undefined ? undefined : (node.change ?? 'unchanged');
}

suite('Changes: an unsaved edit in a view (P1-050)', function () {
  this.timeout(180_000);
  const { root } = fixture();
  const sample = vscode.Uri.file(path.join(root, 'sample.py'));

  suiteSetup(async () => {
    await extension().activate();
    // The default diff base, HEAD, against which sample.py is unchanged.
    await waitFor(
      async () => {
        const state = await command<{ repositories: readonly Snapshot[] }>(STATE, { start: true });
        const found = state.repositories.find((candidate) => samePath(candidate.root, root));
        return found?.base?.base?.kind === 'HEAD' ? true : undefined;
      },
      60_000,
      'the snapshot against HEAD',
    );
  });

  suiteTeardown(async () => {
    // Leave sample.py as it is on disk, and no editor that could ask to save it.
    await vscode.window.showTextDocument(sample, { preview: false });
    await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
  });

  test('an unsaved edit makes the node modified, and reverting it unchanged again', async () => {
    const editor = await vscode.window.showTextDocument(sample, {
      viewColumn: vscode.ViewColumn.One,
      preview: false,
    });
    const line = editor.document.lineAt(4).text;
    assert.strictEqual(line, '    return f"Hello, {name}"', 'the fixture changed');
    editor.selection = new vscode.Selection(3, 6, 3, 6);
    let after = await serialNow();
    await command('hearback.showCallGraph');
    const before = await shownAfter(
      after,
      (document) => greetChange(document) === 'unchanged',
      'the call graph of greet, unchanged',
    );
    assert.strictEqual(before.graph.document.meta.baseRevision !== undefined, true);
    // An unsaved edit of greet's body.
    after = before.graph.serial ?? 0;
    const edit = new vscode.WorkspaceEdit();
    edit.insert(sample, new vscode.Position(4, line.length - 1), '!');
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.ok(editor.document.isDirty);
    const modified = await shownAfter(
      after,
      (document) => greetChange(document) === 'modified',
      'the call graph of greet, modified by the unsaved edit',
    );
    assert.strictEqual(modified.graph.target?.nodeId, GREET);
    // Reverting the edit: the text equals the base again.
    after = modified.graph.serial ?? 0;
    await vscode.window.showTextDocument(sample, { preview: false });
    await vscode.commands.executeCommand('workbench.action.files.revert');
    await shownAfter(
      after,
      (document) => greetChange(document) === 'unchanged',
      'the call graph of greet, unchanged after the revert',
    );
  });
});
