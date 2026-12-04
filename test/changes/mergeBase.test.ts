// The 'changes' label against the merge base (P1-039, D07, ADR 016): the fixture repository's HEAD
// is on 'feature', one commit after main. Against HEAD its work tree is clean; against the merge
// base the branch's commit shows, composed with the work tree. Hearback reads the commits'
// changes with diffBetween, a diff between two trees, so a snapshot never rewrites .git/index:
// a file touched without a change of content stays stat-dirty in the index.
import * as assert from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { command, extension, waitFor } from '../integration/helpers';

interface Fixture {
  readonly root: string;
  readonly head: string;
  readonly branch: string;
  readonly mainBranch?: string;
  readonly mergeBase?: string;
}

interface FileChange {
  readonly path: string;
  readonly kind: string;
  readonly basePath?: string;
}

interface Snapshot {
  readonly root: string;
  readonly base?: {
    readonly status: string;
    readonly base?: { readonly kind?: string; readonly revision?: string };
  };
  readonly changes: readonly FileChange[];
}

interface TrackerState {
  readonly repositories: readonly Snapshot[];
  readonly base?: Record<string, unknown>;
}

const STATE = 'hearback._test.changeTrackerState';

function fixture(): Fixture {
  const description = process.env.HEARBACK_GIT_FIXTURE;
  assert.ok(description, 'HEARBACK_GIT_FIXTURE is not set; run this label through vscode-test');
  return JSON.parse(description) as Fixture;
}

function samePath(a: string, b: string): boolean {
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  return fold ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function summary(snapshot: Snapshot): string[] {
  return snapshot.changes.map(({ path: relative, kind, basePath }) =>
    basePath === undefined ? `${relative} ${kind}` : `${relative} ${kind} from ${basePath}`,
  );
}

/** Content and modification time of .git/index: a rewrite changes the time at least. */
function indexState(root: string): string {
  const index = path.join(root, '.git', 'index');
  const hash = createHash('sha256').update(readFileSync(index)).digest('hex');
  return `${hash} ${String(statSync(index).mtimeMs)}`;
}

suite('Changes: the merge base', function () {
  this.timeout(90_000);
  const { root, mainBranch, mergeBase } = fixture();
  const settings = () => vscode.workspace.getConfiguration('hearback');

  async function snapshot(
    accept: (candidate: Snapshot) => boolean,
    description: string,
  ): Promise<Snapshot> {
    return waitFor(
      async () => {
        const state = await command<TrackerState>(STATE, { start: true });
        const found = state.repositories.find((candidate) => samePath(candidate.root, root));
        return found !== undefined && accept(found) ? found : undefined;
      },
      30_000,
      description,
    );
  }

  const againstMergeBase = (candidate: Snapshot) =>
    candidate.base?.base?.kind === 'mergeBase' && candidate.base.base.revision === mergeBase;

  async function refreshGit(): Promise<void> {
    await vscode.commands.executeCommand('git.refresh', vscode.Uri.file(root));
  }

  suiteSetup(async () => {
    await extension().activate();
    assert.ok(mainBranch !== undefined && mergeBase !== undefined, 'the fixture has no branch');
  });

  // Back to HEAD, and wait until the tracker took it, so that another file's suite sees HEAD.
  teardown(async () => {
    await settings().update('diff.base', undefined, vscode.ConfigurationTarget.Global);
    await snapshot(
      (candidate) => candidate.base?.base?.kind === 'HEAD',
      'the snapshot against HEAD again',
    );
  });

  test('shows the branch only against the merge base (P1-039)', async () => {
    const head = await snapshot(
      (candidate) => candidate.base?.base?.kind === 'HEAD',
      'the snapshot against HEAD',
    );
    assert.deepStrictEqual(head.changes, []);
    await settings().update('diff.base', 'mergeBase', vscode.ConfigurationTarget.Global);
    const branch = await snapshot(againstMergeBase, 'the snapshot against the merge base');
    assert.deepStrictEqual(summary(branch), [
      'branch_only.py modified',
      'deleted_on_branch.py deleted',
      'feature_added.py added',
      'renamed_new.py renamed from renamed_old.py',
    ]);
    // The base text of a file the branch changed is main's.
    const base = await command<TrackerState>(STATE, { baseOf: path.join(root, 'branch_only.py') });
    assert.deepStrictEqual(base.base, {
      kind: 'base',
      base: {
        revision: mergeBase,
        text: 'def greet(name: str) -> str:\n    return "Hello, " + name\n',
      },
    });
  });

  test('composes the branch with the work tree (D07)', async () => {
    await settings().update('diff.base', 'mergeBase', vscode.ConfigurationTarget.Global);
    await snapshot(againstMergeBase, 'the snapshot against the merge base');
    const recreated = path.join(root, 'deleted_on_branch.py');
    const added = path.join(root, 'feature_added.py');
    const addedText = readFileSync(added, 'utf8');
    const untracked = path.join(root, 'untracked_new.py');
    try {
      // Created again after the branch deleted it: the merge base has it, so it is modified.
      writeFileSync(recreated, 'def legacy() -> int:\n    return 4\n');
      // Added by the branch and deleted in the work tree: no change at all against the base.
      rmSync(added);
      writeFileSync(untracked, 'VALUE = 1\n');
      await refreshGit();
      const composed = await snapshot(
        (candidate) =>
          againstMergeBase(candidate) &&
          candidate.changes.some((change) => change.path === 'untracked_new.py'),
        'the work tree on top of the branch',
      );
      assert.deepStrictEqual(summary(composed), [
        'branch_only.py modified',
        'deleted_on_branch.py modified',
        'renamed_new.py renamed from renamed_old.py',
        'untracked_new.py added',
      ]);
    } finally {
      rmSync(recreated, { force: true });
      rmSync(untracked, { force: true });
      writeFileSync(added, addedText);
      await refreshGit();
    }
    await snapshot(
      (candidate) => againstMergeBase(candidate) && candidate.changes.length === 4,
      'the branch alone again',
    );
  });

  test('never rewrites .git/index (D07)', async () => {
    await settings().update('diff.base', 'mergeBase', vscode.ConfigurationTarget.Global);
    await snapshot(againstMergeBase, 'the snapshot against the merge base');
    const touched = path.join(root, 'sample.py');
    const marker = path.join(root, 'index_marker.py');
    const before = indexState(root);
    try {
      // A new modification time without a change of content: git diff against the work tree
      // would refresh this stat information in .git/index and rewrite it.
      const later = new Date(Date.now() + 120_000);
      utimesSync(touched, later, later);
      // The marker shows when a snapshot after the touch is done.
      writeFileSync(marker, 'MARKER = 1\n');
      await refreshGit();
      await snapshot(
        (candidate) =>
          againstMergeBase(candidate) &&
          candidate.changes.some((change) => change.path === 'index_marker.py'),
        'a snapshot after the touch',
      );
      assert.strictEqual(indexState(root), before);
      assert.strictEqual(existsSync(path.join(root, '.git', 'index.lock')), false);
    } finally {
      rmSync(marker, { force: true });
      await refreshGit();
    }
  });
});
