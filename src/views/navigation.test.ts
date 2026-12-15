import { describe, expect, it } from 'vitest';
import type { Diagnostic, Edge, GraphDocument, Node, Range } from '../shared/generated/graph';
import { diagnosticLocation, displayName, ghostDiff, nodeNavigation } from './navigation';

const FILE = '/ws/retrying_client.py';
const OLD = '/ws/old_client.py';
const REVISION = '0123456789abcdef0123456789abcdef01234567';

function range(
  start: [number, number],
  end: [number, number],
  file = FILE,
  revision?: string,
): Range {
  return {
    file,
    start: { line: start[0], character: start[1] },
    end: { line: end[0], character: end[1] },
    ...(revision === undefined ? {} : { revision }),
  };
}

function documentOf(nodes: Node[], edges: Edge[] = [], diagnostics: Diagnostic[] = []) {
  const document: GraphDocument = {
    schemaVersion: 2,
    view: 'callGraph',
    nodes,
    edges,
    diagnostics,
    meta: { engineVersion: '0.0.1', durationMs: 1 },
  };
  return document;
}

const CLASS: Node = {
  id: 'py:retrying_client.RetryingClient',
  kind: 'class',
  label: 'RetryingClient',
  range: range([5, 0], [39, 37]),
  selectionRange: range([5, 6], [5, 20]),
};

const GET: Node = {
  id: 'py:retrying_client.RetryingClient.get',
  kind: 'method',
  label: 'get',
  parent: CLASS.id,
  // Decorated: the range starts at the decorator, the name lies below it (D22).
  range: range([16, 4], [22, 19]),
  selectionRange: range([17, 8], [17, 11]),
};

const GHOST: Node = {
  id: 'py:retrying_client.RetryingClient.fetch',
  kind: 'method',
  label: 'fetch',
  parent: CLASS.id,
  change: 'deleted',
  range: range([40, 4], [44, 20], FILE, REVISION),
  selectionRange: range([40, 8], [40, 13], FILE, REVISION),
};

const UNRESOLVED: Node = {
  id: 'unresolved:py:retrying_client.RetryingClient.call_by_name/getattr(self, name)',
  kind: 'unresolved',
  label: 'getattr(self, name)()',
  reason: 'dynamic call',
  props: { expression: 'getattr(self, name)()', reasonCode: 'dynamic-call' },
};

const EXTERNAL: Node = {
  id: 'py:json',
  kind: 'external',
  label: 'json',
  props: { group: 'stdlib', package: 'json' },
};

function call(target: string, evidence: Range[]): Edge {
  return {
    id: `calls:${GET.id}->${target}`,
    kind: 'calls',
    source: GET.id,
    target,
    confidence: 'unresolved',
    evidence,
  };
}

describe('nodeNavigation', () => {
  it("selects a node's name, which may lie below its decorators (D22)", () => {
    expect(nodeNavigation(documentOf([CLASS, GET]), GET.id)).toEqual({
      kind: 'location',
      location: {
        file: FILE,
        range: { start: { line: 17, character: 8 }, end: { line: 17, character: 11 } },
      },
    });
  });

  it('falls back to the start of the range without a name', () => {
    const flow: Node = {
      id: 'flow:1',
      kind: 'block',
      label: 'x = 1',
      range: range([3, 4], [3, 9]),
    };
    expect(nodeNavigation(documentOf([flow]), flow.id)).toEqual({
      kind: 'location',
      location: {
        file: FILE,
        range: { start: { line: 3, character: 4 }, end: { line: 3, character: 4 } },
      },
    });
    // A name in another text than the range does not count.
    const odd: Node = { ...GET, selectionRange: range([17, 8], [17, 11], FILE, REVISION) };
    expect(nodeNavigation(documentOf([odd]), odd.id)).toMatchObject({
      location: { range: { start: { line: 16, character: 4 }, end: { line: 16, character: 4 } } },
    });
  });

  it("opens a ghost in its base revision at the base range's name", () => {
    expect(nodeNavigation(documentOf([CLASS, GHOST]), GHOST.id)).toEqual({
      kind: 'location',
      location: {
        file: FILE,
        range: { start: { line: 40, character: 8 }, end: { line: 40, character: 13 } },
        revision: REVISION,
      },
    });
  });

  it('goes to the evidence of an unresolved node, the working tree first', () => {
    const base = range([30, 15], [30, 36], FILE, REVISION);
    const working = range([39, 15], [39, 36]);
    const document = documentOf([GET, UNRESOLVED], [call(UNRESOLVED.id, [base, working])]);
    expect(nodeNavigation(document, UNRESOLVED.id)).toEqual({
      kind: 'location',
      location: {
        file: FILE,
        range: { start: { line: 39, character: 15 }, end: { line: 39, character: 36 } },
      },
    });
    // Only base evidence: the base version.
    expect(
      nodeNavigation(documentOf([GET, UNRESOLVED], [call(UNRESOLVED.id, [base])]), UNRESOLVED.id),
    ).toMatchObject({ location: { revision: REVISION } });
    // Without evidence there is nowhere to go.
    expect(
      nodeNavigation(documentOf([GET, UNRESOLVED], [call(UNRESOLVED.id, [])]), UNRESOLVED.id),
    ).toEqual({ kind: 'none', reason: 'noLocation' });
  });

  it('keeps the UTF-16 columns of evidence after non-ASCII text as the engine sends them', () => {
    const line = '    label = "Größe 😀"; return handlers[label](label)';
    const start = line.indexOf('handlers');
    const evidence = range([4, start], [4, line.length]);
    const document = documentOf([GET, UNRESOLVED], [call(UNRESOLVED.id, [evidence])]);
    // 'ö', 'ß' and the emoji are 4 UTF-16 units but 8 UTF-8 bytes and 3 code points.
    expect(start).toBe(31);
    expect(nodeNavigation(document, UNRESOLVED.id)).toMatchObject({
      location: {
        range: { start: { line: 4, character: 31 }, end: { line: 4, character: line.length } },
      },
    });
  });

  it('explains an external node instead of opening it', () => {
    expect(nodeNavigation(documentOf([EXTERNAL]), EXTERNAL.id)).toEqual({
      kind: 'external',
      name: 'json',
    });
    // Even when calls into it have evidence: the package itself has no file in the workspace.
    const document = documentOf([GET, EXTERNAL], [call(EXTERNAL.id, [range([20, 8], [20, 20])])]);
    expect(nodeNavigation(document, EXTERNAL.id).kind).toBe('external');
  });

  it('does nothing for an unknown id (P1-101) or a node without a location', () => {
    expect(nodeNavigation(documentOf([GET]), 'py:nowhere')).toEqual({
      kind: 'none',
      reason: 'unknown',
    });
    expect(nodeNavigation(null, GET.id)).toEqual({ kind: 'none', reason: 'unknown' });
    const exit: Node = { id: `${GET.id}@exit`, kind: 'exit', label: 'end' };
    const pkg: Node = { id: 'py:shop', kind: 'package', label: 'shop' };
    for (const node of [exit, pkg]) {
      expect(nodeNavigation(documentOf([node]), node.id)).toEqual({
        kind: 'none',
        reason: 'noLocation',
      });
    }
  });
});

describe('displayName', () => {
  it('escapes icon syntax and bidirectional controls and cuts long names', () => {
    expect(displayName('json')).toBe('json');
    expect(displayName('a$(zap)b')).toBe('a\\$(zap)b');
    expect(displayName('a\u202Eb')).not.toContain('\u202E');
    const long = displayName('x'.repeat(500));
    expect(long).toHaveLength(200);
    expect(long.endsWith('…')).toBe(true);
  });
});

describe('diagnosticLocation', () => {
  const syntax: Diagnostic = {
    severity: 'error',
    code: 'syntax-error',
    message: 'invalid syntax',
    range: range([40, 4], [40, 5]),
  };
  const base: Diagnostic = {
    severity: 'warning',
    code: 'base-syntax-error',
    message: 'base',
    range: range([2, 0], [2, 3], OLD, REVISION),
  };
  const whole: Diagnostic = {
    severity: 'error',
    code: 'file-too-large',
    message: 'too large',
    file: OLD,
  };
  const none: Diagnostic = { severity: 'information', code: 'jedi-unavailable', message: 'off' };

  it('points at the range, the base version, the file or nowhere', () => {
    const document = documentOf([], [], [syntax, base, whole, none]);
    expect(diagnosticLocation(document, 0)).toEqual({
      file: FILE,
      range: { start: { line: 40, character: 4 }, end: { line: 40, character: 5 } },
    });
    expect(diagnosticLocation(document, 1)).toMatchObject({ file: OLD, revision: REVISION });
    expect(diagnosticLocation(document, 2)).toEqual({
      file: OLD,
      range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
    });
    expect(diagnosticLocation(document, 3)).toBeUndefined();
    expect(diagnosticLocation(document, 9)).toBeUndefined();
    expect(diagnosticLocation(null, 0)).toBeUndefined();
  });
});

describe('ghostDiff', () => {
  it('compares a ghost with the file of its nearest working container', () => {
    expect(ghostDiff(documentOf([CLASS, GHOST]), GHOST.id)).toEqual({
      base: {
        file: FILE,
        range: { start: { line: 40, character: 8 }, end: { line: 40, character: 13 } },
        revision: REVISION,
      },
      working: FILE,
    });
  });

  it("finds a renamed file's working path through the containers", () => {
    const module: Node = {
      id: 'py:client',
      kind: 'module',
      label: 'client',
      range: range([0, 0], [50, 0], '/ws/client.py'),
    };
    const oldClass: Node = {
      ...CLASS,
      parent: module.id,
      change: 'deleted',
      range: range([5, 0], [30, 0], OLD, REVISION),
      selectionRange: range([5, 6], [5, 20], OLD, REVISION),
    };
    const ghost: Node = {
      ...GHOST,
      parent: oldClass.id,
      range: range([9, 4], [12, 0], OLD, REVISION),
    };
    expect(ghostDiff(documentOf([module, oldClass, ghost]), ghost.id)?.working).toBe(
      '/ws/client.py',
    );
  });

  it('has no working file when no container is in the document, and survives a parent cycle', () => {
    expect(
      ghostDiff(documentOf([{ ...GHOST, parent: undefined }]), GHOST.id)?.working,
    ).toBeUndefined();
    const a: Node = { ...GHOST, id: 'a', parent: 'b' };
    const b: Node = { ...GHOST, id: 'b', parent: 'a' };
    expect(ghostDiff(documentOf([a, b]), 'a')?.working).toBeUndefined();
  });

  it('is undefined for a node of the working tree, an unknown id or no document', () => {
    expect(ghostDiff(documentOf([CLASS, GET]), GET.id)).toBeUndefined();
    expect(ghostDiff(documentOf([GHOST]), 'py:nowhere')).toBeUndefined();
    expect(ghostDiff(null, GHOST.id)).toBeUndefined();
  });
});
