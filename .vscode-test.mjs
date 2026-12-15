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
 * @returns {import('@vscode/test-cli').TestConfiguration[]}
 */
function withGit(label, create) {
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
  return [
    {
      label,
      files: `out/test/${label}/**/*.test.js`,
      version,
      workspaceFolder: workspace,
      launchArgs: ['--disable-extensions'],
      env: { ...sandbox.env, ...env },
      mocha: { ui: 'tdd', timeout: 30000 },
    },
  ];
}

/** 'changes': the scenario repository (WP13, WP26), described in HEARBACK_GIT_FIXTURE. */
function changes() {
  return withGit('changes', (sandbox) => {
    const repository = createChangesRepository(sandbox);
    return {
      workspace: repository.root,
      env: { HEARBACK_GIT_FIXTURE: JSON.stringify(repository) },
    };
  });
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
 * A free port on the loopback interface for the 'integration' label's DevTools endpoint, through
 * which test/integration/keyboard.test.ts presses keys in the window (P1-115).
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

const devtoolsPort = runs('integration') ? await freePort() : 0;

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
      launchArgs: ['--disable-extensions', `--remote-debugging-port=${String(devtoolsPort)}`],
      env: { HEARBACK_DEVTOOLS_PORT: String(devtoolsPort) },
      mocha: { ui: 'tdd', timeout: 30000 },
    },
    ...(runs('changes') ? changes() : []),
    ...(runs('multiroot') ? multiRoot() : []),
  ],
});
