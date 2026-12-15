// @ts-check
import { defineConfig } from '@vscode/test-cli';
import net from 'node:net';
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

/**
 * A label that opens temporary Git repositories, which scripts/git-fixture.mjs creates
 * hermetically before VS Code starts; VS Code's Git extension gets the same hermetic environment.
 * They are removed when the test run ends, and created only when the label runs. Without git on
 * PATH the label is skipped with a message, so the other labels still run; asked for by name, it
 * fails.
 * @param {string} label The label, which is also the folder of its tests in out/test.
 * @param {(sandbox: import('./scripts/git-fixture.mjs').Sandbox) => { workspace: string, env: Record<string, string> }} create
 *   Creates the label's repositories in the sandbox: the folder or .code-workspace file to open,
 *   and the environment variables that describe them to the tests.
 * @param {number} devtools A free local port for the window's DevTools endpoint (devtoolsArgs()),
 *   or 0 for none.
 * @returns {import('@vscode/test-cli').TestConfiguration[]}
 */
function withGit(label, create, devtools = 0) {
  if (!gitAvailable()) {
    const message = `The '${label}' test label needs git on PATH.`;
    if (labels.includes(label)) {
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
      mocha: { ui: 'tdd', timeout: 30000 },
    },
  ];
}

/**
 * 'changes': the scenario repository (WP13, WP26), described in HEARBACK_GIT_FIXTURE. Its window
 * has a DevTools endpoint too, through which the scenario chooses the state matrix in the page's
 * view switcher, the one way to open that view (P1-046, P1-010).
 * @param {number} devtools
 */
function changes(devtools) {
  return withGit(
    'changes',
    (sandbox) => {
      const repository = createChangesRepository(sandbox);
      return {
        workspace: repository.root,
        env: { HEARBACK_GIT_FIXTURE: JSON.stringify(repository) },
      };
    },
    devtools,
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
 * A free port on the loopback interface for a label's DevTools endpoint, through which
 * test/integration/keyboard.test.ts presses keys in the window (P1-115) and the 'changes' label
 * chooses a view in the page's view switcher (test/integration/devtools.ts).
 * @returns {Promise<number>}
 */
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      resolve(undefined);
    });
  });
  const address = server.address();
  await new Promise((resolve) => {
    server.close(() => {
      resolve(undefined);
    });
  });
  if (address === null || typeof address === 'string') {
    throw new Error('No free local port for the DevTools endpoint.');
  }
  return address.port;
}

/**
 * The launch argument and environment of a DevTools endpoint on `port`, which listens on the
 * loopback interface only; nothing for port 0.
 * @param {number} port
 * @returns {{ launchArgs: string[], env: Record<string, string> }}
 */
function devtoolsArgs(port) {
  return port === 0
    ? { launchArgs: [], env: {} }
    : {
        launchArgs: [`--remote-debugging-port=${String(port)}`],
        env: { HEARBACK_DEVTOOLS_PORT: String(port) },
      };
}

const devtoolsPort = runs('integration') ? await freePort() : 0;
const changesDevtoolsPort = runs('changes') ? await freePort() : 0;

export default defineConfig({
  tests: [
    {
      label: 'integration',
      files: 'out/test/integration/**/*.test.js',
      version,
      workspaceFolder: './test/fixtures/workspace',
      // A fresh profile without other extensions: exercises the PATH fallback (no Python extension).
      // Built-in extensions such as vscode.git stay enabled. The DevTools endpoint listens on the
      // loopback interface only, for the keyboard test's key presses.
      launchArgs: ['--disable-extensions', ...devtoolsArgs(devtoolsPort).launchArgs],
      env: devtoolsArgs(devtoolsPort).env,
      mocha: { ui: 'tdd', timeout: 30000 },
    },
    ...(runs('changes') ? changes(changesDevtoolsPort) : []),
    ...(runs('multiroot') ? multiRoot() : []),
  ],
});
