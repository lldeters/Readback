// @ts-check
// Temporary Git repositories for the integration labels that open one: 'changes' (WP13) and the
// scenario and multi-root workspaces of WP26. Git runs hermetically: no system configuration, an
// empty global configuration, no line-ending conversion, no signing, a fixed identity and fixed
// dates, and no inherited GIT_* variables, so every machine builds the same repository and none
// of the user's Git setup leaks in. Hearback itself never runs git; only these fixtures do.
//
// .vscode-test.mjs creates a label's repository before VS Code starts and hands VS Code the same
// hermetic environment, so its Git extension reads the repository the way the fixture wrote it.
// Fixture files are copied from the repository (spec fixtures included), never kept twice.
//
//   node scripts/git-fixture.mjs    creates the 'changes' repository and prints its description
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The fixture of spec 11.1 (engine WP04); the scenario repository of WP26 copies it. */
export const RETRYING_CLIENT = path.join(
  ROOT,
  'engine',
  'tests',
  'fixtures',
  'python',
  'retrying_client.py',
);
/** The Python file of the Phase 0 integration workspace. */
export const SAMPLE = path.join(ROOT, 'test', 'fixtures', 'workspace', 'sample.py');
/**
 * The engine's P1-157 pair for retrying_client.py: _send edited, _log_retry deleted and get
 * reformatted (engine/tests/test_changes.py). The scenario's working version adds refund to it.
 */
export const SCENARIO_WORKING = path.join(
  ROOT,
  'engine',
  'tests',
  'fixtures',
  'python',
  'changes',
  'scenario',
  'working.py',
);

/** Settings a local or default configuration could otherwise change, for every fixture command. */
export const GIT_OPTIONS = [
  '-c',
  'core.autocrlf=false',
  '-c',
  'core.safecrlf=false',
  '-c',
  'commit.gpgsign=false',
  '-c',
  'tag.gpgsign=false',
  '-c',
  'init.defaultBranch=main',
];

/** A fixed identity and date, so commits get the same SHA on every machine. */
export const IDENTITY = {
  GIT_AUTHOR_NAME: 'Hearback Test',
  GIT_AUTHOR_EMAIL: 'test@hearback.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T12:00:00+00:00',
  GIT_COMMITTER_NAME: 'Hearback Test',
  GIT_COMMITTER_EMAIL: 'test@hearback.invalid',
  GIT_COMMITTER_DATE: '2026-01-01T12:00:00+00:00',
};

/** @param {string} key */
const inheritedGit = (key) => /^GIT_/i.test(key);

/**
 * Whether a git executable is on PATH; the labels that need a repository are skipped otherwise.
 * @returns {boolean}
 */
export function gitAvailable() {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * @typedef {object} Sandbox
 * @property {string} directory Real path of the sandbox; repositories go below it.
 * @property {string} globalConfig The empty global Git configuration.
 * @property {Record<string, string>} hermetic GIT_CONFIG_NOSYSTEM and GIT_CONFIG_GLOBAL.
 * @property {Record<string, string | undefined>} env For VS Code: hermetic Git, and the inherited
 *   GIT_* variables removed (undefined removes a variable in @vscode/test-electron).
 * @property {(cwd: string, ...args: string[]) => string} git Runs git hermetically in cwd and
 *   returns its trimmed output.
 * @property {() => void} dispose Removes the sandbox. Never throws, so it is safe in a process
 *   'exit' handler: a folder that a child process still holds (EBUSY on Windows) is only
 *   reported.
 */

/**
 * A sandbox directory under the system temporary directory, resolved with realpath.native, so
 * Git's repository roots and VS Code's workspace paths agree (macOS /var, Windows 8.3 names).
 * @param {string} [prefix]
 * @returns {Sandbox}
 */
export function createSandbox(prefix = 'hearback-git-') {
  const directory = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), prefix)));
  const globalConfig = path.join(directory, 'gitconfig');
  writeFileSync(globalConfig, '');
  const hermetic = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: globalConfig };
  const removed = Object.fromEntries(
    Object.keys(process.env)
      .filter(inheritedGit)
      .map((key) => [key, undefined]),
  );
  const commandEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !inheritedGit(key))),
    ...hermetic,
    ...IDENTITY,
  };
  return {
    directory,
    globalConfig,
    hermetic,
    env: { ...removed, ...hermetic },
    git: (cwd, ...args) =>
      execFileSync('git', [...GIT_OPTIONS, ...args], {
        cwd,
        env: commandEnv,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim(),
    dispose: () => {
      try {
        rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      } catch (error) {
        console.warn(
          `The Git fixture ${directory} could not be removed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    },
  };
}

/**
 * Copies files into a directory: { 'pkg/a.py': '/source/a.py' }.
 * @param {string} root
 * @param {Record<string, string>} files
 */
export function copyInto(root, files) {
  for (const [relative, source] of Object.entries(files)) {
    const target = path.join(root, ...relative.split('/'));
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(source, target);
  }
}

/**
 * @typedef {object} RepositoryDescription
 * @property {string} root Real path of the repository's work tree.
 * @property {string} head The SHA of HEAD.
 * @property {string} branch The branch HEAD is on.
 * @property {string[]} files The files of HEAD's commit, repository-relative with '/'; the first
 *   is sample.py.
 * @property {string} [mainBranch] The branch the feature branch started from.
 * @property {string} [mergeBase] The SHA of the merge base of HEAD and mainBranch.
 * @property {ScenarioDescription} [scenario] The working-tree edits of WP26's scenario.
 * @property {FixtureGit} [git] How a test runs git in the repository as the fixture does (P1-050
 *   commits there and resets afterwards); Hearback itself never runs git.
 */

/**
 * @typedef {object} ScenarioDescription
 * @property {string} directory Real path of a folder outside the work tree that holds the edited
 *   files at their repository-relative paths. The work tree stays clean against HEAD: a test copies
 *   them in and restores the committed text (or removes an untracked file) afterwards, so the
 *   other suites of the label, which Mocha loads in no fixed order, see a clean work tree.
 * @property {string[]} modified Committed files the edits change, repository-relative with '/'.
 * @property {string[]} untracked Files the edits add, repository-relative with '/'.
 */

/**
 * @typedef {object} FixtureGit
 * @property {string[]} options The fixture's -c options (GIT_OPTIONS).
 * @property {Record<string, string>} env The hermetic configuration and the fixed identity; a
 *   test removes the inherited GIT_* variables and adds these.
 */

/**
 * The files of the main branch's commit besides sample.py and retrying_client.py. The feature
 * branch changes the first three (P1-039, D07): it modifies branch_only.py, deletes
 * deleted_on_branch.py, renames renamed_old.py and adds feature_added.py. crlf_only.py is the
 * scenario's file whose only edit converts its line endings (LF here, CRLF in the edit).
 */
const MAIN_FILES = {
  'branch_only.py': 'def greet(name: str) -> str:\n    return "Hello, " + name\n',
  'deleted_on_branch.py': 'def legacy() -> int:\n    return 1\n',
  'renamed_old.py': 'def moved() -> int:\n    return 2\n',
  'crlf_only.py':
    'def total(values: list[int]) -> int:\n    result = 0\n    for value in values:\n' +
    '        result += value\n    return result\n',
};

/** The method the scenario adds to RetryingClient: a new caller of _request_with_retry. */
const REFUND =
  '\n    def refund(self, order_id: str) -> bytes:\n' +
  '        return self._request_with_retry("POST", f"/refunds/{order_id}")\n';

/** The scenario's untracked file: a new module that imports and calls the client. */
const UNTRACKED_FILE = {
  'untracked_scratch.py':
    'from retrying_client import RetryingClient\n\n\n' +
    'def fetch(session, url: str) -> bytes:\n    return RetryingClient(session).get(url)\n',
};

/**
 * WP26's scenario (P1-157, spec 11): the working-tree edits of the repository, written to
 * `directory` outside the work tree. retrying_client.py gets the engine's P1-157 pair (_send
 * edited, _log_retry deleted, get reformatted) plus refund; crlf_only.py only CRLF line endings;
 * untracked_scratch.py is new. The feature branch's branch_only.py is the scenario's file that
 * changed against the merge base only.
 * @param {string} directory
 * @returns {ScenarioDescription}
 */
export function writeScenarioEdits(directory) {
  const working = readFileSync(SCENARIO_WORKING, 'utf8');
  if (
    !working.endsWith('\n') ||
    working.includes('\r') ||
    !working.includes('class RetryingClient')
  ) {
    throw new Error(`${SCENARIO_WORKING} is not the LF-only scenario of RetryingClient`);
  }
  /** @type {Record<string, string>} */
  const edits = {
    'retrying_client.py': working + REFUND,
    'crlf_only.py': MAIN_FILES['crlf_only.py'].replaceAll('\n', '\r\n'),
    ...UNTRACKED_FILE,
  };
  for (const [relative, text] of Object.entries(edits)) {
    const target = path.join(directory, ...relative.split('/'));
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text);
  }
  return {
    directory,
    modified: ['crlf_only.py', 'retrying_client.py'],
    untracked: Object.keys(UNTRACKED_FILE),
  };
}

/**
 * The repository of the 'changes' label and WP26's scenario repository, without a remote, so
 * VS Code's own history provider has nothing to write into its configuration (P1-010): main has
 * one commit with sample.py, the engine's fixture retrying_client.py and the files of MAIN_FILES,
 * and HEAD is on the branch 'feature' one commit later, which changes some of those files. Against
 * HEAD the work tree is clean; against the merge base (main's commit) the branch's changes show.
 * The scenario's working-tree edits wait outside the work tree (writeScenarioEdits()). The
 * repository's own configuration sets core.autocrlf=false, so that Git, VS Code's Git extension
 * and the tests see the CRLF-only edit as a change on every system.
 * @param {Sandbox} sandbox
 * @param {string} [name]
 * @returns {RepositoryDescription}
 */
export function createChangesRepository(sandbox, name = 'changes') {
  const root = path.join(sandbox.directory, name);
  mkdirSync(root);
  sandbox.git(root, 'init', '--quiet');
  sandbox.git(root, 'config', 'core.autocrlf', 'false');
  copyInto(root, { 'sample.py': SAMPLE, 'retrying_client.py': RETRYING_CLIENT });
  for (const [relative, text] of Object.entries(MAIN_FILES)) {
    writeFileSync(path.join(root, relative), text);
  }
  sandbox.git(root, 'add', '--', 'sample.py', 'retrying_client.py', ...Object.keys(MAIN_FILES));
  sandbox.git(root, 'commit', '--quiet', '--no-verify', '-m', 'Add the sample module');
  const mainBranch = sandbox.git(root, 'symbolic-ref', '--short', 'HEAD');
  const mergeBase = sandbox.git(root, 'rev-parse', 'HEAD');
  sandbox.git(root, 'checkout', '--quiet', '-b', 'feature');
  writeFileSync(
    path.join(root, 'branch_only.py'),
    'def greet(name: str) -> str:\n    return f"Hello, {name}!"\n',
  );
  writeFileSync(path.join(root, 'feature_added.py'), 'def feature() -> int:\n    return 3\n');
  sandbox.git(root, 'rm', '--quiet', '--', 'deleted_on_branch.py');
  sandbox.git(root, 'mv', '--', 'renamed_old.py', 'renamed_new.py');
  sandbox.git(root, 'add', '--', 'branch_only.py', 'feature_added.py');
  sandbox.git(root, 'commit', '--quiet', '--no-verify', '-m', 'Work on the feature');
  const edits = path.join(sandbox.directory, `${name}-scenario`);
  mkdirSync(edits);
  return {
    root,
    head: sandbox.git(root, 'rev-parse', 'HEAD'),
    branch: sandbox.git(root, 'symbolic-ref', '--short', 'HEAD'),
    files: [
      'sample.py',
      'branch_only.py',
      'crlf_only.py',
      'feature_added.py',
      'renamed_new.py',
      'retrying_client.py',
    ],
    mainBranch,
    mergeBase,
    scenario: writeScenarioEdits(edits),
    git: { options: [...GIT_OPTIONS], env: { ...sandbox.hermetic, ...IDENTITY } },
  };
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const sandbox = createSandbox();
  console.log(JSON.stringify({ ...createChangesRepository(sandbox), env: sandbox.env }, null, 2));
}
