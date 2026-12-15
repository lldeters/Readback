// The 'multiroot' label (WP26, P1-048): VS Code opens a .code-workspace file with the folders
// alpha and beta, each its own repository with changes in its work tree, and plain, a folder
// without Git (scripts/git-fixture.mjs createMultiRootWorkspace(); .vscode-test.mjs passes its
// description in HEARBACK_MULTIROOT_FIXTURE). Both repositories commit a shared.py with the same
// module id, py:shared, and only alpha edits it. The Changes view gives each repository its own
// subtree, which lists only that repository's changes and computes their symbols against its own
// HEAD; the views of a file compare it with its own repository's HEAD and stay within its folder;
// in the folder without Git the views work and their banner says why no changes are shown. The
// suites only read the work trees, and nothing calls updateWorkspaceFolders.
import * as assert from 'node:assert';
import path from 'node:path';
import * as vscode from 'vscode';
import type { Diagnostic, GraphDocument } from '../../src/shared/generated/graph';
import type { ChangesTestItem, ChangesTreeTestState } from '../../src/views/changesTree';
import {
  CHANGES_CONTAINER,
  CHANGES_TREE,
  TRACKER_STATE,
  summary,
  trackerSnapshot,
  type TrackerState,
} from '../changes/fixture';
import {
  command,
  extension,
  graphPanelState,
  isInside,
  pathKeyOf,
  samePath,
  serialNow,
  shownAfter,
  waitFor,
  type Shown,
} from '../integration/helpers';

interface MultiRootRepository {
  readonly name: string;
  readonly root: string;
  readonly head: string;
  /** '<path> <kind>' lines of its work tree against HEAD, sorted. */
  readonly changes: readonly string[];
}

interface MultiRootFixture {
  readonly workspaceFile: string;
  readonly repositories: readonly MultiRootRepository[];
  readonly plain: { readonly root: string; readonly files: readonly string[] };
}

function multiRoot(): MultiRootFixture {
  const description = process.env.HEARBACK_MULTIROOT_FIXTURE;
  assert.ok(
    description,
    'HEARBACK_MULTIROOT_FIXTURE is not set; run this label through vscode-test',
  );
  return JSON.parse(description) as MultiRootFixture;
}

const fixture = multiRoot();
const [alpha, beta] = fixture.repositories;
assert.ok(alpha?.name === 'alpha' && beta?.name === 'beta', JSON.stringify(fixture));
const plain = fixture.plain.root;

/** Whether file lies below folder, compared as the file system compares paths. */
function inFolder(folder: string, file: string): boolean {
  return isInside(folder, file) && !samePath(folder, file);
}

function uriOf(folder: string, relative: string): vscode.Uri {
  return vscode.Uri.file(path.join(folder, relative));
}

/** A node's change status; a node without one is unchanged. */
function changeOf(document: GraphDocument, id: string): string | undefined {
  const node = document.nodes.find((candidate) => candidate.id === id);
  return node === undefined ? undefined : (node.change ?? 'unchanged');
}

/** The ids of the nodes of a kind, sorted. */
function idsOf(document: GraphDocument, kind: string): string[] {
  return document.nodes
    .filter((node) => node.kind === kind)
    .map((node) => node.id)
    .sort();
}

/** The files of every range of the document's nodes. */
function rangeFiles(document: GraphDocument): string[] {
  return document.nodes.flatMap((node) => (node.range === undefined ? [] : [node.range.file]));
}

function gitUnavailable(document: GraphDocument): Diagnostic | undefined {
  return document.diagnostics.find((diagnostic) => diagnostic.code === 'git-unavailable');
}

/** Closes every editor; the suites never edit, so no dialog asks about unsaved text. */
async function closeEditors(): Promise<void> {
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
}

suite('Multi-root: the Changes view (P1-048)', function () {
  this.timeout(240_000);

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

  /** The repository a subtree belongs to: its item id is ['repository', root] as JSON. */
  function rootOfItem(item: ChangesTestItem): string {
    const parsed = JSON.parse(item.id ?? '[]') as unknown;
    assert.ok(Array.isArray(parsed) && parsed[0] === 'repository', JSON.stringify(item));
    return String(parsed[1]);
  }

  function subtree(state: ChangesTreeTestState, repository: MultiRootRepository) {
    return state.items.find((item) => samePath(rootOfItem(item), repository.root));
  }

  function fileItem(
    state: ChangesTreeTestState,
    repository: MultiRootRepository,
    file: string,
  ): ChangesTestItem | undefined {
    return subtree(state, repository)?.children?.find((item) => item.label === file);
  }

  /** A file's symbols as '<label> <description>' lines. */
  function symbolsOf(
    state: ChangesTreeTestState,
    repository: MultiRootRepository,
    file: string,
  ): string[] {
    return (fileItem(state, repository, file)?.children ?? [])
      .filter((item) => (item.contextValue ?? '').startsWith('hearback.symbol.'))
      .map((item) => `${item.label} ${item.description ?? ''}`);
  }

  /** Clicks an item: runs its command with its arguments, as VS Code does. */
  async function click(item: ChangesTestItem | undefined): Promise<void> {
    assert.ok(item?.command, JSON.stringify(item));
    await command(item.command.command, ...item.command.arguments);
  }

  suiteSetup(async () => {
    await extension().activate();
  });

  suiteTeardown(async () => {
    await closeEditors();
    await command('workbench.view.explorer');
  });

  test('VS Code opens the workspace file with both repositories and the folder without Git', () => {
    const file = vscode.workspace.workspaceFile;
    assert.ok(file?.scheme === 'file' && samePath(file.fsPath, fixture.workspaceFile));
    assert.deepStrictEqual(
      (vscode.workspace.workspaceFolders ?? []).map((folder) => [
        folder.name,
        samePath(folder.uri.fsPath, path.join(path.dirname(fixture.workspaceFile), folder.name)),
      ]),
      [
        ['alpha', true],
        ['beta', true],
        ['plain', true],
      ],
    );
  });

  test("the change tracker follows each repository's work tree, and no repository holds the folder without Git", async () => {
    for (const repository of [alpha, beta]) {
      const snapshot = await trackerSnapshot(
        repository.root,
        (candidate) =>
          candidate.base?.base?.kind === 'HEAD' &&
          candidate.base.base.revision === repository.head &&
          JSON.stringify(summary(candidate)) === JSON.stringify(repository.changes),
        `the changes of ${repository.name} against its HEAD`,
      );
      assert.deepStrictEqual(summary(snapshot), repository.changes);
    }
    const state = await command<TrackerState & { base?: unknown }>(TRACKER_STATE, {
      baseOf: path.join(plain, 'plain.py'),
    });
    // VS Code spells a root as Uri.fsPath does ('c:' on Windows), the fixture as its folder was
    // created ('C:'): compared by their keys, as the product compares paths.
    assert.deepStrictEqual(
      state.repositories.map((snapshot) => pathKeyOf(snapshot.root)).sort(),
      [alpha.root, beta.root].map(pathKeyOf).sort(),
    );
    assert.deepStrictEqual(state.base, { kind: 'unavailable', reason: 'noRepository' });
  });

  test("each subtree lists only its own repository's changes", async () => {
    await command(CHANGES_CONTAINER);
    const state = await changesView(
      (candidate) =>
        candidate.visible &&
        candidate.state === 'changes' &&
        candidate.items.length === 2 &&
        candidate.items.every((item) => (item.children ?? []).length > 0),
      'a subtree for each repository',
    );
    // Sorted by root: alpha, then beta. The folder without Git has none. The roots compare by
    // their keys, as in the tracker's test above.
    assert.deepStrictEqual(
      state.items.map((item) => [item.label, pathKeyOf(rootOfItem(item))]),
      [
        ['alpha', pathKeyOf(alpha.root)],
        ['beta', pathKeyOf(beta.root)],
      ],
    );
    for (const repository of [alpha, beta]) {
      const item = subtree(state, repository);
      assert.strictEqual(item?.contextValue, 'hearback.repository');
      assert.strictEqual(item.description, `vs HEAD (${repository.head.slice(0, 7)})`);
      assert.deepStrictEqual(
        (item.children ?? []).map((file) => `${file.label} ${file.contextValue ?? ''}`),
        repository.changes.map((line) => {
          const [file = '', kind = ''] = line.split(' ');
          return `${file} hearback.file.${kind}`;
        }),
        `the subtree of ${repository.name}`,
      );
    }
    // Both repositories commit a shared.py; only alpha's changed.
    assert.ok(fileItem(state, alpha, 'shared.py'));
    assert.strictEqual(fileItem(state, beta, 'shared.py'), undefined);
    // The bases differ, so the view names none above the subtrees.
    assert.strictEqual(state.description, undefined);
    assert.strictEqual(state.message, undefined);
  });

  test("each file's symbols come from its own repository, and a click shows them in its folder", async () => {
    const alphaShared = path.join(alpha.root, 'shared.py');
    const betaOnly = path.join(beta.root, 'beta_only.py');
    const betaGone = path.join(beta.root, 'beta_gone.py');
    const expanded = await changesView(
      (candidate) =>
        symbolsOf(candidate, alpha, 'shared.py').length > 0 &&
        symbolsOf(candidate, beta, 'beta_only.py').length > 0 &&
        symbolsOf(candidate, beta, 'beta_gone.py').length > 0,
      'the symbols of the expanded files',
      [alphaShared, betaOnly, betaGone],
    );
    assert.deepStrictEqual(
      {
        'alpha shared.py': symbolsOf(expanded, alpha, 'shared.py'),
        'beta beta_only.py': symbolsOf(expanded, beta, 'beta_only.py'),
        'beta beta_gone.py': symbolsOf(expanded, beta, 'beta_gone.py'),
      },
      {
        'alpha shared.py': ['Ledger ~', 'Ledger.add ~', 'Ledger.close +'],
        'beta beta_only.py': ['beta_total ~'],
        'beta beta_gone.py': ['beta_gone −', 'gone −'],
      },
    );

    // alpha's added method: the class anatomy of alpha's shared.py, not beta's.
    const close = fileItem(expanded, alpha, 'shared.py')?.children?.find(
      (item) => item.label === 'Ledger.close',
    );
    let after = await serialNow();
    await click(close);
    let shown = await shownAfter(
      after,
      (document) =>
        document.view === 'classAnatomy' &&
        document.focus === 'py:shared.Ledger.close' &&
        document.meta.baseRevision === alpha.head,
      "the class anatomy of alpha's shared.py, focused on Ledger.close",
    );
    assert.ok(samePath(shown.state.target?.root ?? '', alpha.root), JSON.stringify(shown.state));
    assert.strictEqual(shown.state.target?.nodeId, 'py:shared.Ledger.close');
    assert.strictEqual(changeOf(shown.graph.document, 'py:shared.Ledger.close'), 'added');
    assert.ok(rangeFiles(shown.graph.document).every((file) => samePath(file, alphaShared)));

    // beta's modified function: its control flow, in beta's folder.
    const total = fileItem(expanded, beta, 'beta_only.py')?.children?.find(
      (item) => item.label === 'beta_total',
    );
    after = await serialNow();
    await click(total);
    shown = await shownAfter(
      after,
      (document) =>
        document.view === 'controlFlow' &&
        (document.focus ?? '').startsWith('py:beta_only.beta_total') &&
        document.meta.baseRevision === beta.head,
      'the control flow of beta_total',
    );
    assert.ok(samePath(shown.state.target?.root ?? '', beta.root), JSON.stringify(shown.state));
    assert.ok(
      rangeFiles(shown.graph.document).every((file) => samePath(file, betaOnly)),
      JSON.stringify(rangeFiles(shown.graph.document)),
    );
  });
});

suite('Multi-root: the views of each folder (P1-048)', function () {
  this.timeout(240_000);

  /** Runs a Show command as the Explorer's context menu does, and waits for its document. */
  async function show(
    commandId: string,
    uri: vscode.Uri,
    check: (document: GraphDocument) => boolean,
    description: string,
  ): Promise<Shown> {
    const after = await serialNow();
    await command(commandId, uri, [uri]);
    return shownAfter(after, check, description);
  }

  suiteSetup(async () => {
    await extension().activate();
  });

  suiteTeardown(async () => {
    await closeEditors();
  });

  test("the class anatomy of each shared.py compares it with its own repository's HEAD", async () => {
    const betaShared = uriOf(beta.root, 'shared.py');
    let shown = await show(
      'hearback.showClassAnatomy',
      betaShared,
      (document) =>
        document.view === 'classAnatomy' &&
        document.meta.baseRevision === beta.head &&
        changeOf(document, 'py:shared.Ledger') !== undefined,
      "the class anatomy of beta's shared.py",
    );
    let document = shown.graph.document;
    assert.ok(samePath(shown.state.target?.root ?? '', beta.root), JSON.stringify(shown.state));
    // beta's shared.py is unchanged, and has no close: alpha's edit is not in it.
    assert.deepStrictEqual(
      ['py:shared.Ledger', 'py:shared.Ledger.add', 'py:shared.Ledger.total'].map((id) =>
        changeOf(document, id),
      ),
      ['unchanged', 'unchanged', 'unchanged'],
    );
    assert.strictEqual(changeOf(document, 'py:shared.Ledger.close'), undefined);
    assert.ok(rangeFiles(document).every((file) => samePath(file, betaShared.fsPath)));

    const alphaShared = uriOf(alpha.root, 'shared.py');
    shown = await show(
      'hearback.showClassAnatomy',
      alphaShared,
      (candidate) =>
        candidate.view === 'classAnatomy' && candidate.meta.baseRevision === alpha.head,
      "the class anatomy of alpha's shared.py",
    );
    document = shown.graph.document;
    assert.ok(samePath(shown.state.target?.root ?? '', alpha.root), JSON.stringify(shown.state));
    assert.deepStrictEqual(
      [
        'py:shared.Ledger',
        'py:shared.Ledger.add',
        'py:shared.Ledger.total',
        'py:shared.Ledger.close',
      ].map((id) => changeOf(document, id)),
      ['modified', 'modified', 'unchanged', 'added'],
    );
    assert.ok(rangeFiles(document).every((file) => samePath(file, alphaShared.fsPath)));
    assert.strictEqual(gitUnavailable(document), undefined);
  });

  test('the module graph of each repository holds its own modules and changes', async () => {
    const expected = new Map<MultiRootRepository, Record<string, string>>([
      [
        alpha,
        {
          'py:alpha_new': 'added',
          'py:alpha_only': 'unchanged',
          'py:shared': 'modified',
        },
      ],
      [
        beta,
        {
          'py:beta_gone': 'deleted',
          'py:beta_only': 'modified',
          'py:shared': 'unchanged',
        },
      ],
    ]);
    for (const [repository, modules] of expected) {
      const focus = uriOf(repository.root, 'shared.py');
      const shown = await show(
        'hearback.showModuleGraph',
        focus,
        (document) =>
          document.view === 'moduleGraph' &&
          document.meta.baseRevision === repository.head &&
          rangeFiles(document).some((file) => inFolder(repository.root, file)),
        `the module graph of ${repository.name}`,
      );
      const { document } = shown.graph;
      assert.ok(
        samePath(shown.state.target?.root ?? '', repository.root),
        JSON.stringify(shown.state),
      );
      assert.deepStrictEqual(idsOf(document, 'module'), Object.keys(modules).sort());
      assert.deepStrictEqual(
        Object.fromEntries(Object.keys(modules).map((id) => [id, changeOf(document, id)])),
        modules,
        `the changes in ${repository.name}'s module graph`,
      );
      assert.ok(
        rangeFiles(document).every((file) => inFolder(repository.root, file)),
        JSON.stringify(rangeFiles(document)),
      );
      assert.strictEqual(gitUnavailable(document), undefined);
    }
  });

  test("a call graph resolves the calls within its folder: alpha's Ledger.add, not beta's", async () => {
    const book = uriOf(alpha.root, 'alpha_new.py');
    const editor = await vscode.window.showTextDocument(book, { preview: false });
    const line = editor.document
      .getText()
      .split('\n')
      .findIndex((text) => text.startsWith('def book('));
    assert.ok(line >= 0);
    editor.selection = new vscode.Selection(line, 4, line, 4);
    const after = await serialNow();
    // The editor's context menu passes the document's Uri, and its cursor counts.
    await command('hearback.showCallGraph', book);
    const shown = await shownAfter(
      after,
      (document) =>
        document.view === 'callGraph' &&
        document.focus === 'py:alpha_new.book' &&
        document.nodes.some((node) => node.id === 'py:shared.Ledger.add'),
      'the call graph of alpha_new.book',
    );
    const add = shown.graph.document.nodes.find((node) => node.id === 'py:shared.Ledger.add');
    assert.ok(add?.range && samePath(add.range.file, path.join(alpha.root, 'shared.py')));
    assert.strictEqual(add.change, 'modified');
    assert.ok(samePath(shown.state.target?.root ?? '', alpha.root), JSON.stringify(shown.state));
    assert.ok(
      rangeFiles(shown.graph.document).every((file) => inFolder(alpha.root, file)),
      JSON.stringify(rangeFiles(shown.graph.document)),
    );
  });

  test('in the folder without Git the views work, and their banner says why no changes show', async () => {
    const note = uriOf(plain, 'plain.py');
    for (const [commandId, view] of [
      ['hearback.showClassAnatomy', 'classAnatomy'],
      ['hearback.showModuleGraph', 'moduleGraph'],
    ] as const) {
      const shown = await show(
        commandId,
        note,
        (document) =>
          document.view === view && rangeFiles(document).some((file) => inFolder(plain, file)),
        `the ${view} of plain.py`,
      );
      const { document } = shown.graph;
      assert.ok(samePath(shown.state.target?.root ?? '', plain), JSON.stringify(shown.state));
      assert.deepStrictEqual(gitUnavailable(document)?.args, { reason: 'noRepository' });
      assert.strictEqual(document.meta.baseRevision, undefined);
      assert.ok(
        document.nodes.every((node) => node.change === undefined),
        JSON.stringify(document.nodes.map((node) => [node.id, node.change])),
      );
      // The page shows the explanation as a banner.
      const banners = await waitFor(
        async () => {
          const reported = (await graphPanelState()).banners;
          return reported?.includes('diagnostic:git-unavailable') === true ? reported : undefined;
        },
        30_000,
        `the git-unavailable banner of the ${view}`,
      );
      assert.ok(banners.includes('diagnostic:git-unavailable'));
      if (view === 'classAnatomy') {
        assert.deepStrictEqual(idsOf(document, 'method'), ['py:plain.Note.text']);
      } else {
        assert.deepStrictEqual(idsOf(document, 'module'), ['py:plain']);
      }
    }
  });
});
