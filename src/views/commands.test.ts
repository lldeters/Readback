// The Show commands' targets from their arguments: the Command Palette (the active editor and its
// cursor, or the panel's target), the editor's and the Explorer's submenu (a Uri and the
// selection) and the Changes tree (a symbol). The controller is a fake; graphController.test.ts
// covers what it does with a target.
import type * as vscode from 'vscode';
import { Uri } from 'vscode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REFRESH_CHANGES_COMMAND, SHOW_COMMANDS, registerViewCommands } from './commands';
import type { GraphController } from './graphController';
import type { GraphTarget } from './targets';

const SOURCE = [
  'class Client:',
  '    def get(self, url):',
  '        return url',
  '',
  '',
  'def helper():',
  '    return 1',
  '',
].join('\n');

const fake = vi.hoisted(() => ({
  commands: new Map<string, (...args: unknown[]) => unknown>(),
  activeTextEditor: undefined as object | undefined,
  textDocuments: [] as object[],
  folders: [] as { uri: { scheme: string; fsPath: string } }[],
  directories: new Set<string>(),
  stat: undefined as (() => Promise<{ type: number }>) | undefined,
  quickPick: vi.fn(),
  folderPick: vi.fn(),
  information: vi.fn(),
}));

vi.mock('vscode', async (importOriginal) => {
  const stub = await importOriginal<typeof import('../../test/stubs/vscode')>();
  return {
    ...stub,
    FileType: { File: 1, Directory: 2 },
    window: {
      ...stub.window,
      get activeTextEditor() {
        return fake.activeTextEditor;
      },
      showQuickPick: fake.quickPick,
      showWorkspaceFolderPick: fake.folderPick,
      showInformationMessage: fake.information,
    },
    workspace: {
      ...stub.workspace,
      get workspaceFolders() {
        return fake.folders;
      },
      get textDocuments() {
        return fake.textDocuments;
      },
      fs: {
        stat: (uri: { fsPath: string }) =>
          fake.stat?.() ?? Promise.resolve({ type: fake.directories.has(uri.fsPath) ? 2 : 1 }),
      },
    },
    commands: {
      ...stub.commands,
      registerCommand: (id: string, handler: (...args: unknown[]) => unknown) => {
        fake.commands.set(id, handler);
        return new stub.Disposable(() => {
          fake.commands.delete(id);
        });
      },
    },
  };
});

function documentOf(file: string, text = SOURCE, scheme = 'file') {
  const uri = scheme === 'file' ? Uri.file(file) : { scheme, fsPath: file, toString: () => file };
  return { uri, getText: () => text };
}

function editorAt(file: string, line: number, character: number, scheme = 'file') {
  const document = documentOf(file, SOURCE, scheme);
  fake.textDocuments = [document];
  fake.activeTextEditor = { document, selection: { active: { line, character } } };
}

let controller: {
  show: ReturnType<typeof vi.fn>;
  switchView: ReturnType<typeof vi.fn>;
  target: GraphTarget | undefined;
};
let changes: { refresh: ReturnType<typeof vi.fn<() => void>> };
let registration: vscode.Disposable;

async function run(command: string, ...args: unknown[]): Promise<void> {
  const handler = fake.commands.get(command);
  if (!handler) {
    throw new Error(`${command} is not registered`);
  }
  await handler(...args);
}

function shown(): GraphTarget[] {
  return controller.show.mock.calls.map(([target]) => target as GraphTarget);
}

beforeEach(() => {
  fake.commands.clear();
  fake.activeTextEditor = undefined;
  fake.textDocuments = [];
  fake.folders = [{ uri: Uri.file('/work') }];
  fake.directories = new Set(['/work', '/work/pkg']);
  fake.stat = undefined;
  fake.quickPick.mockReset();
  fake.folderPick.mockReset();
  fake.information.mockReset();
  controller = { show: vi.fn(), switchView: vi.fn(), target: undefined };
  changes = { refresh: vi.fn<() => void>() };
  const log = { error: vi.fn() } as unknown as vscode.LogOutputChannel;
  registration = registerViewCommands(controller as unknown as GraphController, changes, log);
});

afterEach(() => {
  registration.dispose();
});

describe('the Show commands', () => {
  it('registers one command per view and Refresh Changes', () => {
    expect([...fake.commands.keys()].sort()).toEqual(
      [...Object.values(SHOW_COMMANDS), REFRESH_CHANGES_COMMAND].sort(),
    );
  });

  it('shows the class anatomy at the cursor of the active editor', async () => {
    editorAt('/work/client.py', 2, 8);
    await run(SHOW_COMMANDS.classAnatomy);
    expect(shown()).toEqual([
      {
        view: 'classAnatomy',
        root: '/work',
        file: '/work/client.py',
        position: { line: 2, character: 8 },
      },
    ]);
  });

  it('shows the call graph of the function at the cursor, else of the one the user picks', async () => {
    editorAt('/work/client.py', 2, 8);
    await run(SHOW_COMMANDS.callGraph);
    expect(shown()[0]).toEqual({
      view: 'callGraph',
      root: '/work',
      file: '/work/client.py',
      position: { line: 2, character: 8 },
    });
    expect(fake.quickPick).not.toHaveBeenCalled();
    // In the class body, outside every method: a Quick Pick of qualified names.
    editorAt('/work/client.py', 0, 2);
    fake.quickPick.mockImplementation((items: { label: string }[]) =>
      Promise.resolve(items.find((item) => item.label === 'helper')),
    );
    await run(SHOW_COMMANDS.controlFlow);
    const [items, options] = fake.quickPick.mock.calls[0] as [{ label: string }[], object];
    expect(items.map((item) => item.label)).toEqual(['Client.get', 'helper']);
    expect(options).toEqual({
      placeHolder: 'Select the function or method whose control flow to show',
    });
    expect(shown()[1]).toEqual({
      view: 'controlFlow',
      root: '/work',
      file: '/work/client.py',
      position: { line: 5, character: 4 },
    });
    // Escape shows nothing.
    fake.quickPick.mockResolvedValue(undefined);
    await run(SHOW_COMMANDS.callGraph);
    expect(shown()).toHaveLength(2);
  });

  it('says so when a file has no function to show', async () => {
    const document = documentOf('/work/data.py', 'X = 1\n');
    fake.textDocuments = [document];
    fake.activeTextEditor = { document, selection: { active: { line: 0, character: 0 } } };
    await run(SHOW_COMMANDS.callGraph);
    expect(fake.information).toHaveBeenCalledWith('data.py has no function or method to show.');
    expect(shown()).toEqual([]);
  });

  it('never puts a file name into a notification as a link', async () => {
    const file = '/work/[Fix it](command:hearback.openGraphView).py';
    const document = documentOf(file, 'X = 1\n');
    fake.textDocuments = [document];
    fake.activeTextEditor = { document, selection: { active: { line: 0, character: 0 } } };
    await run(SHOW_COMMANDS.controlFlow);
    const [message] = fake.information.mock.calls[0] as [string];
    expect(message).not.toMatch(/\]\((?:https?:\/\/|command:|file:)/);
    expect(message.replaceAll('\u200B', '')).toBe(
      '[Fix it](command:hearback.openGraphView).py has no function or method to show.',
    );
  });

  it('shows only files on disk (D20)', async () => {
    editorAt('Untitled-1', 0, 0, 'untitled');
    await run(SHOW_COMMANDS.classAnatomy);
    expect(fake.information).toHaveBeenCalledWith(
      'Hearback shows only Python files that are saved on disk.',
    );
    expect(shown()).toEqual([]);
  });

  it('shows no stub file (.pyi) from any entry point, and says so (D20)', async () => {
    const message = 'Hearback does not support stub files (.pyi) in this version.';
    // The Command Palette with a stub file in the editor, the module graph included.
    editorAt('/work/client.pyi', 2, 8);
    for (const command of Object.values(SHOW_COMMANDS)) {
      await run(command);
    }
    // The editor's and the Explorer's submenu, whatever the case of the extension.
    const stub = Uri.file('/work/client.pyi');
    await run(SHOW_COMMANDS.classAnatomy, stub);
    await run(SHOW_COMMANDS.callGraph, Uri.file('/work/CLIENT.PYI'), [
      Uri.file('/work/CLIENT.PYI'),
    ]);
    await run(SHOW_COMMANDS.moduleGraph, stub, [stub, Uri.file('/work/app.py')]);
    // A symbol reference, as the Changes tree passes it (which lists no stub file).
    await run(SHOW_COMMANDS.controlFlow, { file: '/work/client.pyi', nodeId: 'py:client.get' });
    expect(fake.information.mock.calls).toEqual(Array.from({ length: 8 }, () => [message]));
    expect(fake.quickPick).not.toHaveBeenCalled();
    expect(fake.folderPick).not.toHaveBeenCalled();
    expect(shown()).toEqual([]);
  });

  it('leaves the stub files out of an Explorer selection for the module graph', async () => {
    const pkg = Uri.file('/work/pkg');
    const app = Uri.file('/work/app.py');
    await run(SHOW_COMMANDS.moduleGraph, pkg, [pkg, Uri.file('/work/client.pyi'), app]);
    await run(SHOW_COMMANDS.moduleGraph, app, [app, Uri.file('/work/client.pyi')]);
    expect(shown()).toEqual([
      { view: 'moduleGraph', root: '/work', scopes: ['/work/pkg', '/work/app.py'] },
      { view: 'moduleGraph', root: '/work', file: '/work/app.py' },
    ]);
    expect(fake.information).not.toHaveBeenCalled();
  });

  it('shows a symbol of the Changes tree, ghosts included', async () => {
    const item = { file: '/work/client.py', nodeId: 'py:client.Client.old', kind: 'method' };
    await run(SHOW_COMMANDS.controlFlow, item);
    await run(SHOW_COMMANDS.moduleGraph, item);
    expect(shown()).toEqual([
      { view: 'controlFlow', root: '/work', file: '/work/client.py', symbol: item.nodeId },
      { view: 'moduleGraph', root: '/work', file: '/work/client.py' },
    ]);
  });

  it('takes the Explorer selection: folders as the module graph scopes, a file as its focus', async () => {
    const pkg = Uri.file('/work/pkg');
    const app = Uri.file('/work/app.py');
    await run(SHOW_COMMANDS.moduleGraph, pkg, [pkg, app]);
    await run(SHOW_COMMANDS.moduleGraph, app, [app]);
    await run(SHOW_COMMANDS.moduleGraph, Uri.file('/work'), [Uri.file('/work')]);
    expect(shown()).toEqual([
      { view: 'moduleGraph', root: '/work', scopes: ['/work/pkg', '/work/app.py'] },
      { view: 'moduleGraph', root: '/work', file: '/work/app.py' },
      { view: 'moduleGraph', root: '/work' },
    ]);
    // A folder has no class anatomy (the submenu offers only the module graph for it).
    await run(SHOW_COMMANDS.classAnatomy, pkg, [pkg]);
    expect(shown()).toHaveLength(3);
  });

  it("takes the editor's cursor for its own document, and none for an Explorer file", async () => {
    editorAt('/work/client.py', 2, 8);
    await run(SHOW_COMMANDS.classAnatomy, Uri.file('/work/client.py'));
    await run(SHOW_COMMANDS.classAnatomy, Uri.file('/work/other.py'), [Uri.file('/work/other.py')]);
    // The Explorer's file is the active editor's document: still no cursor.
    await run(SHOW_COMMANDS.classAnatomy, Uri.file('/work/client.py'), [
      Uri.file('/work/client.py'),
    ]);
    expect(shown()).toEqual([
      {
        view: 'classAnatomy',
        root: '/work',
        file: '/work/client.py',
        position: { line: 2, character: 8 },
      },
      { view: 'classAnatomy', root: '/work', file: '/work/other.py' },
      { view: 'classAnatomy', root: '/work', file: '/work/client.py' },
    ]);
  });

  it('shows what the command the user ran last asks for, even when an earlier one resolves later', async () => {
    editorAt('/work/client.py', 2, 8);
    let statted: () => void = () => undefined;
    fake.stat = () =>
      new Promise((resolve) => {
        statted = () => {
          resolve({ type: 1 });
        };
      });
    const first = run(SHOW_COMMANDS.classAnatomy, Uri.file('/work/client.py'));
    await run(SHOW_COMMANDS.controlFlow);
    statted();
    await first;
    expect(shown().map((target) => target.view)).toEqual(['controlFlow']);
  });

  it('asks for the folder of a module graph when the active editor shows no file', async () => {
    editorAt('Untitled-1', 0, 0, 'untitled');
    fake.folders = [{ uri: Uri.file('/a') }, { uri: Uri.file('/b') }];
    fake.folderPick.mockResolvedValue({ uri: Uri.file('/a') });
    await run(SHOW_COMMANDS.moduleGraph);
    expect(fake.folderPick).toHaveBeenCalledOnce();
    expect(fake.information).not.toHaveBeenCalled();
    expect(shown()).toEqual([{ view: 'moduleGraph', root: '/a' }]);
  });

  it('gives a file outside every folder the root of its own', async () => {
    editorAt('/tmp/loose.py', 2, 8);
    await run(SHOW_COMMANDS.classAnatomy);
    expect(shown()[0]?.root).toBe('');
  });

  it('switches the view of the panel when it has the focus instead of an editor', async () => {
    const target: GraphTarget = { view: 'callGraph', root: '/work', file: '/work/client.py' };
    controller.target = target;
    controller.switchView.mockReturnValue({ ...target, view: 'controlFlow' });
    await run(SHOW_COMMANDS.controlFlow);
    expect(controller.switchView).toHaveBeenCalledWith('controlFlow');
    expect(shown()).toEqual([{ ...target, view: 'controlFlow' }]);
  });

  it('asks which folder for a module graph in a multi-root workspace, without an editor', async () => {
    await run(SHOW_COMMANDS.moduleGraph);
    expect(shown()).toEqual([{ view: 'moduleGraph', root: '/work' }]);
    fake.folders = [{ uri: Uri.file('/a') }, { uri: Uri.file('/b') }];
    fake.folderPick.mockResolvedValue({ uri: Uri.file('/b') });
    await run(SHOW_COMMANDS.moduleGraph);
    expect(fake.folderPick).toHaveBeenCalledWith({
      placeHolder: 'Select the workspace folder whose module graph to show',
    });
    expect(shown()[1]).toEqual({ view: 'moduleGraph', root: '/b' });
    fake.folders = [];
    await run(SHOW_COMMANDS.moduleGraph);
    expect(fake.information).toHaveBeenCalledWith(
      'The module graph needs a workspace folder. Open a folder first.',
    );
    // The other views need a file.
    await run(SHOW_COMMANDS.classAnatomy);
    expect(fake.information).toHaveBeenLastCalledWith(
      'Open a Python file to show its class anatomy, call graph or control flow.',
    );
    expect(shown()).toHaveLength(2);
  });

  it('refreshes the changes', async () => {
    await run(REFRESH_CHANGES_COMMAND);
    expect(changes.refresh).toHaveBeenCalledOnce();
  });
});
