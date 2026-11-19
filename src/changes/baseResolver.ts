// The diff base of a repository (spec 5.4, D07, P1-039, P1-040): the HEAD commit, or the merge
// base of HEAD and the main branch. The main branch is hearback.diff.mainBranch when it is set;
// empty means detect it: the first candidate that has a merge base with HEAD wins, starting with
// branch.<HEAD>.vscode-merge-base (written by VS Code's own source control history, only read
// here), then origin/HEAD, origin/main, origin/master, main and master. vscode-free.
import { MAIN_BRANCH_PATTERN, type ChangeSettings, type DiffBase } from '../engine/settings';
import type { Branch } from './git';
import type { GitRepository } from './gitAccess';

/** The fixed candidates of the detection, after VS Code's record for the branch. */
export const DEFAULT_MAIN_BRANCHES: readonly string[] = [
  'origin/HEAD',
  'origin/main',
  'origin/master',
  'main',
  'master',
];

/** Longer names are rejected; git itself allows them, but no main branch needs one. */
export const MAX_BRANCH_NAME_LENGTH = 255;

const ALLOWED = new RegExp(MAIN_BRANCH_PATTERN);

export type BranchNameProblem =
  | 'empty'
  | 'tooLong'
  | 'leadingDash'
  | 'dotDot'
  | 'atBrace'
  | 'characters'
  | 'slashes'
  | 'dotComponent'
  | 'lockSuffix'
  | 'trailingDot';

/**
 * Why a name cannot be used as the main branch, or undefined when it can: the manifest pattern of
 * hearback.diff.mainBranch (VS Code only warns about it) plus the rules of git check-ref-format
 * that the pattern cannot express. Git receives the name as an argument, so a leading '-' would
 * read as an option.
 */
export function branchNameProblem(name: string): BranchNameProblem | undefined {
  if (name === '') {
    return 'empty';
  }
  if (name.length > MAX_BRANCH_NAME_LENGTH) {
    return 'tooLong';
  }
  if (name.startsWith('-')) {
    return 'leadingDash';
  }
  if (name.includes('..')) {
    return 'dotDot';
  }
  if (name.includes('@{')) {
    return 'atBrace';
  }
  if (!ALLOWED.test(name)) {
    return 'characters';
  }
  const components = name.split('/');
  if (components.some((component) => component === '')) {
    return 'slashes';
  }
  if (components.some((component) => component.startsWith('.'))) {
    return 'dotComponent';
  }
  if (components.some((component) => component.endsWith('.lock'))) {
    return 'lockSuffix';
  }
  if (name.endsWith('.')) {
    return 'trailingDot';
  }
  return undefined;
}

/** Where the main branch of a merge base came from. */
export type MainBranchSource = 'setting' | 'vscodeMergeBase' | 'detected';

export interface ResolvedBase {
  readonly kind: DiffBase;
  /** The commit the files are compared with. */
  readonly revision: string;
  /** mergeBase only: the main branch whose merge base with HEAD is the revision. */
  readonly mainBranch?: string;
  readonly source?: MainBranchSource;
}

export type BaseProblem =
  /** HEAD has no commit yet (an unborn branch), so there is nothing to compare with. */
  | { readonly kind: 'noCommit' }
  /** hearback.diff.mainBranch is not a valid branch name; it is not used. */
  | {
      readonly kind: 'invalidMainBranch';
      readonly value: string;
      readonly reason: BranchNameProblem;
    }
  /** hearback.diff.mainBranch does not exist or shares no history with HEAD. */
  | { readonly kind: 'mainBranchNotFound'; readonly mainBranch: string }
  /** Detection found no candidate with a merge base. */
  | { readonly kind: 'noMainBranch'; readonly candidates: readonly string[] };

export type BaseResolution =
  | { readonly status: 'resolved'; readonly base: ResolvedBase }
  | { readonly status: 'problem'; readonly problem: BaseProblem };

/** The read-only calls the resolver makes. */
export type BaseRepository = Pick<GitRepository, 'getMergeBase' | 'getConfig'>;

function problem(value: BaseProblem): BaseResolution {
  return { status: 'problem', problem: value };
}

function mergeBase(revision: string, mainBranch: string, source: MainBranchSource): BaseResolution {
  return { status: 'resolved', base: { kind: 'mergeBase', revision, mainBranch, source } };
}

async function mergeBaseWith(
  repository: BaseRepository,
  commit: string,
  branch: string,
): Promise<string | undefined> {
  try {
    const revision = await repository.getMergeBase(commit, branch);
    return revision === undefined || revision === '' ? undefined : revision;
  } catch {
    // The Git extension reports a missing branch as undefined; anything else counts the same.
    return undefined;
  }
}

/** The candidates of the detection, in order: VS Code's record first, if it is usable. */
export async function mainBranchCandidates(
  repository: BaseRepository,
  head: Pick<Branch, 'name'>,
): Promise<{ readonly name: string; readonly source: MainBranchSource }[]> {
  const candidates: { name: string; source: MainBranchSource }[] = [];
  if (head.name !== undefined && branchNameProblem(head.name) === undefined) {
    let recorded: string;
    try {
      // Read only: getBranchBase would write this key (D07).
      recorded = await repository.getConfig(`branch.${head.name}.vscode-merge-base`);
    } catch {
      recorded = '';
    }
    if (recorded !== '' && branchNameProblem(recorded) === undefined) {
      candidates.push({ name: recorded, source: 'vscodeMergeBase' });
    }
  }
  for (const name of DEFAULT_MAIN_BRANCHES) {
    if (!candidates.some((candidate) => candidate.name === name)) {
      candidates.push({ name, source: 'detected' });
    }
  }
  return candidates;
}

/** The diff base of a repository whose HEAD is known. */
export async function resolveBase(
  repository: BaseRepository,
  head: Pick<Branch, 'name' | 'commit'>,
  settings: ChangeSettings,
): Promise<BaseResolution> {
  const commit = head.commit;
  if (commit === undefined || commit === '') {
    return problem({ kind: 'noCommit' });
  }
  if (settings.base === 'HEAD') {
    return { status: 'resolved', base: { kind: 'HEAD', revision: commit } };
  }
  const configured = settings.mainBranch;
  if (configured !== '') {
    const reason = branchNameProblem(configured);
    if (reason !== undefined) {
      return problem({ kind: 'invalidMainBranch', value: configured, reason });
    }
    const revision = await mergeBaseWith(repository, commit, configured);
    return revision === undefined
      ? problem({ kind: 'mainBranchNotFound', mainBranch: configured })
      : mergeBase(revision, configured, 'setting');
  }
  const candidates = await mainBranchCandidates(repository, head);
  for (const { name, source } of candidates) {
    const revision = await mergeBaseWith(repository, commit, name);
    if (revision !== undefined) {
      return mergeBase(revision, name, source);
    }
  }
  return problem({ kind: 'noMainBranch', candidates: candidates.map(({ name }) => name) });
}
