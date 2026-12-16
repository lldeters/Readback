// @ts-check
// Runs test/untrusted inside VS Code with Workspace Trust enabled and an untrusted workspace.
// @vscode/test-electron's runTests() always adds --disable-workspace-trust, so this script
// downloads VS Code through test-electron but launches it itself. POSIX only (the fake
// interpreter is a shell script); CI runs it on Linux under xvfb-run and on macOS.
//   npm run test:untrusted            (VSCODE_TEST_VERSION selects the VS Code version)
import { downloadAndUnzipVSCode } from '@vscode/test-electron';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, copyFile, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  console.error('test-untrusted runs on Linux and macOS only.');
  process.exit(1);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testsEntry = path.join(root, 'out', 'test', 'untrusted', 'index.js');
if (!existsSync(testsEntry)) {
  console.error('Missing out/test/untrusted; run "node esbuild.mjs --tests" first.');
  process.exit(1);
}

const version = process.env.VSCODE_TEST_VERSION ?? 'stable';
const executable = await downloadAndUnzipVSCode({
  version,
  cachePath: path.join(root, '.vscode-test'),
});

// The real path, as scripts/git-fixture.mjs uses: on macOS the temporary folder lies behind a
// symbolic link (/var to /private/var), and the suites compare the paths VS Code and the engine
// report with this one, so every side spells the folder the same way whether it resolves links.
const sandbox = await realpath(await mkdtemp(path.join(os.tmpdir(), 'hearback-untrusted-')));
const workspace = path.join(sandbox, 'workspace');
// VS Code's main IPC socket lies in the user data folder on macOS (and on Linux without
// XDG_RUNTIME_DIR), and a Unix socket path holds at most 103 bytes on macOS and 107 on Linux. The
// real path of macOS's temporary folder (/private/var/folders/.../T) leaves too little of that for
// the sandbox's folders, so the user data gets a short folder of its own: no suite compares its
// path, so it keeps the spelling os.tmpdir() gives.
const userData = await mkdtemp(path.join(os.tmpdir(), 'hb-ud-'));
const extensions = path.join(sandbox, 'extensions');
const marker = path.join(sandbox, 'workspace-interpreter-was-executed');
const fakeInterpreter = path.join(workspace, '.venv', 'bin', 'python');
// A rules file that the workspace settings name, which Restricted Mode must not read, and one of
// the user's own outside the workspace, which still applies (ADR 014).
const workspaceRulesFile = 'hearback-rules.json';
const userRulesFile = path.join(sandbox, 'user-rules.json');

await mkdir(path.dirname(fakeInterpreter), { recursive: true });
await writeFile(
  fakeInterpreter,
  `#!/bin/sh\necho executed > ${JSON.stringify(marker)}\nexit 1\n`,
  'utf8',
);
await chmod(fakeInterpreter, 0o755);
await mkdir(path.join(workspace, '.vscode'), { recursive: true });
await writeFile(
  path.join(workspace, '.vscode', 'settings.json'),
  JSON.stringify(
    {
      'hearback.engine.pythonPath': fakeInterpreter,
      'hearback.sideEffects.rulesFile': workspaceRulesFile,
    },
    undefined,
    2,
  ),
);
await writeFile(
  path.join(workspace, workspaceRulesFile),
  JSON.stringify({ version: 1, rules: [], disable: ['subprocess.module-functions'] }, undefined, 2),
);
await writeFile(userRulesFile, JSON.stringify({ version: 1, rules: [] }, undefined, 2));
await writeFile(path.join(workspace, 'sample.py'), 'print("untrusted")\n');
// Classes, methods and nested functions for the lenses and the views (test/untrusted/views.test.ts).
await copyFile(
  path.join(root, 'test', 'fixtures', 'workspace', 'nested.py'),
  path.join(workspace, 'nested.py'),
);
await mkdir(path.join(userData, 'User'), { recursive: true });
await writeFile(
  path.join(userData, 'User', 'settings.json'),
  JSON.stringify(
    {
      'security.workspace.trust.enabled': true,
      'security.workspace.trust.startupPrompt': 'never',
      'security.workspace.trust.banner': 'never',
      'telemetry.telemetryLevel': 'off',
      'update.mode': 'none',
      'extensions.autoUpdate': false,
      'extensions.autoCheckUpdates': false,
    },
    undefined,
    2,
  ),
);

const args = [
  '--no-sandbox',
  '--disable-gpu-sandbox',
  '--disable-updates',
  '--skip-welcome',
  '--skip-release-notes',
  '--disable-extensions',
  `--user-data-dir=${userData}`,
  `--extensions-dir=${extensions}`,
  `--extensionDevelopmentPath=${root}`,
  `--extensionTestsPath=${testsEntry}`,
  workspace,
];

// VS Code names the socket after the first four characters of its version: 1.15-main.sock.
const socket = path.join(userData, '1.15-main.sock');
const socketLimit = process.platform === 'darwin' ? 103 : 107;
if (
  Buffer.byteLength(socket) > socketLimit &&
  (process.platform === 'darwin' || !process.env.XDG_RUNTIME_DIR)
) {
  console.warn(
    `VS Code's IPC socket in ${userData} would take ${Buffer.byteLength(socket)} bytes, more ` +
      `than the ${socketLimit} a Unix socket path holds here; if VS Code fails with listen ` +
      'EINVAL, set TMPDIR to a shorter folder.',
  );
}

console.log(`Running Restricted Mode tests with VS Code ${version} in ${sandbox}`);
const exitCode = await new Promise((resolve) => {
  const child = spawn(executable, args, {
    stdio: 'inherit',
    env: {
      ...process.env,
      HEARBACK_UNTRUSTED_MARKER: marker,
      HEARBACK_UNTRUSTED_WORKSPACE: workspace,
      HEARBACK_FAKE_INTERPRETER: fakeInterpreter,
      HEARBACK_WORKSPACE_RULES_FILE: workspaceRulesFile,
      HEARBACK_USER_RULES_FILE: userRulesFile,
    },
  });
  child.on('error', (error) => {
    console.error(error);
    resolve(1);
  });
  child.on('exit', (code, signal) => {
    resolve(code ?? (signal ? 1 : 0));
  });
});

const executed = existsSync(marker);
await rm(sandbox, { recursive: true, force: true });
await rm(userData, { recursive: true, force: true });
if (executed) {
  console.error('The interpreter inside the untrusted workspace was executed.');
  process.exit(1);
}
process.exit(Number(exitCode));
