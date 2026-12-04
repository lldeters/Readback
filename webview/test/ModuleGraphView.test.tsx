// The module graph page (WP22) on the engine's own snapshots (test_module_graph): every module,
// package and external package a box, external packages collapsed until the user lists their
// names (P1-083), the cycle marker on every edge of an import cycle and the legend that explains it
// (P1-082), unresolved imports with their localized reason, change markers from a compared
// document (P1-046), expanding a collapsed package, and nested package boxes as a builder option.
import { fireEvent, screen, within } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import type { ChangeStatus, GraphDocument } from '../../src/shared/generated/graph';
import { ARROW_LENGTH, routeLength } from '../src/graph/edgeLabels';
import { MAX_EXTERNAL_NAMES } from '../src/graph/elk/buildModuleGraph';
import { flowNode, laidOut, withProps } from './anatomy';
import { moduleGraphSnapshot } from './graph/fixtures';
import { renderModuleGraph } from './views';

afterEach(() => {
  l10n.config({ contents: {} });
});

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

function importEdge(source: string, target: string): string {
  return `e:imports:py:${source}->py:${target}`;
}

/** The points of an SVG path of straight segments (M x y L x y ...). */
function pointsOf(path: string | null | undefined): { x: number; y: number }[] {
  return [...(path ?? '').matchAll(/[ML](-?[\d.]+) (-?[\d.]+)/g)].map((match) => ({
    x: Number(match[1]),
    y: Number(match[2]),
  }));
}

const RING = [importEdge('ring.a', 'ring.b'), importEdge('ring.b', 'ring.c')];
const RING_BACK = importEdge('ring.c', 'ring.a');
const SOFT = [importEdge('shop.audit', 'shop.orders'), importEdge('shop.orders', 'shop.audit')];

describe('ModuleGraphView', () => {
  it('draws every node of the engine snapshot as a box and every edge along its route', async () => {
    const document = moduleGraphSnapshot('workspace');
    const page = renderModuleGraph(await laidOut(document));
    for (const node of document.nodes) {
      expect(flowNode(page.container, node.id).querySelector('.graph-box')).not.toBeNull();
    }
    for (const node of document.nodes.filter((shown) => shown.kind !== 'unresolved')) {
      expect(flowNode(page.container, node.id).querySelector('.module-box')).not.toBeNull();
    }
    for (const edge of document.edges) {
      const path = flowEdge(page.container, edge.id).querySelector('.react-flow__edge-path');
      expect(path?.getAttribute('d')).toMatch(/^M[\d.-]+ [\d.-]+( L[\d.-]+ [\d.-]+)+$/);
      expect(path?.classList.contains('elk-edge--imports')).toBe(true);
      expect(path?.classList.contains(`elk-edge--${edge.confidence}`)).toBe(true);
    }
    expect(page.flowErrors).toEqual([]);
  });

  it('draws the one module of a single-file workspace', async () => {
    const page = renderModuleGraph(await laidOut(moduleGraphSnapshot('retryingClient')));
    const box = flowNode(page.container, 'py:retrying_client');
    expect(box.querySelector('.module-box .graph-box__label')?.textContent).toBe('retrying_client');
    expect(box.getAttribute('aria-label')).toBe('Module retrying_client');
    // No cycle, no legend.
    expect(screen.queryByRole('list', { name: 'Legend' })).toBeNull();
    expect(page.flowErrors).toEqual([]);
  });

  it('names modules, packages and external packages for screen readers', async () => {
    const page = renderModuleGraph(await laidOut(moduleGraphSnapshot('workspace')));
    const label = (nodeId: string) => flowNode(page.container, nodeId).getAttribute('aria-label');
    expect(label('py:shop.orders')).toBe('Module shop.orders');
    expect(label('py:shop')).toBe("Module shop, the package's __init__.py");
    expect(label('py:ring')).toBe('Package ring, namespace package');
    expect(label('py:json')).toBe('External package json, standard library');
    expect(label('py:requests')).toBe('External package requests, third party');
    // Import flags join the edge's sentence.
    expect(
      flowEdge(page.container, importEdge('shop.orders', 'shop.models')).getAttribute('aria-label'),
    ).toBe('shop.orders imports shop.models, only for type checking');
    expect(
      flowEdge(page.container, importEdge('plugins.loader', 'plugins.csv_export')).getAttribute(
        'aria-label',
      ),
    ).toBe('plugins.loader imports plugins.csv_export, dynamic, inferred');

    page.unmount();
    l10n.config({ contents: german });
    const translated = renderModuleGraph(await laidOut(moduleGraphSnapshot('workspace')));
    expect(flowNode(translated.container, 'py:json').getAttribute('aria-label')).toBe(
      `${german['External package']} json, ${german['standard library']}`,
    );
  });

  it('gives modules, packages, namespace packages and external packages icons of their own', async () => {
    const page = renderModuleGraph(await laidOut(moduleGraphSnapshot('workspace')));
    const icon = (nodeId: string) =>
      [...flowNode(page.container, nodeId).querySelectorAll('svg.icon--kind path')]
        .map(
          (path) =>
            `${String(path.getAttribute('d'))}${String(path.getAttribute('stroke-dasharray'))}`,
        )
        .join(' ');
    const icons = ['py:app', 'py:shop', 'py:ring', 'py:json'].map(icon);
    expect(new Set(icons).size).toBe(icons.length);
    expect(icon('py:shop.orders')).toBe(icon('py:app'));
    expect(icon('py:plugins')).toBe(icon('py:shop'));
  });

  // P1-083: json and os (stdlib) and requests (third party) appear as collapsed nodes.
  it('collapses each external package into one box that offers to list its names', async () => {
    const page = renderModuleGraph(await laidOut(moduleGraphSnapshot('workspace')));
    for (const [nodeId, name] of [
      ['py:json', 'json'],
      ['py:os', 'os'],
      ['py:requests', 'requests'],
    ] as const) {
      const box = flowNode(page.container, nodeId);
      expect(box.querySelector('.module-box__names')).toBeNull();
      const toggle = within(box).getByRole('button', {
        name: `Show the names imported from ${name}`,
      });
      expect(toggle.getAttribute('aria-expanded')).toBe('false');
      expect(box.querySelector('.module-box')?.getAttribute('title')).toContain(
        name === 'requests' ? 'third party' : 'standard library',
      );
    }
    // os.path collapses into os.
    expect(page.container.querySelector('.react-flow__node[data-id="py:os.path"]')).toBeNull();
    // Workspace modules have no toggle.
    expect(within(flowNode(page.container, 'py:app')).queryByRole('button')).toBeNull();
  });

  it('lists the names of an external package the user expands, and hides them again', async () => {
    const document = moduleGraphSnapshot('workspace');
    const page = renderModuleGraph(await laidOut(document));
    fireEvent.click(screen.getByRole('button', { name: 'Show the names imported from os' }));
    expect(page.changes).toEqual([{ collapsed: { 'py:os': false } }]);

    page.show(await laidOut(document, { collapsed: { 'py:os': false } }));
    const box = flowNode(page.container, 'py:os');
    expect([...box.querySelectorAll('.module-box__name')].map((name) => name.textContent)).toEqual([
      'os.path',
    ]);
    const toggle = within(box).getByRole('button', { name: 'Hide the names imported from os' });
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    // The box is as tall as the builder made it: the title line and one name.
    expect(box.querySelector('.module-box--expanded')).not.toBeNull();
    fireEvent.click(toggle);
    expect(page.changes).toEqual([
      { collapsed: { 'py:os': false } },
      { collapsed: { 'py:os': true } },
    ]);
  });

  it('lists at most MAX_EXTERNAL_NAMES names, then how many more there are', async () => {
    const names = Array.from(
      { length: MAX_EXTERNAL_NAMES + 3 },
      (_, index) => `json.n${String(index)}`,
    );
    const document = withProps(moduleGraphSnapshot('workspace'), 'py:json', (props) => {
      props.names = names;
    });
    const page = renderModuleGraph(await laidOut(document, { collapsed: { 'py:json': false } }));
    const rows = [...flowNode(page.container, 'py:json').querySelectorAll('.module-box__name')];
    expect(rows.map((row) => row.textContent)).toEqual([
      ...names.slice(0, MAX_EXTERNAL_NAMES),
      '3 more',
    ]);
    expect(rows.at(-1)?.classList.contains('module-box__more')).toBe(true);

    page.unmount();
    l10n.config({ contents: german });
    const translated = renderModuleGraph(
      await laidOut(document, { collapsed: { 'py:json': false } }),
    );
    expect(
      flowNode(translated.container, 'py:json').querySelector('.module-box__more')?.textContent,
    ).toBe(german['{count} more'].replace('{count}', '3'));
  });

  // P1-082: in a → b → c → a all three edges are cyclic, and the legend explains the marker.
  it('marks every edge of an import cycle with rails and the cycle mark', async () => {
    const page = renderModuleGraph(await laidOut(moduleGraphSnapshot('workspace')));
    for (const [edgeIds, kind, number] of [
      [[...RING, RING_BACK], 'hard', '1'],
      [SOFT, 'soft', '2'],
    ] as const) {
      for (const edgeId of edgeIds) {
        const edge = flowEdge(page.container, edgeId);
        const line = edge.querySelector('.react-flow__edge-path');
        expect(line?.classList.contains('elk-edge--cycle')).toBe(true);
        const rails = edge.querySelector(`.elk-edge__cycle.elk-edge__cycle--${kind}`);
        const gap = edge.querySelector('.elk-edge__cycle-gap');
        expect(rails?.getAttribute('d')).toBe(gap?.getAttribute('d'));
        // The rails stop where the arrowhead begins.
        const route = pointsOf(line?.getAttribute('d'));
        const railRoute = pointsOf(rails?.getAttribute('d'));
        expect(railRoute[0]).toEqual(route[0]);
        expect(routeLength(railRoute)).toBeCloseTo(routeLength(route) - ARROW_LENGTH, 5);
        expect(edge.getAttribute('aria-label')).toContain(
          kind === 'hard'
            ? `part of import cycle ${number}`
            : `part of import cycle ${number} through deferred or type-only imports`,
        );
      }
    }
    // A mark with the cycle's number on every edge of the ring, outside the edges' SVG. The soft
    // cycle's two edges run between the same two boxes, 48 px apart, with room for one mark only,
    // which stands for both.
    const marks = [...page.container.querySelectorAll('.elk-edge__cycle-mark')].filter(
      (mark) => !mark.classList.contains('cycle-legend__mark'),
    );
    expect(marks.map((mark) => mark.textContent).sort()).toEqual(['1', '1', '1', '2']);
    for (const mark of marks) {
      expect(mark.getAttribute('aria-hidden')).toBe('true');
      expect(mark.querySelector('svg.icon--cycle')).not.toBeNull();
      expect(mark.getAttribute('title')).toMatch(/^Import cycle [12]/);
    }
    // Edges outside a cycle have no marker.
    const plain = flowEdge(page.container, importEdge('app', 'json'));
    expect(plain.querySelector('.elk-edge__cycle')).toBeNull();
    expect(
      plain.querySelector('.react-flow__edge-path')?.classList.contains('elk-edge--cycle'),
    ).toBe(false);
    expect(plain.getAttribute('aria-label')).toBe('app imports json');
  });

  it('explains the cycle marker in a legend, for the kinds of cycle the graph shows', async () => {
    const document = moduleGraphSnapshot('workspace');
    renderModuleGraph(await laidOut(document)).unmount();
    const page = renderModuleGraph(await laidOut(document));
    const legend = screen.getByRole('list', { name: 'Legend' });
    const entries = within(legend).getAllByRole('listitem');
    expect(entries.map((entry) => entry.textContent)).toEqual([
      'Import cycle',
      'Import cycle through deferred or type-only imports',
    ]);
    // Each entry shows the marker as the edges draw it: the rails, the line and the mark.
    for (const [entry, kind] of [
      [entries[0], 'hard'],
      [entries[1], 'soft'],
    ] as const) {
      expect(entry?.querySelector(`.elk-edge__cycle--${kind}`)).not.toBeNull();
      expect(entry?.querySelector('.elk-edge__cycle-gap')).not.toBeNull();
      expect(entry?.querySelector(`.elk-edge__cycle-mark--${kind} svg.icon--cycle`)).not.toBeNull();
    }
    page.unmount();

    // Without the soft cycle's edges the legend has the hard cycle only; without cycles, none.
    const hardOnly: GraphDocument = {
      ...document,
      edges: document.edges.filter((edge) => !SOFT.includes(edge.id)),
    };
    const hard = renderModuleGraph(await laidOut(hardOnly));
    expect(
      within(screen.getByRole('list', { name: 'Legend' }))
        .getAllByRole('listitem')
        .map((entry) => entry.textContent),
    ).toEqual(['Import cycle']);
    hard.unmount();

    l10n.config({ contents: german });
    renderModuleGraph(await laidOut(document));
    expect(
      within(screen.getByRole('list', { name: german.Legend }))
        .getAllByRole('listitem')
        .map((entry) => entry.textContent),
    ).toEqual([
      german['Import cycle'],
      german['Import cycle through deferred or type-only imports'],
    ]);
  });

  it('shows why an import is unresolved below its label, in the display language', async () => {
    const page = renderModuleGraph(await laidOut(moduleGraphSnapshot('workspace')));
    const missing = flowNode(page.container, 'unresolved:py:plugins.loader/plugins.legacy');
    const reason = (box: HTMLElement) =>
      [...box.querySelectorAll('.graph-box__reason')].map((line) => line.textContent).join(' ');
    expect(reason(missing)).toBe('No workspace file provides the module plugins.legacy.');
    expect(missing.querySelector('.graph-box')?.classList.contains('is-unresolved')).toBe(true);
    const computed = flowNode(
      page.container,
      "unresolved:py:plugins.loader/importlib.import_module(f'plugins.{name}')",
    );
    expect(reason(computed)).toBe('The module name is computed at run time.');

    page.unmount();
    l10n.config({ contents: german });
    const translated = renderModuleGraph(await laidOut(moduleGraphSnapshot('workspace')));
    expect(
      reason(flowNode(translated.container, 'unresolved:py:plugins.loader/plugins.legacy')),
    ).toBe(
      german['No workspace file provides the module {module}.'].replace(
        '{module}',
        'plugins.legacy',
      ),
    );
  });

  // P1-046: change markers in the module graph.
  it('marks added, modified and deleted modules and imports of a compared document', async () => {
    const document = moduleGraphSnapshot('workspace');
    const changes: Readonly<Record<string, ChangeStatus>> = {
      'py:shop.pricing': 'modified',
      'py:shop.audit': 'added',
      'py:requests': 'deleted',
      [importEdge('shop.pricing', 'ujson')]: 'modified',
      [importEdge('shop.audit', 'shop.orders')]: 'added',
      [importEdge('app', 'requests')]: 'deleted',
      'py:app': 'unchanged',
    };
    for (const item of [...document.nodes, ...document.edges]) {
      const change = changes[item.id];
      if (change !== undefined) {
        item.change = change;
      }
    }
    const page = renderModuleGraph(await laidOut(document));
    const symbols: [string, string, ChangeStatus, string][] = [
      ['py:shop.pricing', importEdge('shop.pricing', 'ujson'), 'modified', '~'],
      ['py:shop.audit', importEdge('shop.audit', 'shop.orders'), 'added', '+'],
      ['py:requests', importEdge('app', 'requests'), 'deleted', '−'],
    ];
    for (const [nodeId, edgeId, change, symbol] of symbols) {
      const box = flowNode(page.container, nodeId).querySelector('.module-box');
      expect(box?.classList.contains(`change--${change}`)).toBe(true);
      const mark = box?.querySelector('.change-mark');
      expect(mark?.querySelector('[aria-hidden="true"]')?.textContent).toBe(symbol);
      expect(mark?.querySelector('.visually-hidden')?.textContent).toBe(change);
      expect(flowNode(page.container, nodeId).getAttribute('aria-label')).toContain(change);

      const edge = flowEdge(page.container, edgeId);
      const path = edge.querySelector('.react-flow__edge-path');
      expect(path?.classList.contains(`change--${change}`)).toBe(true);
      expect(edge.querySelector(`.elk-edge__change.change--${change}`)?.getAttribute('d')).toBe(
        path?.getAttribute('d'),
      );
      expect(path?.getAttribute('marker-end')).toBe(`url(#hearback-arrow-${change})`);
      expect(edge.getAttribute('aria-label')).toContain(change);
    }
    // A changed edge of a cycle keeps its marker.
    const added = flowEdge(page.container, importEdge('shop.audit', 'shop.orders'));
    expect(added.querySelector('.elk-edge__cycle--soft')).not.toBeNull();
    const unchanged = flowNode(page.container, 'py:app').querySelector('.module-box');
    expect(unchanged?.className).not.toMatch(/change--/);
  });

  it('expands a collapsed package from its summary box', async () => {
    const document = moduleGraphSnapshot('workspace');
    const page = renderModuleGraph(await laidOut(document, { collapsed: { 'py:shop': true } }));
    const summary = flowNode(page.container, 'py:shop');
    expect(summary.querySelector('.graph-box.is-summary')?.textContent).toContain('+4');
    expect(page.container.querySelector('.react-flow__node[data-id="py:shop.orders"]')).toBeNull();
    // The edge into the package's modules ends at the summary box.
    fireEvent.click(screen.getByRole('button', { name: 'Show the modules of shop' }));
    expect(page.changes).toEqual([{ collapsed: { 'py:shop': false } }]);
  });

  it('draws packages as frames around their modules with nested boxes (a builder option)', async () => {
    const document = moduleGraphSnapshot('workspace');
    const page = renderModuleGraph(await laidOut(document, { layout: { nested: true } }));
    for (const [packageId, members] of [
      ['py:shop', ['py:shop.audit', 'py:shop.models', 'py:shop.orders', 'py:shop.pricing']],
      ['py:ring', ['py:ring.a', 'py:ring.b', 'py:ring.c']],
      ['py:plugins', ['py:plugins.csv_export', 'py:plugins.loader']],
    ] as const) {
      const frame = flowNode(page.container, packageId);
      expect(frame.querySelector('.module-box--container .module-box__title')).not.toBeNull();
      for (const member of members) {
        const box = flowNode(page.container, member);
        expect(box.querySelector('.module-box--container')).toBeNull();
        expect(box.querySelector('.module-box')).not.toBeNull();
      }
    }
    // The flat graph has no frames.
    page.unmount();
    const flat = renderModuleGraph(await laidOut(document));
    expect(flat.container.querySelector('.module-box--container')).toBeNull();
    expect(flat.flowErrors).toEqual([]);
  });
});
