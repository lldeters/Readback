// The page side of the export (WP25): which actions the shown graph allows, the suggested file
// names, the messages to the host and their size limits, the status of each outcome.
import type { ElkNode } from 'elkjs/lib/elk-api';
import { describe, expect, it } from 'vitest';
import type { GraphDocument } from '../../../src/shared/generated/graph';
import {
  MAX_COPY_TEXT_LENGTH,
  MAX_EXPORT_PNG_BYTES,
  MAX_EXPORT_TEXT_LENGTH,
  isWebviewToHostMessage,
  type ExportFormat,
} from '../../../src/shared/webviewProtocol';
import {
  Exporter,
  availableActions,
  exportTitle,
  pngScaleWarning,
  suggestedFileName,
  type ExporterOptions,
} from '../../src/export/exporter';
import { pngSize, type PngOptions } from '../../src/export/png';
import { estimateFontWidth } from '../../src/export/textFit';
import { deriveGraph } from '../../src/graph/derive';
import { buildLayoutInput } from '../../src/graph/elk/buildLayoutInput';
import { estimateTextWidth } from '../../src/graph/measure';
import type { GraphLayoutSnapshot } from '../../src/layout/graphLayoutController';
import { DEFAULT_FILTERS } from '../../src/state/viewState';
import { laidOut, type DoneSnapshot } from '../anatomy';
import { FakeHost } from '../fakes';
import {
  anatomyDocument,
  controlFlowSnapshot,
  documentOf,
  edge,
  id,
  node,
} from '../graph/fixtures';
import { fakeStyleSource } from './fakeStyles';

const PNG_BYTES = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function fakePng(result: 'ok' | 'null' | 'huge' = 'ok'): PngOptions {
  return {
    createCanvas: () => ({
      getContext: () =>
        new Proxy(
          {},
          {
            get: () => () => undefined,
            set: () => true,
          },
        ) as never,
      toBlob: (callback) => {
        if (result === 'null') {
          callback(null);
        } else if (result === 'huge') {
          callback({
            arrayBuffer: () => Promise.resolve(new ArrayBuffer(MAX_EXPORT_PNG_BYTES + 1)),
          } as unknown as Blob);
        } else {
          callback(new Blob([new Uint8Array(PNG_BYTES)]));
        }
      },
    }),
    createPath: (d) => ({ d }) as unknown as Path2D,
  };
}

function exporterFor(host: FakeHost, options: Partial<ExporterOptions> = {}): Exporter {
  return new Exporter({
    host,
    styles: fakeStyleSource,
    measure: estimateFontWidth,
    png: fakePng(),
    ...options,
  });
}

/** A done snapshot without running ELK, for the exports that read the layout input only. */
function inputOnly(document: GraphDocument, maxNodes = 300): DoneSnapshot {
  const derived = deriveGraph({
    document,
    filters: DEFAULT_FILTERS,
    hops: 1,
    collapsed: {},
    maxNodes,
    anchor: document.focus,
  });
  const input = buildLayoutInput(derived, estimateTextWidth);
  const graph: ElkNode = { id: 'root' };
  return { status: 'done', document, derived, input, graph, cached: false };
}

describe('suggestedFileName', () => {
  it('names the symbol and the view', () => {
    expect(suggestedFileName('RetryingClient', 'classAnatomy', 'svg')).toBe(
      'RetryingClient-class-anatomy.svg',
    );
    expect(suggestedFileName(undefined, 'moduleGraph', 'mermaid')).toBe('module-graph.mmd');
    expect(suggestedFileName('get', 'stateMatrix', 'json')).toBe('get-state-matrix.json');
  });

  it('replaces path separators, controls and characters Windows forbids', () => {
    const name = suggestedFileName('../a\\b<c>:d"e|f?g*h\u0000i\u202Ej', 'callGraph', 'png');
    expect(name).toBe('_a_b_c__d_e_f_g_h_i_j-call-graph.png');
    expect(
      isWebviewToHostMessage({ type: 'exportFile', format: 'svg', suggestedName: name, data: '' }),
    ).toBe(true);
  });

  it('shortens long labels at whole characters', () => {
    const name = suggestedFileName('😀'.repeat(200), 'callGraph', 'svg');
    expect(Array.from(name.replace('-call-graph.svg', ''))).toHaveLength(80);
  });
});

describe('the name of the shown symbol', () => {
  it('is the function’s for a control flow, not its def line', async () => {
    const host = new FakeHost();
    const done = await laidOut(controlFlowSnapshot('retry'));
    await exporterFor(host).run('mermaid', done, undefined);
    expect(host.ofType('exportFile')[0]?.suggestedName).toBe(
      '_request_with_retry-control-flow.mmd',
    );
  });
});

describe('availableActions', () => {
  it('offers nothing without a graph and JSON only before the layout', async () => {
    expect(availableActions({ status: 'empty' })).toEqual(new Set());
    const done = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const pending: GraphLayoutSnapshot = {
      status: 'pending',
      document: done.document,
      derived: done.derived,
      input: done.input,
    };
    expect(availableActions(pending)).toEqual(new Set(['json']));
    expect(availableActions({ status: 'failed', document: done.document })).toEqual(
      new Set(['json']),
    );
    expect(availableActions(done)).toEqual(
      new Set(['json', 'svg', 'png', 'mermaid', 'copyMermaid']),
    );
  });

  it('offers no Mermaid for the state matrix', async () => {
    const done = await laidOut(
      { ...anatomyDocument(), view: 'stateMatrix' },
      { anchor: id('RetryingClient') },
    );
    expect(availableActions(done)).toEqual(new Set(['json', 'svg', 'png']));
  });
});

describe('Exporter', () => {
  it('posts an SVG of the shown graph with a suggested name', async () => {
    const host = new FakeHost();
    const done = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const exporter = exporterFor(host);
    await exporter.run('svg', done, undefined);
    const [message] = host.ofType('exportFile');
    expect(message?.format).toBe('svg');
    expect(message?.suggestedName).toBe('RetryingClient-class-anatomy.svg');
    expect(typeof message?.data === 'string' && message.data.startsWith('<?xml')).toBe(true);
    expect(isWebviewToHostMessage(message)).toBe(true);
    expect(exporter.getStatus().text).toBe('');
  });

  it('posts a PNG as a Uint8Array', async () => {
    const host = new FakeHost();
    const done = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    await exporterFor(host).run('png', done, undefined);
    const [message] = host.ofType('exportFile');
    expect(message?.format).toBe('png');
    expect(message?.data).toBeInstanceOf(Uint8Array);
    expect([...(message?.data as Uint8Array)]).toEqual(PNG_BYTES);
    expect(isWebviewToHostMessage(message)).toBe(true);
  });

  it('says so when the canvas cannot be encoded as PNG (toBlob gives null)', async () => {
    const host = new FakeHost();
    const done = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const exporter = exporterFor(host, { png: fakePng('null') });
    await exporter.run('png', done, undefined);
    expect(host.messages).toEqual([]);
    expect(exporter.getStatus().error).toBe(true);
    expect(exporter.getStatus().text).toContain('PNG image');
  });

  it('refuses a PNG above the protocol limit', async () => {
    const host = new FakeHost();
    const done = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const exporter = exporterFor(host, { png: fakePng('huge') });
    await exporter.run('png', done, undefined);
    expect(host.messages).toEqual([]);
    expect(exporter.getStatus().text).toBe('The PNG export is too large to save.');
  });

  it('refuses a text above the protocol limit', async () => {
    const host = new FakeHost();
    const document = documentOf([
      node('py:m.f', 'function', { label: 'x'.repeat(MAX_EXPORT_TEXT_LENGTH) }),
    ]);
    const exporter = exporterFor(host);
    await exporter.run('json', { status: 'failed', document }, undefined);
    expect(host.messages).toEqual([]);
    expect(exporter.getStatus().text).toBe('The JSON export is too large to save.');
  });

  it('posts the full document as JSON before the layout is done', async () => {
    const host = new FakeHost();
    const document = anatomyDocument();
    await exporterFor(host).run('json', { status: 'failed', document }, undefined);
    const [message] = host.ofType('exportFile');
    expect(message?.format).toBe('json');
    expect(message?.suggestedName).toBe('get-class-anatomy.json');
    expect(JSON.parse(message?.data as string)).toEqual(document);
  });

  it('saves Mermaid and copies it to the clipboard', async () => {
    const host = new FakeHost();
    const done = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const exporter = exporterFor(host);
    await exporter.run('mermaid', done, undefined);
    await exporter.run('copyMermaid', done, undefined);
    const [file] = host.ofType('exportFile');
    expect(file?.suggestedName).toBe('RetryingClient-class-anatomy.mmd');
    expect(String(file?.data).startsWith('classDiagram\n')).toBe(true);
    expect(host.ofType('copyText')).toEqual([{ type: 'copyText', text: file?.data }]);
    for (const message of host.messages) {
      expect(isWebviewToHostMessage(message)).toBe(true);
    }
  });

  it('warns where Mermaid renderers would refuse the diagram, and saves it', async () => {
    const host = new FakeHost();
    const nodes = Array.from({ length: 600 }, (_, position) =>
      node(`py:m.f${String(position)}`, 'function'),
    );
    const edges = nodes.slice(1).map((target) => edge('calls', 'py:m.f0', target.id));
    const snapshot = inputOnly({ ...documentOf(nodes, edges), focus: 'py:m.f0' }, 5000);
    const exporter = exporterFor(host);
    await exporter.run('mermaid', snapshot, undefined);
    expect(host.ofType('exportFile')).toHaveLength(1);
    expect(exporter.getStatus()).toMatchObject({ error: true });
    expect(exporter.getStatus().text).toContain('500 edges');
    // The warning stays with the host's answer, for the file and for the clipboard.
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'saved' });
    expect(exporter.getStatus()).toMatchObject({ error: true });
    expect(exporter.getStatus().text).toMatch(
      /^Saved the Mermaid export\. Mermaid renderers .*500 edges\.$/,
    );
    await exporter.run('copyMermaid', snapshot, undefined);
    expect(exporter.getStatus().text).toContain('500 edges');
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'copied' });
    expect(exporter.getStatus().text).toMatch(
      /^Copied the Mermaid diagram to the clipboard\. Mermaid renderers .*500 edges\.$/,
    );
    // An answer without a warned export shows no warning.
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'copied' });
    expect(exporter.getStatus()).toMatchObject({
      text: 'Copied the Mermaid diagram to the clipboard.',
      error: false,
    });
  });

  it('keeps each warning with the export it belongs to', async () => {
    const host = new FakeHost();
    const nodes = Array.from({ length: 600 }, (_, position) =>
      node(`py:m.f${String(position)}`, 'function'),
    );
    const edges = nodes.slice(1).map((target) => edge('calls', 'py:m.f0', target.id));
    const large = inputOnly({ ...documentOf(nodes, edges), focus: 'py:m.f0' }, 5000);
    const small = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const exporter = exporterFor(host);
    // A warned Mermaid file waits in its save dialog; a second export while it is open is
    // cancelled by the host, and a copy of a small diagram has no warning.
    await exporter.run('mermaid', large, undefined);
    await exporter.run('svg', small, undefined);
    exporter.done({ type: 'exportDone', format: 'svg', outcome: 'cancelled' });
    await exporter.run('copyMermaid', small, undefined);
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'copied' });
    expect(exporter.getStatus().text).toBe('Copied the Mermaid diagram to the clipboard.');
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'saved' });
    expect(exporter.getStatus().text).toMatch(/^Saved the Mermaid export\. Mermaid renderers/);
    // A later Mermaid file without a warning shows none.
    await exporter.run('mermaid', small, undefined);
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'saved' });
    expect(exporter.getStatus()).toMatchObject({ text: 'Saved the Mermaid export.', error: false });
  });

  it('keeps the warning with a file in its save dialog when a second one of its format is posted', async () => {
    const host = new FakeHost();
    const nodes = Array.from({ length: 600 }, (_, position) =>
      node(`py:m.f${String(position)}`, 'function'),
    );
    const edges = nodes.slice(1).map((target) => edge('calls', 'py:m.f0', target.id));
    const large = inputOnly({ ...documentOf(nodes, edges), focus: 'py:m.f0' }, 5000);
    const small = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const exporter = exporterFor(host);
    // A: a warned Mermaid file waits in its save dialog. B: a small one, which the host cancels at
    // once, since A's dialog is open. A is saved with its own warning.
    await exporter.run('mermaid', large, undefined);
    await exporter.run('mermaid', small, undefined);
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'cancelled' });
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'saved' });
    expect(exporter.getStatus()).toMatchObject({ error: true });
    expect(exporter.getStatus().text).toMatch(/^Saved the Mermaid export\. Mermaid renderers/);
    // C: a small Mermaid file waits in its save dialog. D: a warned one, which the host cancels.
    // C is saved without D's warning.
    await exporter.run('mermaid', small, undefined);
    await exporter.run('mermaid', large, undefined);
    expect(exporter.getStatus().text).toMatch(/^Mermaid renderers/);
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'cancelled' });
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'saved' });
    expect(exporter.getStatus()).toMatchObject({ text: 'Saved the Mermaid export.', error: false });
    // Each answer belongs to one export: a further answer finds none and shows no warning.
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'saved' });
    expect(exporter.getStatus()).toMatchObject({ text: 'Saved the Mermaid export.', error: false });
    expect(host.ofType('exportFile')).toHaveLength(4);
  });

  it('keeps the warning of a waiting file when a copy fails, and of a copy when a file fails', async () => {
    const host = new FakeHost();
    const nodes = Array.from({ length: 600 }, (_, position) =>
      node(`py:m.f${String(position)}`, 'function'),
    );
    const edges = nodes.slice(1).map((target) => edge('calls', 'py:m.f0', target.id));
    const large = inputOnly({ ...documentOf(nodes, edges), focus: 'py:m.f0' }, 5000);
    const small = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const exporter = exporterFor(host);
    // A warned Mermaid file waits in its save dialog while a small copy fails: the clipboard
    // answers at once, so the failure is the copy's.
    await exporter.run('mermaid', large, undefined);
    await exporter.run('copyMermaid', small, undefined);
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'failed' });
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'saved' });
    expect(exporter.getStatus().text).toMatch(/^Saved the Mermaid export\. Mermaid renderers/);
    // A small file fails while no copy waits; a warned copy keeps its warning.
    await exporter.run('mermaid', small, undefined);
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'failed' });
    await exporter.run('copyMermaid', large, undefined);
    exporter.done({ type: 'exportDone', format: 'mermaid', outcome: 'copied' });
    expect(exporter.getStatus().text).toMatch(
      /^Copied the Mermaid diagram to the clipboard\. Mermaid renderers/,
    );
  });

  it('says when a PNG is scaled down below the size of the graph', async () => {
    const host = new FakeHost();
    // 700 callees of one function lie below each other, far more than 16,384 px.
    const nodes = Array.from({ length: 701 }, (_, position) =>
      node(`py:m.f${String(position)}`, 'function'),
    );
    const edges = nodes.slice(1).map((target) => edge('calls', 'py:m.f0', target.id));
    const done = await laidOut(
      { ...documentOf(nodes, edges), focus: 'py:m.f0' },
      { anchor: 'py:m.f0', maxNodes: 5000 },
    );
    const exporter = exporterFor(host);
    const list = exporter.displayList(done, undefined);
    const { scale } = pngSize(list.width, list.height);
    expect(scale).toBeLessThan(1);
    await exporter.run('png', done, undefined);
    expect(host.ofType('exportFile')).toHaveLength(1);
    const percent = String(Math.floor(scale * 100));
    const note = `The PNG image is scaled down to ${percent}% of the graph.`;
    expect(exporter.getStatus().text).toContain(note);
    exporter.done({ type: 'exportDone', format: 'png', outcome: 'saved' });
    expect(exporter.getStatus().text).toMatch(/^Saved the PNG export\. The PNG image is scaled/);
    expect(exporter.getStatus().text).toContain(note);
  });

  it('does not copy a diagram above the clipboard limit', async () => {
    const host = new FakeHost();
    const label = 'n'.repeat(5000);
    const nodes = Array.from({ length: 220 }, (_, position) =>
      node(`py:m.f${String(position)}`, 'function', { label: `${label}${String(position)}` }),
    );
    const snapshot = inputOnly({ ...documentOf(nodes), focus: 'py:m.f0' }, 5000);
    const exporter = exporterFor(host);
    await exporter.run('copyMermaid', snapshot, undefined);
    expect(MAX_COPY_TEXT_LENGTH).toBeLessThan(220 * 5000);
    expect(host.messages).toEqual([]);
    expect(exporter.getStatus().text).toContain('too large for the clipboard');
  });

  it('says why an action is not available', async () => {
    const host = new FakeHost();
    const exporter = exporterFor(host);
    await exporter.run('svg', { status: 'empty' }, undefined);
    expect(exporter.getStatus().text).toBe('There is no laid-out graph to export yet.');
    const matrix = await laidOut(
      { ...anatomyDocument(), view: 'stateMatrix' },
      { anchor: id('RetryingClient') },
    );
    await exporter.run('mermaid', matrix, undefined);
    expect(exporter.getStatus().text).toBe('The state matrix has no Mermaid diagram.');
    expect(host.messages).toEqual([]);
  });

  it('names the state matrix export after the class the details pane shows', async () => {
    const host = new FakeHost();
    const matrix = await laidOut(
      { ...anatomyDocument(), view: 'stateMatrix' },
      { anchor: id('RetryingClient') },
    );
    await exporterFor(host).run('svg', matrix, id('BaseClient.__init__'));
    const [message] = host.ofType('exportFile');
    expect(message?.suggestedName).toBe('BaseClient-state-matrix.svg');
    expect(String(message?.data)).toContain('Attribute accesses of BaseClient');
  });

  it('reports an unexpected error to the host log', async () => {
    const host = new FakeHost();
    const done = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const exporter = exporterFor(host, {
      styles: () => {
        throw new Error('no theme');
      },
    });
    await exporter.run('svg', done, undefined);
    expect(host.ofType('error')).toEqual([
      { type: 'error', message: 'Export as SVG: Error: no theme' },
    ]);
    expect(exporter.getStatus()).toMatchObject({ text: 'The SVG export failed.', error: true });
  });

  it('shows the host’s answer and tells subscribers', () => {
    const exporter = exporterFor(new FakeHost());
    let calls = 0;
    const unsubscribe = exporter.subscribe(() => {
      calls++;
    });
    const outcomes: [ExportFormat, 'saved' | 'copied' | 'cancelled' | 'failed', string][] = [
      ['svg', 'saved', 'Saved the SVG export.'],
      ['mermaid', 'copied', 'Copied the Mermaid diagram to the clipboard.'],
      ['png', 'cancelled', ''],
      ['json', 'failed', 'The JSON export failed. The Hearback log has the details.'],
    ];
    for (const [format, outcome, text] of outcomes) {
      exporter.done({ type: 'exportDone', format, outcome });
      expect(exporter.getStatus().text).toBe(text);
    }
    expect(exporter.getStatus().error).toBe(true);
    expect(calls).toBe(4);
    unsubscribe();
    exporter.done({ type: 'exportDone', format: 'svg', outcome: 'saved' });
    expect(calls).toBe(4);
  });
});

describe('pngScaleWarning', () => {
  it('speaks of PNGs drawn smaller than the graph only, in whole percent', () => {
    expect(pngScaleWarning(2)).toBeUndefined();
    expect(pngScaleWarning(1)).toBeUndefined();
    expect(pngScaleWarning(0.999)).toContain(' 99% ');
    expect(pngScaleWarning(0.042)).toContain(' 4% ');
    expect(pngScaleWarning(0.001)).toContain(' 1% ');
  });
});

describe('exportTitle', () => {
  it('names the view and the symbol', () => {
    expect(exportTitle('callGraph', 'get')).toBe('Call graph: get');
    expect(exportTitle('moduleGraph', undefined)).toBe('Module graph');
  });
});
