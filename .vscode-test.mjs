// @ts-check
import { defineConfig } from '@vscode/test-cli';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createChangesRepository,
  createMultiRootWorkspace,
  createSandbox,
  gitAvailable,
} from './scripts/git-fixture.mjs';

// CI sets VSCODE_TEST_VERSION to the minimum supported version (engines.vscode) or 'stable'.
const version = process.env.VSCODE_TEST_VERSION ?? 'stable';

/** The labels given with --label or -l (an array option); none means every label runs. */
function requestedLabels() {
  const args = process.argv.slice(2);
  /** @type {string[]} */
  const labels = [];
  for (let index = 0; index < args.length; index++) {
    const inline = /^(?:--label|-l)=(.*)$/.exec(args[index] ?? '');
    if (inline) {
      labels.push(inline[1] ?? '');
    } else if (args[index] === '--label' || args[index] === '-l') {
      while (index + 1 < args.length && !(args[index + 1] ?? '-').startsWith('-')) {
        labels.push(args[++index] ?? '');
      }
    }
  }
  return labels;
}

const labels = requestedLabels();
/** @param {string} label */
const runs = (label) =>
  labels.length === 0 || labels.includes(label) || labels.some((value) => /^\d+$/.test(value));

// GitHub Actions sets CI=true.
const ci = process.env.CI === 'true';
/** Whether --grep or --fgrep (-g, -f) chose the tests, so that a label may match none. */
const filtered = process.argv.slice(2).some((arg) => /^(?:--f?grep|-[fg])(?:=|$)/.test(arg));

/**
 * The Mocha options of every label. On CI a stray suite.only or test.only fails the label instead
 * of narrowing it to those tests. A label that runs no test fails, locally too, unless a filter
 * chose the tests. The command line's --forbid-only and --fail-zero apply where these leave them
 * out.
 * @param {number} timeout
 * @returns {import('@vscode/test-cli').TestConfiguration['mocha']}
 */
function mochaOptions(timeout) {
  return {
    ui: 'tdd',
    timeout,
    ...(ci ? { forbidOnly: true } : {}),
    ...(filtered ? {} : { failZero: true }),
  };
}

/**
 * A label that opens temporary Git repositories, which scripts/git-fixture.mjs creates
 * hermetically before VS Code starts; VS Code's Git extension gets the same hermetic environment.
 * They are removed when the test run ends, and created only when the label runs. Without git on
 * PATH the label is skipped with a message, so the other labels still run; asked for by name, or
 * on CI (CI=true, which GitHub Actions sets), it fails, so that CI cannot lose the end-to-end tests
 * without a word.
 * @param {string} label The label, which is also the folder of its tests in out/test.
 * @param {(sandbox: import('./scripts/git-fixture.mjs').Sandbox) => { workspace: string, env: Record<string, string> }} create
 *   Creates the label's repositories in the sandbox: the folder or .code-workspace file to open,
 *   and the environment variables that describe them to the tests.
 * @param {boolean} devtools Whether the window has a DevTools endpoint (devtoolsArgs()).
 * @returns {import('@vscode/test-cli').TestConfiguration[]}
 */
function withGit(label, create, devtools = false) {
  if (!gitAvailable()) {
    const message = `The '${label}' test label needs git on PATH.`;
    if (labels.includes(label) || ci) {
      throw new Error(message);
    }
    console.warn(`${message} It is skipped.`);
    return [];
  }
  const sandbox = createSandbox(`hearback-${label}-`);
  process.on('exit', () => {
    sandbox.dispose();
  });
  const { workspace, env } = create(sandbox);
  const endpoint = devtoolsArgs(devtools);
  return [
    {
      label,
      files: `out/test/${label}/**/*.test.js`,
      version,
      workspaceFolder: workspace,
      launchArgs: ['--disable-extensions', ...endpoint.launchArgs],
      env: { ...sandbox.env, ...env, ...endpoint.env },
      mocha: mochaOptions(30000),
    },
  ];
}

/**
 * 'changes': the scenario repository (WP13, WP26), described in HEARBACK_GIT_FIXTURE. Its window
 * has a DevTools endpoint too, through which the scenario chooses the state matrix in the page's
 * view switcher, the one way to open that view (P1-046, P1-010).
 */
function changes() {
  return withGit(
    'changes',
    (sandbox) => {
      const repository = createChangesRepository(sandbox);
      return {
        workspace: repository.root,
        env: { HEARBACK_GIT_FIXTURE: JSON.stringify(repository) },
      };
    },
    true,
  );
}

/**
 * 'multiroot': a .code-workspace file with two repositories and a folder without Git (WP26,
 * P1-048), described in HEARBACK_MULTIROOT_FIXTURE.
 */
function multiRoot() {
  return withGit('multiroot', (sandbox) => {
    const workspace = createMultiRootWorkspace(sandbox);
    return {
      workspace: workspace.workspaceFile,
      env: { HEARBACK_MULTIROOT_FIXTURE: JSON.stringify(workspace) },
    };
  });
}

/**
 * The user data folder of the labels' VS Code: the one @vscode/test-electron chooses by default
 * (.vscode-test/user-data), named explicitly, so that the tests know where its Chromium writes
 * DevToolsActivePort. The labels run one after another.
 */
const userData = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '.vscode-test',
  'user-data',
);

/**
 * The launch arguments and environment of a label's DevTools endpoint, through which
 * test/integration/keyboard.test.ts presses keys in the window (P1-115) and the 'changes' label
 * chooses a view in the page's view switcher (test/integration/devtools.ts). The endpoint listens
 * on the loopback interface only, on a port that Chromium chooses itself when it starts
 * (--remote-debugging-port=0) and writes with its browser's id to DevToolsActivePort in the user
 * data folder; the tests read it there, so no other process can take the port in between.
 * @param {boolean} enabled
 * @returns {{ launchArgs: string[], env: Record<string, string> }}
 */
function devtoolsArgs(enabled) {
  return enabled
    ? {
        launchArgs: ['--remote-debugging-port=0', `--user-data-dir=${userData}`],
        env: { HEARBACK_DEVTOOLS_ACTIVE_PORT: path.join(userData, 'DevToolsActivePort') },
      }
    : { launchArgs: [], env: {} };
}

/**
 * 'perf': the layout gate in VS Code (test/integration/layoutPerf.test.ts, WP27, P1-131) in the
 * integration workspace, with a DevTools endpoint through which it reads the page's too-large
 * state. It runs only when asked for by name (npm run test:perf:vscode, CI's perf-vscode job),
 * not with the other labels, whose runs it would slow down and which a busy machine must not fail.
 * @returns {import('@vscode/test-cli').TestConfiguration[]}
 */
function perf() {
  return [
    {
      label: 'perf',
      files: 'out/test/integration/layoutPerf.test.js',
      version,
      workspaceFolder: './test/fixtures/workspace',
      launchArgs: ['--disable-extensions', ...devtoolsArgs(true).launchArgs],
      env: devtoolsArgs(true).env,
      mocha: mochaOptions(120000),
    },
  ];
}

export default defineConfig({
  tests: [
    {
      label: 'integration',
      // Every suite of test/integration but the layout gate, which runs as the label 'perf'.
      files: 'out/test/integration/**/!(layoutPerf).test.js',
      version,
      workspaceFolder: './test/fixtures/workspace',
      // A fresh profile without other extensions: exercises the PATH fallback (no Python extension).
      // Built-in extensions such as vscode.git stay enabled. The DevTools endpoint listens on the
      // loopback interface only, for the keyboard test's key presses.
      launchArgs: ['--disable-extensions', ...devtoolsArgs(true).launchArgs],
      env: devtoolsArgs(true).env,
      mocha: mochaOptions(30000),
    },
    ...(runs('changes') ? changes() : []),
    ...(runs('multiroot') ? multiRoot() : []),
    ...(labels.includes('perf') ? perf() : []),
  ],
});
