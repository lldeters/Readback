// The status mapping of P1-049 over Change objects typed by git.d.ts. Uri comes from the vscode
// stub; the paths are what the Git extension reports (rootUri joined with the repository path).
import { Uri } from 'vscode';
import { describe, expect, it } from 'vitest';
import {
  changesSinceCommit,
  changesSinceHead,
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
  it('maps diffWith and adds the untracked files and conflicts that git diff leaves out', () => {
    const changes = changesSinceCommit(
      root,
      [
        change(Status.INDEX_ADDED, 'feature.py'),
        change(Status.MODIFIED, 'branch_only.py'),
        change(Status.DELETED, 'removed.py'),
        change(Status.INDEX_RENAMED, 'renamed.py', 'previous.py'),
      ],
      {
        workingTreeChanges: [
          change(Status.UNTRACKED, 'scratch.py'),
          change(Status.MODIFIED, 'branch_only.py'),
        ],
        untrackedChanges: [change(Status.UNTRACKED, 'separate.py')],
        mergeChanges: [
          change(Status.BOTH_MODIFIED, 'conflicted.py'),
          change(Status.BOTH_DELETED, 'both_deleted.py'),
        ],
      },
      'linux',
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

  it('guesses the kind of a conflict against the merge base from its state', () => {
    expect(
      changesSinceCommit(
        root,
        [],
        {
          workingTreeChanges: [],
          untrackedChanges: [],
          mergeChanges: [
            change(Status.ADDED_BY_US, 'added_by_us.py'),
            change(Status.ADDED_BY_THEM, 'added_by_them.py'),
            change(Status.BOTH_ADDED, 'both_added.py'),
            change(Status.DELETED_BY_US, 'deleted_by_us.py'),
            change(Status.DELETED_BY_THEM, 'deleted_by_them.py'),
            change(Status.BOTH_MODIFIED, 'both_modified.py'),
            change(Status.BOTH_DELETED, 'both_deleted.py'),
          ],
        },
        'linux',
      ).map(({ path, kind, conflict }) => [path, kind, conflict]),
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

  it('lists a file once when it is both in the diff and untracked', () => {
    expect(
      changesSinceCommit(
        root,
        [change(Status.DELETED, 'a.py')],
        {
          workingTreeChanges: [change(Status.UNTRACKED, 'a.py')],
          untrackedChanges: [],
          mergeChanges: [],
        },
        'linux',
      ).map(({ kind }) => kind),
    ).toEqual(['deleted']);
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
