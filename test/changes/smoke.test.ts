// The 'changes' label (WP13, P1-038): VS Code's own Git extension against a temporary repository
// that scripts/git-fixture.mjs created hermetically (.vscode-test.mjs passes its description in
// HEARBACK_GIT_FIXTURE). Hearback acquires Git only for a view request, sees the repository and
// its HEAD, and reads committed text through Repository.show.
import * as assert from 'node:assert';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { command, extension, waitFor } from '../integration/helpers';

interface Fixture {
  readonly root: string;
  readonly head: string;
  readonly branch: string;
  readonly files: readonly string[];
}

interface FileChange {
  readonly file: string;
  readonly path: string;
  readonly kind: string;
}

interface Snapshot {
  readonly root: string;
  readonly head?: { readonly name?: string; readonly commit?: string };
  readonly base?: { readonly status: string; readonly base?: Record<string, unknown> };
  readonly changes: readonly FileChange[];
}

interface TrackerState {
  readonly status: string;
  readonly reason?: string;
  readonly repositories: readonly Snapshot[];
  readonly base?: Record<string, unknown>;
}

const STATE = 'hearback._test.changeTrackerState';

function fixture(): Fixture {
  const description = process.env.HEARBACK_GIT_FIXTURE;
  assert.ok(description, 'HEARBACK_GIT_FIXTURE is not set; run this label through vscode-test');
  return JSON.parse(description) as Fixture;
}

/** Git and VS Code may spell a path differently where the file system ignores case. */
function samePath(a: string, b: string): boolean {
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  return fold ? a.toLowerCase() === b.toLowerCase() : a === b;
}

// Root-level hook: it runs before the suites of every file in this label, whatever order Mocha
// loads them in, so it sees the tracker before any test asks for Git.
let statusAfterActivation: string | undefined;
suiteSetup(async () => {
  await extension().activate();
  statusAfterActivation = (await command<TrackerState>(STATE)).status;
});

suite('Changes: Git smoke test', function () {
  this.timeout(90_000);
  const { root, head, branch, files } = fixture();
  const [committed = 'sample.py'] = files;
  const file = path.join(root, committed);

  async function repository(
    accept: (snapshot: Snapshot) => boolean,
    description: string,
  ): Promise<Snapshot> {
    return waitFor(
      async () => {
        const state = await command<TrackerState>(STATE, { start: true });
        const found = state.repositories.find((snapshot) => samePath(snapshot.root, root));
        return found !== undefined && accept(found) ? found : undefined;
      },
      30_000,
      description,
    );
  }

  /** git status after an edit on disk: the Git extension waits for window focus otherwise. */
  async function refreshGit(): Promise<void> {
    await vscode.commands.executeCommand('git.refresh', vscode.Uri.file(root));
  }

  test('does not acquire Git on activation', () => {
    assert.strictEqual(statusAfterActivation, 'idle');
  });

  test('initializes the Git API and resolves HEAD', async () => {
    const snapshot = await repository(
      (candidate) => candidate.base?.status === 'resolved',
      'the fixture repository with a resolved base',
    );
    assert.deepStrictEqual(snapshot.head, { name: branch, commit: head });
    assert.deepStrictEqual(snapshot.base, {
      status: 'resolved',
      base: { kind: 'HEAD', revision: head },
    });
    assert.deepStrictEqual(snapshot.changes, []);
    const state = await command<TrackerState>(STATE);
    assert.strictEqual(state.status, 'ready');
  });

  test('reads a committed file with show()', async () => {
    await repository((candidate) => candidate.base?.status === 'resolved', 'a resolved base');
    const text = readFileSync(file, 'utf8');
    const dirty = await command<TrackerState>(STATE, { baseOf: file, dirty: true });
    assert.deepStrictEqual(dirty.base, { kind: 'base', base: { revision: head, text } });
    // A clean file that Git reports as unchanged needs no base text.
    const clean = await command<TrackerState>(STATE, { baseOf: file });
    assert.deepStrictEqual(clean.base, { kind: 'unchanged', revision: head });
  });

  test('sees an edit and an untracked file, and their removal', async () => {
    const original = readFileSync(file, 'utf8');
    const added = path.join(root, 'added_module.py');
    try {
      writeFileSync(file, `${original}\n\ndef farewell() -> str:\n    return "bye"\n`);
      writeFileSync(added, 'VALUE = 1\n');
      await refreshGit();
      const changed = await repository(
        (candidate) => candidate.changes.length === 2,
        'the edit and the untracked file',
      );
      assert.deepStrictEqual(
        changed.changes.map(({ path: relative, kind }) => [relative, kind]),
        [
          ['added_module.py', 'added'],
          [committed, 'modified'],
        ],
      );
      const base = await command<TrackerState>(STATE, { baseOf: file });
      assert.deepStrictEqual(base.base, { kind: 'base', base: { revision: head, text: original } });
    } finally {
      writeFileSync(file, original);
      rmSync(added, { force: true });
      await refreshGit();
    }
    await repository((candidate) => candidate.changes.length === 0, 'a clean work tree again');
  });
});
