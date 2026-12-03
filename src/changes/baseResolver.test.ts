// P1-039 and P1-040: the base chain, the validation of hearback.diff.mainBranch and the messages
// of a missing base. The repository is a fake of the two read-only calls the resolver makes.
import { describe, expect, expectTypeOf, it } from 'vitest';
import { DEFAULT_CHANGE_SETTINGS, type ChangeSettings } from '../engine/settings';
import type { BaseUnavailableReason } from '../shared/generated/graph';
import {
  branchNameProblem,
  DEFAULT_MAIN_BRANCHES,
  MAX_BRANCH_NAME_LENGTH,
  resolveBase,
  type BaseProblem,
  type BaseRepository,
} from './baseResolver';
import { baseUnavailableArgs, describeBaseProblem, shownValue } from './changeText';

const HEAD_COMMIT = 'a'.repeat(40);

/** Merge bases by branch; every call is recorded. */
function repository(
  mergeBases: Record<string, string>,
  config: Record<string, string> = {},
): BaseRepository & { readonly calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    getMergeBase(ref1, ref2) {
      calls.push(`merge-base ${ref1.slice(0, 7)} ${ref2}`);
      return Promise.resolve(mergeBases[ref2]);
    },
    getConfig(key) {
      calls.push(`config ${key}`);
      return Promise.resolve(config[key] ?? '');
    },
  };
}

const settings = (overrides: Partial<ChangeSettings>): ChangeSettings => ({
  ...DEFAULT_CHANGE_SETTINGS,
  ...overrides,
});
const head = { name: 'feature', commit: HEAD_COMMIT };
const mergeBase = settings({ base: 'mergeBase' });

describe('resolveBase', () => {
  it('uses the HEAD commit for base HEAD, without asking Git', async () => {
    const repo = repository({});
    await expect(resolveBase(repo, head, DEFAULT_CHANGE_SETTINGS)).resolves.toEqual({
      status: 'resolved',
      base: { kind: 'HEAD', revision: HEAD_COMMIT },
    });
    expect(repo.calls).toEqual([]);
  });

  it('has no base on a branch without commits', async () => {
    for (const value of [DEFAULT_CHANGE_SETTINGS, mergeBase]) {
      await expect(resolveBase(repository({}), { name: 'main' }, value)).resolves.toEqual({
        status: 'problem',
        problem: { kind: 'noCommit' },
      });
    }
  });

  it('takes the merge base with hearback.diff.mainBranch when it is set', async () => {
    const repo = repository({ develop: 'b'.repeat(40), main: 'c'.repeat(40) });
    await expect(
      resolveBase(repo, head, settings({ base: 'mergeBase', mainBranch: 'develop' })),
    ).resolves.toEqual({
      status: 'resolved',
      base: {
        kind: 'mergeBase',
        revision: 'b'.repeat(40),
        mainBranch: 'develop',
        source: 'setting',
      },
    });
    // The setting wins: nothing else is asked.
    expect(repo.calls).toEqual(['merge-base aaaaaaa develop']);
  });

  it('reports a main branch that does not exist, without falling back to detection', async () => {
    const repo = repository({ main: 'c'.repeat(40) });
    await expect(
      resolveBase(repo, head, settings({ base: 'mergeBase', mainBranch: 'trunk' })),
    ).resolves.toEqual({
      status: 'problem',
      problem: { kind: 'mainBranchNotFound', mainBranch: 'trunk' },
    });
    expect(repo.calls).toEqual(['merge-base aaaaaaa trunk']);
  });

  it('rejects an invalid setting before Git sees it', async () => {
    const repo = repository({});
    await expect(
      resolveBase(repo, head, settings({ base: 'mergeBase', mainBranch: '--output=/tmp/x' })),
    ).resolves.toEqual({
      status: 'problem',
      problem: { kind: 'invalidMainBranch', value: '--output=/tmp/x', reason: 'leadingDash' },
    });
    expect(repo.calls).toEqual([]);
  });

  it('detects the main branch: VS Code’s record first, then the fixed candidates in order', async () => {
    const record = { 'branch.feature.vscode-merge-base': 'upstream/develop' };
    const repo = repository({ 'upstream/develop': 'd'.repeat(40), main: 'c'.repeat(40) }, record);
    await expect(resolveBase(repo, head, mergeBase)).resolves.toEqual({
      status: 'resolved',
      base: {
        kind: 'mergeBase',
        revision: 'd'.repeat(40),
        mainBranch: 'upstream/develop',
        source: 'vscodeMergeBase',
      },
    });
    expect(repo.calls).toEqual([
      'config branch.feature.vscode-merge-base',
      'merge-base aaaaaaa upstream/develop',
    ]);

    // Without a record: the first fixed candidate that has a merge base wins.
    const plain = repository({ main: 'c'.repeat(40), master: 'e'.repeat(40) });
    await expect(resolveBase(plain, head, mergeBase)).resolves.toMatchObject({
      base: { revision: 'c'.repeat(40), mainBranch: 'main', source: 'detected' },
    });
    expect(plain.calls).toEqual([
      'config branch.feature.vscode-merge-base',
      ...['origin/HEAD', 'origin/main', 'origin/master', 'main'].map(
        (name) => `merge-base aaaaaaa ${name}`,
      ),
    ]);
    expect(DEFAULT_MAIN_BRANCHES).toEqual([
      'origin/HEAD',
      'origin/main',
      'origin/master',
      'main',
      'master',
    ]);
  });

  it('skips an unusable record and a detached HEAD has none', async () => {
    const bad = repository(
      { 'origin/HEAD': 'f'.repeat(40) },
      { 'branch.feature.vscode-merge-base': '-x' },
    );
    await expect(resolveBase(bad, head, mergeBase)).resolves.toMatchObject({
      base: { mainBranch: 'origin/HEAD', source: 'detected' },
    });
    const detached = repository({ master: 'e'.repeat(40) });
    await expect(resolveBase(detached, { commit: HEAD_COMMIT }, mergeBase)).resolves.toMatchObject({
      base: { mainBranch: 'master' },
    });
    expect(detached.calls.some((call) => call.startsWith('config'))).toBe(false);
  });

  it('reports every candidate it tried when none has a merge base', async () => {
    const failing: BaseRepository = {
      getMergeBase: () => Promise.reject(new Error('repository closed')),
      getConfig: () => Promise.reject(new Error('repository closed')),
    };
    await expect(resolveBase(failing, head, mergeBase)).resolves.toEqual({
      status: 'problem',
      problem: { kind: 'noMainBranch', candidates: DEFAULT_MAIN_BRANCHES },
    });
  });
});

describe('branchNameProblem', () => {
  it('accepts branch names, remote branches and commits', () => {
    for (const name of [
      'main',
      'origin/main',
      'release/1.2',
      'feature_x',
      'v2.0-rc',
      'a'.repeat(40),
    ]) {
      expect(branchNameProblem(name), name).toBeUndefined();
    }
  });

  it("rejects options and git's invalid ref formats", () => {
    expect(branchNameProblem('-main')).toBe('leadingDash');
    expect(branchNameProblem('--upload-pack=x')).toBe('leadingDash');
    expect(branchNameProblem('main..dev')).toBe('dotDot');
    expect(branchNameProblem('main@{1}')).toBe('atBrace');
    expect(branchNameProblem('main.lock')).toBe('lockSuffix');
    expect(branchNameProblem('origin/main.lock')).toBe('lockSuffix');
    expect(branchNameProblem('.hidden')).toBe('dotComponent');
    expect(branchNameProblem('origin/.hidden')).toBe('dotComponent');
    expect(branchNameProblem('main.')).toBe('trailingDot');
    expect(branchNameProblem('origin//main')).toBe('slashes');
    expect(branchNameProblem('main/')).toBe('slashes');
    expect(branchNameProblem('')).toBe('empty');
    expect(branchNameProblem('x'.repeat(MAX_BRANCH_NAME_LENGTH + 1))).toBe('tooLong');
  });

  it('rejects whatever the manifest pattern rejects', () => {
    for (const name of [
      '/main',
      'main branch',
      ' main',
      'HEAD~1',
      'main^',
      'a:b',
      'fix*',
      'x[1]',
    ]) {
      expect(branchNameProblem(name), name).toBe('characters');
    }
    expect(branchNameProblem('grün')).toBe('characters');
    expect(branchNameProblem('@')).toBe('characters');
  });
});

describe('describeBaseProblem', () => {
  it('names the branch that was not found and the setting to check', () => {
    expect(describeBaseProblem({ kind: 'mainBranchNotFound', mainBranch: 'trunk' })).toBe(
      'Changes are not shown: the main branch "trunk" was not found or has no history in common with HEAD (hearback.diff.mainBranch).',
    );
  });

  it('explains the other problems', () => {
    expect(describeBaseProblem({ kind: 'noCommit' })).toBe(
      'Changes are not shown: the repository has no commits yet.',
    );
    expect(
      describeBaseProblem({ kind: 'invalidMainBranch', value: '-x', reason: 'leadingDash' }),
    ).toBe('Changes are not shown: "-x" is not a valid branch name (hearback.diff.mainBranch).');
    expect(describeBaseProblem({ kind: 'noMainBranch', candidates: ['main', 'master'] })).toBe(
      'Changes are not shown: none of main, master has a history in common with HEAD. Set hearback.diff.mainBranch.',
    );
  });

  it('builds the args of base-unavailable with the values as shown', () => {
    // The problems are the reasons of the host's base-unavailable diagnostic.
    expectTypeOf<BaseProblem['kind']>().toEqualTypeOf<BaseUnavailableReason>();
    expect(baseUnavailableArgs({ kind: 'noCommit' })).toEqual({ reason: 'noCommit' });
    expect(
      baseUnavailableArgs({ kind: 'invalidMainBranch', value: 'a\nb', reason: 'characters' }),
    ).toEqual({ reason: 'invalidMainBranch', value: 'a b' });
    expect(baseUnavailableArgs({ kind: 'mainBranchNotFound', mainBranch: 'trunk' })).toEqual({
      reason: 'mainBranchNotFound',
      mainBranch: 'trunk',
    });
    const long = 'x'.repeat(100);
    expect(baseUnavailableArgs({ kind: 'noMainBranch', candidates: ['main', long] })).toEqual({
      reason: 'noMainBranch',
      candidates: ['main', `${'x'.repeat(80)}…`],
    });
  });

  it('shows a value from the settings as one short line', () => {
    expect(shownValue('a\nb\tc')).toBe('a b c');
    expect(shownValue('x'.repeat(100))).toBe(`${'x'.repeat(80)}…`);
    // An emoji with a skin tone is one character and is not split.
    expect(shownValue(`${'x'.repeat(79)}👍🏽tail`)).toBe(`${'x'.repeat(79)}👍🏽…`);
  });
});
