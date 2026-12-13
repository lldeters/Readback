// The adapter of VS Code's call hierarchy commands (WP24): what it asks, and what it reads from
// the items and calls they return.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  executed: vi.fn((..._args: unknown[]): Promise<unknown> => Promise.resolve(undefined)),
}));

vi.mock('vscode', async (importOriginal) => {
  const stub = await importOriginal<typeof import('../../test/stubs/vscode')>();
  return {
    ...stub,
    // The values of vscode.SymbolKind (dts: enum SymbolKind).
    SymbolKind: {
      File: 0,
      Module: 1,
      Namespace: 2,
      Package: 3,
      Class: 4,
      Method: 5,
      Property: 6,
      Field: 7,
      Constructor: 8,
      Enum: 9,
      Interface: 10,
      Function: 11,
      Variable: 12,
      Struct: 22,
    },
    Position: class {
      constructor(
        readonly line: number,
        readonly character: number,
      ) {}
    },
    commands: { ...stub.commands, executeCommand: fake.executed },
  };
});

const {
  hierarchyKind,
  vscodeCallHierarchy,
  PREPARE_CALL_HIERARCHY,
  PROVIDE_INCOMING_CALLS,
  PROVIDE_OUTGOING_CALLS,
} = await import('./callHierarchyCommands');

function range(line: number, start: number, endLine: number, end: number) {
  return { start: { line, character: start }, end: { line: endLine, character: end } };
}

function vscodeItem(name: string, kind: number, line: number, scheme = 'file') {
  return {
    name,
    kind,
    detail: '',
    uri: { scheme, fsPath: `/work/${name}.py` },
    range: range(line, 0, line + 2, 10),
    selectionRange: range(line, 4, line, 4 + name.length),
  };
}

beforeEach(() => {
  fake.executed.mockReset();
  fake.executed.mockResolvedValue(undefined);
});

describe('vscodeCallHierarchy', () => {
  it('prepares at the file and position and keeps the item for the later commands', async () => {
    const root = vscodeItem('place_order', 11, 9);
    fake.executed.mockResolvedValueOnce([root, vscodeItem('remote', 11, 1, 'vscode-remote')]);
    const items = await vscodeCallHierarchy().prepare('/work/place_order.py', {
      line: 9,
      character: 4,
    });
    const [command, uri, position] = fake.executed.mock.calls[0] ?? [];
    expect(command).toBe(PREPARE_CALL_HIERARCHY);
    expect(uri).toMatchObject({ scheme: 'file', fsPath: '/work/place_order.py' });
    expect(position).toMatchObject({ line: 9, character: 4 });
    // Only items of files take part.
    expect(items).toEqual([
      {
        item: {
          file: '/work/place_order.py',
          name: 'place_order',
          kind: 'function',
          range: range(9, 0, 11, 10),
          selectionRange: range(9, 4, 9, 15),
        },
        handle: root,
      },
    ]);
  });

  it('reads the callee of outgoing calls and the caller of incoming calls, with the sites', async () => {
    const port = vscodeCallHierarchy();
    const root = vscodeItem('place_order', 11, 9);
    const asked = {
      item: {
        file: '/work/place_order.py',
        name: 'place_order',
        kind: 'function' as const,
        range: range(9, 0, 11, 10),
        selectionRange: range(9, 4, 9, 15),
      },
      handle: root,
    };
    const callee = vscodeItem('Client', 4, 5);
    fake.executed.mockResolvedValueOnce([{ to: callee, fromRanges: [range(12, 13, 12, 19)] }]);
    const outgoing = await port.outgoing(asked);
    // VS Code's own item goes back, which it needs to find its session.
    expect(fake.executed).toHaveBeenLastCalledWith(PROVIDE_OUTGOING_CALLS, root);
    expect(outgoing).toHaveLength(1);
    expect(outgoing[0]?.other.handle).toBe(callee);
    expect(outgoing[0]?.other.item.kind).toBe('class');
    expect(outgoing[0]?.sites).toEqual([range(12, 13, 12, 19)]);
    const caller = vscodeItem('main', 11, 5);
    fake.executed.mockResolvedValueOnce([{ from: caller, fromRanges: [] }]);
    const incoming = await port.incoming(asked);
    expect(fake.executed).toHaveBeenLastCalledWith(PROVIDE_INCOMING_CALLS, root);
    expect(incoming.map((call) => call.other.item.name)).toEqual(['main']);
    // No answer is no call.
    expect(await port.outgoing(asked)).toEqual([]);
  });
});

describe('hierarchyKind', () => {
  it('maps symbol kinds to the kinds of the graph', async () => {
    const { SymbolKind } = await import('vscode');
    const kinds = (list: readonly (typeof SymbolKind)[keyof typeof SymbolKind][]) =>
      list.map((kind) => hierarchyKind(kind));
    expect(
      kinds([SymbolKind.File, SymbolKind.Module, SymbolKind.Namespace, SymbolKind.Package]),
    ).toEqual(['module', 'module', 'module', 'module']);
    expect(
      kinds([SymbolKind.Class, SymbolKind.Enum, SymbolKind.Interface, SymbolKind.Struct]),
    ).toEqual(['class', 'class', 'class', 'class']);
    expect(kinds([SymbolKind.Method, SymbolKind.Property, SymbolKind.Constructor])).toEqual([
      'method',
      'method',
      'method',
    ]);
    expect(kinds([SymbolKind.Function, SymbolKind.Variable, SymbolKind.Field])).toEqual([
      'function',
      'function',
      'function',
    ]);
  });
});
