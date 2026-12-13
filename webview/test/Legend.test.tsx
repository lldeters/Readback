// The legend of the details pane (WP23, P1-108): every kind of node and edge the shown graph has is
// listed, with the line styles of its confidences, its change statuses and its import cycles, in
// English and German; nothing the graph does not show.
import { cleanup, render, screen, within } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import type { GraphDocument } from '../../src/shared/generated/graph';
import { Legend, legendContent } from '../src/components/Legend';
import { confidenceText, cycleKindText, edgeKindText, nodeKindText } from '../src/graph/aria';
import { laidOut, type AnatomyState } from './anatomy';
import {
  anatomyCasesDocument,
  anatomyDocument,
  callGraphSnapshot,
  controlFlowSnapshot,
  id,
  languageServerDocument,
  moduleGraphSnapshot,
} from './graph/fixtures';

afterEach(() => {
  l10n.config({ contents: {} });
});

async function renderLegend(document: GraphDocument, state: AnatomyState = {}) {
  const snapshot = await laidOut(document, state);
  render(<Legend content={legendContent(snapshot.derived, snapshot.input)} />);
  return snapshot;
}

function entries(name: string): string[] {
  return within(screen.getByRole('list', { name }))
    .getAllByRole('listitem')
    .map((item) => item.textContent);
}

const DOCUMENTS: readonly (readonly [string, () => GraphDocument])[] = [
  ['the class anatomy', anatomyDocument],
  ['the call graph', () => callGraphSnapshot('retryingGet')],
  ['the control flow', () => controlFlowSnapshot('retry')],
  ['the module graph', () => moduleGraphSnapshot('workspace')],
];

describe('the legend', () => {
  it.each(DOCUMENTS)('lists every kind of node and edge of %s (P1-108)', async (_name, make) => {
    const document = make();
    const { input } = await renderLegend(document);
    // Without the nodes the layout leaves out: the exits of the control flow that only returns
    // and raises reach.
    const drawn = document.nodes.filter((node) => input.omitted?.has(node.id) !== true);
    const nodeKinds = new Set(drawn.map((node) => node.kind));
    const edgeKinds = new Set(document.edges.map((edge) => edge.kind));
    expect(new Set(entries('Kinds of nodes'))).toEqual(
      new Set([...nodeKinds].map((kind) => nodeKindText(kind))),
    );
    expect(new Set(entries('Kinds of edges'))).toEqual(
      new Set([...edgeKinds].map((kind) => edgeKindText(kind))),
    );
    // Each confidence the edges have, with its line style.
    const confidences = new Set(document.edges.map((edge) => edge.confidence));
    const styles = entries('Line styles').filter((text) => text !== 'exception');
    expect(new Set(styles)).toEqual(new Set([...confidences].map((c) => confidenceText(c))));
    for (const confidence of confidences) {
      expect(
        screen
          .getByRole('list', { name: 'Line styles' })
          .querySelector(`.legend__line--${confidence}`),
      ).not.toBeNull();
    }
  });

  it('lists the kinds of edges without a sample line, since they are drawn alike', async () => {
    await renderLegend(callGraphSnapshot('placeOrder'));
    const kinds = screen.getByRole('list', { name: 'Kinds of edges' });
    expect(entries('Kinds of edges').length).toBeGreaterThan(1);
    expect(kinds.querySelector('svg')).toBeNull();
    expect(
      screen.getByText(
        'Edges of every kind are drawn alike; the details pane names the kind of each edge.',
      ),
    ).toBeDefined();
  });

  it('lists the kinds of import cycles with their marker', async () => {
    await renderLegend(moduleGraphSnapshot('workspace'));
    expect(entries('Import cycles')).toEqual([cycleKindText('hard'), cycleKindText('soft')]);
    const list = screen.getByRole('list', { name: 'Import cycles' });
    for (const kind of ['hard', 'soft']) {
      expect(list.querySelector(`.elk-edge__cycle--${kind}`)).not.toBeNull();
      expect(list.querySelector(`.elk-edge__cycle-mark--${kind} svg.icon--cycle`)).not.toBeNull();
    }
  });

  it('names the exception edges of the control flow', async () => {
    await renderLegend(controlFlowSnapshot('retry'));
    expect(entries('Line styles')).toContain('exception');
  });

  it('lists the change statuses of a compared graph, and nothing a plain one lacks', async () => {
    const document = anatomyDocument();
    await renderLegend(document);
    expect(screen.queryByRole('list', { name: 'Changes' })).toBeNull();
    expect(screen.queryByRole('list', { name: 'Import cycles' })).toBeNull();
    document.nodes = document.nodes.map((node) =>
      node.id === id('RetryingClient._send')
        ? { ...node, change: 'added' }
        : node.id === id('RetryingClient.get')
          ? { ...node, change: 'deleted' }
          : node,
    );
    await renderLegend(document);
    expect(entries('Changes')).toEqual(['+added', '−deleted']);
  });

  // P1-046: a collapsed card whose member changed shows a dot, not the ~ of its own modification.
  it('explains the mark of a collapsed group that hides changes', async () => {
    const document = anatomyCasesDocument();
    const point = 'py:anatomy_cases.Point';
    for (const node of document.nodes) {
      node.change = node.id === `${point}.norm` ? 'modified' : 'unchanged';
    }
    await renderLegend(document, { maxNodes: 50 });
    expect(entries('Changes')).toEqual(['•Changes inside a collapsed group']);
    const sample = screen.getByRole('list', { name: 'Changes' }).querySelector('.legend__change');
    expect(sample?.classList.contains('legend__change--inside')).toBe(true);
    cleanup();
    // Drawn, the modified member has its own entry, and no group hides a change.
    await renderLegend(document);
    expect(entries('Changes')).toEqual(['~modified']);
    cleanup();
    l10n.config({ contents: german });
    await renderLegend(document, { maxNodes: 50 });
    expect(entries(german.Changes)).toEqual([`•${german['Changes inside a collapsed group']}`]);
  });

  it('speaks German', async () => {
    l10n.config({ contents: german });
    await renderLegend(moduleGraphSnapshot('workspace'));
    expect(screen.getByRole('heading', { name: german.Legend })).toBeDefined();
    expect(entries(german['Kinds of nodes'])).toContain(german.Module);
    expect(entries(german['Import cycles'])).toEqual([
      german['Import cycle'],
      german['Import cycle through deferred or type-only imports'],
    ]);
  });
  it("explains the language server's flags when the call graph shows them (WP24)", async () => {
    await renderLegend(languageServerDocument());
    expect(entries('Language server')).toEqual([
      'language server onlyA call that only the language server reports',
      'not in language serverA call that the language server does not report',
    ]);
    cleanup();
    await renderLegend(callGraphSnapshot('placeOrder'));
    expect(screen.queryByRole('list', { name: 'Language server' })).toBeNull();
    cleanup();
    l10n.config({ contents: german });
    await renderLegend(languageServerDocument());
    expect(entries(german['Language server'])).toEqual([
      `${german['language server only']}${german['A call that only the language server reports']}`,
      `${german['not in language server']}${german['A call that the language server does not report']}`,
    ]);
  });
});
