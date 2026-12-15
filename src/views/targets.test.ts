import { describe, expect, it } from 'vitest';
import type { GraphDocument, Node } from '../shared/generated/graph';
import { scanPythonDefinitions } from './pythonDefinitions';
import {
  DEFINITION_KINDS,
  MAX_PICK_LABEL,
  definitionChoices,
  functionAt,
  isInside,
  isStubFile,
  isSymbolReference,
  retarget,
  rootOf,
  sameTarget,
  scopesIn,
  type GraphTarget,
} from './targets';

const SOURCE = [
  'class Client:',
  '    @property',
  '    def timeout(self):',
  '        return 1',
  '',
  '    @timeout.setter',
  '    def timeout(self, value):',
  '        pass',
  '',
  '    def get(self, url):',
  '        def inner():',
  '            return url',
  '        return inner()',
  '',
  '',
  'def helper():',
  '    return Client()',
  '',
].join('\n');

const FILE = '/work/pkg/client.py';

function range(line: number, character = 0, file = FILE, revision?: string) {
  return {
    file,
    start: { line, character },
    end: { line, character: character + 3 },
    ...(revision === undefined ? {} : { revision }),
  };
}

function documentOf(nodes: Node[], view: GraphDocument['view'] = 'classAnatomy'): GraphDocument {
  return {
    schemaVersion: 2,
    view,
    nodes,
    edges: [],
    diagnostics: [],
    meta: { engineVersion: '0.0.1', durationMs: 0 },
  };
}

const CURRENT: GraphTarget = {
  view: 'classAnatomy',
  root: '/work',
  file: FILE,
  symbol: 'py:pkg.client.Client',
  position: { line: 0, character: 6 },
};

describe('folders', () => {
  it('finds the innermost workspace folder of a file, or none', () => {
    const folders = ['/work', '/work/nested', '/other'];
    expect(rootOf('/work/nested/a.py', folders, 'linux')).toBe('/work/nested');
    expect(rootOf('/work/a.py', folders, 'linux')).toBe('/work');
    expect(rootOf('/workbench/a.py', folders, 'linux')).toBe('');
    expect(rootOf('/elsewhere/a.py', folders, 'linux')).toBe('');
    expect(rootOf('/work', folders, 'linux')).toBe('/work');
  });

  it('compares paths as the platform does', () => {
    expect(isInside('C:\\Work', 'c:\\work\\pkg\\a.py', 'win32')).toBe(true);
    expect(isInside('C:\\Work', 'C:/Work/pkg/a.py', 'win32')).toBe(true);
    expect(isInside('/Work', '/work/a.py', 'linux')).toBe(false);
    expect(isInside('/Work', '/work/a.py', 'darwin')).toBe(true);
    // macOS ignores the Unicode normalization: a decomposed ü matches a precomposed one.
    expect(isInside('/W\u00fcrk', '/Wu\u0308rk/a.py', 'darwin')).toBe(true);
    expect(isInside('', '/a.py', 'linux')).toBe(false);
    expect(isInside('/', '/a.py', 'linux')).toBe(true);
  });

  it('turns an Explorer selection into the scopes inside the folder', () => {
    expect(
      scopesIn('/work', ['/work/pkg', '/work/app.py', '/other/x.py', '/work/pkg'], 'linux'),
    ).toEqual(['/work/pkg', '/work/app.py']);
    // The folder itself means the whole folder.
    expect(scopesIn('/work', ['/work/pkg', '/work'], 'linux')).toEqual([]);
    expect(scopesIn('/work', [], 'linux')).toEqual([]);
  });

  it('tells the same history entry by view, folder, file, symbol, hops and scopes', () => {
    expect(sameTarget(CURRENT, { ...CURRENT, position: { line: 9, character: 0 } }, 'linux')).toBe(
      true,
    );
    expect(sameTarget(CURRENT, { ...CURRENT, symbol: 'py:pkg.client.helper' }, 'linux')).toBe(
      false,
    );
    const { symbol: _symbol, ...atCursor } = CURRENT;
    expect(
      sameTarget(atCursor, { ...atCursor, position: { line: 1, character: 0 } }, 'linux'),
    ).toBe(false);
    expect(sameTarget(CURRENT, { ...CURRENT, view: 'stateMatrix' }, 'linux')).toBe(false);
    const module = { view: 'moduleGraph', root: '/work' } as const;
    expect(sameTarget(module, { ...module, scopes: ['/work/pkg'] }, 'linux')).toBe(false);
    // Multi-root: two folders with the same symbol are different entries; the folders and files
    // compare as the file system does, and the focus the engine reported is no part of the key.
    expect(sameTarget(CURRENT, { ...CURRENT, root: '/other' }, 'linux')).toBe(false);
    const windows: GraphTarget = { view: 'classAnatomy', root: 'C:\\Work', file: 'C:\\Work\\a.py' };
    expect(
      sameTarget(windows, { ...windows, root: 'c:\\work', file: 'c:/work/A.py' }, 'win32'),
    ).toBe(true);
    expect(
      sameTarget(
        CURRENT,
        { ...CURRENT, focus: 'py:x', focusAt: { line: 1, character: 1 } },
        'linux',
      ),
    ).toBe(true);
  });
});

describe('symbol references', () => {
  it('accepts an object with a file and a node id, like a Changes tree item', () => {
    expect(isSymbolReference({ file: FILE, nodeId: 'py:pkg.client.Client', extra: 1 })).toBe(true);
    for (const value of [
      undefined,
      null,
      'py:m.f',
      { file: FILE },
      { nodeId: 'py:m.f' },
      { file: '', nodeId: 'py:m.f' },
      { file: FILE, nodeId: '' },
      { file: 1, nodeId: 'py:m.f' },
    ]) {
      expect(isSymbolReference(value), JSON.stringify(value)).toBe(false);
    }
  });
});

describe('stub files', () => {
  it('tells stub files (.pyi) from the Python files that Hearback shows (D20)', () => {
    for (const file of ['/work/pkg/client.pyi', 'C:\\work\\client.PYI', '/work/Client.Pyi']) {
      expect(isStubFile(file), file).toBe(true);
    }
    for (const file of [
      FILE,
      '/work/pkg/client.pyw',
      '/work/pyi/client.py',
      '/work/client.pyi.py',
      '/work/client.pyix',
      '/work/client',
    ]) {
      expect(isStubFile(file), file).toBe(false);
    }
  });
});

describe('definition choices', () => {
  const definitions = scanPythonDefinitions(SOURCE);

  it('offers the functions and methods by qualified name, each once, in source order', () => {
    expect(
      definitionChoices(definitions, DEFINITION_KINDS.callGraph).map((choice) => choice.label),
    ).toEqual(['Client.get', 'Client.get.inner', 'helper']);
    // The control flow also draws a property's accessors; the getter and the setter share a name.
    expect(
      definitionChoices(definitions, DEFINITION_KINDS.controlFlow).map((choice) => choice.label),
    ).toEqual(['Client.timeout', 'Client.get', 'Client.get.inner', 'helper']);
  });

  it('targets the name of the chosen definition', () => {
    const [choice] = definitionChoices(definitions, DEFINITION_KINDS.callGraph);
    expect(choice?.definition.selectionRange.start).toEqual({ line: 9, character: 8 });
  });

  it('cuts long names and never shows a signature', () => {
    const name = 'f'.repeat(MAX_PICK_LABEL + 50);
    const [choice] = definitionChoices(
      scanPythonDefinitions(`def ${name}(a: "$(alert)") -> None:\n    pass\n`),
      DEFINITION_KINDS.callGraph,
    );
    expect(choice?.label).toHaveLength(MAX_PICK_LABEL);
    expect(choice?.label.endsWith('…')).toBe(true);
    expect(choice?.label).not.toContain('(');
  });

  it('finds the function at the cursor as the engine would', () => {
    // Inside the nested function: the innermost one.
    expect(functionAt(definitions, { line: 11, character: 12 }, 'callGraph')?.qualname).toBe(
      'Client.get.inner',
    );
    // On the decorator line of the property: the control flow draws it, the call graph does not.
    expect(functionAt(definitions, { line: 1, character: 4 }, 'controlFlow')?.qualname).toBe(
      'Client.timeout',
    );
    expect(functionAt(definitions, { line: 1, character: 4 }, 'callGraph')).toBeUndefined();
    // In the class body, outside every method.
    expect(functionAt(definitions, { line: 4, character: 0 }, 'callGraph')).toBeUndefined();
  });
});

describe('retarget', () => {
  const method: Node = {
    id: 'py:pkg.client.Client.get',
    kind: 'method',
    label: 'get',
    range: range(9, 4),
    selectionRange: range(9, 8),
  };
  const ghost: Node = {
    id: 'py:pkg.client.Client.old',
    kind: 'method',
    label: 'old',
    range: range(20, 4, FILE, 'abc123'),
    selectionRange: range(20, 8, FILE, 'abc123'),
    change: 'deleted',
  };
  const deletedFile: Node = {
    id: 'py:pkg.gone.f',
    kind: 'function',
    label: 'f',
    range: range(0, 0, '/work/pkg/gone.py', 'abc123'),
    change: 'deleted',
  };
  const module: Node = {
    id: 'py:pkg.other',
    kind: 'module',
    label: 'pkg.other',
    range: range(0, 0, '/work/pkg/other.py'),
  };
  const external: Node = { id: 'py:json', kind: 'external', label: 'json' };
  const document = documentOf([method, ghost, deletedFile, module, external]);

  it('switches the view of a symbol: its id, its name as the fallback position', () => {
    expect(retarget(CURRENT, { view: 'callGraph', nodeId: method.id }, document)).toEqual({
      view: 'callGraph',
      root: '/work',
      file: FILE,
      symbol: method.id,
      position: { line: 9, character: 8 },
    });
  });

  it('keeps the current target for an id the document does not have (P1-101)', () => {
    expect(retarget(CURRENT, { view: 'controlFlow', nodeId: 'py:nowhere' }, document)).toEqual({
      ...CURRENT,
      view: 'controlFlow',
    });
    expect(retarget(CURRENT, { view: 'controlFlow' }, undefined)).toEqual({
      ...CURRENT,
      view: 'controlFlow',
    });
  });

  it('names a ghost by its id, in the current file or in its deleted file, never at a base position', () => {
    expect(retarget(CURRENT, { view: 'controlFlow', nodeId: ghost.id }, document)).toEqual({
      view: 'controlFlow',
      root: '/work',
      file: FILE,
      symbol: ghost.id,
    });
    expect(retarget(CURRENT, { view: 'callGraph', nodeId: deletedFile.id }, document)).toEqual({
      view: 'callGraph',
      root: '/work',
      file: '/work/pkg/gone.py',
      symbol: deletedFile.id,
    });
  });

  it("takes a control flow's function from its entry and a statement's position", () => {
    const flow = documentOf(
      [
        {
          id: `${method.id}@entry`,
          kind: 'entry',
          label: 'def get(self, url)',
          range: range(9, 4),
          selectionRange: range(9, 8),
        },
        { id: `${method.id}@body/0`, kind: 'return', label: 'return', range: range(12, 8) },
      ],
      'controlFlow',
    );
    const shown: GraphTarget = {
      view: 'controlFlow',
      root: '/work',
      file: FILE,
      symbol: method.id,
    };
    expect(retarget(shown, { view: 'classAnatomy', nodeId: `${method.id}@entry` }, flow)).toEqual({
      view: 'classAnatomy',
      root: '/work',
      file: FILE,
      symbol: method.id,
      position: { line: 9, character: 8 },
    });
    expect(retarget(shown, { view: 'callGraph', nodeId: `${method.id}@body/0` }, flow)).toEqual({
      view: 'callGraph',
      root: '/work',
      file: FILE,
      position: { line: 12, character: 8 },
    });
  });

  it("opens a module's file without a symbol, at its start for the function views", () => {
    expect(retarget(CURRENT, { view: 'classAnatomy', nodeId: module.id }, document)).toEqual({
      view: 'classAnatomy',
      root: '/work',
      file: '/work/pkg/other.py',
    });
    expect(retarget(CURRENT, { view: 'controlFlow', nodeId: module.id }, document)).toEqual({
      view: 'controlFlow',
      root: '/work',
      file: '/work/pkg/other.py',
      position: { line: 0, character: 0 },
    });
  });

  it('names what the current entry focused last, before what it was opened for', () => {
    // The shown function was renamed: the entry's focus and its name follow it.
    const renamed: GraphTarget = {
      view: 'controlFlow',
      root: '/work',
      file: FILE,
      symbol: 'py:pkg.client.Client.old_name',
      position: { line: 3, character: 0 },
      focus: method.id,
      focusAt: { line: 9, character: 8 },
    };
    expect(retarget(renamed, { view: 'callGraph' }, undefined)).toEqual({
      view: 'callGraph',
      root: '/work',
      file: FILE,
      symbol: method.id,
      position: { line: 9, character: 8 },
    });
  });

  it('keeps the current file and symbol for a node without a working file', () => {
    expect(retarget(CURRENT, { view: 'classAnatomy', nodeId: external.id }, document)).toEqual(
      CURRENT,
    );
  });

  it('asks for the requested hops, keeps the call graph its hops, and drops them elsewhere', () => {
    const calls: GraphTarget = {
      view: 'callGraph',
      root: '/work',
      file: FILE,
      symbol: method.id,
      hops: 3,
    };
    expect(retarget(calls, { view: 'callGraph', nodeId: method.id, hops: 5 }, document).hops).toBe(
      5,
    );
    expect(retarget(calls, { view: 'callGraph', nodeId: method.id }, document).hops).toBe(3);
    expect(
      retarget(calls, { view: 'controlFlow', nodeId: method.id }, document).hops,
    ).toBeUndefined();
    // From another view the call graph follows hearback.graph.defaultHops.
    expect(
      retarget(CURRENT, { view: 'callGraph', nodeId: method.id }, document).hops,
    ).toBeUndefined();
  });

  it('makes the file the focus file of a module graph, and keeps its scopes', () => {
    expect(retarget(CURRENT, { view: 'moduleGraph', nodeId: method.id }, document)).toEqual({
      view: 'moduleGraph',
      root: '/work',
      file: FILE,
    });
    const scoped: GraphTarget = { view: 'moduleGraph', root: '/work', scopes: ['/work/pkg'] };
    expect(retarget(scoped, { view: 'moduleGraph' }, undefined)).toEqual(scoped);
    // A folder's module graph without a focus file stays without one.
    expect(retarget(scoped, { view: 'classAnatomy' }, undefined)).toEqual({
      view: 'classAnatomy',
      root: '/work',
    });
  });
});
