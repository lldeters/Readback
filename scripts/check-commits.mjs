// @ts-check
// Checks commit subjects against Conventional Commits (CLAUDE.md, P1-009, ADR 020). CI pipes the
// commits of a push or pull request into it:
//   git log --format='%H%x09%P%x09%s' <range> | node scripts/check-commits.mjs
// Each line holds the commit, its parents (space separated) and its subject, tab separated.
//   - A commit with one parent needs `type(scope)!: description`, with a type from TYPES; the scope
//     and the `!` are optional. Dependabot's `build(deps): …` and `build(deps-dev): …` pass.
//     Git's own `Revert "…"` passes too, and `Reapply "…"`, which git 2.43 and newer write when a
//     revert is reverted.
//   - A merge commit (two or more parents) needs `merge: …`, or the subject git or GitHub gives a
//     merge (`Merge branch …`, `Merge pull request #1 from …`).
//   - A root commit (no parent) is not checked.
// fixup!, squash! and amend! commits always fail: they belong squashed before a push.
// Exit codes: 0 every subject passes, 1 one does not, 2 the input cannot be read.
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** The types of @commitlint/config-conventional, plus `merge` for merge commits. */
export const TYPES = Object.freeze([
  'build',
  'chore',
  'ci',
  'docs',
  'feat',
  'fix',
  'perf',
  'refactor',
  'revert',
  'style',
  'test',
]);

const CONVENTIONAL = new RegExp(`^(?:${TYPES.join('|')})(?:\\([a-z0-9][a-z0-9._/-]*\\))?!?: \\S`);
const MERGE = /^(?:merge: \S|Merge \S)/;
const REVERT = /^(?:Revert|Reapply) ".+"$/;
const AUTOSQUASH = /^(?:fixup|squash|amend)! /;

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/**
 * Why a subject does not pass, or undefined when it does.
 * @param {string} subject
 * @param {number} parents
 * @returns {string | undefined}
 */
export function subjectProblem(subject, parents) {
  if (parents === 0) {
    return undefined;
  }
  if (AUTOSQUASH.test(subject)) {
    return 'fixup!, squash! and amend! commits must be squashed before they are pushed';
  }
  if (parents > 1) {
    return MERGE.test(subject) ? undefined : "a merge commit's subject starts with 'merge: '";
  }
  if (CONVENTIONAL.test(subject) || REVERT.test(subject)) {
    return undefined;
  }
  return `expected 'type(scope): description' with a type of ${TYPES.join(', ')}`;
}

/**
 * The commits of `git log --format='%H%x09%P%x09%s'` output.
 * @param {string} text
 * @returns {{ commit: string, parents: number, subject: string }[]}
 */
export function parseLog(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => line.trim() !== '')
    .map((line) => {
      const [commit = '', parents = '', ...subject] = line.split('\t');
      if (!/^[0-9a-f]{7,64}$/.test(commit) || subject.length === 0) {
        throw new Error(`not a line of git log --format='%H%x09%P%x09%s': ${line}`);
      }
      return {
        commit,
        parents: parents.split(' ').filter(Boolean).length,
        subject: subject.join('\t'),
      };
    });
}

/**
 * Checks the commits in `text`; returns the exit code and the lines to print.
 * @param {string} text
 * @param {{ annotate?: boolean }} [options] GitHub Actions error annotations
 * @returns {{ code: number, out: string[], err: string[] }}
 */
export function checkLog(text, options = {}) {
  let commits;
  try {
    commits = parseLog(text);
  } catch (error) {
    return { code: EXIT_USAGE, out: [], err: [`check-commits: ${String(error)}`] };
  }
  const err = [];
  for (const { commit, parents, subject } of commits) {
    const problem = subjectProblem(subject, parents);
    if (problem !== undefined) {
      const line = `${commit.slice(0, 12)} ${JSON.stringify(subject)}: ${problem}`;
      err.push(options.annotate === true ? `::error title=Commit subject::${line}` : line);
    }
  }
  const counted = `${String(commits.length)} commit${commits.length === 1 ? '' : 's'}`;
  if (err.length > 0) {
    const verb = err.length === 1 ? 'does' : 'do';
    err.push(
      `check-commits: ${String(err.length)} of ${counted} ${verb} not follow Conventional ` +
        'Commits (CLAUDE.md). Reword them, for example with git rebase.',
    );
    return { code: EXIT_FAILED, out: [], err };
  }
  return {
    code: EXIT_OK,
    out: [`check-commits: ${counted} checked, all follow Conventional Commits.`],
    err,
  };
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function isMainModule() {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const { code, out, err } = checkLog(await readStdin(), {
    annotate: process.env.GITHUB_ACTIONS === 'true',
  });
  for (const line of out) {
    console.log(line);
  }
  for (const line of err) {
    console.error(line);
  }
  process.exitCode = code;
}
