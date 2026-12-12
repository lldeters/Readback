import * as assert from 'node:assert';
import * as vscode from 'vscode';
import { command, extension, fixtureUri } from './helpers';

/** A Visualize lens as the root hook collected it. */
interface CollectedLens {
  readonly line: number;
  readonly command: string | undefined;
  readonly arguments: readonly unknown[];
}

/** What the root hook saw before any suite ran. */
interface QuietStart {
  /** The engine's state right after activation. */
  readonly afterActivation: string;
  /** The Visualize lenses of retrying_client.py, 3 s after it opened (P1-089). */
  readonly lenses: readonly CollectedLens[];
  /** The engine's state once the lenses were there (P1-017). */
  readonly withLenses: string;
}

const VISUALIZE_COMMAND = 'hearback.visualize';
/** How long the editor shows the fixture before the lenses are collected (the plan's 3 s). */
const SETTLE_MS = 3000;

// A root-level hook runs once before the suites of every file, whatever order Mocha loads the
// files in, so it sees the extension before any suite can start the engine (P1-017). It activates
// the extension (the hidden hearback._test.* commands are not contributed, so calling them would
// not activate it), records the engine state, opens the fixture as a user would, lets the editor
// settle for 3 s and collects the CodeLenses, and records the engine state again: showing lenses
// must not start the engine (D10). views.test.ts later sees it running after Show Class Anatomy.
let quietStart: QuietStart | undefined;
suiteSetup(async function () {
  this.timeout(60_000);
  await extension().activate();
  const afterActivation = await command<string>('hearback._test.engineState');
  const document = await vscode.workspace.openTextDocument(fixtureUri());
  await vscode.window.showTextDocument(document, { preview: false });
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  // The document must be open: VS Code computes lenses only for documents it has a model of.
  const lenses = await command<vscode.CodeLens[] | undefined>(
    'vscode.executeCodeLensProvider',
    document.uri,
  );
  const withLenses = await command<string>('hearback._test.engineState');
  quietStart = {
    afterActivation,
    lenses: (lenses ?? [])
      .filter((lens) => lens.command?.command === VISUALIZE_COMMAND)
      .map((lens) => ({
        line: lens.range.start.line,
        command: lens.command?.command,
        arguments: lens.command?.arguments ?? [],
      })),
    withLenses,
  };
});

function seen(): QuietStart {
  assert.ok(quietStart, 'the root hook ran');
  return quietStart;
}

suite('Activation', () => {
  test('activates without starting the engine', () => {
    assert.strictEqual(seen().afterActivation, 'idle');
  });

  test('shows a Visualize lens on every definition while the engine stays idle (P1-017, P1-089)', () => {
    const { lenses, withLenses } = seen();
    // retrying_client.py: BaseClient and its __init__, RetryingClient, its __init__, the property
    // timeout (on its decorator's line, D22), get, _request_with_retry, _send, _log_retry and
    // call_by_name.
    assert.deepStrictEqual(
      lenses.map((lens) => lens.line),
      [0, 1, 5, 8, 13, 17, 24, 32, 35, 38],
    );
    for (const lens of lenses) {
      assert.strictEqual(lens.arguments.length, 1, JSON.stringify(lens));
    }
    assert.strictEqual(withLenses, 'idle');
  });

  test('registers every contributed command and the hidden CodeLens command', async () => {
    const registered = new Set(await vscode.commands.getCommands(true));
    const contributes = (
      extension().packageJSON as { contributes: { commands: { command: string }[] } }
    ).contributes;
    for (const { command: id } of contributes.commands) {
      assert.ok(registered.has(id), `${id} is not registered`);
    }
    assert.ok(registered.has(VISUALIZE_COMMAND), `${VISUALIZE_COMMAND} is not registered`);
  });
});
