// Mocha entry for scripts/test-untrusted.mjs (--extensionTestsPath). @vscode/test-cli is not used
// here because @vscode/test-electron always launches VS Code with --disable-workspace-trust.
import Mocha from 'mocha';
import { readdirSync } from 'node:fs';
import path from 'node:path';

export function run(): Promise<void> {
  // On CI (CI=true) a stray suite.only or test.only fails the run instead of narrowing it; a run
  // without tests always fails.
  const mocha = new Mocha({
    ui: 'tdd',
    timeout: 60_000,
    color: true,
    forbidOnly: process.env.CI === 'true',
    failZero: true,
  });
  // Every suite of the folder, in a fixed order; none may rely on another having run.
  for (const file of readdirSync(__dirname)
    .filter((name) => name.endsWith('.test.js'))
    .sort()) {
    mocha.addFile(path.join(__dirname, file));
  }
  return new Promise((resolve, reject) => {
    mocha.run((failures) => {
      if (failures > 0) {
        reject(new Error(`${String(failures)} Restricted Mode test(s) failed.`));
      } else {
        resolve();
      }
    });
  });
}
