import * as assert from 'node:assert';
import { existsSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import type { ChangesTreeTestState } from '../../src/views/changesTree';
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
  /**
   * The Changes view once the Hearback container was shown and Git answered (WP19), before any
   * suite ran.
   */
  readonly changesView: ChangesTreeTestState;
  /** The change tracker at the same moment: the repositories the Git extension opened. */
  readonly tracker: TrackerState;
}

interface TrackerState {
  readonly status: string;
  readonly repositories: readonly {
    readonly root: string;
    /** Missing while the repository's base is being resolved. */
    readonly base?: unknown;
    readonly changes: readonly unknown[];
  }[];
}

/** The Changes view and the tracker it follows, as one consistent pair. */
interface ChangesSnapshot {
  readonly changesView: ChangesTreeTestState;
  readonly tracker: TrackerState;
}

const VISUALIZE_COMMAND = 'hearback.visualize';
const CHANGES_TREE_COMMAND = 'hearback._test.changesTree';
/** Opens the Hearback container in the activity bar (viewsContainers.activitybar id hearback). */
const CONTAINER_COMMAND = 'workbench.view.extension.hearback';
/** How long the editor shows the fixture before the lenses are collected (the plan's 3 s). */
const SETTLE_MS = 3000;
/** How long the hook waits after that for the Changes view to settle. */
const CHANGES_WAIT_MS = 30_000;

/**
 * The Changes view and the tracker once they agree: the view is shown and knows its state, every
 * repository has its base, and the view read before and after the tracker is the same (the Git
 * extension may open a repository at any moment).
 */
async function settledChanges(): Promise<ChangesSnapshot> {
  const deadline = Date.now() + CHANGES_WAIT_MS;
  for (;;) {
    const before = await command<ChangesTreeTestState>(CHANGES_TREE_COMMAND);
    const tracker = await command<TrackerState>('hearback._test.changeTrackerState');
    const changesView = await command<ChangesTreeTestState>(CHANGES_TREE_COMMAND);
    const settled =
      changesView.visible &&
      changesView.state !== 'loading' &&
      tracker.repositories.every((repository) => repository.base !== undefined) &&
      JSON.stringify(before) === JSON.stringify(changesView);
    if (settled || Date.now() >= deadline) {
      return { changesView, tracker };
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

// A root-level hook runs once before the suites of every file, whatever order Mocha loads the
// files in, so it sees the extension before any suite can start the engine (P1-017). It activates
// the extension (the hidden hearback._test.* commands are not contributed, so calling them would
// not activate it), records the engine state, opens the fixture as a user would, shows the
// Hearback container with the Changes view (which acquires Git, never the engine), lets both
// settle for 3 s, waits until the Changes view and the tracker agree, collects the CodeLenses,
// and records the engine state again: showing lenses and the Changes view must not start the
// engine (D10). views.test.ts later sees it running after Show Class Anatomy.
let quietStart: QuietStart | undefined;
suiteSetup(async function () {
  this.timeout(90_000);
  await extension().activate();
  const afterActivation = await command<string>('hearback._test.engineState');
  const document = await vscode.workspace.openTextDocument(fixtureUri());
  await vscode.window.showTextDocument(document, { preview: false });
  await command(CONTAINER_COMMAND);
  await new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
  const { changesView, tracker } = await settledChanges();
  // The document must be open: VS Code computes lenses only for documents it has a model of.
  const lenses = await command<vscode.CodeLens[] | undefined>(
    'vscode.executeCodeLensProvider',
    document.uri,
  );
  const withLenses = await command<string>('hearback._test.engineState');
  quietStart = {
    tracker,
    changesView,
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

// The workbench keeps the sidebar of the workspace across runs: leave the Explorer showing, so a
// later run starts like a new user's.
suiteTeardown(async () => {
  await command('workbench.view.explorer');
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

  test('shows the Hearback container while the engine stays idle (P1-017)', () => {
    const { changesView, withLenses } = seen();
    assert.strictEqual(changesView.visible, true);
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

/** Whether a folder or one of its parents holds a .git entry: a repository the folder lies in. */
function inRepository(folder: string): boolean {
  for (let directory = folder; ; directory = path.dirname(directory)) {
    if (existsSync(path.join(directory, '.git'))) {
      return true;
    }
    if (path.dirname(directory) === directory) {
      return false;
    }
  }
}

/** Whether file is folder or lies below it, as the file system compares paths. */
function isInside(folder: string, file: string): boolean {
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  const relative = path.relative(
    fold ? folder.toLowerCase() : folder,
    fold ? file.toLowerCase() : file,
  );
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

suite('Changes view', () => {
  // The integration workspace lies inside the checkout. VS Code 1.105 does not open a repository
  // in a parent folder (git.openRepositoryInParentFolders), so the view explains that in its
  // welcome content (P1-096); newer versions (1.150) open the checkout for the workspace folder,
  // and the view then lists the checkout's changed Python files, or says in its welcome content
  // that there are none. Either way the engine stays idle (the Activation suite).
  test('explains an empty tree with the welcome content of its state (P1-096)', () => {
    const folder = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath;
    assert.ok(folder);
    const { changesView, tracker } = seen();
    const detail = JSON.stringify({ changesView, tracker });
    assert.strictEqual(changesView.visible, true, detail);
    const checkout = tracker.repositories.find((repository) => isInside(repository.root, folder));
    if (checkout !== undefined && checkout.changes.length > 0) {
      assert.strictEqual(changesView.state, 'changes', detail);
      assert.ok(changesView.items.length > 0, detail);
      return;
    }
    const expected =
      checkout !== undefined ? 'noChanges' : inRepository(folder) ? 'notOpened' : 'noRepository';
    assert.strictEqual(changesView.state, expected, detail);
    // VS Code shows the welcome content only while the tree is empty and has no message.
    assert.deepStrictEqual(changesView.items, []);
    assert.strictEqual(changesView.message, undefined);
    const contributes = (
      extension().packageJSON as {
        contributes: { viewsWelcome: { view: string; when: string }[] };
      }
    ).contributes;
    assert.ok(
      contributes.viewsWelcome.some(
        (entry) =>
          entry.view === 'hearback.changes' &&
          entry.when === `hearback.changes.state == ${expected}`,
      ),
    );
  });
});
