// @ts-check
import { defineConfig } from '@vscode/test-cli';
import { createChangesRepository, createSandbox, gitAvailable } from './scripts/git-fixture.mjs';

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
 * The 'changes' label opens a temporary repository that scripts/git-fixture.mjs creates
 * hermetically, and VS Code's Git extension gets the same hermetic environment. The repository
 * is removed when the test run ends. Only created when the label runs. Without git on PATH the
 * label is skipped with a message, so the other labels still run; asked for by name, it fails.
 * @returns {import('@vscode/test-cli').TestConfiguration[]}
 */
function changes() {
  if (!gitAvailable()) {
    const message = "The 'changes' test label needs git on PATH.";
    if (labels.includes('changes')) {
      throw new Error(message);
    }
    console.warn(`${message} It is skipped.`);
    return [];
  }
  const sandbox = createSandbox();
  process.on('exit', () => {
    sandbox.dispose();
  });
  const repository = createChangesRepository(sandbox);
  return [
    {
      label: 'changes',
      files: 'out/test/changes/**/*.test.js',
      version,
      workspaceFolder: repository.root,
      launchArgs: ['--disable-extensions'],
      env: { ...sandbox.env, HEARBACK_GIT_FIXTURE: JSON.stringify(repository) },
      mocha: { ui: 'tdd', timeout: 30000 },
    },
  ];
}

export default defineConfig({
  tests: [
    {
      label: 'integration',
      files: 'out/test/integration/**/*.test.js',
      version,
      workspaceFolder: './test/fixtures/workspace',
      // A fresh profile without other extensions: exercises the PATH fallback (no Python extension).
      // Built-in extensions such as vscode.git stay enabled.
      launchArgs: ['--disable-extensions'],
      mocha: { ui: 'tdd', timeout: 30000 },
    },
    ...(runs('changes') ? changes() : []),
  ],
});
