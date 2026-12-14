import { act, fireEvent, screen, waitFor } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import type { GraphDocument } from '../../src/shared/generated/graph';
import { EMPTY_GRAPH_MESSAGE, isWebviewToHostMessage } from '../../src/shared/webviewProtocol';
import { MAX_REPORTED_LENGTH } from '../src/text';
import { renderApp } from './app';
import { DOCUMENT, bootData, fakeWorkerStarter, graphMessage, postFromHost } from './fakes';
import { controlFlowSnapshot, moduleGraphSnapshot } from './graph/fixtures';

const EMPTY_TITLE = 'No graph to show yet.';
const EMPTY_DETAIL = 'Hearback visualizations will appear here.';
/** A complete document without nodes, typed so that it follows the current graph schema. */
const EMPTY_DOCUMENT: GraphDocument = {
  schemaVersion: 2,
  view: 'classAnatomy',
  nodes: [],
  edges: [],
  diagnostics: [],
  meta: { engineVersion: '0.0.1', durationMs: 0 },
};

/** The empty state, a status message; the page's live regions are status messages too. */
function emptyState(): HTMLElement | null {
  return screen.queryByText(EMPTY_TITLE)?.closest<HTMLElement>('[role="status"]') ?? null;
}

afterEach(() => {
  l10n.config({ contents: {} });
  document.body.className = '';
});

describe('App', () => {
  it('announces itself with ready and starts no layout worker yet', async () => {
    const { host, starter } = renderApp();
    await act(async () => {
      await Promise.resolve();
    });
    expect(host.types()).toEqual(['ready']);
    expect(starter.workers).toHaveLength(0);
  });

  it('lays out a graph in the worker it starts and reports the layout', async () => {
    const { host, starter } = renderApp();
    act(() => {
      postFromHost(graphMessage());
    });
    await waitFor(() => {
      expect(host.types()).toEqual(['ready', 'workerReady', 'layoutDone']);
    });
    expect(starter.workers).toHaveLength(1);
    expect(host.ofType('workerReady')).toEqual([{ type: 'workerReady', roundTripMs: 40 }]);
    const [done] = host.ofType('layoutDone');
    expect(done).toMatchObject({ type: 'layoutDone', layoutMs: 12, cached: false });
    expect(done?.firstViewMs).toBeGreaterThanOrEqual(0);
    expect(isWebviewToHostMessage(done)).toBe(true);
  });

  it('takes the layout of the same document from the cache the second time', async () => {
    const { host, starter } = renderApp();
    act(() => {
      postFromHost(graphMessage());
    });
    await waitFor(() => {
      expect(host.ofType('layoutDone')).toHaveLength(1);
    });
    act(() => {
      postFromHost(graphMessage());
    });
    await waitFor(() => {
      expect(host.ofType('layoutDone')).toHaveLength(2);
    });
    expect(host.ofType('layoutDone')[1]).toEqual({ type: 'layoutDone', layoutMs: 0, cached: true });
    expect(starter.workers[0]?.posted.filter((message) => message.type === 'layout')).toHaveLength(
      1,
    );
  });

  it('starts and warms up the worker while the host is busy', async () => {
    const { host, starter } = renderApp();
    act(() => {
      postFromHost({ type: 'setBusy', busy: false });
    });
    expect(starter.workers).toHaveLength(0);
    act(() => {
      postFromHost({ type: 'setBusy', busy: true, progress: { done: 1, total: 4 } });
    });
    await waitFor(() => {
      expect(starter.workers[0]?.posted.map((message) => message.type)).toEqual(['warmUp']);
    });
    expect(host.types()).toEqual(['ready', 'workerReady']);
  });

  it('reports a worker that cannot start with a message the host accepts', async () => {
    const { host } = renderApp({ starter: fakeWorkerStarter({ failWith: 'x'.repeat(5000) }) });
    act(() => {
      postFromHost(graphMessage());
    });
    await waitFor(() => {
      expect(host.ofType('workerError')).toHaveLength(1);
    });
    const [report] = host.ofType('workerError');
    expect(report?.message).toHaveLength(MAX_REPORTED_LENGTH);
    expect(isWebviewToHostMessage(report)).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe(
      'Hearback could not display this view. See the Hearback log for details.',
    );
  });

  it('shows the error view and reports a layout that ELK rejects', async () => {
    const { host, starter } = renderApp({ starter: fakeWorkerStarter({ autoAnswer: false }) });
    act(() => {
      postFromHost(graphMessage());
    });
    await waitFor(() => {
      expect(starter.workers[0]?.last('layout')).toBeDefined();
    });
    const worker = starter.workers[0];
    const request = worker?.last('layout');
    act(() => {
      if (worker && request) {
        worker.answer(request, {
          type: 'failed',
          id: request.id,
          message: 'Every element must have an id.',
        });
      }
    });
    await waitFor(() => {
      expect(screen.getByRole('alert')).toBeTruthy();
    });
    expect(host.ofType('error')).toEqual([
      { type: 'error', message: 'The layout failed: Every element must have an id.' },
    ]);
  });

  it('says so when a graph is too large for ELK, in the l10n bundle language', async () => {
    l10n.config({
      contents: {
        'This graph is too large to lay out.': 'Dieser Graph ist zu groß für die Layoutberechnung.',
      },
    });
    const { host, starter } = renderApp({ starter: fakeWorkerStarter({ autoAnswer: false }) });
    act(() => {
      postFromHost(graphMessage());
    });
    await waitFor(() => {
      expect(starter.workers[0]?.last('layout')).toBeDefined();
    });
    const worker = starter.workers[0];
    const request = worker?.last('layout');
    act(() => {
      if (worker && request) {
        worker.answer(request, {
          type: 'failed',
          id: request.id,
          message: 'RangeError: Maximum call stack size exceeded',
          reason: 'tooLarge',
        });
      }
    });
    // Two functions: a lower hearback.graph.maxNodes would not make the graph smaller.
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(
        'Dieser Graph ist zu groß für die Layoutberechnung.',
      );
    });
    expect(host.ofType('error')).toEqual([
      { type: 'error', message: 'The layout failed: RangeError: Maximum call stack size exceeded' },
    ]);
  });

  it('suggests a lower maxNodes for a graph too large for ELK when that makes it smaller', async () => {
    const { starter } = renderApp({ starter: fakeWorkerStarter({ autoAnswer: false }) });
    // More nodes than the engine keeps at the lowest hearback.graph.maxNodes (500).
    const nodes = Array.from({ length: 501 }, (_, index) => ({
      id: `py:m.f${String(index)}`,
      kind: 'function' as const,
      label: `f${String(index)}`,
    }));
    act(() => {
      postFromHost(graphMessage({ ...DOCUMENT, nodes, edges: [], focus: 'py:m.f0' }));
    });
    await waitFor(() => {
      expect(starter.workers[0]?.last('layout')).toBeDefined();
    });
    const worker = starter.workers[0];
    const request = worker?.last('layout');
    act(() => {
      if (worker && request) {
        worker.answer(request, {
          type: 'failed',
          id: request.id,
          message: 'RangeError: Maximum call stack size exceeded',
          reason: 'tooLarge',
        });
      }
    });
    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toBe(
        'This graph is too large to lay out.' +
          'Lower the setting hearback.graph.maxNodes to show a smaller part of it.',
      );
    });
  });

  it('enters a large graph through the stand-in without selecting or taking the focus back', async () => {
    // Above 300 boxes React Flow renders only those in view; the fake layout puts them in a row,
    // so the first box, the one in the tab order, starts out of view (P1-115).
    const nodes = Array.from({ length: 400 }, (_, index) => ({
      id: `py:m.f${String(index)}`,
      kind: 'function' as const,
      label: `f${String(index)}`,
    }));
    const { container, host } = renderApp();
    act(() => {
      postFromHost(graphMessage({ ...DOCUMENT, nodes, edges: [], focus: 'py:m.f0' }));
    });
    await waitFor(() => {
      expect(host.ofType('layoutDone')).toHaveLength(1);
    });
    const stop = await waitFor(() => {
      const found = container.querySelector<HTMLElement>('.graph-canvas__tab-stop');
      expect(found).not.toBeNull();
      return found;
    });
    const zoomIn = screen.getByRole('button', { name: 'Zoom in' });
    // Tab onto the stand-in and on to the next control before the canvas brought the box in.
    act(() => {
      stop?.focus();
      zoomIn.focus();
    });
    await waitFor(() => {
      expect(container.querySelector('.react-flow__node[data-id="py:m.f0"]')).not.toBeNull();
    });
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    expect(document.activeElement).toBe(zoomIn);
    // Entering selects nothing, as Tab onto a rendered box does not.
    expect(container.querySelector('.react-flow__node.selected')).toBeNull();
  });

  it('shows the empty state over an accessible canvas', () => {
    renderApp();
    expect(screen.getByRole('main')).toBeTruthy();
    expect(emptyState()?.textContent).toBe(`${EMPTY_TITLE}${EMPTY_DETAIL}`);
    expect(screen.getByRole('application', { name: 'Graph canvas' })).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Graph controls' })).toBeTruthy();
  });

  it('offers keyboard-reachable zoom controls without the interactivity toggle', () => {
    renderApp();
    for (const name of ['Zoom in', 'Zoom out', 'Fit view']) {
      const button = screen.getByRole('button', { name });
      expect(button.tagName).toBe('BUTTON');
      expect(button.tabIndex).toBe(0);
    }
    expect(screen.queryByRole('button', { name: /interactiv/i })).toBeNull();
  });

  it('renders its texts through the l10n bundle', () => {
    l10n.config({
      contents: {
        [EMPTY_TITLE]: 'Noch kein Graph vorhanden.',
        [EMPTY_DETAIL]: 'Hier erscheinen die Visualisierungen von Hearback.',
        'Zoom in': 'Vergrößern',
        'Graph canvas': 'Graph-Zeichenfläche',
      },
    });
    renderApp();
    expect(screen.getByText('Noch kein Graph vorhanden.')).toBeTruthy();
    expect(screen.getByText('Hier erscheinen die Visualisierungen von Hearback.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Vergrößern' })).toBeTruthy();
    expect(screen.getByRole('application', { name: 'Graph-Zeichenfläche' })).toBeTruthy();
  });

  it('hides the empty state while a graph is set and shows it again for null', () => {
    renderApp();
    act(() => {
      postFromHost(graphMessage(EMPTY_DOCUMENT));
    });
    expect(emptyState()).toBeNull();
    act(() => {
      postFromHost(EMPTY_GRAPH_MESSAGE);
    });
    expect(emptyState()).not.toBeNull();
  });

  it('ignores messages that are not from the host protocol', () => {
    const { starter } = renderApp();
    act(() => {
      postFromHost({ ...EMPTY_GRAPH_MESSAGE, document: 'not a document' });
      postFromHost({ type: 'somethingElse' });
      postFromHost('setGraph');
    });
    expect(emptyState()).not.toBeNull();
    expect(starter.workers).toHaveLength(0);
  });

  it('accepts the messages of later views without acting on them', () => {
    const { host } = renderApp();
    act(() => {
      postFromHost({ type: 'highlight', nodeId: 'py:m.f' });
      postFromHost({ type: 'focusNode', nodeId: 'py:m.f' });
      postFromHost({ type: 'settings', settings: { maxNodes: 500, defaultHops: 3 } });
      postFromHost({ type: 'focusSearch' });
      postFromHost({ type: 'setBanner', banner: null });
      postFromHost({ type: 'exportDone', format: 'svg', outcome: 'saved' });
    });
    expect(host.types()).toEqual(['ready']);
    expect(emptyState()).not.toBeNull();
  });

  it('shows the call graph, the control flow and the module graph on pages of their own (WP22)', async () => {
    const { host, container } = renderApp();
    act(() => {
      postFromHost(graphMessage());
    });
    await waitFor(() => {
      expect(host.ofType('layoutDone')).toHaveLength(1);
    });
    // The call graph's hop control and comparison reach the host as valid requests.
    fireEvent.change(screen.getByRole('combobox', { name: 'Call levels' }), {
      target: { value: '4' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Compare with language server' }));
    expect(host.ofType('requestView')).toEqual([
      { type: 'requestView', view: 'callGraph', nodeId: 'py:m.f', hops: 4 },
    ]);
    expect(host.ofType('compareWithLanguageServer')).toEqual([
      { type: 'compareWithLanguageServer' },
    ]);
    for (const message of [
      ...host.ofType('requestView'),
      ...host.ofType('compareWithLanguageServer'),
    ]) {
      expect(isWebviewToHostMessage(message)).toBe(true);
    }
    // The choice is the view's k from now on.
    await waitFor(() => {
      expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Call levels' }).value).toBe(
        '4',
      );
    });

    const flow = controlFlowSnapshot('classify');
    act(() => {
      postFromHost(graphMessage(flow));
    });
    await waitFor(() => {
      expect(container.querySelectorAll('.flow-box')).toHaveLength(flow.nodes.length - 1);
    });
    expect(screen.queryByRole('combobox', { name: 'Call levels' })).toBeNull();

    const modules = moduleGraphSnapshot('workspace');
    act(() => {
      postFromHost(graphMessage(modules));
    });
    await waitFor(() => {
      expect(container.querySelectorAll('.module-box')).toHaveLength(
        modules.nodes.filter((node) => node.kind !== 'unresolved').length,
      );
    });
    expect(container.querySelectorAll('.flow-box')).toHaveLength(0);
    // The legend of the details pane explains the cycle marker.
    expect(screen.getByRole('list', { name: 'Import cycles' })).toBeTruthy();
    expect(host.ofType('error')).toEqual([]);
  });

  it('asks the host to compare a ghost with the working tree from the details pane (WP17)', async () => {
    const range = {
      file: '/work/m.py',
      start: { line: 4, character: 0 },
      end: { line: 6, character: 0 },
      revision: '0123456789abcdef0123456789abcdef01234567',
    };
    const document: GraphDocument = {
      ...DOCUMENT,
      nodes: DOCUMENT.nodes.map((node) =>
        node.id === 'py:m.f' ? { ...node, change: 'deleted' as const, range } : node,
      ),
    };
    const { host } = renderApp();
    act(() => {
      postFromHost(graphMessage(document));
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Compare with Working Tree' }));
    expect(host.ofType('openDiff')).toEqual([{ type: 'openDiff', nodeId: 'py:m.f' }]);
    expect(isWebviewToHostMessage(host.ofType('openDiff')[0])).toBe(true);
  });

  it('clicks a node for the tests only in test mode, and only a node it shows', async () => {
    const click = (nodeId: string) => ({
      type: 'test',
      action: { kind: 'clickNode', nodeId, focusEditor: true },
    });
    const production = renderApp();
    act(() => {
      postFromHost(graphMessage());
      postFromHost(click('py:m.f'));
    });
    expect(production.host.ofType('openNode')).toEqual([]);
    production.unmount();

    const tested = renderApp({ boot: bootData({ testMode: true }) });
    act(() => {
      postFromHost(graphMessage());
      postFromHost(click('py:m.missing'));
      postFromHost(click('py:m.f'));
    });
    await waitFor(() => {
      expect(tested.host.ofType('openNode')).toEqual([
        { type: 'openNode', nodeId: 'py:m.f', focusEditor: true },
      ]);
    });
    expect(DOCUMENT.nodes.map((node) => node.id)).toContain('py:m.f');
  });

  it('reports its banners in test mode only: a syntax error over the last graph (P1-025)', async () => {
    const shown = graphMessage();
    const broken = {
      ...shown,
      serial: 2,
      document: {
        ...EMPTY_DOCUMENT,
        view: DOCUMENT.view,
        diagnostics: [
          {
            severity: 'error' as const,
            code: 'syntax-error' as const,
            message: 'invalid syntax',
            args: { detail: 'invalid syntax' },
            range: {
              file: '/work/m.py',
              start: { line: 3, character: 0 },
              end: { line: 3, character: 1 },
            },
          },
        ],
      },
    };
    const production = renderApp();
    act(() => {
      postFromHost(shown);
      postFromHost(broken);
    });
    expect(production.host.ofType('banners')).toEqual([]);
    production.unmount();

    const { host, container } = renderApp({ boot: bootData({ testMode: true }) });
    await waitFor(() => {
      expect(host.ofType('banners').at(-1)).toEqual({ type: 'banners', banners: [] });
    });
    act(() => {
      postFromHost(shown);
    });
    await waitFor(() => {
      expect(container.querySelectorAll('.react-flow__node').length).toBeGreaterThan(0);
    });
    act(() => {
      postFromHost(broken);
      postFromHost({
        type: 'setBanner',
        banner: { kind: 'timeout', retry: 'rerun', selectInterpreter: false },
      });
    });
    await waitFor(() => {
      expect(host.ofType('banners').at(-1)).toEqual({
        type: 'banners',
        banners: ['failure:timeout', 'diagnostic:syntax-error'],
      });
    });
    // The last graph stays below the banners.
    expect(container.querySelectorAll('.react-flow__node').length).toBeGreaterThan(0);
    for (const message of host.ofType('banners')) {
      expect(isWebviewToHostMessage(message)).toBe(true);
    }
  });

  it('follows the VS Code theme with the React Flow color mode', async () => {
    document.body.className = 'vscode-light';
    const { container } = renderApp();
    const flow = container.querySelector('.react-flow');
    expect(flow?.classList.contains('light')).toBe(true);
    await act(async () => {
      document.body.className = 'vscode-dark';
      await Promise.resolve();
    });
    expect(flow?.classList.contains('dark')).toBe(true);
  });
});
