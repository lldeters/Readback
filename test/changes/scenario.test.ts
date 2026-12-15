// The 'changes' label: WP26's scenario end to end (P1-157, P1-043, P1-046, P1-050, P1-039, P1-095).
// The fixture repository (scripts/git-fixture.mjs) has a baseline commit on main and a feature
// commit; this suite copies the scenario's working-tree edits in: retrying_client.py with _send
// changed, _log_retry deleted, get reformatted and refund added, crlf_only.py with nothing but
// CRLF line endings, and the untracked untracked_scratch.py. Against HEAD, the Show commands run
// the engine on them and every view the commands open shows its change markers, as does the state
// matrix, which the page's view switcher opens (chosen through the window's DevTools endpoint,
// test/integration/devtools.ts); an exported SVG, which the page paints from its own elements and
// their change--added, change--modified and change--deleted classes, carries the marks in three
// colours. The Changes view lists the edits
// and opens them, ghosts included. An unsaved edit marks a node modified, and committing it makes
// it unchanged (the fixture's git commits, then resets). Against the merge base the feature
// commit's branch_only.py is modified too. A shown function renamed in the editor is followed
// silently once the engine pairs it with the base, and one deleted shows the function now at its
// place with a notice (owner decision D-M5-1), with a base in both VS Code versions here, unlike
// the 'integration' label's workspace. suiteTeardown restores the clean work tree and HEAD,
// which the label's other suites expect, whatever order Mocha runs them in.
import * as assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as vscode from 'vscode';
import type { GraphDocument, Node } from '../../src/shared/generated/graph';
import type { ExportFormat } from '../../src/shared/webviewProtocol';
import type { ChangesTestItem, ChangesTreeTestState } from '../../src/views/changesTree';
import type { ExportResult } from '../../src/views/exportFile';
import { DevTools, devtoolsPort } from '../integration/devtools';
import {
  command,
  cursorAt,
  extension,
  graphPanelState,
  samePath,
  serialNow,
  shownAfter,
  waitFor,
  type Shown,
} from '../integration/helpers';
import {
  CHANGES_CONTAINER,
  CHANGES_TREE,
  CHANGE_SYMBOLS,
  applyScenario,
  backToHead,
  fixture,
  fixtureGit,
  refreshGit,
  scenarioChanges,
  scenarioText,
  settings,
  summary,
  svgChangeMarks,
  trackerSnapshot,
  type AppliedScenario,
} from './fixture';

const CLIENT = 'py:retrying_client.RetryingClient';
const GET = `${CLIENT}.get`;
const SEND = `${CLIENT}._send`;
const LOG_RETRY = `${CLIENT}._log_retry`;
const REFUND = `${CLIENT}.refund`;
const REQUEST_WITH_RETRY = `${CLIENT}._request_with_retry`;
const TIMEOUT = `${CLIENT}.timeout`;

/** A node's change status; a node without one is unchanged. */
function changeOf(document: GraphDocument, id: string): string | undefined {
  const node = document.nodes.find((candidate) => candidate.id === id);
  return node === undefined ? undefined : (node.change ?? 'unchanged');
}

/** The args of the host's symbol-replaced notices in a document (owner decision D-M5-1). */
function notices(document: GraphDocument): unknown[] {
  return document.diagnostics
    .filter((diagnostic) => diagnostic.code === 'symbol-replaced')
    .map((diagnostic) => diagnostic.args);
}

/** The change status of every node that has one other than unchanged, by id. */
function changedNodes(document: GraphDocument): Record<string, string> {
  return Object.fromEntries(
    document.nodes
      .filter((node: Node) => node.change !== undefined && node.change !== 'unchanged')
      .map((node) => [node.id, node.change ?? '']),
  );
}

suite('Changes: the scenario (P1-157)', function () {
  this.timeout(300_000);
  const repository = fixture();
  const { root, head, mergeBase } = repository;
  const client = vscode.Uri.file(path.join(root, 'retrying_client.py'));
  const edited = scenarioText(repository, 'retrying_client.py');
  let applied: AppliedScenario | undefined;
  let exports = '';
  let devtools: DevTools | undefined;

  /** The 0-based line of a line of the edited retrying_client.py. */
  function lineOf(text: string): number {
    const line = edited.split('\n').findIndex((candidate) => candidate === text);
    assert.ok(line >= 0, `the scenario has no line ${JSON.stringify(text)}`);
    return line;
  }

  const againstHead = (snapshot: { base?: { base?: { kind?: string; revision?: string } } }) =>
    snapshot.base?.base?.kind === 'HEAD' && snapshot.base.base.revision === head;

  /** Exports the shown graph as SVG and returns its change marks (svgChangeMarks()). */
  async function exportedMarks(name: string): Promise<Map<string, Set<string>>> {
    const file = path.join(exports, `${name}.svg`);
    const format: ExportFormat = 'svg';
    const result = await command<ExportResult>('hearback._test.exportTo', format, file);
    assert.deepStrictEqual(result, { outcome: 'saved', bytes: statSync(file).size });
    return svgChangeMarks(readFileSync(file, 'utf8'));
  }

  /**
   * Asserts that the exported SVG draws exactly these change symbols, in colours that no other
   * status shares, which only the page's change--* classes give them.
   */
  function assertMarks(
    marks: Map<string, Set<string>>,
    expected: readonly (keyof typeof CHANGE_SYMBOLS)[],
  ): void {
    const detail = JSON.stringify([...marks].map(([symbol, fills]) => [symbol, [...fills]]));
    assert.deepStrictEqual(
      [...marks.keys()].sort(),
      expected.map((status) => CHANGE_SYMBOLS[status]).sort(),
      detail,
    );
    const owners = new Map<string, string>();
    for (const [symbol, fills] of marks) {
      for (const fill of fills) {
        assert.notStrictEqual(fill, 'none', detail);
        assert.strictEqual(owners.get(fill) ?? symbol, symbol, detail);
        owners.set(fill, symbol);
      }
    }
  }

  /** The Changes view once accept() holds for it; expand names files to expand first. */
  async function changesView(
    accept: (state: ChangesTreeTestState) => boolean,
    description: string,
    expand?: readonly string[],
  ): Promise<ChangesTreeTestState> {
    let last: ChangesTreeTestState | undefined;
    try {
      return await waitFor(
        async () => {
          last = await command<ChangesTreeTestState>(
            CHANGES_TREE,
            expand === undefined ? {} : { expand },
          );
          return accept(last) ? last : undefined;
        },
        90_000,
        description,
      );
    } catch (error) {
      throw new Error(`${String(error)}; last: ${JSON.stringify(last)}`, { cause: error });
    }
  }

  function fileItem(state: ChangesTreeTestState, file: string): ChangesTestItem | undefined {
    return state.items[0]?.children?.find((item) => item.label === file);
  }

  function children(state: ChangesTreeTestState, file: string): readonly ChangesTestItem[] {
    return fileItem(state, file)?.children ?? [];
  }

  function symbolItems(state: ChangesTreeTestState, file: string): readonly ChangesTestItem[] {
    return children(state, file).filter((item) =>
      (item.contextValue ?? '').startsWith('hearback.symbol.'),
    );
  }

  /** Clicks an item: runs its command with its arguments, as VS Code does. */
  async function click(item: ChangesTestItem | undefined): Promise<void> {
    assert.ok(item?.command, JSON.stringify(item));
    await command(item.command.command, ...item.command.arguments);
  }

  /** Closes every editor without saving, so that no dialog asks about unsaved text. */
  async function closeEditors(): Promise<void> {
    for (const document of vscode.workspace.textDocuments) {
      if (document.isDirty && document.uri.scheme === 'file') {
        await vscode.window.showTextDocument(document, { preview: false });
        await vscode.commands.executeCommand('workbench.action.revertAndCloseActiveEditor');
      }
    }
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  }

  suiteSetup(async () => {
    await extension().activate();
    devtools = await DevTools.connect(devtoolsPort());
    exports = mkdtempSync(path.join(os.tmpdir(), 'hearback-scenario-'));
    // The other suites leave the work tree clean against HEAD.
    await trackerSnapshot(
      root,
      (snapshot) => againstHead(snapshot) && snapshot.changes.length === 0,
      'the clean work tree against HEAD',
    );
    applied = await applyScenario(repository);
    await trackerSnapshot(
      root,
      (snapshot) =>
        againstHead(snapshot) &&
        JSON.stringify(summary(snapshot)) === JSON.stringify(scenarioChanges(repository)),
      'the scenario against HEAD',
    );
  });

  suiteTeardown(async () => {
    devtools?.close();
    await closeEditors();
    // A failed commit test may have left HEAD elsewhere.
    if (fixtureGit(repository, 'rev-parse', 'HEAD') !== head) {
      fixtureGit(repository, 'reset', '--quiet', head);
    }
    await applied?.restore();
    await backToHead(root);
    await trackerSnapshot(
      root,
      (snapshot) => againstHead(snapshot) && snapshot.changes.length === 0,
      'the clean work tree against HEAD again',
    );
    await command('workbench.view.explorer');
    rmSync(exports, { recursive: true, force: true });
  });

  test('Git sees the edits: two modified files, the CRLF-only one included, and an untracked one', async () => {
    const snapshot = await trackerSnapshot(root, againstHead, 'the scenario against HEAD');
    assert.deepStrictEqual(summary(snapshot), [
      'crlf_only.py modified',
      'retrying_client.py modified',
      'untracked_scratch.py added',
    ]);
  });

  test('the class anatomy: _send modified, _log_retry a ghost, get unchanged, refund added (P1-157, P1-043)', async () => {
    const after = await serialNow();
    await command('hearback.showClassAnatomy', client, [client]);
    const { graph } = await shownAfter(
      after,
      (document) =>
        document.view === 'classAnatomy' &&
        document.meta.baseRevision === head &&
        changeOf(document, LOG_RETRY) === 'deleted',
      'the class anatomy of the edited retrying_client.py',
    );
    const { document } = graph;
    assert.deepStrictEqual(
      {
        [CLIENT]: changeOf(document, CLIENT),
        [GET]: changeOf(document, GET),
        [SEND]: changeOf(document, SEND),
        [REFUND]: changeOf(document, REFUND),
        [LOG_RETRY]: changeOf(document, LOG_RETRY),
        [REQUEST_WITH_RETRY]: changeOf(document, REQUEST_WITH_RETRY),
      },
      {
        [CLIENT]: 'modified',
        [GET]: 'unchanged',
        [SEND]: 'modified',
        [REFUND]: 'added',
        [LOG_RETRY]: 'deleted',
        [REQUEST_WITH_RETRY]: 'unchanged',
      },
    );
    // get was only reformatted.
    const get = document.nodes.find((node) => node.id === GET);
    assert.deepStrictEqual(get?.changeDetail, { formattingOnly: true });
    // The ghost's range refers to the base's text, and its call stays a deleted edge.
    const ghost = document.nodes.find((node) => node.id === LOG_RETRY);
    assert.strictEqual(ghost?.range?.revision, head);
    assert.ok(
      document.edges.some(
        (edge) =>
          edge.source === REQUEST_WITH_RETRY &&
          edge.target === LOG_RETRY &&
          edge.change === 'deleted',
      ),
      JSON.stringify(document.edges.map((edge) => [edge.id, edge.change])),
    );
    assertMarks(await exportedMarks('class-anatomy'), ['added', 'modified', 'deleted']);
  });

  test('every view the Show commands open shows the changes with their markers (P1-046)', async () => {
    // The call graph of _request_with_retry: get calls it unchanged, refund newly, and its
    // callees are the edited _send and the deleted _log_retry.
    await cursorAt(lineOf('    def _request_with_retry(self, method: str, url: str) -> bytes:'), 8);
    let after = await serialNow();
    await command('hearback.showCallGraph');
    const calls = await shownAfter(
      after,
      (document) =>
        document.view === 'callGraph' &&
        document.focus === REQUEST_WITH_RETRY &&
        document.meta.baseRevision === head,
      'the call graph of _request_with_retry',
    );
    assert.deepStrictEqual(
      {
        [GET]: changeOf(calls.graph.document, GET),
        [SEND]: changeOf(calls.graph.document, SEND),
        [REFUND]: changeOf(calls.graph.document, REFUND),
        [LOG_RETRY]: changeOf(calls.graph.document, LOG_RETRY),
      },
      { [GET]: 'unchanged', [SEND]: 'modified', [REFUND]: 'added', [LOG_RETRY]: 'deleted' },
    );
    assertMarks(await exportedMarks('call-graph'), ['added', 'modified', 'deleted']);

    // The control flow of _send: its two statements are modified, its entry and exit are not.
    await cursorAt(lineOf('    def _send(self, method: str, url: str) -> bytes:'), 8);
    after = await serialNow();
    await command('hearback.showControlFlow');
    const flow = await shownAfter(
      after,
      (document) =>
        document.view === 'controlFlow' &&
        document.focus === `${SEND}@entry` &&
        document.meta.baseRevision === head,
      'the control flow of _send',
    );
    assert.deepStrictEqual(changedNodes(flow.graph.document), {
      [`${SEND}@body/0`]: 'modified',
      [`${SEND}@body/1`]: 'modified',
    });
    assert.ok(
      flow.graph.document.edges.some((edge) => edge.change === 'deleted') &&
        flow.graph.document.edges.some((edge) => edge.change === 'added'),
      JSON.stringify(flow.graph.document.edges.map((edge) => [edge.id, edge.change])),
    );
    assertMarks(await exportedMarks('control-flow'), ['modified']);

    // The module graph of the folder: the edited module and the untracked one; the CRLF-only
    // module is unchanged, as are the modules the work tree did not touch.
    const folder = vscode.Uri.file(root);
    after = await serialNow();
    await command('hearback.showModuleGraph', folder, [folder]);
    const modules: Shown = await shownAfter(
      after,
      (document) =>
        document.view === 'moduleGraph' &&
        document.meta.baseRevision === head &&
        changeOf(document, 'py:untracked_scratch') === 'added',
      'the module graph of the repository',
    );
    const changed = changedNodes(modules.graph.document);
    assert.strictEqual(changed['py:retrying_client'], 'modified', JSON.stringify(changed));
    assert.strictEqual(changed['py:untracked_scratch'], 'added', JSON.stringify(changed));
    for (const unchanged of ['py:crlf_only', 'py:sample', 'py:branch_only']) {
      assert.strictEqual(changeOf(modules.graph.document, unchanged), 'unchanged', unchanged);
    }
    assertMarks(await exportedMarks('module-graph'), ['added', 'modified']);
    const state = await graphPanelState();
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
  });

  test("the state matrix, chosen in the page's view switcher, marks the changed methods (P1-046)", async () => {
    // The class anatomy of _send, then its state matrix as the user chooses it in the page.
    await cursorAt(lineOf('    def _send(self, method: str, url: str) -> bytes:'), 8);
    let after = await serialNow();
    await command('hearback.showClassAnatomy');
    const anatomy = await shownAfter(
      after,
      (document) =>
        document.view === 'classAnatomy' &&
        document.focus === SEND &&
        document.meta.baseRevision === head,
      'the class anatomy of _send',
    );
    after = anatomy.graph.serial ?? 0;
    assert.ok(devtools, 'connected in suiteSetup');
    await devtools.chooseView('stateMatrix');
    const matrix = await shownAfter(
      after,
      (document) => document.view === 'stateMatrix' && document.meta.baseRevision === head,
      "the state matrix of _send's class",
    );
    assert.strictEqual(matrix.state.target?.nodeId, SEND);
    // The class's matrix has the edited _send and the added refund among its rows; the deleted
    // _log_retry used no attribute, so it has no row.
    const { document } = matrix.graph;
    const props = document.nodes.find((node) => node.id === CLIENT)?.props as
      { matrix?: { rows?: readonly string[] } } | undefined;
    const rows = props?.matrix?.rows ?? [];
    assert.ok(rows.includes(SEND) && rows.includes(REFUND), JSON.stringify(rows));
    assert.ok(!rows.includes(LOG_RETRY), JSON.stringify(rows));
    assert.deepStrictEqual(
      [changeOf(document, SEND), changeOf(document, REFUND), changeOf(document, LOG_RETRY)],
      ['modified', 'added', 'deleted'],
    );
    // The exported table marks the rows of _send and refund.
    assertMarks(await exportedMarks('state-matrix'), ['added', 'modified']);
    const state = await graphPanelState();
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
  });

  test('the Changes view lists the edits and opens them, the ghost included (P1-095)', async () => {
    await command(CHANGES_CONTAINER);
    const listed = await changesView(
      (state) =>
        state.state === 'changes' &&
        state.visible &&
        fileItem(state, 'untracked_scratch.py') !== undefined,
      'the scenario in the Changes view',
    );
    assert.deepStrictEqual(
      listed.items[0]?.children?.map((item) => [item.label, item.description, item.contextValue]),
      [
        ['crlf_only.py', '~', 'hearback.file.modified'],
        ['retrying_client.py', '~', 'hearback.file.modified'],
        ['untracked_scratch.py', '+', 'hearback.file.added'],
      ],
    );
    const files = ['crlf_only.py', 'retrying_client.py', 'untracked_scratch.py'].map((name) =>
      path.join(root, name),
    );
    const expanded = await changesView(
      (state) =>
        children(state, 'crlf_only.py').length > 0 &&
        symbolItems(state, 'retrying_client.py').length > 0 &&
        symbolItems(state, 'untracked_scratch.py').length > 0,
      'the symbols of the three files',
      files,
    );
    // Line endings alone change no symbol: the file says so instead of listing any.
    assert.deepStrictEqual(
      children(expanded, 'crlf_only.py').map((item) => [item.label, item.contextValue]),
      [['No class, function, method or property changed.', 'hearback.note']],
    );
    const clientItems = symbolItems(expanded, 'retrying_client.py');
    assert.deepStrictEqual(
      clientItems.map((item) => [item.label, item.description, item.contextValue]),
      [
        ['RetryingClient', '~', 'hearback.symbol.class.modified'],
        ['RetryingClient._send', '~', 'hearback.symbol.method.modified'],
        ['RetryingClient.refund', '+', 'hearback.symbol.method.added'],
        ['RetryingClient._log_retry', '−', 'hearback.symbol.method.deleted'],
      ],
    );
    assert.deepStrictEqual(
      symbolItems(expanded, 'untracked_scratch.py').map((item) => [
        item.label,
        item.description,
        item.contextValue,
      ]),
      [
        ['untracked_scratch', '+', 'hearback.symbol.module.added'],
        ['fetch', '+', 'hearback.symbol.function.added'],
      ],
    );

    // The ghost: its class anatomy, focused on the deleted method (P1-043).
    let after = await serialNow();
    await click(clientItems.find((item) => item.label === 'RetryingClient._log_retry'));
    let shown = await shownAfter(
      after,
      (document) => document.view === 'classAnatomy' && document.focus === LOG_RETRY,
      'the class anatomy focused on the ghost of _log_retry',
    );
    assert.strictEqual(changeOf(shown.graph.document, LOG_RETRY), 'deleted');
    assert.strictEqual(shown.state.target?.nodeId, LOG_RETRY);
    // From there, a click on the ghost opens HEAD's text read-only at the deleted method's name
    // (WP17), as for the ghost module of test/changes/navigation.test.ts.
    const ghost = shown.graph.document.nodes.find((node) => node.id === LOG_RETRY);
    const target = ghost?.selectionRange ?? ghost?.range;
    assert.ok(target !== undefined && ghost?.range?.revision === head, JSON.stringify(ghost));
    assert.ok(
      await command<boolean>('hearback._test.webviewAction', {
        kind: 'clickNode',
        nodeId: LOG_RETRY,
        focusEditor: false,
      }),
    );
    const base = await waitFor(
      () =>
        Promise.resolve(
          vscode.window.visibleTextEditors.find(
            (candidate) =>
              candidate.document.uri.scheme === 'git' &&
              samePath(candidate.document.uri.fsPath, client.fsPath),
          ),
        ),
      60_000,
      "HEAD's version of retrying_client.py in an editor",
    );
    assert.strictEqual(
      base.document.getText(),
      applied?.originals.get('retrying_client.py')?.toString('utf8'),
    );
    assert.strictEqual(
      base.document.lineAt(target.start.line).text.trim().startsWith('def _log_retry'),
      true,
    );
    assert.deepStrictEqual(
      [base.selection.start.line, base.selection.start.character],
      [target.start.line, target.start.character],
    );

    // The added method: its class anatomy.
    after = await serialNow();
    await click(clientItems.find((item) => item.label === 'RetryingClient.refund'));
    shown = await shownAfter(
      after,
      (document) => document.view === 'classAnatomy' && document.focus === REFUND,
      'the class anatomy focused on refund',
    );
    assert.strictEqual(changeOf(shown.graph.document, REFUND), 'added');

    // The function of the untracked file: its control flow, all of it added.
    after = await serialNow();
    await click(symbolItems(expanded, 'untracked_scratch.py')[1]);
    shown = await shownAfter(
      after,
      (document) =>
        document.view === 'controlFlow' && document.focus === 'py:untracked_scratch.fetch@entry',
      'the control flow of fetch',
    );
    const statuses = new Set(shown.graph.document.nodes.map((node) => node.change));
    assert.deepStrictEqual(
      [...statuses],
      ['added'],
      JSON.stringify(changedNodes(shown.graph.document)),
    );
    await command('workbench.view.explorer');
  });

  test('the mergeBase setting adds the branch: branch_only.py unchanged with HEAD, modified with mergeBase (P1-039)', async () => {
    try {
      await cursorAt(0, 6, 'branch_only.py');
      let after = await serialNow();
      await command('hearback.showControlFlow');
      const atHead = await shownAfter(
        after,
        (document) =>
          document.view === 'controlFlow' &&
          document.focus === 'py:branch_only.greet@entry' &&
          document.meta.baseRevision === head,
        'the control flow of greet against HEAD',
      );
      assert.deepStrictEqual(changedNodes(atHead.graph.document), {});

      after = atHead.graph.serial ?? 0;
      await settings().update('diff.base', 'mergeBase', vscode.ConfigurationTarget.Global);
      const branch = await trackerSnapshot(
        root,
        (snapshot) =>
          snapshot.base?.base?.kind === 'mergeBase' &&
          snapshot.base.base.revision === mergeBase &&
          snapshot.changes.some((change) => change.path === 'untracked_scratch.py'),
        'the scenario on top of the branch, against the merge base',
      );
      assert.deepStrictEqual(summary(branch), [
        'branch_only.py modified',
        'crlf_only.py modified',
        'deleted_on_branch.py deleted',
        'feature_added.py added',
        'renamed_new.py renamed from renamed_old.py',
        'retrying_client.py modified',
        'untracked_scratch.py added',
      ]);
      // The shown view follows the setting: the branch's edit of greet's return.
      const atMergeBase = await shownAfter(
        after,
        (document) =>
          document.view === 'controlFlow' &&
          document.focus === 'py:branch_only.greet@entry' &&
          document.meta.baseRevision === mergeBase,
        'the control flow of greet against the merge base',
      );
      assert.deepStrictEqual(Object.values(changedNodes(atMergeBase.graph.document)), ['modified']);
    } finally {
      await backToHead(root);
    }
  });

  test('an unsaved edit marks a node modified; committing it makes it unchanged (P1-050)', async () => {
    const editor = await vscode.window.showTextDocument(client, {
      viewColumn: vscode.ViewColumn.One,
      preview: false,
    });
    const line = lineOf('        return self._timeout');
    assert.strictEqual(editor.document.lineAt(line).text, '        return self._timeout');
    let after = await serialNow();
    await command('hearback.showClassAnatomy', client, [client]);
    const before = await shownAfter(
      after,
      (document) =>
        document.view === 'classAnatomy' &&
        document.meta.baseRevision === head &&
        changeOf(document, TIMEOUT) === 'unchanged' &&
        changeOf(document, SEND) === 'modified',
      'the class anatomy with timeout unchanged',
    );
    // An unsaved edit of the property's body.
    after = before.graph.serial ?? 0;
    const edit = new vscode.WorkspaceEdit();
    edit.replace(client, new vscode.Range(line, 15, line, 28), 'float(self._timeout)');
    assert.ok(await vscode.workspace.applyEdit(edit));
    assert.ok(editor.document.isDirty);
    const dirty = await shownAfter(
      after,
      (document) => document.view === 'classAnatomy' && changeOf(document, TIMEOUT) === 'modified',
      'the class anatomy with the unsaved edit of timeout',
    );
    assert.strictEqual(dirty.graph.document.meta.baseRevision, head);

    // Saved and committed: HEAD has the edit, so nothing in the file differs from the base.
    assert.ok(await editor.document.save());
    after = await serialNow();
    fixtureGit(
      repository,
      'commit',
      '--quiet',
      '--no-verify',
      '-m',
      'Take the scenario',
      '--',
      'retrying_client.py',
    );
    const committed = fixtureGit(repository, 'rev-parse', 'HEAD');
    assert.notStrictEqual(committed, head);
    try {
      await refreshGit(root);
      await trackerSnapshot(
        root,
        (snapshot) =>
          snapshot.base?.base?.kind === 'HEAD' &&
          snapshot.base.base.revision === committed &&
          !snapshot.changes.some((change) => change.path === 'retrying_client.py'),
        'the snapshot against the new commit',
      );
      const clean = await shownAfter(
        after,
        (document) =>
          document.view === 'classAnatomy' &&
          document.meta.baseRevision === committed &&
          changeOf(document, TIMEOUT) === 'unchanged',
        'the class anatomy against the new commit',
      );
      assert.deepStrictEqual(changedNodes(clean.graph.document), {});
      assert.strictEqual(changeOf(clean.graph.document, LOG_RETRY), undefined, 'no ghost is left');
    } finally {
      // Back to the fixture's HEAD, with the scenario's text in the work tree again.
      fixtureGit(repository, 'reset', '--quiet', head);
      const restored = new vscode.WorkspaceEdit();
      restored.replace(client, new vscode.Range(0, 0, editor.document.lineCount, 0), edited);
      assert.ok(await vscode.workspace.applyEdit(restored));
      assert.ok(await editor.document.save());
      await refreshGit(root);
      await trackerSnapshot(
        root,
        (snapshot) =>
          againstHead(snapshot) &&
          JSON.stringify(summary(snapshot)) === JSON.stringify(scenarioChanges(repository)),
        'the scenario against the fixture HEAD again',
      );
    }
  });

  test('a confirmed rename is followed silently; a deleted function shows its successor with a notice (D-M5-1)', async () => {
    const editor = await vscode.window.showTextDocument(client, {
      viewColumn: vscode.ViewColumn.One,
      preview: false,
    });
    const definition = '    def _request_with_retry(self, method: str, url: str) -> bytes:';
    const line = lineOf(definition);
    assert.strictEqual(editor.document.lineAt(line).text, definition);
    const revert = async (description: string, after: number): Promise<Shown> => {
      await vscode.window.showTextDocument(client, { preview: false });
      await vscode.commands.executeCommand('workbench.action.files.revert');
      // The entry kept asking for its function, which the revert brings back.
      const reverted = await shownAfter(
        after,
        (document) =>
          document.view === 'controlFlow' &&
          document.focus === `${REQUEST_WITH_RETRY}@entry` &&
          document.nodes.every((node) => node.change !== 'deleted'),
        description,
      );
      assert.deepStrictEqual(notices(reverted.graph.document), []);
      return reverted;
    };
    try {
      await cursorAt(line, 8);
      let after = await serialNow();
      await command('hearback.showControlFlow');
      const shown = await shownAfter(
        after,
        (document) =>
          document.view === 'controlFlow' &&
          document.focus === `${REQUEST_WITH_RETRY}@entry` &&
          document.meta.baseRevision === head,
        'the control flow of _request_with_retry',
      );

      // An unsaved rename: the engine pairs it with HEAD's function, the entry names the old id,
      // and the view follows without a notice.
      after = shown.graph.serial ?? 0;
      const renamed = `${REQUEST_WITH_RETRY}_once`;
      const rename = new vscode.WorkspaceEdit();
      rename.insert(client, new vscode.Position(line, definition.indexOf('(')), '_once');
      assert.ok(await vscode.workspace.applyEdit(rename));
      const followed = await shownAfter(
        after,
        (document) =>
          document.view === 'controlFlow' &&
          document.focus === `${renamed}@entry` &&
          document.meta.baseRevision === head,
        'the control flow of the renamed function',
      );
      const entry = followed.graph.document.nodes.find((node) => node.id === `${renamed}@entry`);
      assert.strictEqual(
        entry?.changeDetail?.renamedFrom,
        REQUEST_WITH_RETRY,
        JSON.stringify(entry),
      );
      assert.deepStrictEqual(notices(followed.graph.document), []);
      assert.ok(followed.graph.document.nodes.every((node) => node.change !== 'deleted'));
      await revert('the control flow after the rename is reverted', followed.graph.serial ?? 0);

      // Deleted with its blank line: _send moves up to its position. The engine answers with the
      // ghost of the deleted function, and the panel shows _send there, with the notice.
      after = await serialNow();
      const deletion = new vscode.WorkspaceEdit();
      deletion.delete(
        client,
        new vscode.Range(
          line,
          0,
          lineOf('    def _send(self, method: str, url: str) -> bytes:'),
          0,
        ),
      );
      assert.ok(await vscode.workspace.applyEdit(deletion));
      const replaced = await shownAfter(
        after,
        (document) =>
          document.view === 'controlFlow' &&
          document.focus === `${SEND}@entry` &&
          document.meta.baseRevision === head,
        "the control flow at the deleted function's place",
      );
      assert.deepStrictEqual(notices(replaced.graph.document), [
        { symbol: REQUEST_WITH_RETRY, shown: SEND },
      ]);
      // The page shows the notice: it reports the banners it shows, not the folded ones.
      await waitFor(
        async () =>
          (await graphPanelState()).banners?.includes('diagnostic:symbol-replaced') === true
            ? true
            : undefined,
        30_000,
        'the notice on the page',
      );
      await revert('the control flow after the deletion is reverted', replaced.graph.serial ?? 0);
    } finally {
      if (editor.document.isDirty) {
        await vscode.window.showTextDocument(client, { preview: false });
        await vscode.commands.executeCommand('workbench.action.files.revert');
      }
    }
  });
});
