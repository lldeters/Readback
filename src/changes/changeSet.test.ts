// The status mapping of P1-049 over Change objects typed by git.d.ts. Uri comes from the vscode
// stub; the paths are what the Git extension reports (rootUri joined with the repository path).
import { Uri } from 'vscode';
import { describe, expect, it } from 'vitest';
import {
  changesSinceCommit,
  changesSinceHead,
  hidesCopies,
  repositoryPath,
  type StatusGroups,
} from './changeSet';
import type { Change, Status as GitStatus } from './git';
import { Status } from './gitConstants';

const root = '/repo';

/** A Change as the Git extension builds it: uri is the current path, originalUri the old one. */
function change(status: GitStatus, file: string, original?: string): Change {
  const uri = Uri.file(`${root}/${file}`);
  return {
    uri,
    originalUri: original === undefined ? uri : Uri.file(`${root}/${original}`),
    renameUri: original === undefined ? undefined : uri,
    status,
  };
}

function groups(parts: Partial<StatusGroups>): StatusGroups {
  return {
    indexChanges: [],
    workingTreeChanges: [],
    untrackedChanges: [],
    mergeChanges: [],
    ...parts,
  };
}

const head = (parts: Partial<StatusGroups>) => changesSinceHead(root, groups(parts), 'linux');
const kinds = (parts: Partial<StatusGroups>) =>
  head(parts).map(({ path, kind }) => `${path} ${kind}`);

describe('changesSinceHead', () => {
  it('counts untracked files as added, in the working-tree group and the untracked group', () => {
    // git.untrackedChanges 'mixed' puts them into the working tree, 'separate' into their own group.
    expect(
      head({
        workingTreeChanges: [change(Status.UNTRACKED, 'new.py')],
        untrackedChanges: [change(Status.UNTRACKED, 'other.py')],
      }),
    ).toEqual([
      { file: '/repo/new.py', path: 'new.py', kind: 'added' },
      { file: '/repo/other.py', path: 'other.py', kind: 'added' },
    ]);
  });

  it('keeps deleted files under their last path, so their nodes become ghosts', () => {
    expect(head({ workingTreeChanges: [change(Status.DELETED, 'gone.py')] })).toEqual([
      { file: '/repo/gone.py', path: 'gone.py', kind: 'deleted' },
    ]);
    expect(kinds({ indexChanges: [change(Status.INDEX_DELETED, 'staged.py')] })).toEqual([
      'staged.py deleted',
    ]);
  });

  it('compares a renamed file with its original path (Change.originalUri)', () => {
    expect(
      head({ indexChanges: [change(Status.INDEX_RENAMED, 'pkg/new_name.py', 'pkg/old_name.py')] }),
    ).toEqual([
      {
        file: '/repo/pkg/new_name.py',
        path: 'pkg/new_name.py',
        kind: 'renamed',
        baseFile: '/repo/pkg/old_name.py',
        basePath: 'pkg/old_name.py',
      },
    ]);
  });

  it('merges the index and the working tree of one file', () => {
    // Staged and then edited again: one modified file.
    expect(
      kinds({
        indexChanges: [change(Status.INDEX_MODIFIED, 'a.py')],
        workingTreeChanges: [change(Status.MODIFIED, 'a.py')],
      }),
    ).toEqual(['a.py modified']);
    // Renamed in the index, then edited: still a rename. The working-tree entry of a renamed file
    // reports the new path as uri and the old one as originalUri.
    expect(
      head({
        indexChanges: [change(Status.INDEX_RENAMED, 'b.py', 'a.py')],
        workingTreeChanges: [change(Status.MODIFIED, 'b.py', 'a.py')],
      }).map(({ kind, basePath }) => [kind, basePath]),
    ).toEqual([['renamed', 'a.py']]);
    // Renamed in the index, then deleted: the original file is gone.
    expect(
      head({
        indexChanges: [change(Status.INDEX_RENAMED, 'b.py', 'a.py')],
        workingTreeChanges: [change(Status.DELETED, 'b.py', 'a.py')],
      }),
    ).toEqual([
      {
        file: '/repo/b.py',
        path: 'b.py',
        kind: 'deleted',
        baseFile: '/repo/a.py',
        basePath: 'a.py',
      },
    ]);
    // Added, then deleted: in neither HEAD nor the working tree.
    expect(
      kinds({
        indexChanges: [change(Status.INDEX_ADDED, 'tmp.py')],
        workingTreeChanges: [change(Status.DELETED, 'tmp.py')],
      }),
    ).toEqual([]);
    // Removed from the index but kept on disk (git rm --cached): still there, compared with HEAD.
    expect(
      kinds({
        indexChanges: [change(Status.INDEX_DELETED, 'kept.py')],
        workingTreeChanges: [change(Status.UNTRACKED, 'kept.py')],
      }),
    ).toEqual(['kept.py modified']);
  });

  it('maps the other index and working-tree states', () => {
    expect(
      kinds({
        indexChanges: [
          change(Status.INDEX_ADDED, 'added.py'),
          change(Status.INDEX_COPIED, 'copy.py', 'original.py'),
        ],
        workingTreeChanges: [
          change(Status.INTENT_TO_ADD, 'intent.py'),
          change(Status.TYPE_CHANGED, 'link.py'),
          change(Status.IGNORED, 'ignored.py'),
          change(Status.INTENT_TO_RENAME, 'moved.py', 'before.py'),
        ],
      }),
    ).toEqual([
      'added.py added',
      'copy.py added',
      'intent.py added',
      'link.py modified',
      'moved.py renamed',
    ]);
  });

  it('maps merge conflicts relative to HEAD, which is "us"', () => {
    expect(
      head({
        mergeChanges: [
          change(Status.BOTH_MODIFIED, 'both_modified.py'),
          change(Status.BOTH_ADDED, 'both_added.py'),
          change(Status.ADDED_BY_US, 'added_by_us.py'),
          change(Status.DELETED_BY_THEM, 'deleted_by_them.py'),
          change(Status.ADDED_BY_THEM, 'added_by_them.py'),
          change(Status.DELETED_BY_US, 'deleted_by_us.py'),
          change(Status.BOTH_DELETED, 'both_deleted.py'),
        ],
      }).map(({ path, kind, conflict }) => [path, kind, conflict]),
    ).toEqual([
      ['added_by_them.py', 'added', true],
      ['added_by_us.py', 'modified', true],
      ['both_added.py', 'modified', true],
      ['both_modified.py', 'modified', true],
      ['deleted_by_them.py', 'modified', true],
      ['deleted_by_us.py', 'added', true],
    ]);
  });

  it('keeps Python files outside environments and hidden directories only', () => {
    expect(
      kinds({
        workingTreeChanges: [
          change(Status.MODIFIED, 'README.md'),
          change(Status.MODIFIED, 'stubs.pyi'),
          change(Status.MODIFIED, '.venv/lib/site.py'),
          change(Status.MODIFIED, '.github/scripts/release.py'),
          change(Status.MODIFIED, 'lib/site-packages/vendored.py'),
          change(Status.MODIFIED, 'src/app.py'),
        ],
      }),
    ).toEqual(['src/app.py modified']);
  });

  it('keeps tracked files below build, dist, env and venv, such as the package src/build', () => {
    expect(
      kinds({
        workingTreeChanges: [
          change(Status.MODIFIED, 'src/build/__main__.py'),
          change(Status.MODIFIED, 'config/env/prod.py'),
        ],
      }),
    ).toEqual(['config/env/prod.py modified', 'src/build/__main__.py modified']);
  });

  it('treats a rename across file types as an added or a deleted Python file', () => {
    expect(
      head({
        indexChanges: [
          change(Status.INDEX_RENAMED, 'script.py', 'script.txt'),
          change(Status.INDEX_RENAMED, 'notes.txt', 'notes.py'),
        ],
      }),
    ).toEqual([
      { file: '/repo/notes.py', path: 'notes.py', kind: 'deleted' },
      { file: '/repo/script.py', path: 'script.py', kind: 'added' },
    ]);
  });

  it('compares paths case-insensitively on Windows and macOS', () => {
    const win = (file: string) => Uri.file(file);
    const entries = (status: GitStatus, file: string): Change => ({
      uri: win(file),
      originalUri: win(file),
      renameUri: undefined,
      status,
    });
    const both = {
      indexChanges: [entries(Status.INDEX_MODIFIED, 'C:\\Repo\\Pkg\\A.py')],
      workingTreeChanges: [entries(Status.MODIFIED, 'c:\\repo\\pkg\\a.py')],
      untrackedChanges: [],
      mergeChanges: [],
    };
    expect(changesSinceHead('C:\\Repo', both, 'win32')).toEqual([
      { file: 'C:\\Repo\\Pkg\\A.py', path: 'Pkg/A.py', kind: 'modified' },
    ]);
    // Linux file systems tell the two apart.
    const linux = {
      ...both,
      indexChanges: [entries(Status.INDEX_MODIFIED, '/repo/A.py')],
      workingTreeChanges: [entries(Status.MODIFIED, '/repo/a.py')],
    };
    expect(changesSinceHead('/repo', linux, 'linux').map(({ path }) => path)).toEqual([
      'A.py',
      'a.py',
    ]);
  });
});

describe('changesSinceCommit', () => {
  const since = (diff: Change[], parts: Partial<StatusGroups>) =>
    changesSinceCommit(root, diff, groups(parts), 'linux');
  const summary = (diff: Change[], parts: Partial<StatusGroups>) =>
    since(diff, parts).map(({ path, kind, basePath }) =>
      basePath === undefined ? `${path} ${kind}` : `${path} ${kind} from ${basePath}`,
    );

  it('cannot see a copy, which diffBetween leaves out (diff.renames = copies)', () => {
    // a.py copied to b.py on the branch and both edited: git diff --diff-filter=ADMR lists
    // "M a.py" and "A b.py", but with diff.renames = copies only "M a.py" (b.py is C, filtered),
    // so b.py shows no change against the merge base, which lacks it (ADR 016).
    expect(
      summary([change(Status.MODIFIED, 'a.py'), change(Status.INDEX_ADDED, 'b.py')], {}),
    ).toEqual(['a.py modified', 'b.py added']);
    expect(summary([change(Status.MODIFIED, 'a.py')], {})).toEqual(['a.py modified']);
    expect(['copies', 'copy', ' Copies\n'].map(hidesCopies)).toEqual([true, true, true]);
    expect(['', 'true', 'false', 'renames', '1'].map(hidesCopies)).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('keeps the commits’ changes where the working tree leaves the files alone', () => {
    const changes = since(
      [
        change(Status.INDEX_ADDED, 'feature.py'),
        change(Status.MODIFIED, 'branch_only.py'),
        change(Status.DELETED, 'removed.py'),
        change(Status.INDEX_RENAMED, 'renamed.py', 'previous.py'),
      ],
      {
        workingTreeChanges: [change(Status.UNTRACKED, 'scratch.py')],
        untrackedChanges: [change(Status.UNTRACKED, 'separate.py')],
        mergeChanges: [
          change(Status.BOTH_MODIFIED, 'conflicted.py'),
          change(Status.BOTH_DELETED, 'both_deleted.py'),
        ],
      },
    );
    expect(changes).toEqual([
      { file: '/repo/both_deleted.py', path: 'both_deleted.py', kind: 'deleted', conflict: true },
      { file: '/repo/branch_only.py', path: 'branch_only.py', kind: 'modified' },
      { file: '/repo/conflicted.py', path: 'conflicted.py', kind: 'modified', conflict: true },
      { file: '/repo/feature.py', path: 'feature.py', kind: 'added' },
      { file: '/repo/removed.py', path: 'removed.py', kind: 'deleted' },
      {
        file: '/repo/renamed.py',
        path: 'renamed.py',
        kind: 'renamed',
        baseFile: '/repo/previous.py',
        basePath: 'previous.py',
      },
      { file: '/repo/scratch.py', path: 'scratch.py', kind: 'added' },
      { file: '/repo/separate.py', path: 'separate.py', kind: 'added' },
    ]);
  });

  it('composes the commits with the working tree path by path, following renames', () => {
    // The repository of the D07 research: commits on a branch, then work on top of them.
    const commits = [
      change(Status.INDEX_ADDED, 'add_del.py'),
      change(Status.INDEX_ADDED, 'add_mod.py'),
      change(Status.DELETED, 'del_recreate.py'),
      change(Status.MODIFIED, 'mod_del.py'),
      change(Status.INDEX_RENAMED, 'ren_back2.py', 'ren_back.py'),
      change(Status.INDEX_RENAMED, 'ren_mod2.py', 'ren_mod.py'),
    ];
    const working = {
      indexChanges: [
        change(Status.INDEX_RENAMED, 'ren_back.py', 'ren_back2.py'),
        change(Status.INDEX_RENAMED, 'stage_ren2.py', 'stage_ren.py'),
      ],
      workingTreeChanges: [
        change(Status.DELETED, 'add_del.py'),
        change(Status.MODIFIED, 'add_mod.py'),
        change(Status.DELETED, 'mod_del.py'),
        change(Status.MODIFIED, 'ren_mod2.py'),
        change(Status.UNTRACKED, 'del_recreate.py'),
        change(Status.UNTRACKED, 'untracked_new.py'),
      ],
    };
    expect(summary(commits, working)).toEqual([
      'add_mod.py added',
      // Deleted by the commits and created again: the merge base has it.
      'del_recreate.py modified',
      'mod_del.py deleted',
      // Renamed back by the working tree: Git's statuses cannot tell that the text is the same,
      // so it is compared (and its symbols come out unchanged).
      'ren_back.py modified',
      'ren_mod2.py renamed from ren_mod.py',
      'stage_ren2.py renamed from stage_ren.py',
      'untracked_new.py added',
    ]);
  });

  it('follows a rename of the commits through a rename and a deletion of the working tree', () => {
    const commits = [change(Status.INDEX_RENAMED, 'b.py', 'a.py')];
    expect(
      summary(commits, { indexChanges: [change(Status.INDEX_RENAMED, 'c.py', 'b.py')] }),
    ).toEqual(['c.py renamed from a.py']);
    expect(summary(commits, { workingTreeChanges: [change(Status.DELETED, 'b.py')] })).toEqual([
      'b.py deleted from a.py',
    ]);
    // An unstaged deletion of a file the commits modified leaves a ghost at its path.
    expect(
      summary([change(Status.MODIFIED, 'm.py')], {
        workingTreeChanges: [change(Status.DELETED, 'm.py')],
      }),
    ).toEqual(['m.py deleted']);
    // The working tree renames a file the commits did not touch.
    expect(
      summary([], { indexChanges: [change(Status.INDEX_RENAMED, 'new.py', 'old.py')] }),
    ).toEqual(['new.py renamed from old.py']);
    // A file renamed away by the commits and created again is modified, the rename stays.
    expect(
      summary([change(Status.INDEX_RENAMED, 'n.py', 'o.py')], {
        workingTreeChanges: [change(Status.UNTRACKED, 'o.py')],
      }),
    ).toEqual(['n.py renamed from o.py', 'o.py modified']);
  });

  it('guesses the kind of a conflict against the merge base from its state', () => {
    expect(
      since([], {
        mergeChanges: [
          change(Status.ADDED_BY_US, 'added_by_us.py'),
          change(Status.ADDED_BY_THEM, 'added_by_them.py'),
          change(Status.BOTH_ADDED, 'both_added.py'),
          change(Status.DELETED_BY_US, 'deleted_by_us.py'),
          change(Status.DELETED_BY_THEM, 'deleted_by_them.py'),
          change(Status.BOTH_MODIFIED, 'both_modified.py'),
          change(Status.BOTH_DELETED, 'both_deleted.py'),
        ],
      }).map(({ path, kind, conflict }) => [path, kind, conflict]),
    ).toEqual([
      ['added_by_them.py', 'added', true],
      ['added_by_us.py', 'added', true],
      ['both_added.py', 'added', true],
      ['both_deleted.py', 'deleted', true],
      ['both_modified.py', 'modified', true],
      ['deleted_by_them.py', 'modified', true],
      ['deleted_by_us.py', 'modified', true],
    ]);
  });

  it('lists a file once, also when it is in the commits, the working tree and a conflict', () => {
    expect(
      since([change(Status.MODIFIED, 'a.py')], {
        indexChanges: [change(Status.INDEX_MODIFIED, 'a.py')],
        workingTreeChanges: [change(Status.MODIFIED, 'a.py')],
        mergeChanges: [change(Status.BOTH_MODIFIED, 'a.py')],
      }).map(({ kind, conflict }) => [kind, conflict]),
    ).toEqual([['modified', true]]);
  });

  it('compares paths case-insensitively where the platform does', () => {
    const darwin = changesSinceCommit(
      root,
      [change(Status.DELETED, 'Mod.py')],
      groups({ workingTreeChanges: [change(Status.UNTRACKED, 'mod.py')] }),
      'darwin',
    );
    expect(darwin.map(({ path, kind }) => `${path} ${kind}`)).toEqual(['mod.py modified']);
  });

  it('leaves files out that are no Python files on either side of a rename', () => {
    expect(
      summary([change(Status.INDEX_RENAMED, 'notes.txt', 'tool.py')], {
        workingTreeChanges: [change(Status.UNTRACKED, 'README.md')],
      }),
    ).toEqual(['tool.py deleted']);
  });
});

describe('repositoryPath', () => {
  it('gives repository-relative paths with forward slashes, and nothing outside the root', () => {
    expect(repositoryPath('/repo', '/repo/pkg/a.py', 'linux')).toBe('pkg/a.py');
    expect(repositoryPath('C:\\Repo', 'C:\\Repo\\pkg\\a.py', 'win32')).toBe('pkg/a.py');
    expect(repositoryPath('/repo', '/elsewhere/a.py', 'linux')).toBeUndefined();
    expect(repositoryPath('/repo', '/repo', 'linux')).toBeUndefined();
  });
});
