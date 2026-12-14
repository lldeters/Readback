// The changed Python files of a repository, from the Git extension's Change objects (spec 5.4,
// P1-049). Base HEAD reads the state groups (index, working tree, untracked, merge conflicts),
// because diffWithHEAD compares with the index. Base mergeBase composes the commits' changes,
// diffBetween(mergeBase, HEAD), a tree-to-tree diff that never touches .git/index (D07, ADR 016),
// with the same state groups, path by path and following renames. Untracked files count as added,
// deleted files keep their last path (their nodes become ghosts) and renames carry the path in the
// base. Paths are compared repository-relative, case-insensitively on win32 and darwin.
// vscode-free.
import path from 'node:path';
import { isAnalyzedFile } from '../engine/analysis/fileSet';
import { pathKey } from '../shared/pathKey';
import type { Change, Status as GitStatus } from './git';
import type { GitRepositoryState } from './gitAccess';
import { Status } from './gitConstants';

export type FileChangeKind = 'added' | 'modified' | 'deleted' | 'renamed';

export interface FileChange {
  /** Absolute path in the working tree; for a deleted file, its last path. */
  readonly file: string;
  /** Repository-relative path with '/' separators. */
  readonly path: string;
  readonly kind: FileChangeKind;
  /** Absolute path in the base when it differs from file (a rename). */
  readonly baseFile?: string;
  /** Repository-relative path in the base when it differs from path. */
  readonly basePath?: string;
  /**
   * The file has unresolved merge conflicts. Against HEAD ("us") the kind is exact. Against the
   * merge base it is a guess from the conflict state, because the merge or rebase in progress may
   * have another base: whether the base has the file decides (ChangeTracker reads it).
   */
  readonly conflict?: true;
}

/** The fields of a Change that the mapping reads. */
export type ChangeEntry = Pick<Change, 'uri' | 'originalUri' | 'status'>;

/** The state groups of base HEAD. */
export type StatusGroups = Pick<
  GitRepositoryState,
  'indexChanges' | 'workingTreeChanges' | 'untrackedChanges' | 'mergeChanges'
>;

function pathApi(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/** The repository-relative path of file with '/' separators, or undefined outside root. */
export function repositoryPath(
  root: string,
  file: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const api = pathApi(platform);
  const relative = api.relative(root, file);
  if (relative === '' || relative.startsWith('..') || api.isAbsolute(relative)) {
    return undefined;
  }
  return relative.split(api.sep).join('/');
}

/** One path's statuses, merged from every group it appears in. */
interface PathState {
  file: string;
  index?: GitStatus;
  /** The index's original path of a rename. */
  indexOriginal?: string;
  worktree?: GitStatus;
  /** The working tree's original path of an intent-to-add rename. */
  worktreeOriginal?: string;
  untracked?: true;
  conflict?: GitStatus;
}

interface Classified {
  readonly kind: FileChangeKind;
  readonly baseFile?: string;
  readonly conflict?: true;
}

/** A conflict relative to HEAD, which is "us": only files that exist neither side are skipped. */
function classifyHeadConflict(status: GitStatus): Classified | undefined {
  switch (status) {
    case Status.BOTH_DELETED:
      return undefined;
    case Status.ADDED_BY_THEM:
    case Status.DELETED_BY_US:
      return { kind: 'added', conflict: true };
    default:
      return { kind: 'modified', conflict: true };
  }
}

function classifyHead(state: PathState): Classified | undefined {
  if (state.conflict !== undefined) {
    return classifyHeadConflict(state.conflict);
  }
  const { index, worktree } = state;
  let inBase: boolean;
  let baseFile = state.file;
  switch (index) {
    case Status.INDEX_ADDED:
    case Status.INDEX_COPIED:
      inBase = false;
      break;
    case Status.INDEX_RENAMED:
      inBase = true;
      baseFile = state.indexOriginal ?? state.file;
      break;
    case undefined:
      if (worktree === Status.INTENT_TO_RENAME) {
        inBase = true;
        baseFile = state.worktreeOriginal ?? state.file;
      } else {
        inBase = worktree !== undefined && worktree !== Status.INTENT_TO_ADD;
      }
      break;
    default:
      inBase = true;
  }
  const inWorkingTree =
    worktree !== Status.DELETED &&
    !(index === Status.INDEX_DELETED && worktree === undefined && state.untracked !== true);
  if (inBase && inWorkingTree) {
    return baseFile === state.file ? { kind: 'modified' } : { kind: 'renamed', baseFile };
  }
  if (inBase) {
    return baseFile === state.file ? { kind: 'deleted' } : { kind: 'deleted', baseFile };
  }
  return inWorkingTree ? { kind: 'added' } : undefined;
}

/**
 * A conflict relative to the merge base, guessed as if the merge in progress had that base: added
 * on either side means the base lacks the file, deleted on both sides means it had it.
 */
function classifyMergeBaseConflict(status: GitStatus): FileChangeKind {
  switch (status) {
    case Status.ADDED_BY_US:
    case Status.ADDED_BY_THEM:
    case Status.BOTH_ADDED:
      return 'added';
    case Status.BOTH_DELETED:
      return 'deleted';
    default:
      return 'modified';
  }
}

class PathStates {
  readonly states = new Map<string, PathState>();

  constructor(private readonly platform: NodeJS.Platform) {}

  at(file: string): PathState {
    const key = pathKey(file, this.platform);
    let state = this.states.get(key);
    if (!state) {
      state = { file };
      this.states.set(key, state);
    }
    return state;
  }
}

function isUntracked(change: ChangeEntry): boolean {
  return change.status === Status.UNTRACKED;
}

/**
 * The Python files among the classified paths, sorted by path: renames from or to another kind
 * of file count as an added or a deleted Python file.
 */
function pythonChanges(
  root: string,
  classified: Iterable<{ readonly file: string; readonly result: Classified }>,
  platform: NodeJS.Platform,
): FileChange[] {
  const isPython = (file: string) => isAnalyzedFile(root, file, platform);
  const changes: FileChange[] = [];
  for (const { file, result } of classified) {
    let { kind } = result;
    let current = file;
    let baseFile = result.baseFile;
    if (baseFile !== undefined && pathKey(baseFile, platform) === pathKey(file, platform)) {
      baseFile = undefined;
      kind = kind === 'renamed' ? 'modified' : kind;
    }
    if (baseFile !== undefined && kind === 'renamed') {
      if (!isPython(baseFile)) {
        kind = 'added';
        baseFile = undefined;
      } else if (!isPython(file)) {
        kind = 'deleted';
        current = baseFile;
        baseFile = undefined;
      }
    }
    if (!isPython(current)) {
      continue;
    }
    const relative = repositoryPath(root, current, platform);
    const baseRelative =
      baseFile === undefined ? undefined : repositoryPath(root, baseFile, platform);
    if (relative === undefined || (baseFile !== undefined && baseRelative === undefined)) {
      continue;
    }
    changes.push({
      file: current,
      path: relative,
      kind,
      ...(baseFile !== undefined && baseRelative !== undefined
        ? { baseFile, basePath: baseRelative }
        : {}),
      ...(result.conflict ? { conflict: true as const } : {}),
    });
  }
  return changes.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The changes against HEAD: everything in the index, the working tree, the untracked files and
 * the merge conflicts, merged per path (a file can be staged and changed again).
 */
export function changesSinceHead(
  root: string,
  groups: StatusGroups,
  platform: NodeJS.Platform = process.platform,
): FileChange[] {
  return pythonChanges(root, headChanges(groups, platform), platform);
}

/** The changes against HEAD of every path, before the filter for Python files. */
function headChanges(
  groups: StatusGroups,
  platform: NodeJS.Platform,
): { file: string; result: Classified }[] {
  const paths = new PathStates(platform);
  for (const change of groups.indexChanges) {
    const state = paths.at(change.uri.fsPath);
    state.index = change.status;
    if (change.status === Status.INDEX_RENAMED) {
      state.indexOriginal = change.originalUri.fsPath;
    }
  }
  for (const change of groups.workingTreeChanges) {
    if (isUntracked(change)) {
      paths.at(change.uri.fsPath).untracked = true;
    } else if (change.status !== Status.IGNORED) {
      const state = paths.at(change.uri.fsPath);
      state.worktree = change.status;
      if (change.status === Status.INTENT_TO_RENAME) {
        state.worktreeOriginal = change.originalUri.fsPath;
      }
    }
  }
  for (const change of groups.untrackedChanges) {
    if (isUntracked(change)) {
      paths.at(change.uri.fsPath).untracked = true;
    }
  }
  for (const change of groups.mergeChanges) {
    paths.at(change.uri.fsPath).conflict = change.status;
  }
  const classified: { file: string; result: Classified }[] = [];
  for (const state of paths.states.values()) {
    const result = classifyHead(state);
    if (result) {
      classified.push({ file: state.file, result });
    }
  }
  return classified;
}

/**
 * Whether a value of git's diff.renames makes git report copies (status C): diffBetween filters
 * them out, so a file copied since the merge base is missing from the commits' changes and shows
 * no change against it (ADR 016).
 */
export function hidesCopies(renames: string): boolean {
  const value = renames.trim().toLowerCase();
  return value === 'copies' || value === 'copy';
}

/** What the commits between the merge base and HEAD did to one path of HEAD. */
interface CommitChange {
  readonly kind: 'added' | 'modified' | 'renamed';
  /** The path in the merge base of a renamed file. */
  readonly baseFile?: string;
}

/**
 * The changes against a commit, e.g. the merge base (D07): commitDiff is diffBetween(revision,
 * HEAD), the commits' changes, which groups (the state groups, the changes against HEAD) continue
 * path by path, following renames:
 *
 * - a file that the commits added is added, whatever the working tree did to it, and gone when
 *   the working tree deleted it;
 * - a file that the commits renamed keeps the commits' base path through a later edit, rename or
 *   deletion, and a file that they modified or did not touch keeps its own;
 * - a file that the commits deleted or renamed away and that the working tree creates again is
 *   modified, because the merge base has it;
 * - everything the working tree leaves alone keeps the commits' change.
 *
 * Conflicts keep their guess from the conflict state (classifyMergeBaseConflict()): the merge or
 * rebase in progress may have another base, so the base text decides (ChangeTracker).
 */
export function changesSinceCommit(
  root: string,
  commitDiff: readonly ChangeEntry[],
  groups: StatusGroups,
  platform: NodeJS.Platform = process.platform,
): FileChange[] {
  const key = (file: string) => pathKey(file, platform);
  const commits = new Map<string, CommitChange & { readonly file: string }>();
  // Paths of the merge base that HEAD no longer has: deleted, or the old path of a rename.
  const deleted = new Map<string, string>();
  const renamedAway = new Set<string>();
  for (const change of commitDiff) {
    const file = change.uri.fsPath;
    switch (change.status) {
      case Status.INDEX_ADDED:
        commits.set(key(file), { file, kind: 'added' });
        break;
      case Status.MODIFIED:
        commits.set(key(file), { file, kind: 'modified' });
        break;
      case Status.DELETED:
        deleted.set(key(file), file);
        break;
      case Status.INDEX_RENAMED:
        commits.set(key(file), { file, kind: 'renamed', baseFile: change.originalUri.fsPath });
        renamedAway.add(key(change.originalUri.fsPath));
        break;
      default:
        // diffBetween lists only A, M, D and R (git diff --diff-filter=ADMR): a copy (C, with
        // diff.renames set to copies) is missing (hidesCopies()).
        break;
    }
  }
  const classified: { file: string; result: Classified }[] = [];
  const listed = new Set<string>();
  const add = (file: string, result: Classified) => {
    if (!listed.has(key(file))) {
      listed.add(key(file));
      classified.push({ file, result });
    }
  };
  for (const change of groups.mergeChanges) {
    add(change.uri.fsPath, { kind: classifyMergeBaseConflict(change.status), conflict: true });
  }
  const handled = new Set<string>();
  for (const { file, result } of headChanges(groups, platform)) {
    if (result.conflict) {
      continue;
    }
    if (result.kind === 'added') {
      const recreated = deleted.has(key(file)) || renamedAway.has(key(file));
      add(file, { kind: recreated ? 'modified' : 'added' });
      continue;
    }
    const headFile = result.baseFile ?? file;
    handled.add(key(headFile));
    const commit = commits.get(key(headFile));
    if (commit?.kind === 'added') {
      if (result.kind !== 'deleted') {
        add(file, { kind: 'added' });
      }
      continue;
    }
    const baseFile = commit?.kind === 'renamed' ? (commit.baseFile ?? headFile) : headFile;
    const moved = key(baseFile) !== key(file);
    if (result.kind === 'deleted') {
      add(file, moved ? { kind: 'deleted', baseFile } : { kind: 'deleted' });
    } else {
      add(file, moved ? { kind: 'renamed', baseFile } : { kind: 'modified' });
    }
  }
  for (const [headKey, commit] of commits) {
    if (!handled.has(headKey)) {
      add(
        commit.file,
        commit.baseFile === undefined
          ? { kind: commit.kind }
          : { kind: 'renamed', baseFile: commit.baseFile },
      );
    }
  }
  for (const file of deleted.values()) {
    add(file, { kind: 'deleted' });
  }
  return pythonChanges(root, classified, platform);
}
