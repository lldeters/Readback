// The call graph page (WP22) on the engine's own snapshots (test_call_graph): every node a box, the
// unresolved target with its localized reason (P1-073), change markers from a compared document
// (P1-046), the hop control that asks the host for another k (requestView), the language-server
// comparison (WP24: its message, and the flags and texts of a merged document) and expanding a
// collapsed group.
import { fireEvent, screen } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import type { ChangeStatus, GraphDocument } from '../../src/shared/generated/graph';
import { MAX_HOPS, MIN_HOPS } from '../../src/shared/webviewProtocol';
import { HOP_CHOICES } from '../src/views/CallGraphView';
import { flowNode, laidOut } from './anatomy';
import { LANGUAGE_SERVER_POST, callGraphSnapshot, languageServerDocument } from './graph/fixtures';
import { renderCallGraph } from './views';

afterEach(() => {
  l10n.config({ contents: {} });
});

const PLACE_ORDER = 'py:shop.orders.place_order';
const CLIENT_POST = 'unresolved:py:shop.orders.place_order/client.post';

/** The rendered React Flow edge of a document edge. */
function flowEdge(container: HTMLElement, edgeId: string): SVGGElement {
  const element = container.querySelector<SVGGElement>(
    `.react-flow__edge[data-id="${edgeId.replaceAll('"', '\\"')}"]`,
  );
  if (element === null) {
    throw new Error(`${edgeId} is not rendered`);
  }
  return element;
}

function callEdge(source: string, target: string): string {
  return `e:calls:${source}->${target}`;
}

/**
 * The place_order call graph compared with a base: validate modified, total added, Client.__init__
 * deleted (a ghost), with the calls of place_order to them in the same status, and place_order
 * itself unchanged.
 */
function comparedDocument(): GraphDocument {
  const document = callGraphSnapshot('placeOrder');
  const nodes: Readonly<Record<string, ChangeStatus>> = {
    [PLACE_ORDER]: 'unchanged',
    'py:shop.pricing.validate': 'modified',
    'py:shop.pricing.total': 'added',
    'py:shop.client.Client.__init__': 'deleted',
  };
  for (const node of document.nodes) {
    const change = nodes[node.id];
    if (change !== undefined) {
      node.change = change;
    }
  }
  for (const edge of document.edges) {
    const change = nodes[edge.target];
    if (edge.source === PLACE_ORDER && edge.kind === 'calls' && change !== undefined) {
      edge.change = change;
    }
  }
  return document;
}

describe('CallGraphView', () => {
  it('draws every node of the engine snapshot as a box and every edge along its route', async () => {
    const document = callGraphSnapshot('placeOrder');
    const page = renderCallGraph(await laidOut(document, { hops: 2 }));
    for (const node of document.nodes) {
      expect(flowNode(page.container, node.id).querySelector('.graph-box')).not.toBeNull();
    }
    for (const edge of document.edges) {
      const path = flowEdge(page.container, edge.id).querySelector('.react-flow__edge-path');
      expect(path?.getAttribute('d')).toMatch(/^M[\d.-]+ [\d.-]+( L[\d.-]+ [\d.-]+)+$/);
      expect(path?.classList.contains(`elk-edge--${edge.kind}`)).toBe(true);
      expect(path?.classList.contains(`elk-edge--${edge.confidence}`)).toBe(true);
    }
    expect(page.flowErrors).toEqual([]);
  });

  // P1-073, P1-070: the reason of an unresolved call is visible, not only in a tooltip.
  it('shows why a call is unresolved below its label, in the display language', async () => {
    const english = renderCallGraph(await laidOut(callGraphSnapshot('placeOrder')));
    const box = flowNode(english.container, CLIENT_POST);
    const reason = [...box.querySelectorAll('.graph-box__reason')].map((line) => line.textContent);
    expect(reason.join(' ')).toBe(
      'client.post() needs type-aware resolution, which is turned off (hearback.engine.useJedi).',
    );
    expect(reason.length).toBeGreaterThan(1);
    expect(box.querySelector('.graph-box')?.classList.contains('is-unresolved')).toBe(true);
    expect(box.getAttribute('aria-label')).toContain('needs type-aware resolution');
    english.unmount();

    l10n.config({ contents: german });
    const page = renderCallGraph(await laidOut(callGraphSnapshot('placeOrder')));
    const lines = [...flowNode(page.container, CLIENT_POST).querySelectorAll('.graph-box__reason')];
    const key =
      '{receiver}.{method}() needs type-aware resolution, which is turned off (hearback.engine.useJedi).';
    expect(lines.map((line) => line.textContent).join(' ')).toBe(
      german[key].replace('{receiver}', 'client').replace('{method}', 'post'),
    );
  });

  it('marks external packages and exception classes with their own icons', async () => {
    const page = renderCallGraph(await laidOut(callGraphSnapshot('placeOrder')));
    const json = flowNode(page.container, 'py:json');
    expect(json.querySelector('.graph-box')?.getAttribute('title')).toBe('json\njson.dumps');
    const icons = (nodeId: string) =>
      [...flowNode(page.container, nodeId).querySelectorAll('svg.icon--kind path')]
        .map((path) => path.getAttribute('d'))
        .join(' ');
    expect(icons('py:json')).not.toBe(icons('py:shop.pricing.total'));
    expect(icons('py:builtins.ValueError')).not.toBe(icons('py:json'));
  });

  // P1-046: change markers in the call graph.
  it('marks added, modified and deleted functions and calls of a compared document', async () => {
    const page = renderCallGraph(await laidOut(comparedDocument()));
    const symbols: [string, ChangeStatus, string][] = [
      ['py:shop.pricing.total', 'added', '+'],
      ['py:shop.pricing.validate', 'modified', '~'],
      ['py:shop.client.Client.__init__', 'deleted', '−'],
    ];
    for (const [nodeId, change, symbol] of symbols) {
      const box = flowNode(page.container, nodeId).querySelector('.graph-box');
      expect(box?.classList.contains(`change--${change}`)).toBe(true);
      const mark = box?.querySelector('.change-mark');
      expect(mark?.querySelector('[aria-hidden="true"]')?.textContent).toBe(symbol);
      expect(mark?.querySelector('.visually-hidden')?.textContent).toBe(change);

      const edge = flowEdge(page.container, callEdge(PLACE_ORDER, nodeId));
      const path = edge.querySelector('.react-flow__edge-path');
      expect(path?.classList.contains(`change--${change}`)).toBe(true);
      // The line style of the status runs beside the line, whose dashes stay the confidence's.
      expect(edge.querySelector(`.elk-edge__change.change--${change}`)?.getAttribute('d')).toBe(
        path?.getAttribute('d'),
      );
      expect(path?.getAttribute('marker-end')).toBe(`url(#hearback-arrow-${change})`);
      expect(edge.getAttribute('aria-label')).toContain(change === 'deleted' ? 'deleted' : change);
    }
    // Unchanged items show no status.
    const unchanged = flowNode(page.container, PLACE_ORDER).querySelector('.graph-box');
    expect(unchanged?.className).not.toMatch(/change--/);
    expect(unchanged?.querySelector('.change-mark')?.textContent).toBe('');
    const plain = flowEdge(page.container, callEdge(PLACE_ORDER, 'py:json'));
    expect(plain.querySelector('.elk-edge__change')).toBeNull();
    expect(plain.querySelector('.react-flow__edge-path')?.getAttribute('marker-end')).toBe(
      'url(#hearback-arrow)',
    );
    // Every arrowhead the edges refer to is defined once on the page.
    for (const marker of ['', '-added', '-modified', '-deleted']) {
      expect(page.container.querySelectorAll(`marker#hearback-arrow${marker}`)).toHaveLength(1);
    }
  });

  it('offers every number of call levels and shows the k the graph was derived with', async () => {
    const page = renderCallGraph(await laidOut(callGraphSnapshot('placeOrder'), { hops: 2 }));
    const control = screen.getByRole<HTMLSelectElement>('combobox', { name: 'Call levels' });
    expect(HOP_CHOICES).toEqual(
      Array.from({ length: MAX_HOPS - MIN_HOPS + 1 }, (_, offset) => MIN_HOPS + offset),
    );
    expect(
      [...control.querySelectorAll('option')].map((option) => Number(option.textContent)),
    ).toEqual(HOP_CHOICES);
    expect(control.value).toBe('2');
    expect(page.requests).toEqual([]);
  });

  it('asks the host for the call graph with the hops the user chooses (requestView)', async () => {
    const document = callGraphSnapshot('placeOrder');
    const page = renderCallGraph(await laidOut(document, { hops: 2, anchor: PLACE_ORDER }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Call levels' }), {
      target: { value: '3' },
    });
    expect(page.requests).toEqual([{ view: 'callGraph', nodeId: PLACE_ORDER, hops: 3 }]);
    // The choice becomes the view's k, which the next layout shows.
    expect(page.changes).toEqual([{ hops: 3 }]);
    page.show(await laidOut(document, { hops: 3, anchor: PLACE_ORDER }));
    expect(screen.getByRole<HTMLSelectElement>('combobox', { name: 'Call levels' }).value).toBe(
      '3',
    );

    // Choosing the shown k again asks for nothing.
    fireEvent.change(screen.getByRole('combobox', { name: 'Call levels' }), {
      target: { value: '3' },
    });
    expect(page.requests).toHaveLength(1);
  });

  it('asks for the call graph of the focused symbol when no panel target names one', async () => {
    const document = callGraphSnapshot('retryingGet');
    const page = renderCallGraph(await laidOut(document, { hops: 2 }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Call levels' }), {
      target: { value: '1' },
    });
    expect(page.requests).toEqual([
      { view: 'callGraph', nodeId: 'py:retrying_client.RetryingClient.get', hops: 1 },
    ]);
  });

  it('asks the host to compare the call graph with the language server', async () => {
    const page = renderCallGraph(await laidOut(callGraphSnapshot('placeOrder')));
    fireEvent.click(screen.getByRole('button', { name: 'Compare with language server' }));
    expect(page.comparisons).toEqual(['compareWithLanguageServer']);
    expect(page.requests).toEqual([]);
  });

  // P1-071: what the language server reports only, and what it does not report, is flagged.
  it("flags the language server's disagreements on the edges and names every result", async () => {
    const page = renderCallGraph(await laidOut(languageServerDocument()));
    const labels = (container: HTMLElement) =>
      [...container.querySelectorAll('.elk-edge__label')].map((label) => label.textContent);
    const aria = (edgeId: string) => flowEdge(page.container, edgeId).getAttribute('aria-label');
    const only = `ls:calls:${PLACE_ORDER}->${LANGUAGE_SERVER_POST}`;
    // One label for each disagreement; agreements are not drawn, the aria labels name them.
    expect(labels(page.container).sort()).toEqual([
      'language server only',
      'not in language server',
    ]);
    expect(aria(only)).toBe(
      'place_order calls post, inferred, reported only by the language server',
    );
    expect(aria(callEdge(PLACE_ORDER, 'py:shop.pricing.total'))).toBe(
      'place_order calls total, not reported by the language server',
    );
    expect(aria(callEdge(PLACE_ORDER, 'py:shop.pricing.validate'))).toBe(
      'place_order calls validate, confirmed by the language server',
    );
    expect(aria(callEdge(PLACE_ORDER, CLIENT_POST))).toContain('resolved by the language server');
    expect(aria(callEdge(PLACE_ORDER, 'py:json'))).toBe('place_order calls json, found by Jedi');
    // The node the language server added is a box like the others, inferred like its edge.
    const path = flowEdge(page.container, only).querySelector('.react-flow__edge-path');
    expect(path?.classList.contains('elk-edge--inferred')).toBe(true);
    expect(flowNode(page.container, LANGUAGE_SERVER_POST).textContent).toContain('post');
    page.unmount();

    l10n.config({ contents: german });
    const translated = renderCallGraph(await laidOut(languageServerDocument()));
    expect(labels(translated.container).sort()).toEqual(
      [german['language server only'], german['not in language server']].sort(),
    );
  });

  // Where the canvas makes its panels compact (GraphCanvas.test.tsx), the stylesheet shows the
  // button as an icon (ADR 017): the label stays its accessible name, and the title names it for
  // the pointer.
  it('names the comparison button by its label also where it shows only its icon', async () => {
    renderCallGraph(await laidOut(callGraphSnapshot('placeOrder')));
    const button = screen.getByRole('button', { name: 'Compare with language server' });
    expect(button.title).toBe('Compare with language server');
    expect(button.querySelector('svg.graph-panel__icon')?.getAttribute('aria-hidden')).toBe('true');
    expect(button.querySelector('.graph-panel__label')?.textContent).toBe(
      'Compare with language server',
    );
  });

  it('labels its controls in German', async () => {
    l10n.config({ contents: german });
    renderCallGraph(await laidOut(callGraphSnapshot('placeOrder')));
    expect(screen.getByRole('combobox', { name: german['Call levels'] })).toBeDefined();
    expect(screen.getByRole('button', { name: german['Compare with language server'] }).title).toBe(
      german['Compare with language server'],
    );
  });

  it('expands a collapsed group from its summary box', async () => {
    const document = callGraphSnapshot('retryingGet');
    // RetryingClient's methods, as a class node of the call graph would group them.
    document.nodes.push({
      id: 'py:retrying_client.RetryingClient',
      kind: 'class',
      label: 'RetryingClient',
    });
    for (const node of document.nodes) {
      if (node.kind === 'method' && node.id !== 'py:retrying_client.RetryingClient.get') {
        node.parent = 'py:retrying_client.RetryingClient';
      }
    }
    const group = 'py:retrying_client.RetryingClient';
    const page = renderCallGraph(await laidOut(document, { collapsed: { [group]: true } }));
    const summary = flowNode(page.container, group);
    expect(summary.querySelector('.graph-box.is-summary')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show the members of RetryingClient' }));
    expect(page.changes).toEqual([{ collapsed: { [group]: false } }]);
  });
});
