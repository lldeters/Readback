// Runs in a VS Code instance that opened an untrusted workspace (Restricted Mode). The workspace
// contains a fake interpreter that writes a marker file when executed; it must never run.
import * as assert from 'node:assert';
import { existsSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { vscodeRulesRestriction, vscodeSettings } from '../../src/engine/analysis/editorAdapters';
import { RulesFileReader } from '../../src/engine/analysis/rulesFile';
import { readAnalysisSettings } from '../../src/engine/settings';
import { command, extension, type Resolution, type Status } from '../integration/helpers';

function required(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} is not set; run this suite through scripts/test-untrusted.mjs`);
  return value;
}

const marker = required('HEARBACK_UNTRUSTED_MARKER');
const workspaceFolder = required('HEARBACK_UNTRUSTED_WORKSPACE');
const fakeInterpreter = required('HEARBACK_FAKE_INTERPRETER');
const workspaceRulesFile = required('HEARBACK_WORKSPACE_RULES_FILE');
const userRulesFile = required('HEARBACK_USER_RULES_FILE');

/** The analysis settings as the analysis client reads them for a request in the workspace. */
function analysisSettings() {
  return readAnalysisSettings((key) => vscodeSettings.get(key, workspaceFolder));
}

suite('Restricted Mode', function () {
  this.timeout(60_000);

  // The hidden hearback._test.* commands are not contributed, so they do not activate the extension.
  suiteSetup(async () => {
    await extension().activate();
  });

  test('the workspace is not trusted', () => {
    assert.strictEqual(vscode.workspace.isTrusted, false);
  });

  test('ignores hearback.engine.pythonPath from the workspace settings', () => {
    const config = vscode.workspace.getConfiguration('hearback');
    assert.strictEqual(config.get('engine.pythonPath'), '');
    assert.strictEqual(config.inspect('engine.pythonPath')?.workspaceValue, undefined);
  });

  // D-M3-3 (ADR 014): a repository's rules file could turn off built-in rules and hide side
  // effects of its code; only the user's own setting applies in Restricted Mode.
  test('ignores hearback.sideEffects.rulesFile from the workspace settings', async () => {
    const config = vscode.workspace.getConfiguration('hearback', vscode.Uri.file(workspaceFolder));
    assert.strictEqual(config.get('sideEffects.rulesFile'), '');
    const inspected = config.inspect('sideEffects.rulesFile');
    assert.strictEqual(inspected?.workspaceValue, undefined);
    assert.strictEqual(inspected?.workspaceFolderValue, undefined);
    // The file that the workspace settings name exists, but requests get the built-in rules only.
    assert.ok(existsSync(path.join(workspaceFolder, workspaceRulesFile)));
    const settings = analysisSettings();
    assert.strictEqual(settings.rulesFile, '');
    assert.deepStrictEqual(await new RulesFileReader().read(settings.rulesFile, workspaceFolder), {
      kind: 'none',
    });
  });

  test("still uses the user's own hearback.sideEffects.rulesFile", async () => {
    const config = vscode.workspace.getConfiguration('hearback');
    await config.update('sideEffects.rulesFile', userRulesFile, vscode.ConfigurationTarget.Global);
    try {
      const settings = analysisSettings();
      assert.strictEqual(settings.rulesFile, userRulesFile);
      // The file lies outside the workspace, so Restricted Mode keeps it (ADR 014).
      const rules = await new RulesFileReader().read(
        settings.rulesFile,
        workspaceFolder,
        vscodeRulesRestriction(),
      );
      if (rules.kind !== 'ok') {
        assert.fail(JSON.stringify(rules));
      }
      assert.strictEqual(rules.source.path, userRulesFile);
    } finally {
      await config.update('sideEffects.rulesFile', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  // D-M4-7 (owner decision of 2026-12-06, ADR 014): a relative path in the user's own setting
  // resolves against the untrusted folder, and a file inside it is the repository's, which could
  // turn off built-in rules. Both are ignored with a rules-file-invalid notice, not a popup.
  test("ignores the user's own rules file when it is relative or inside the workspace", async () => {
    const restriction = vscodeRulesRestriction();
    assert.ok(restriction, 'Restricted Mode gives the analysis client a restriction');
    assert.deepStrictEqual(
      restriction.workspaceFolders.map((folder) => path.resolve(folder)),
      [path.resolve(workspaceFolder)],
    );
    const inside = path.join(workspaceFolder, workspaceRulesFile);
    const config = vscode.workspace.getConfiguration('hearback');
    try {
      for (const value of [workspaceRulesFile, inside]) {
        await config.update('sideEffects.rulesFile', value, vscode.ConfigurationTarget.Global);
        const settings = analysisSettings();
        assert.strictEqual(settings.rulesFile, value);
        const rules = await new RulesFileReader().read(
          settings.rulesFile,
          workspaceFolder,
          vscodeRulesRestriction(),
        );
        assert.strictEqual(rules.kind, 'invalid', JSON.stringify(rules));
        assert.deepStrictEqual(rules.problem, { reason: 'restricted' });
        assert.strictEqual(rules.diagnostic.code, 'rules-file-invalid');
        assert.strictEqual(rules.path, value === inside ? inside : workspaceRulesFile);
      }
    } finally {
      await config.update('sideEffects.rulesFile', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('skips the Python extension and uses an interpreter outside the workspace', async () => {
    const result = await command<Resolution>('hearback._test.resolveInterpreter');
    assert.strictEqual(result.trusted, false);
    const extensionAttempt = result.attempts.find(
      (attempt) => attempt.source === 'pythonExtension',
    );
    assert.deepStrictEqual(extensionAttempt?.outcome, {
      kind: 'skipped',
      reason: 'untrustedWorkspace',
    });
    assert.ok(result.interpreter, JSON.stringify(result.attempts, undefined, 2));
    assert.ok(!result.interpreter.probe.executable.startsWith(workspaceFolder));
  });

  test('rejects a user-level interpreter path that points into the workspace', async () => {
    const config = vscode.workspace.getConfiguration('hearback');
    await config.update('engine.pythonPath', fakeInterpreter, vscode.ConfigurationTarget.Global);
    try {
      const result = await command<Resolution>('hearback._test.resolveInterpreter');
      assert.strictEqual(result.interpreter, undefined);
      assert.strictEqual(result.blockedBySetting, true);
      assert.deepStrictEqual(result.attempts.at(-1)?.outcome, {
        kind: 'failed',
        reason: 'insideWorkspace',
      });
    } finally {
      await config.update('engine.pythonPath', undefined, vscode.ConfigurationTarget.Global);
    }
  });

  test('the engine still runs, sandboxed', async () => {
    const status = await command<Status>('hearback._test.engineStatus');
    assert.strictEqual(status.state, 'running', JSON.stringify(status.failure));
    assert.strictEqual(status.trusted, false);
    assert.strictEqual(status.engine?.sandboxed, true);
  });

  test('the interpreter inside the workspace was never executed', () => {
    assert.strictEqual(existsSync(marker), false);
  });
});
