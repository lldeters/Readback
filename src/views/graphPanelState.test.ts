import { describe, expect, it } from 'vitest';
import {
  EMPTY_GRAPH_MESSAGE,
  MAX_COPY_TEXT_LENGTH,
  type GraphPanelState,
  type SetGraphMessage,
} from '../shared/webviewProtocol';
import {
  CLOSED_PANEL_STATE,
  MAX_RECORDED_ENTRIES,
  handleWebviewMessage,
  hiddenPanelState,
  openedPanelState,
} from './graphPanelState';

function readyState(): GraphPanelState {
  return handleWebviewMessage(openedPanelState(), { type: 'ready' }).state;
}

describe('panel states', () => {
  it('starts closed and empty', () => {
    expect(CLOSED_PANEL_STATE).toEqual({
      open: false,
      ready: false,
      workerReady: false,
      workerRoundTripMs: undefined,
      cspViolations: [],
      errors: [],
      layouts: 0,
      lastLayout: undefined,
      shownLayout: undefined,
      viewState: undefined,
      banners: undefined,
    });
    expect(Object.isFrozen(CLOSED_PANEL_STATE)).toBe(true);
  });

  it('opens without any report from the page', () => {
    expect(openedPanelState()).toEqual({ ...CLOSED_PANEL_STATE, open: true });
  });
});

describe('handleWebviewMessage', () => {
  it('records readiness and tells that the page loaded, which then gets what the panel shows', () => {
    const outcome = handleWebviewMessage(openedPanelState(), { type: 'ready' });
    expect(outcome.loaded).toBe(true);
    expect(outcome.request).toBeUndefined();
    expect(outcome.state.ready).toBe(true);
    expect(outcome.log.level).toBe('debug');
  });

  it('forgets the previous worker and layout results when the page reloads', () => {
    const withWorker = handleWebviewMessage(readyState(), {
      type: 'workerReady',
      roundTripMs: 4,
    }).state;
    const laidOut = handleWebviewMessage(withWorker, {
      type: 'layoutDone',
      layoutMs: 12,
      cached: false,
    }).state;
    const reloaded = handleWebviewMessage(laidOut, { type: 'ready' }).state;
    expect(reloaded.workerReady).toBe(false);
    expect(reloaded.workerRoundTripMs).toBeUndefined();
    expect(reloaded.lastLayout).toBeUndefined();
    // The count goes on, so that a test can wait for the reloaded page's next layout.
    expect(reloaded.layouts).toBe(1);
    const next = handleWebviewMessage(reloaded, { type: 'layoutDone', layoutMs: 0, cached: true });
    expect(next.state.layouts).toBe(2);
  });

  it('marks the page of a hidden panel as gone and keeps the history', () => {
    const working = handleWebviewMessage(readyState(), { type: 'workerReady', roundTripMs: 3 });
    const laidOut = handleWebviewMessage(working.state, {
      type: 'layoutDone',
      layoutMs: 7,
      cached: false,
    }).state;
    const failed = handleWebviewMessage(laidOut, { type: 'error', message: 'x' }).state;
    expect(hiddenPanelState(failed)).toEqual({
      ...failed,
      ready: false,
      workerReady: false,
      workerRoundTripMs: undefined,
    });
    expect(hiddenPanelState(failed)).toMatchObject({ open: true, layouts: 1, errors: ['x'] });
  });

  it('counts layouts and keeps the last report', () => {
    let state = readyState();
    state = handleWebviewMessage(state, {
      type: 'layoutDone',
      layoutMs: 830.4,
      cached: false,
      firstViewMs: 1210,
      longTasks: [55, 61],
    }).state;
    const outcome = handleWebviewMessage(state, { type: 'layoutDone', layoutMs: 0, cached: true });
    expect(outcome.state.layouts).toBe(2);
    expect(outcome.state.lastLayout).toEqual({ layoutMs: 0, cached: true });
    expect(outcome.log).toEqual({
      level: 'debug',
      message: 'Graph view: laid out from the layout cache.',
    });
    expect(state.lastLayout).toEqual({
      layoutMs: 830.4,
      cached: false,
      firstViewMs: 1210,
      longTasks: [55, 61],
    });
    expect(
      handleWebviewMessage(readyState(), { type: 'layoutDone', layoutMs: 8.25, cached: false }).log
        .message,
    ).toBe('Graph view: laid out in 8.3 ms.');
  });

  it('keeps the first layout of the shown document, on any page', () => {
    const shown: SetGraphMessage = { ...EMPTY_GRAPH_MESSAGE, serial: 4 };
    const done = (serial: number | undefined, cached: boolean) => ({
      type: 'layoutDone',
      layoutMs: cached ? 0 : 12,
      cached,
      ...(serial === undefined ? {} : { serial }),
    });
    // A late layout of document 3, then the first of document 4, then a reload lays 4 out again.
    let state = handleWebviewMessage(readyState(), done(3, true), shown).state;
    expect(state.shownLayout).toBeUndefined();
    state = handleWebviewMessage(state, done(4, false), shown).state;
    state = handleWebviewMessage(state, { type: 'ready' }, shown).state;
    state = handleWebviewMessage(state, done(4, true), shown).state;
    expect(state.shownLayout).toEqual({ layoutMs: 12, cached: false, serial: 4 });
    expect(state.lastLayout).toEqual({ layoutMs: 0, cached: true, serial: 4 });
    expect(state.layouts).toBe(3);
    // A document without a serial has no first layout to record.
    expect(handleWebviewMessage(state, done(undefined, false)).state.shownLayout).toBeUndefined();
  });

  it.each([
    { type: 'openNode', nodeId: 'py:m.f', focusEditor: false },
    { type: 'requestView', view: 'callGraph', nodeId: 'py:m.f', hops: 3 },
    { type: 'navigate', direction: 'back' },
    { type: 'retry' },
    { type: 'selectInterpreter' },
    { type: 'openDiagnostic', index: 0 },
    { type: 'exportFile', format: 'svg', suggestedName: 'graph', data: '<svg/>' },
    { type: 'copyText', text: 'classDiagram' },
    { type: 'compareWithLanguageServer' },
    { type: 'openDiff', nodeId: 'py:m.A.old' },
  ])('hands $type to the panel controller', (message) => {
    const before = readyState();
    const outcome = handleWebviewMessage(before, message);
    expect(outcome.state).toBe(before);
    expect(outcome.request).toEqual(message);
    expect(outcome.loaded).toBeUndefined();
    expect(outcome.log).toEqual({
      level: 'debug',
      message: `Graph view: the page asks for '${message.type}'.`,
    });
  });

  it('records the banners a page in test mode reports, and forgets them with the page', () => {
    const reported = handleWebviewMessage(readyState(), {
      type: 'banners',
      banners: ['failure:timeout', 'diagnostic:syntax-error'],
    });
    expect(reported.request).toBeUndefined();
    expect(reported.state.banners).toEqual(['failure:timeout', 'diagnostic:syntax-error']);
    expect(hiddenPanelState(reported.state).banners).toBeUndefined();
    expect(handleWebviewMessage(reported.state, { type: 'ready' }).state.banners).toBeUndefined();
  });

  it('records the view state a page in test mode reports, and forgets it with the page', () => {
    const filters = {
      showPrivate: true,
      showDunder: false,
      hiddenEdgeKinds: ['calls'],
      minConfidence: 'inferred',
      changedOnly: false,
    } as const;
    const ready = handleWebviewMessage(openedPanelState(), { type: 'ready' }).state;
    const reported = handleWebviewMessage(ready, {
      type: 'viewState',
      filters,
      viewport: { x: 1, y: 2, zoom: 0.5 },
    });
    expect(reported.request).toBeUndefined();
    expect(reported.log.level).toBe('debug');
    expect(reported.state.viewState).toEqual({ filters, viewport: { x: 1, y: 2, zoom: 0.5 } });
    // A hidden panel's page is gone, and so is what it reported; a reloaded page starts over.
    expect(hiddenPanelState(reported.state).viewState).toBeUndefined();
    expect(handleWebviewMessage(reported.state, { type: 'ready' }).state.viewState).toBeUndefined();
  });

  it('records a working layout worker', () => {
    const outcome = handleWebviewMessage(readyState(), { type: 'workerReady', roundTripMs: 12.6 });
    expect(outcome.state).toMatchObject({ workerReady: true, workerRoundTripMs: 12.6 });
    expect(outcome.request).toBeUndefined();
    expect(outcome.log).toEqual({
      level: 'info',
      message: 'Graph view: layout worker ready (round trip 13 ms).',
    });
  });

  it('shows sub-10 ms round trips with one decimal', () => {
    const outcome = handleWebviewMessage(readyState(), { type: 'workerReady', roundTripMs: 2.345 });
    expect(outcome.log.message).toContain('round trip 2.3 ms');
  });

  it('records a failed layout worker as an error', () => {
    const working = handleWebviewMessage(readyState(), { type: 'workerReady', roundTripMs: 3 });
    const outcome = handleWebviewMessage(working.state, {
      type: 'workerError',
      message: 'The layout worker did not answer within 5000 ms.',
    });
    expect(outcome.state.workerReady).toBe(false);
    expect(outcome.state.workerRoundTripMs).toBeUndefined();
    expect(outcome.state.errors).toEqual([
      'Layout worker: The layout worker did not answer within 5000 ms.',
    ]);
    expect(outcome.log.level).toBe('error');
  });

  it('records CSP violations and logs them as warnings', () => {
    const outcome = handleWebviewMessage(readyState(), {
      type: 'cspViolation',
      directive: 'style-src-elem',
      blockedUri: 'https://example.com/x.css',
    });
    expect(outcome.state.cspViolations).toEqual([
      { directive: 'style-src-elem', blockedUri: 'https://example.com/x.css' },
    ]);
    expect(outcome.log).toEqual({
      level: 'warn',
      message:
        'Graph view: the Content Security Policy blocked https://example.com/x.css (style-src-elem).',
    });
  });

  it('describes inline violations, which have no blocked URI', () => {
    const outcome = handleWebviewMessage(readyState(), {
      type: 'cspViolation',
      directive: 'script-src-elem',
      blockedUri: '',
    });
    expect(outcome.log.message).toContain('blocked a resource (script-src-elem)');
  });

  it('records errors from the page', () => {
    const outcome = handleWebviewMessage(readyState(), { type: 'error', message: 'TypeError: x' });
    expect(outcome.state.errors).toEqual(['TypeError: x']);
    expect(outcome.log).toEqual({ level: 'error', message: 'Graph view: TypeError: x' });
  });

  it('keeps page text on one log line', () => {
    const outcome = handleWebviewMessage(readyState(), {
      type: 'error',
      message: 'first\n[error] forged line\r third',
    });
    expect(outcome.log.message).toBe('Graph view: first [error] forged line third');
    // The recorded state keeps the original text.
    expect(outcome.state.errors).toEqual(['first\n[error] forged line\r third']);
  });

  it('bounds the recorded entries', () => {
    let state = readyState();
    for (let index = 0; index < MAX_RECORDED_ENTRIES + 5; index++) {
      state = handleWebviewMessage(state, { type: 'error', message: `error ${index}` }).state;
      state = handleWebviewMessage(state, {
        type: 'cspViolation',
        directive: 'img-src',
        blockedUri: `https://x/${index}`,
      }).state;
    }
    expect(state.errors).toHaveLength(MAX_RECORDED_ENTRIES);
    expect(state.errors[0]).toBe('error 0');
    expect(state.cspViolations).toHaveLength(MAX_RECORDED_ENTRIES);
  });

  it('never mutates the previous state', () => {
    const before = readyState();
    const snapshot = structuredClone(before);
    handleWebviewMessage(before, { type: 'error', message: 'x' });
    handleWebviewMessage(before, { type: 'cspViolation', directive: 'a', blockedUri: 'b' });
    expect(before).toEqual(snapshot);
  });

  it.each([
    ['null', null, 'null'],
    ['a string', 'ready', 'a string'],
    ['an array', [{ type: 'ready' }], 'an array'],
    ['an unknown type', { type: 'launchMissiles' }, 'type "launchMissiles"'],
    ['a missing type', { message: 'x' }, 'an object without a string type'],
    ['a negative round trip', { type: 'workerReady', roundTripMs: -1 }, 'type "workerReady"'],
    ['an oversized error', { type: 'error', message: 'x'.repeat(2001) }, 'type "error"'],
    ['an unknown key', { type: 'ready', extra: true }, 'type "ready"'],
    ['an openNode without an id', { type: 'openNode', focusEditor: false }, 'type "openNode"'],
    [
      'a layout report with a negative time',
      { type: 'layoutDone', layoutMs: -1, cached: false },
      'type "layoutDone"',
    ],
    [
      'a CSP report without a directive',
      { type: 'cspViolation', blockedUri: 'x' },
      'type "cspViolation"',
    ],
  ])('drops %s and logs a warning', (_name, message, description) => {
    const before = readyState();
    const outcome = handleWebviewMessage(before, message);
    expect(outcome.state).toBe(before);
    expect(outcome.request).toBeUndefined();
    expect(outcome.log).toEqual({
      level: 'warn',
      message: `Graph view: dropped an invalid message (${description}).`,
    });
  });

  // The page waits for exportDone, which names the format: an export the guard refuses is
  // answered as failed at once, so that the page and hearback._test.exportTo need not time out.
  it.each([
    [
      'an export whose name has a directory part',
      { type: 'exportFile', format: 'svg', suggestedName: '../g.svg', data: '<svg/>' },
      'exportFile',
      'svg',
    ],
    [
      'an export with an unknown key',
      { type: 'exportFile', format: 'json', suggestedName: 'g.json', data: '{}', extra: 1 },
      'exportFile',
      'json',
    ],
    [
      'a PNG export whose data is text',
      { type: 'exportFile', format: 'png', suggestedName: 'g.png', data: 'x' },
      'exportFile',
      'png',
    ],
    ['a copy without text', { type: 'copyText' }, 'copyText', 'mermaid'],
    [
      'a copy above the limit',
      { type: 'copyText', text: 'x'.repeat(MAX_COPY_TEXT_LENGTH + 1) },
      'copyText',
      'mermaid',
    ],
  ])('refuses %s and answers it as failed', (_name, message, type, format) => {
    const before = readyState();
    const outcome = handleWebviewMessage(before, message);
    expect(outcome.state).toBe(before);
    expect(outcome.request).toBeUndefined();
    expect(outcome.refusedExport).toEqual({ type, format });
    expect(outcome.log).toEqual({
      level: 'warn',
      message: `Graph view: dropped an invalid message (type "${type}") and answered that the export failed.`,
    });
  });

  it.each([
    ['an unknown format', { type: 'exportFile', format: 'pdf', suggestedName: 'g', data: '' }],
    ['no format', { type: 'exportFile', suggestedName: 'g.svg', data: '<svg/>' }],
    ['a format that is not text', { type: 'exportFile', format: ['svg'], data: '' }],
  ])('only logs an invalid export with %s, which no answer can name', (_name, message) => {
    const outcome = handleWebviewMessage(readyState(), message);
    expect(outcome.refusedExport).toBeUndefined();
    expect(outcome.log).toEqual({
      level: 'warn',
      message: 'Graph view: dropped an invalid message (type "exportFile").',
    });
  });

  it('does not echo long or multi-line types into the log', () => {
    const outcome = handleWebviewMessage(readyState(), { type: `a\nb${'c'.repeat(100)}` });
    expect(outcome.log.message).toBe(
      `Graph view: dropped an invalid message (type "a b${'c'.repeat(37)}").`,
    );
  });
});
