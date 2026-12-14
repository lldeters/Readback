// The guards are the only barrier between the webview (untrusted) and the host, and they check
// what the host sends before the page acts on it (P1-101).
import { describe, expect, it } from 'vitest';
import type { GraphDocument } from './generated/graph';
import {
  EMPTY_GRAPH_MESSAGE,
  MAX_COPY_TEXT_LENGTH,
  MAX_EXPORT_PNG_BYTES,
  MAX_EXPORT_TEXT_LENGTH,
  MAX_LONG_TASKS,
  MAX_REPORTED_BANNERS,
  MAX_TEXT_LENGTH,
  isGraphDocument,
  isHostToWebviewMessage,
  isPanelView,
  isViewKind,
  isWebviewSettings,
  isWebviewToHostMessage,
  parseWebviewBootData,
  type HostToWebviewMessage,
  type WebviewBootData,
  type WebviewToHostMessage,
} from './webviewProtocol';

const DOCUMENT: GraphDocument = {
  schemaVersion: 2,
  view: 'classAnatomy',
  focus: 'py:m.A',
  nodes: [{ id: 'py:m.A', kind: 'class', label: 'A' }],
  edges: [],
  diagnostics: [],
  meta: { engineVersion: '0.0.1', durationMs: 3 },
};

const TEXT = 'x'.repeat(MAX_TEXT_LENGTH);
const TOO_LONG = 'x'.repeat(MAX_TEXT_LENGTH + 1);

/** A setGraph message with a document, for the cases that change one of its parts. */
const GRAPH_MESSAGE = {
  type: 'setGraph',
  document: DOCUMENT,
  target: { root: '/work/shop', nodeId: 'py:m.A' },
  compare: null,
  settings: EMPTY_GRAPH_MESSAGE.settings,
} as const;

describe('isWebviewToHostMessage', () => {
  const valid: readonly WebviewToHostMessage[] = [
    { type: 'ready' },
    { type: 'workerReady', roundTripMs: 0 },
    { type: 'workerReady', roundTripMs: 341.7 },
    { type: 'workerError', message: TEXT },
    { type: 'cspViolation', directive: 'worker-src', blockedUri: '' },
    { type: 'error', message: '' },
    { type: 'openNode', nodeId: 'py:m.A.get', focusEditor: false },
    { type: 'openNode', nodeId: 'py:m.A.get', focusEditor: true },
    { type: 'requestView', view: 'callGraph' },
    { type: 'requestView', view: 'controlFlow', nodeId: 'py:m.f', hops: 1 },
    { type: 'requestView', view: 'moduleGraph', hops: 10 },
    { type: 'navigate', direction: 'back' },
    { type: 'navigate', direction: 'forward' },
    { type: 'retry' },
    { type: 'selectInterpreter' },
    { type: 'openDiagnostic', index: 0 },
    { type: 'openDiagnostic', index: 17 },
    { type: 'exportFile', format: 'svg', suggestedName: 'RetryingClient', data: '<svg/>' },
    { type: 'exportFile', format: 'mermaid', suggestedName: 'g', data: 'classDiagram' },
    { type: 'exportFile', format: 'json', suggestedName: 'g', data: '{}' },
    // Names the page may build from labels; the host still adapts them to its platform.
    { type: 'exportFile', format: 'svg', suggestedName: 'RetryingClient.fetch', data: '' },
    { type: 'exportFile', format: 'svg', suggestedName: '<lambda> (Größe)', data: '' },
    { type: 'exportFile', format: 'svg', suggestedName: 'a..b', data: '' },
    { type: 'exportFile', format: 'svg', suggestedName: '...', data: '' },
    {
      type: 'exportFile',
      format: 'png',
      suggestedName: 'g',
      data: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
    },
    { type: 'copyText', text: 'flowchart TD' },
    { type: 'compareWithLanguageServer' },
    { type: 'layoutDone', layoutMs: 0, cached: true },
    { type: 'layoutDone', layoutMs: 812.5, cached: false, firstViewMs: 1302, longTasks: [] },
    { type: 'layoutDone', layoutMs: 0, cached: true, serial: 0 },
    { type: 'layoutDone', layoutMs: 3, cached: false, serial: Number.MAX_SAFE_INTEGER },
    {
      type: 'layoutDone',
      layoutMs: 812.5,
      cached: false,
      longTasks: Array.from({ length: MAX_LONG_TASKS }, () => 51),
    },
    {
      type: 'viewState',
      filters: {
        showPrivate: false,
        showDunder: true,
        hiddenEdgeKinds: ['reads'],
        minConfidence: 'certain',
        changedOnly: false,
      },
      viewport: null,
    },
    {
      type: 'viewState',
      filters: {
        showPrivate: false,
        showDunder: true,
        hiddenEdgeKinds: ['reads'],
        minConfidence: 'certain',
        changedOnly: false,
      },
      viewport: { x: -3.5, y: 40, zoom: 0.1 },
    },
  ];

  it.each(valid.map((message) => [message.type, message] as const))(
    'accepts a valid %s message',
    (_type, message) => {
      expect(isWebviewToHostMessage(message)).toBe(true);
    },
  );

  it.each([
    ['null', null],
    ['a string', 'ready'],
    ['an array', [{ type: 'ready' }]],
    ['a missing type', { message: 'x' }],
    ['a numeric type', { type: 1 }],
    ['an unknown type', { type: 'launchMissiles' }],
    ['a host message', EMPTY_GRAPH_MESSAGE],
    ['a type from Object.prototype', { type: 'toString' }],
  ])('rejects %s', (_name, message) => {
    expect(isWebviewToHostMessage(message)).toBe(false);
  });

  it.each([
    ['ready', { type: 'ready', extra: 1 }],
    ['retry', { type: 'retry', now: true }],
    ['openNode', { type: 'openNode', nodeId: 'a', focusEditor: false, file: '/etc/passwd' }],
    ['openNode', { type: 'openNode', nodeId: 'a', focusEditor: false, range: {} }],
    ['layoutDone', { type: 'layoutDone', layoutMs: 1, cached: false, graph: {} }],
    ['exportFile', { type: 'exportFile', format: 'svg', suggestedName: 'g', data: '', path: '/' }],
    [
      'viewState',
      {
        type: 'viewState',
        filters: {
          showPrivate: false,
          showDunder: true,
          hiddenEdgeKinds: ['reads'],
          minConfidence: 'certain',
          changedOnly: false,
        },
        viewport: null,
        focus: 'a',
      },
    ],
    [
      'viewState filters',
      {
        type: 'viewState',
        filters: {
          ...{
            showPrivate: false,
            showDunder: true,
            hiddenEdgeKinds: ['reads'],
            minConfidence: 'certain',
            changedOnly: false,
          },
          nested: true,
        },
        viewport: null,
      },
    ],
    ['a forged prototype', JSON.parse('{"type":"ready","__proto__":{"x":1}}') as unknown],
  ])('rejects a %s message with an unknown key', (_name, message) => {
    expect(isWebviewToHostMessage(message)).toBe(false);
  });

  it.each([
    ['an oversized error', { type: 'error', message: TOO_LONG }],
    ['an oversized worker error', { type: 'workerError', message: TOO_LONG }],
    ['an oversized directive', { type: 'cspViolation', directive: TOO_LONG, blockedUri: '' }],
    ['an oversized blocked URI', { type: 'cspViolation', directive: 'x', blockedUri: TOO_LONG }],
    ['an oversized node id', { type: 'openNode', nodeId: TOO_LONG, focusEditor: false }],
    [
      'an oversized export name',
      { type: 'exportFile', format: 'svg', suggestedName: TOO_LONG, data: '' },
    ],
    [
      'a view state with an unknown edge kind',
      {
        type: 'viewState',
        filters: {
          ...{
            showPrivate: false,
            showDunder: true,
            hiddenEdgeKinds: ['reads'],
            minConfidence: 'certain',
            changedOnly: false,
          },
          hiddenEdgeKinds: ['teleports'],
        },
        viewport: null,
      },
    ],
    [
      'a view state with a zoom of 0',
      {
        type: 'viewState',
        filters: {
          showPrivate: false,
          showDunder: true,
          hiddenEdgeKinds: ['reads'],
          minConfidence: 'certain',
          changedOnly: false,
        },
        viewport: { x: 0, y: 0, zoom: 0 },
      },
    ],
    [
      'a view state with an infinite pan',
      {
        type: 'viewState',
        filters: {
          showPrivate: false,
          showDunder: true,
          hiddenEdgeKinds: ['reads'],
          minConfidence: 'certain',
          changedOnly: false,
        },
        viewport: { x: Infinity, y: 0, zoom: 1 },
      },
    ],
    [
      'too many long tasks',
      {
        type: 'layoutDone',
        layoutMs: 1,
        cached: false,
        longTasks: Array.from({ length: MAX_LONG_TASKS + 1 }, () => 60),
      },
    ],
  ])('rejects %s', (_name, message) => {
    expect(isWebviewToHostMessage(message)).toBe(false);
  });

  it('caps texts at the limit and not before', () => {
    expect(
      isWebviewToHostMessage({ type: 'copyText', text: 'x'.repeat(MAX_COPY_TEXT_LENGTH) }),
    ).toBe(true);
    expect(
      isWebviewToHostMessage({ type: 'copyText', text: 'x'.repeat(MAX_COPY_TEXT_LENGTH + 1) }),
    ).toBe(false);
    const svg = (length: number) => ({
      type: 'exportFile',
      format: 'svg',
      suggestedName: 'g',
      data: 'x'.repeat(length),
    });
    expect(isWebviewToHostMessage(svg(MAX_EXPORT_TEXT_LENGTH))).toBe(true);
    expect(isWebviewToHostMessage(svg(MAX_EXPORT_TEXT_LENGTH + 1))).toBe(false);
  });

  it('accepts PNG bytes up to 64 MB only as a Uint8Array', () => {
    const png = (data: unknown) => ({
      type: 'exportFile',
      format: 'png',
      suggestedName: 'g',
      data,
    });
    expect(isWebviewToHostMessage(png(new Uint8Array(MAX_EXPORT_PNG_BYTES)))).toBe(true);
    expect(isWebviewToHostMessage(png(new Uint8Array(MAX_EXPORT_PNG_BYTES + 1)))).toBe(false);
    expect(isWebviewToHostMessage(png('iVBORw0KGgo='))).toBe(false);
    expect(isWebviewToHostMessage(png([0x89, 0x50]))).toBe(false);
    expect(isWebviewToHostMessage(png(new Uint8Array(4).buffer))).toBe(false);
  });

  it('keeps text formats text', () => {
    const svgBytes = {
      type: 'exportFile',
      format: 'svg',
      suggestedName: 'g',
      data: new Uint8Array(1),
    };
    expect(isWebviewToHostMessage(svgBytes)).toBe(false);
  });

  it.each([
    ['a negative round trip', { type: 'workerReady', roundTripMs: -1 }],
    ['an infinite round trip', { type: 'workerReady', roundTripMs: Infinity }],
    ['a NaN round trip', { type: 'workerReady', roundTripMs: Number.NaN }],
    ['an empty node id', { type: 'openNode', nodeId: '', focusEditor: false }],
    ['a node id that is not a string', { type: 'openNode', nodeId: 7, focusEditor: false }],
    ['a missing focusEditor', { type: 'openNode', nodeId: 'py:m.f' }],
    ['a view the panel cannot show', { type: 'requestView', view: 'columnLineage' }],
    ['an unknown view', { type: 'requestView', view: 'flameGraph' }],
    ['zero hops', { type: 'requestView', view: 'callGraph', hops: 0 }],
    ['eleven hops', { type: 'requestView', view: 'callGraph', hops: 11 }],
    ['fractional hops', { type: 'requestView', view: 'callGraph', hops: 1.5 }],
    ['an unknown direction', { type: 'navigate', direction: 'up' }],
    ['a negative diagnostic index', { type: 'openDiagnostic', index: -1 }],
    ['a fractional diagnostic index', { type: 'openDiagnostic', index: 0.5 }],
    [
      'an unknown export format',
      { type: 'exportFile', format: 'pdf', suggestedName: 'g', data: '' },
    ],
    ['an empty export name', { type: 'exportFile', format: 'svg', suggestedName: '', data: '' }],
    ['a layout report without cached', { type: 'layoutDone', layoutMs: 1 }],
    [
      'a negative first view time',
      { type: 'layoutDone', layoutMs: 1, cached: false, firstViewMs: -2 },
    ],
    [
      'long tasks that are not numbers',
      { type: 'layoutDone', layoutMs: 1, cached: false, longTasks: ['60'] },
    ],
    ['a fractional serial', { type: 'layoutDone', layoutMs: 1, cached: false, serial: 1.5 }],
    ['a negative serial', { type: 'layoutDone', layoutMs: 1, cached: false, serial: -1 }],
    ['a serial as text', { type: 'layoutDone', layoutMs: 1, cached: false, serial: '1' }],
  ])('rejects %s', (_name, message) => {
    expect(isWebviewToHostMessage(message)).toBe(false);
  });

  it.each([
    ['a slash', 'graphs/RetryingClient'],
    ['a backslash', 'graphs\\RetryingClient'],
    ['an absolute path', '/etc/passwd'],
    ['a parent directory', '..'],
    ['the current directory', '.'],
    ['a line break', 'Retrying\nClient'],
    ['a NUL character', 'Retrying\u0000Client'],
    ['a DEL character', 'Retrying\u007fClient'],
    ['a C1 control character', 'Retrying\u0085Client'],
  ])('rejects an export name with %s', (_what, suggestedName) => {
    const message = { type: 'exportFile', format: 'png', suggestedName, data: new Uint8Array(1) };
    expect(isWebviewToHostMessage(message)).toBe(false);
    expect(isWebviewToHostMessage({ ...message, suggestedName: 'RetryingClient' })).toBe(true);
  });
});

describe('isHostToWebviewMessage', () => {
  const valid: readonly HostToWebviewMessage[] = [
    EMPTY_GRAPH_MESSAGE,
    {
      type: 'setGraph',
      document: DOCUMENT,
      target: { root: '/work/shop', nodeId: 'py:m.A' },
      compare: { base: 'mergeBase', revision: '0f3c2a1' },
      settings: { maxNodes: 5000, defaultHops: 10 },
    },
    {
      type: 'setGraph',
      document: DOCUMENT,
      target: { root: '' },
      compare: null,
      settings: EMPTY_GRAPH_MESSAGE.settings,
    },
    { ...GRAPH_MESSAGE, serial: 1 },
    { type: 'setBusy', busy: true },
    { type: 'setBusy', busy: true, progress: { done: 250, total: 4000 } },
    { type: 'setBusy', busy: false },
    { type: 'setBanner', banner: null },
    {
      type: 'setBanner',
      banner: { kind: 'crashLoop', retry: 'restartEngine', selectInterpreter: false },
    },
    {
      type: 'setBanner',
      banner: { kind: 'noInterpreter', retry: 'rerun', selectInterpreter: true },
    },
    { type: 'highlight', nodeId: 'py:m.A.get' },
    { type: 'highlight', nodeId: null },
    { type: 'focusNode', nodeId: 'py:m.A' },
    { type: 'settings', settings: { maxNodes: 50, defaultHops: 1 } },
    { type: 'focusSearch' },
    { type: 'exportDone', format: 'png', outcome: 'saved' },
    { type: 'exportDone', format: 'mermaid', outcome: 'copied' },
    { type: 'exportDone', format: 'svg', outcome: 'cancelled' },
    { type: 'exportDone', format: 'json', outcome: 'failed' },
    { type: 'test', action: { kind: 'clickNode', nodeId: 'py:m.A', focusEditor: false } },
    {
      type: 'test',
      action: {
        kind: 'setFilters',
        filters: {
          showPrivate: false,
          showDunder: true,
          hiddenEdgeKinds: ['reads'],
          minConfidence: 'certain',
          changedOnly: false,
        },
      },
    },
    { type: 'test', action: { kind: 'setViewport', viewport: { x: 1, y: 2, zoom: 1.5 } } },
  ];

  it.each(valid.map((message) => [message.type, message] as const))(
    'accepts a valid %s message',
    (_type, message) => {
      expect(isHostToWebviewMessage(message)).toBe(true);
    },
  );

  it('starts the rejected setGraph cases from a valid message', () => {
    expect(isHostToWebviewMessage(GRAPH_MESSAGE)).toBe(true);
  });

  it.each([
    ['null', null],
    ['a page message', { type: 'ready' }],
    ['an unknown type', { type: 'setEverything' }],
    ['a Phase 0 setGraph', { type: 'setGraph', document: null }],
    ['a setGraph with an unknown key', { ...EMPTY_GRAPH_MESSAGE, extra: 1 }],
    ['a fractional serial', { ...GRAPH_MESSAGE, serial: 0.5 }],
    ['a serial as text', { ...GRAPH_MESSAGE, serial: '1' }],
    [
      'a document of schema version 1',
      { ...GRAPH_MESSAGE, document: { ...DOCUMENT, schemaVersion: 1 } },
    ],
    ['a document of an unknown view', { ...GRAPH_MESSAGE, document: { ...DOCUMENT, view: 'x' } }],
    ['a document without nodes', { ...GRAPH_MESSAGE, document: { ...DOCUMENT, nodes: undefined } }],
    ['a target without a root', { ...GRAPH_MESSAGE, target: { nodeId: 'py:m.A' } }],
    ['a document without a target', { ...GRAPH_MESSAGE, target: null }],
    ['a target without a document', { ...EMPTY_GRAPH_MESSAGE, target: { root: '/work/shop' } }],
    ['an unknown base', { ...EMPTY_GRAPH_MESSAGE, compare: { base: 'origin', revision: 'abc' } }],
    ['an empty revision', { ...EMPTY_GRAPH_MESSAGE, compare: { base: 'HEAD', revision: '' } }],
    ['too few maxNodes', { ...EMPTY_GRAPH_MESSAGE, settings: { maxNodes: 49, defaultHops: 2 } }],
    ['too many hops', { type: 'settings', settings: { maxNodes: 300, defaultHops: 11 } }],
    ['progress beyond the total', { type: 'setBusy', busy: true, progress: { done: 5, total: 4 } }],
    ['a busy flag that is not a boolean', { type: 'setBusy', busy: 'yes' }],
    [
      'an unknown failure',
      { type: 'setBanner', banner: { kind: 'oops', retry: 'rerun', selectInterpreter: false } },
    ],
    [
      'an unknown retry',
      { type: 'setBanner', banner: { kind: 'timeout', retry: 'reboot', selectInterpreter: false } },
    ],
    ['an empty highlight', { type: 'highlight', nodeId: '' }],
    ['a missing focus id', { type: 'focusNode' }],
    ['an unknown export outcome', { type: 'exportDone', format: 'svg', outcome: 'maybe' }],
    ['an unknown test action', { type: 'test', action: { kind: 'deleteEverything' } }],
    [
      'a test click without focusEditor',
      { type: 'test', action: { kind: 'clickNode', nodeId: 'a' } },
    ],
    [
      'test filters with a missing field',
      { type: 'test', action: { kind: 'setFilters', filters: { showPrivate: true } } },
    ],
    [
      'a test viewport with a negative zoom',
      { type: 'test', action: { kind: 'setViewport', viewport: { x: 1, y: 2, zoom: -1 } } },
    ],
    [
      'a test viewport with an extra key',
      {
        type: 'test',
        action: { kind: 'setViewport', viewport: { x: 1, y: 2, zoom: 1 }, animate: true },
      },
    ],
  ])('rejects %s', (_name, message) => {
    expect(isHostToWebviewMessage(message)).toBe(false);
  });
});

describe('isGraphDocument', () => {
  it('accepts the top level of a schema v2 document', () => {
    expect(isGraphDocument(DOCUMENT)).toBe(true);
    const { focus: _focus, ...unfocused } = DOCUMENT;
    expect(isGraphDocument(unfocused)).toBe(true);
  });

  it.each([
    ['a focus that is not a string', { ...DOCUMENT, focus: 1 }],
    ['edges that are not an array', { ...DOCUMENT, edges: {} }],
    ['missing diagnostics', { ...DOCUMENT, diagnostics: undefined }],
    ['missing meta', { ...DOCUMENT, meta: null }],
  ])('rejects %s', (_name, value) => {
    expect(isGraphDocument(value)).toBe(false);
  });
});

describe('view kinds and settings', () => {
  it('knows every view of the schema and which ones the panel shows', () => {
    expect(isViewKind('columnLineage')).toBe(true);
    expect(isViewKind('constructor')).toBe(false);
    for (const view of ['classAnatomy', 'stateMatrix', 'callGraph', 'controlFlow', 'moduleGraph']) {
      expect(isPanelView(view)).toBe(true);
    }
    expect(isPanelView('dbtModelGraph')).toBe(false);
  });

  it('checks the setting ranges', () => {
    expect(isWebviewSettings({ maxNodes: 300, defaultHops: 2 })).toBe(true);
    expect(isWebviewSettings({ maxNodes: 5001, defaultHops: 2 })).toBe(false);
    expect(isWebviewSettings({ maxNodes: 300, defaultHops: 0 })).toBe(false);
    expect(isWebviewSettings({ maxNodes: 300.5, defaultHops: 2 })).toBe(false);
    expect(isWebviewSettings({ maxNodes: 300 })).toBe(false);
  });
});

describe('parseWebviewBootData', () => {
  const boot: WebviewBootData = {
    view: 'graph',
    locale: 'de',
    l10nBundle: { a: 'b' },
    workerUri: 'https://webview.test/layout.worker.js',
    elkUri: 'https://webview.test/elkjs/elk.bundled.js',
    testMode: false,
  };

  it('accepts complete boot data', () => {
    expect(parseWebviewBootData(boot)).toEqual({ ok: true, data: boot });
    expect(parseWebviewBootData({ ...boot, testMode: true })).toEqual({
      ok: true,
      data: { ...boot, testMode: true },
    });
  });

  it('treats a missing testMode as off', () => {
    const { testMode: _testMode, ...rest } = boot;
    expect(parseWebviewBootData(rest)).toEqual({ ok: true, data: boot });
  });

  it.each([
    ['no elkjs URI', { ...boot, elkUri: undefined }, 'the elkjs URI is missing'],
    ['an empty elkjs URI', { ...boot, elkUri: '' }, 'the elkjs URI is missing'],
    ['a testMode string', { ...boot, testMode: 'yes' }, 'testMode is not a boolean'],
  ])('rejects %s', (_name, value, reason) => {
    expect(parseWebviewBootData(value)).toEqual({ ok: false, reason });
  });
});

describe('the export test action (WP25)', () => {
  it.each(['svg', 'png', 'mermaid', 'json'])('accepts an export as %s', (format) => {
    expect(isHostToWebviewMessage({ type: 'test', action: { kind: 'export', format } })).toBe(true);
  });

  it.each([
    ['an unknown format', { kind: 'export', format: 'pdf' }],
    ['a path from the page side', { kind: 'export', format: 'svg', path: '/tmp/graph.svg' }],
    ['no format', { kind: 'export' }],
  ])('rejects %s', (_name, action) => {
    expect(isHostToWebviewMessage({ type: 'test', action })).toBe(false);
  });
});

// The graph panel controller's block (WP16, ADR 017).
describe('the banners report of test mode', () => {
  it('accepts the banners the page shows, none included', () => {
    for (const banners of [
      [],
      ['failure:timeout', 'progress', 'size', 'diagnostic:syntax-error'],
      Array.from({ length: MAX_REPORTED_BANNERS }, () => 'diagnostic:graph-truncated'),
    ]) {
      expect(isWebviewToHostMessage({ type: 'banners', banners })).toBe(true);
    }
  });

  it.each([
    ['a missing list', { type: 'banners' }],
    ['a string', { type: 'banners', banners: 'size' }],
    ['an empty entry', { type: 'banners', banners: [''] }],
    ['a number', { type: 'banners', banners: [1] }],
    ['a long entry', { type: 'banners', banners: ['x'.repeat(101)] }],
    [
      'too many entries',
      { type: 'banners', banners: Array.from({ length: MAX_REPORTED_BANNERS + 1 }, () => 'size') },
    ],
    ['an unknown key', { type: 'banners', banners: [], text: 'x' }],
  ])('rejects %s', (_name, message) => {
    expect(isWebviewToHostMessage(message)).toBe(false);
  });
});

// Editor sync and navigation (WP17, ADR 017).
describe("the details pane's comparison of a ghost", () => {
  it('accepts a node id', () => {
    expect(isWebviewToHostMessage({ type: 'openDiff', nodeId: 'py:m.A.old' })).toBe(true);
  });

  it.each([
    ['no node id', { type: 'openDiff' }],
    ['an empty node id', { type: 'openDiff', nodeId: '' }],
    ['a number', { type: 'openDiff', nodeId: 1 }],
    ['a long node id', { type: 'openDiff', nodeId: 'x'.repeat(2001) }],
    ['a location', { type: 'openDiff', nodeId: 'py:m', file: '/etc/passwd' }],
  ])('rejects %s', (_name, message) => {
    expect(isWebviewToHostMessage(message)).toBe(false);
  });
});

// The language-server comparison (WP24, ADR 017).
describe("the language-server comparison's result", () => {
  const COMPARED = {
    outcome: 'compared',
    complete: true,
    confirmed: 3,
    notReported: 1,
    resolved: 0,
    added: 2,
  } as const;

  it.each(['compared', 'unavailable', 'baseOnly', 'failed', 'graphChanged'])(
    'accepts the outcome %s',
    (outcome) => {
      expect(
        isHostToWebviewMessage({ type: 'languageServer', comparison: { ...COMPARED, outcome } }),
      ).toBe(true);
    },
  );

  it.each([
    ['no comparison', { type: 'languageServer' }],
    ['an unknown outcome', { type: 'languageServer', comparison: { ...COMPARED, outcome: 'x' } }],
    ['a negative count', { type: 'languageServer', comparison: { ...COMPARED, confirmed: -1 } }],
    ['a fractional count', { type: 'languageServer', comparison: { ...COMPARED, added: 0.5 } }],
    [
      'a missing count',
      { type: 'languageServer', comparison: { ...COMPARED, resolved: undefined } },
    ],
    ['text for the banner', { type: 'languageServer', comparison: { ...COMPARED, text: '<b>' } }],
    ['an extra field', { type: 'languageServer', comparison: COMPARED, document: null }],
    [
      'complete as a string',
      { type: 'languageServer', comparison: { ...COMPARED, complete: 'true' } },
    ],
  ])('rejects %s', (_name, message) => {
    expect(isHostToWebviewMessage(message)).toBe(false);
  });

  it('is a message from the host only', () => {
    expect(isWebviewToHostMessage({ type: 'languageServer', comparison: COMPARED })).toBe(false);
  });
});
