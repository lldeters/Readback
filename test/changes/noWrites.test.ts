// The 'changes' label: Hearback writes nothing into the repository (P1-010). The fixture
// repository has Git active and no remote, so VS Code's own history provider, which records a
// merge base in .git/config only when it finds an upstream or a default remote branch, writes
// nothing either: any change is Hearback's. With the scenario's edits in the work tree, under HEAD
// and under the merge base, the suite runs every command, every view (the state matrix chosen in
// the page's view switcher through the window's DevTools endpoint), a Changes refresh and every
// export (to os.tmpdir() through hearback._test.exportTo), and after each one compares the work
// tree plus .git/config, .git/info/**, .git/hooks/** and .git/index (content, size and
// modification time) with their state before the first. .git/index is included since none of
// Hearback's Git calls writes it (the owner's decision of 2026-12-03 on lock-free change
// detection, ADR 016). Neither .hearback/ nor .vscode/ may appear. Settings change only through
// ConfigurationTarget.Global, which writes the user's settings outside the repository.
import * as assert from 'node:assert';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import type { GraphDocument } from '../../src/shared/generated/graph';
import type { ExportFormat } from '../../src/shared/webviewProtocol';
import type { ChangesTestItem, ChangesTreeTestState } from '../../src/views/changesTree';
import type { ExportResult } from '../../src/views/exportFile';
import { DevTools, devtoolsPort } from '../integration/devtools';
import {
  command,
  cursorAt,
  extension,
  graphPanelState,
  isInside,
  serialNow,
  shownAfter,
  waitFor,
} from '../integration/helpers';
import {
  CHANGES_CONTAINER,
  CHANGES_TREE,
  applyScenario,
  backToHead,
  fixture,
  scenarioChanges,
  settings,
  summary,
  trackerSnapshot,
  type AppliedScenario,
} from './fixture';

/** The parts of .git that the proof covers besides the work tree. */
const GIT_PARTS = ['config', 'info', 'hooks', 'index'] as const;
/** Folders Hearback must never create in a repository. */
const FORBIDDEN = ['.hearback', '.vscode'] as const;
const EXPORTS: readonly ExportFormat[] = ['svg', 'png', 'mermaid', 'json'];

/** A file's size, modification time and SHA-256, a folder's mark, a link's or other's mode. */
function entryOf(full: string): string {
  const stat = lstatSync(full);
  if (stat.isDirectory()) {
    return 'folder';
  }
  if (stat.isFile()) {
    const digest = createHash('sha256').update(readFileSync(full)).digest('hex');
    return `${String(stat.size)} ${String(stat.mtimeMs)} ${digest}`;
  }
  return `other ${String(stat.mode)} ${String(stat.mtimeMs)}`;
}

/**
 * Records `full` and, for a folder, everything below it, by path relative to `root` with '/'
 * (a folder ends in '/'). skip: a relative path to leave out.
 */
function walk(root: string, full: string, into: Map<string, string>, skip?: string): void {
  const relative = path.relative(root, full).split(path.sep).join('/');
  const entry = entryOf(full);
  into.set(entry === 'folder' ? `${relative}/` : relative, entry);
  if (entry !== 'folder') {
    return;
  }
  for (const name of readdirSync(full).sort()) {
    const child = path.join(full, name);
    if (path.relative(root, child).split(path.sep).join('/') !== skip) {
      walk(root, child, into, skip);
    }
  }
}

/** The state the proof compares: the work tree without .git, plus GIT_PARTS of .git. */
function hashed(root: string): Map<string, string> {
  const state = new Map<string, string>();
  for (const name of readdirSync(root).sort()) {
    if (name !== '.git') {
      walk(root, path.join(root, name), state);
    }
  }
  for (const part of GIT_PARTS) {
    const full = path.join(root, '.git', part);
    if (existsSync(full)) {
      walk(root, full, state);
    } else {
      state.set(`.git/${part}`, 'missing');
    }
  }
  return state;
}

/** What differs between two states, for the assertion's message. */
function differences(before: Map<string, string>, after: Map<string, string>): string[] {
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys]
    .filter((key) => before.get(key) !== after.get(key))
    .sort()
    .map((key) => `${key}: ${before.get(key) ?? 'absent'} -> ${after.get(key) ?? 'absent'}`);
}

suite('Changes: Hearback writes nothing into the repository (P1-010)', function () {
  this.timeout(600_000);
  const repository = fixture();
  const { root, head, mergeBase } = repository;
  const client = vscode.Uri.file(path.join(root, 'retrying_client.py'));
  let applied: AppliedScenario | undefined;
  let exports = '';
  let before = new Map<string, string>();
  let devtools: DevTools | undefined;
  const steps: string[] = [];

  /** Asserts that nothing the proof covers changed since suiteSetup, and records the step. */
  function unchangedAfter(step: string): void {
    steps.push(step);
    for (const name of FORBIDDEN) {
      assert.strictEqual(existsSync(path.join(root, name)), false, `${name} appeared: ${step}`);
    }
    const changed = differences(before, hashed(root));
    assert.deepStrictEqual(changed, [], `changed by ${step}`);
  }

  /** Runs a command that may open UI: closes a quick pick it shows; a refused dialog is fine. */
  async function settle(id: string, ...args: unknown[]): Promise<void> {
    let done = false;
    const finished = () => done;
    const run = Promise.resolve(vscode.commands.executeCommand(id, ...args)).then(
      () => undefined,
      (error: unknown) => {
        // VS Code refuses modal dialogs while it runs extension tests.
        console.log(`${id}: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
    void run.finally(() => {
      done = true;
    });
    const deadline = Date.now() + 60_000;
    while (!finished() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      if (!finished()) {
        await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
      }
    }
    assert.ok(finished(), `${id} did not finish`);
    await run;
  }

  /** Runs a Show command or another action, and waits for the document it shows. */
  async function shows(
    step: string,
    action: () => Promise<unknown>,
    check: (document: GraphDocument) => boolean,
    revision: string,
  ): Promise<void> {
    const after = await serialNow();
    await action();
    await shownAfter(
      after,
      (document) => check(document) && document.meta.baseRevision === revision,
      `${step} against ${revision}`,
    );
    unchangedAfter(step);
  }

  async function changesView(
    accept: (state: ChangesTreeTestState) => boolean,
    description: string,
    expand?: readonly string[],
  ): Promise<ChangesTreeTestState> {
    return waitFor(
      async () => {
        const state = await command<ChangesTreeTestState>(
          CHANGES_TREE,
          expand === undefined ? {} : { expand },
        );
        return accept(state) ? state : undefined;
      },
      90_000,
      description,
    );
  }

  function symbolItems(state: ChangesTreeTestState, file: string): readonly ChangesTestItem[] {
    const item = state.items[0]?.children?.find((candidate) => candidate.label === file);
    return (item?.children ?? []).filter((child) =>
      (child.contextValue ?? '').startsWith('hearback.symbol.'),
    );
  }

  /** Every command, view, Changes refresh and export, against the given revision. */
  async function everything(base: string, revision: string): Promise<void> {
    await settle('hearback.openGraphView');
    await waitFor(
      async () => ((await graphPanelState()).ready ? true : undefined),
      30_000,
      'the graph view to report ready',
    );
    unchangedAfter(`${base}: Open Graph View`);

    // The four Show commands from the editor.
    await cursorAt(17, 8, 'retrying_client.py');
    await shows(
      `${base}: Show Class Anatomy`,
      () => command('hearback.showClassAnatomy'),
      (document) => document.view === 'classAnatomy',
      revision,
    );
    // The state matrix, which only the page's view switcher opens.
    await shows(
      `${base}: the state matrix, chosen in the view switcher`,
      () => {
        assert.ok(devtools, 'connected in suiteSetup');
        return devtools.chooseView('stateMatrix');
      },
      (document) => document.view === 'stateMatrix',
      revision,
    );
    await shows(
      `${base}: Show Call Graph`,
      () => command('hearback.showCallGraph'),
      (document) => document.view === 'callGraph',
      revision,
    );
    await shows(
      `${base}: Show Control Flow`,
      () => command('hearback.showControlFlow'),
      (document) => document.view === 'controlFlow',
      revision,
    );
    const folder = vscode.Uri.file(root);
    await shows(
      `${base}: Show Module Graph`,
      () => command('hearback.showModuleGraph', folder, [folder]),
      (document) => document.view === 'moduleGraph',
      revision,
    );

    // A Visualize lens, as a click runs it.
    const lenses = await command<vscode.CodeLens[] | undefined>(
      'vscode.executeCodeLensProvider',
      client,
    );
    const lens = (lenses ?? []).find(
      (candidate) => candidate.command?.command === 'hearback.visualize',
    );
    assert.ok(lens?.command, 'a Visualize lens in retrying_client.py');
    const { command: lensCommand, arguments: lensArguments = [] } = lens.command;
    await shows(
      `${base}: Visualize`,
      () => command(lensCommand, ...(lensArguments as unknown[])),
      () => true,
      revision,
    );

    // The Changes view: shown, refreshed, a file expanded and a symbol clicked.
    await settle(CHANGES_CONTAINER);
    await settle('hearback.refreshChanges');
    const expanded = await changesView(
      (state) => state.state === 'changes' && symbolItems(state, 'retrying_client.py').length > 0,
      'the symbols of retrying_client.py',
      [client.fsPath],
    );
    unchangedAfter(`${base}: Refresh Changes and an expansion`);
    const ghost = symbolItems(expanded, 'retrying_client.py').find(
      (item) => item.contextValue === 'hearback.symbol.method.deleted',
    );
    assert.ok(ghost?.command, JSON.stringify(symbolItems(expanded, 'retrying_client.py')));
    const { command: clicked, arguments: clickArguments } = ghost.command;
    await shows(
      `${base}: a click on the ghost in the Changes view`,
      () => command(clicked, ...clickArguments),
      (document) => document.view === 'classAnatomy',
      revision,
    );

    // Every export of the shown graph, to a folder outside the repository.
    for (const format of EXPORTS) {
      const file = path.join(exports, `${base}-graph.${format}`);
      const result = await command<ExportResult>('hearback._test.exportTo', format, file);
      assert.strictEqual(result.outcome, 'saved', JSON.stringify(result));
      unchangedAfter(`${base}: export as ${format}`);
    }

    // The remaining commands.
    await settle('hearback.focusGraphSearch');
    unchangedAfter(`${base}: focus the graph search`);
    await settle('hearback.showLog');
    unchangedAfter(`${base}: Show Log`);
    await settle('hearback.showEngineStatus');
    unchangedAfter(`${base}: Show Engine Status`);
    await settle('hearback.restartEngine');
    unchangedAfter(`${base}: Restart Engine`);
    await settle('hearback.selectInterpreter');
    unchangedAfter(`${base}: Select Interpreter, closed without a choice`);
    // The engine still answers after the restart.
    await shows(
      `${base}: Show Class Anatomy after the restart`,
      () => command('hearback.showClassAnatomy', client, [client]),
      (document) => document.view === 'classAnatomy' && document.focus === undefined,
      revision,
    );
  }

  suiteSetup(async () => {
    await extension().activate();
    devtools = await DevTools.connect(devtoolsPort());
    exports = mkdtempSync(path.join(os.tmpdir(), 'hearback-no-writes-'));
    assert.ok(!isInside(root, exports), 'the exports go outside the repository');
    await trackerSnapshot(
      root,
      (snapshot) =>
        snapshot.base?.base?.kind === 'HEAD' &&
        snapshot.base.base.revision === head &&
        snapshot.changes.length === 0,
      'the clean work tree against HEAD',
    );
    applied = await applyScenario(repository);
    await trackerSnapshot(
      root,
      (snapshot) =>
        snapshot.base?.base?.kind === 'HEAD' &&
        JSON.stringify(summary(snapshot)) === JSON.stringify(scenarioChanges(repository)),
      'the scenario against HEAD',
    );
    // The repository has no remote, so nothing in VS Code records a merge base.
    assert.strictEqual(
      readFileSync(path.join(root, '.git', 'config'), 'utf8').includes('[remote'),
      false,
    );
    before = hashed(root);
    for (const name of FORBIDDEN) {
      assert.strictEqual(existsSync(path.join(root, name)), false, name);
    }
    for (const part of GIT_PARTS) {
      // git init creates every one of them, and the first commit the index.
      assert.ok(
        before.has(`.git/${part}`) || before.has(`.git/${part}/`),
        `the proof covers .git/${part}`,
      );
      assert.notStrictEqual(before.get(`.git/${part}`), 'missing', part);
    }
  });

  suiteTeardown(async () => {
    devtools?.close();
    for (const document of vscode.workspace.textDocuments) {
      if (document.isDirty && document.uri.scheme === 'file') {
        await vscode.window.showTextDocument(document, { preview: false });
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      }
    }
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await backToHead(root);
    await applied?.restore();
    await trackerSnapshot(
      root,
      (snapshot) => snapshot.base?.base?.kind === 'HEAD' && snapshot.changes.length === 0,
      'the clean work tree against HEAD again',
    );
    await command('workbench.view.explorer');
    rmSync(exports, { recursive: true, force: true });
  });

  test('under HEAD', async () => {
    await everything('HEAD', head);
  });

  test('under the merge base', async () => {
    await settings().update('diff.base', 'mergeBase', vscode.ConfigurationTarget.Global);
    await trackerSnapshot(
      root,
      (snapshot) =>
        snapshot.base?.base?.kind === 'mergeBase' && snapshot.base.base.revision === mergeBase,
      'the snapshot against the merge base',
    );
    unchangedAfter('the switch to the merge base');
    try {
      await everything('mergeBase', mergeBase);
    } finally {
      await backToHead(root);
    }
    unchangedAfter('the switch back to HEAD');
  });

  test('covered every step', () => {
    // Two bases, each with every command, view, refresh and export (a guard against a loop that
    // stops early without an assertion failing).
    for (const base of ['HEAD', 'mergeBase']) {
      const count = steps.filter((step) => step.startsWith(`${base}: `)).length;
      assert.strictEqual(count, 19, steps.join('\n'));
    }
  });
});
