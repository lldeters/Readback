import { describe, expect, it, vi } from 'vitest';
import type { GraphDocument, Node, Range, ViewKind } from '../shared/generated/graph';
import {
  ECHO_MS,
  EditorSync,
  SYNC_INTERVAL_MS,
  nodeAt,
  type EditorCursor,
  type EditorSyncPorts,
} from './editorSync';

const FILE = '/ws/retrying_client.py';
const OTHER = '/ws/sample.py';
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

function documentOf(nodes: Node[], view: ViewKind = 'classAnatomy'): GraphDocument {
  return {
    schemaVersion: 2,
    view,
    nodes,
    edges: [],
    diagnostics: [],
    meta: { engineVersion: '0.0.1', durationMs: 1 },
  };
}

const MODULE: Node = {
  id: 'py:retrying_client',
  kind: 'module',
  label: 'retrying_client',
  range: range([0, 0], [40, 0]),
};
const CLASS: Node = {
  id: 'py:retrying_client.RetryingClient',
  kind: 'class',
  label: 'RetryingClient',
  parent: MODULE.id,
  range: range([5, 0], [39, 37]),
};
const TIMEOUT: Node = {
  id: 'py:retrying_client.RetryingClient.timeout',
  kind: 'property',
  label: 'timeout',
  parent: CLASS.id,
  // '@property' on line 13, 'def timeout' on line 14 (D22).
  range: range([13, 4], [15, 28]),
  selectionRange: range([14, 8], [14, 15]),
};
const GET: Node = {
  id: 'py:retrying_client.RetryingClient.get',
  kind: 'method',
  label: 'get',
  parent: CLASS.id,
  range: range([17, 4], [22, 19]),
  selectionRange: range([17, 8], [17, 11]),
};
const CACHE: Node = {
  id: 'py:retrying_client.RetryingClient._cache',
  kind: 'attribute',
  label: '_cache',
  parent: CLASS.id,
  range: range([11, 8], [11, 40]),
};
const GHOST: Node = {
  id: 'py:retrying_client.RetryingClient.fetch',
  kind: 'method',
  label: 'fetch',
  parent: CLASS.id,
  change: 'deleted',
  // The base version's lines: they overlap get's working lines and must not count.
  range: range([18, 4], [20, 0], FILE, REVISION),
};

const at = (line: number, character: number) => ({ line, character });

describe('nodeAt', () => {
  const document = documentOf([MODULE, CLASS, TIMEOUT, GET, CACHE, GHOST]);

  it('finds the innermost node whose range holds the cursor', () => {
    expect(nodeAt(document, FILE, at(19, 12), 'linux')).toBe(GET.id);
    expect(nodeAt(document, FILE, at(11, 10), 'linux')).toBe(CACHE.id);
    expect(nodeAt(document, FILE, at(7, 4), 'linux')).toBe(CLASS.id);
    expect(nodeAt(document, FILE, at(2, 0), 'linux')).toBe(MODULE.id);
    // Both ends count: the start of the range and right after its last character.
    expect(nodeAt(document, FILE, at(17, 4), 'linux')).toBe(GET.id);
    expect(nodeAt(document, FILE, at(22, 19), 'linux')).toBe(GET.id);
    expect(nodeAt(document, FILE, at(41, 0), 'linux')).toBeUndefined();
  });

  it('highlights a decorated definition from its decorator line (D22)', () => {
    expect(nodeAt(document, FILE, at(13, 5), 'linux')).toBe(TIMEOUT.id);
  });

  it('skips ranges with a revision: ghosts refer to the base version', () => {
    const ghostOnly = documentOf([CLASS, GHOST]);
    expect(nodeAt(ghostOnly, FILE, at(18, 6), 'linux')).toBe(CLASS.id);
  });

  it('compares the file like the file system does, and only that file', () => {
    expect(nodeAt(document, OTHER, at(19, 12), 'linux')).toBeUndefined();
    expect(nodeAt(document, '/WS/Retrying_Client.py', at(19, 12), 'linux')).toBeUndefined();
    expect(nodeAt(document, '/WS/Retrying_Client.py', at(19, 12), 'darwin')).toBe(GET.id);
    expect(nodeAt(null, FILE, at(19, 12), 'linux')).toBeUndefined();
  });

  it('prefers a child over its parent with the same range', () => {
    const entry: Node = {
      id: 'py:m.f@entry',
      kind: 'entry',
      label: 'f',
      range: range([3, 0], [9, 0]),
    };
    const block: Node = {
      id: 'py:m.f@1',
      kind: 'block',
      label: 'x',
      parent: entry.id,
      range: range([3, 0], [9, 0]),
    };
    expect(nodeAt(documentOf([block, entry], 'controlFlow'), FILE, at(4, 0), 'linux')).toBe(
      block.id,
    );
    expect(nodeAt(documentOf([entry, block], 'controlFlow'), FILE, at(4, 0), 'linux')).toBe(
      block.id,
    );
    // Unrelated nodes with the same range: the first one.
    const twin: Node = { ...block, id: 'py:m.f@2', parent: undefined };
    expect(nodeAt(documentOf([entry, twin], 'controlFlow'), FILE, at(4, 0), 'linux')).toBe(
      entry.id,
    );
  });

  it('works on a decorator line in every view', () => {
    const decorated = (id: string, kind: Node['kind']): Node => ({
      id,
      kind,
      label: id,
      range: range([13, 4], [15, 28]),
      selectionRange: range([14, 8], [14, 15]),
    });
    const cases: [ViewKind, Node][] = [
      ['classAnatomy', decorated('py:m.C.f', 'method')],
      ['stateMatrix', decorated('py:m.C.f', 'method')],
      ['callGraph', decorated('py:m.f', 'function')],
      ['controlFlow', decorated('py:m.f@entry', 'entry')],
      ['moduleGraph', { id: 'py:m', kind: 'module', label: 'm', range: range([0, 0], [40, 0]) }],
    ];
    for (const [view, node] of cases) {
      expect(nodeAt(documentOf([node], view), FILE, at(13, 4), 'linux'), view).toBe(node.id);
    }
  });
});

function harness(document: GraphDocument | null, cursor?: EditorCursor) {
  let now = 1_000;
  const timers: { callback: () => void; ms: number; cleared: boolean }[] = [];
  const highlights: (string | null)[] = [];
  const state = { document, cursor };
  const ports: EditorSyncPorts = {
    document: () => state.document,
    highlight: (nodeId) => {
      highlights.push(nodeId);
    },
    cursor: () => state.cursor,
    platform: 'linux',
    now: () => now,
    setTimeout: (callback, ms) => {
      const timer = { callback, ms, cleared: false };
      timers.push(timer);
      return timer;
    },
    clearTimeout: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
  };
  return {
    sync: new EditorSync(ports),
    state,
    highlights,
    timers,
    advance(ms: number) {
      now += ms;
    },
    fire() {
      for (const timer of timers.splice(0)) {
        if (!timer.cleared) {
          timer.callback();
        }
      }
    },
  };
}

function cursor(line: number, character: number, file = FILE): EditorCursor {
  const position = at(line, character);
  return { file, selection: { start: position, end: position }, active: position };
}

describe('EditorSync', () => {
  const document = documentOf([MODULE, CLASS, TIMEOUT, GET, CACHE]);

  it('highlights at once, then at most every 120 ms with the last cursor', () => {
    const h = harness(document);
    h.sync.cursorMoved(cursor(19, 12));
    expect(h.highlights).toEqual([GET.id]);
    h.advance(10);
    h.sync.cursorMoved(cursor(11, 10));
    h.sync.cursorMoved(cursor(14, 9));
    expect(h.highlights).toEqual([GET.id]);
    expect(h.timers.map((timer) => timer.ms)).toEqual([SYNC_INTERVAL_MS - 10]);
    h.advance(SYNC_INTERVAL_MS);
    h.fire();
    expect(h.highlights).toEqual([GET.id, TIMEOUT.id]);
    // Quiet for longer than the interval: at once again.
    h.advance(SYNC_INTERVAL_MS + 1);
    h.sync.cursorMoved(cursor(2, 0));
    expect(h.highlights).toEqual([GET.id, TIMEOUT.id, MODULE.id]);
  });

  it('highlights nothing in a file the graph does not show', () => {
    const h = harness(document);
    h.sync.cursorMoved(cursor(19, 12, OTHER));
    expect(h.highlights).toEqual([null]);
  });

  it('ignores the echo of its own reveal for 500 ms', () => {
    const h = harness(document);
    const name = GET.selectionRange;
    if (name === undefined) {
      throw new Error('no name');
    }
    h.sync.revealed({ file: FILE, range: { start: name.start, end: name.end } });
    // VS Code reports the selection the reveal set, maybe twice (selection and active editor).
    const echo: EditorCursor = {
      file: FILE,
      selection: { start: name.start, end: name.end },
      active: name.end,
    };
    h.sync.cursorMoved(echo);
    h.advance(ECHO_MS);
    h.sync.cursorMoved(echo);
    expect(h.highlights).toEqual([]);
    // The user moving the cursor is no echo.
    h.sync.cursorMoved(cursor(19, 12));
    expect(h.highlights).toEqual([GET.id]);
    // Nor is the same selection later on.
    h.advance(SYNC_INTERVAL_MS);
    h.sync.cursorMoved(echo);
    expect(h.highlights).toEqual([GET.id, GET.id]);
  });

  it('never treats a base version reveal as an echo', () => {
    const h = harness(document);
    const start = at(19, 12);
    h.sync.revealed({ file: FILE, range: { start, end: start }, revision: REVISION });
    h.sync.cursorMoved(cursor(19, 12));
    expect(h.highlights).toEqual([GET.id]);
  });

  it('highlights the node at the current cursor when a document is shown', () => {
    const h = harness(document, cursor(11, 10));
    h.sync.documentShown();
    expect(h.highlights).toEqual([CACHE.id]);
    h.state.cursor = undefined;
    h.sync.documentShown();
    h.state.document = null;
    h.state.cursor = cursor(11, 10);
    h.sync.documentShown();
    expect(h.highlights).toEqual([CACHE.id, null, null]);
  });

  it('keeps the highlight of a reveal when the shown document follows at once', () => {
    const name = range([17, 8], [17, 11]);
    const h = harness(document, {
      file: FILE,
      selection: { start: name.start, end: name.end },
      active: name.end,
    });
    h.sync.revealed({ file: FILE, range: name });
    h.sync.documentShown();
    expect(h.highlights).toEqual([]);
  });

  it('forgets the waiting lookup and the echo when reset', () => {
    const h = harness(document);
    h.sync.cursorMoved(cursor(19, 12));
    h.sync.cursorMoved(cursor(11, 10));
    expect(h.timers).toHaveLength(1);
    h.sync.revealed({ file: FILE, range: { start: at(2, 0), end: at(2, 0) } });
    h.sync.reset();
    expect(h.timers[0]?.cleared).toBe(true);
    h.sync.cursorMoved(cursor(2, 0));
    expect(h.highlights).toEqual([GET.id, MODULE.id]);
  });

  it('reads the document anew for every lookup', () => {
    const h = harness(document);
    h.sync.cursorMoved(cursor(19, 12));
    h.state.document = documentOf([MODULE]);
    h.advance(SYNC_INTERVAL_MS);
    h.sync.cursorMoved(cursor(19, 12));
    expect(h.highlights).toEqual([GET.id, MODULE.id]);
  });

  it('uses the real clock and timers by default', () => {
    vi.useFakeTimers();
    try {
      const highlights: (string | null)[] = [];
      const sync = new EditorSync({
        document: () => document,
        highlight: (nodeId) => highlights.push(nodeId),
        cursor: () => undefined,
        platform: 'linux',
      });
      sync.cursorMoved(cursor(19, 12));
      sync.cursorMoved(cursor(11, 10));
      expect(highlights).toEqual([GET.id]);
      vi.advanceTimersByTime(SYNC_INTERVAL_MS);
      expect(highlights).toEqual([GET.id, CACHE.id]);
    } finally {
      vi.useRealTimers();
    }
  });
});
