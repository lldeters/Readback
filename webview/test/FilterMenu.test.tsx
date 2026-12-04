// The filter menu of the toolbar (WP23) on the page with the real ELK: private and dunder members
// (P1-105), the lowest confidence ("certain only" hides the dashed and dotted edges, P1-109), only
// the changes with their neighbors within k hops (P1-106), the edge kinds, the count on the button,
// Escape and the reset.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import type { GraphDocument } from '../../src/shared/generated/graph';
import { nextLayout, renderLaidOut } from './app';
import { anatomyDocument, callGraphSnapshot, id } from './graph/fixtures';

afterEach(() => {
  l10n.config({ contents: {} });
});

function menu(): HTMLElement {
  return screen.getByRole('group', { name: 'Filters' });
}

function openMenu(): HTMLElement {
  fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
  return menu();
}

function rowNames(container: HTMLElement): string[] {
  return [...container.querySelectorAll('.class-card__member')].map((member) => member.textContent);
}

function edgesWithClass(container: HTMLElement, name: string): number {
  return container.querySelectorAll(`.react-flow__edge-path.${name}`).length;
}

describe('the filter menu', () => {
  it('hides and restores private and dunder members (P1-105)', async () => {
    const page = await renderLaidOut(anatomyDocument());
    const all = rowNames(page.container);
    expect(all).toEqual(
      expect.arrayContaining(['_timeout', '_send', '__init__', 'get', 'max_retries']),
    );
    const panel = openMenu();
    await nextLayout(page.host, () => {
      fireEvent.click(within(panel).getByRole('checkbox', { name: 'Private members' }));
    });
    expect(rowNames(page.container).filter((name) => /^_[^_]/.test(name))).toEqual([]);
    expect(rowNames(page.container)).toContain('__init__');
    await nextLayout(page.host, () => {
      fireEvent.click(within(panel).getByRole('checkbox', { name: 'Dunder members' }));
    });
    expect(rowNames(page.container).filter((name) => name.startsWith('_'))).toEqual([]);
    expect(rowNames(page.container)).toEqual(expect.arrayContaining(['get', 'max_retries']));
    expect(screen.getByRole('button', { name: 'Filters (2)' })).toBeDefined();
    // Both come back.
    await nextLayout(page.host, () => {
      fireEvent.click(within(panel).getByRole('checkbox', { name: 'Private members' }));
    });
    await nextLayout(page.host, () => {
      fireEvent.click(within(panel).getByRole('checkbox', { name: 'Dunder members' }));
    });
    expect(rowNames(page.container)).toEqual(all);
    // The edges of the rows that went away were the last layout's; React Flow's store sees the new
    // boxes before the new edges, and they are no error of the shown graph.
    expect(page.host.ofType('error')).toEqual([]);
  });

  it("hides the dashed and dotted edges with 'certain edges only' (P1-109)", async () => {
    const page = await renderLaidOut(callGraphSnapshot('retryingGet'));
    // get raises RuntimeError only through _request_with_retry: an inferred (dashed) edge.
    expect(edgesWithClass(page.container, 'elk-edge--inferred')).toBe(1);
    const panel = openMenu();
    await nextLayout(page.host, () => {
      fireEvent.click(within(panel).getByRole('radio', { name: 'Certain edges only' }));
    });
    expect(edgesWithClass(page.container, 'elk-edge--inferred')).toBe(0);
    expect(edgesWithClass(page.container, 'elk-edge--certain')).toBe(5);
  });

  it("hides the dotted edges to unresolved targets with 'certain edges only' (P1-109)", async () => {
    const page = await renderLaidOut(anatomyDocument());
    // call_by_name calls a target the analysis cannot resolve: a dotted edge to a placeholder.
    expect(edgesWithClass(page.container, 'elk-edge--unresolved')).toBe(1);
    const panel = openMenu();
    await nextLayout(page.host, () => {
      fireEvent.click(within(panel).getByRole('radio', { name: 'Certain edges only' }));
    });
    expect(edgesWithClass(page.container, 'elk-edge--unresolved')).toBe(0);
    expect(page.container.querySelector('.is-unresolved')).toBeNull();
    await nextLayout(page.host, () => {
      fireEvent.click(within(panel).getByRole('radio', { name: 'All edges' }));
    });
    expect(edgesWithClass(page.container, 'elk-edge--unresolved')).toBe(1);
  });

  it('shows only the changes and their neighbors within k hops (P1-106)', async () => {
    const document = anatomyDocument();
    const compared: GraphDocument = {
      ...document,
      meta: { ...document.meta, baseRevision: '0123456789abcdef' },
      nodes: document.nodes.map((node) =>
        node.id === id('RetryingClient._send') ? { ...node, change: 'modified' } : node,
      ),
    };
    const page = await renderLaidOut(compared, { settings: { maxNodes: 300, defaultHops: 2 } });
    const panel = openMenu();
    expect(screen.queryByRole('combobox', { name: 'Hops' })).toBeNull();
    await nextLayout(page.host, () => {
      fireEvent.click(
        within(panel).getByRole('checkbox', { name: 'Only changes and their neighbors' }),
      );
    });
    // k = 2 (hearback.graph.defaultHops) reaches get through _request_with_retry.
    expect(rowNames(page.container)).toContain('get');
    // The hop control appears with the filter; k = 1 keeps _send and what it touches directly:
    // its caller and the attributes it reads (the view always keeps get, its anchor).
    await nextLayout(page.host, () => {
      fireEvent.change(screen.getByRole('combobox', { name: 'Hops' }), {
        target: { value: '1' },
      });
    });
    expect(page.layout.getViewState().hops).toBe(1);
    expect(rowNames(page.container).sort()).toEqual(
      ['_request_with_retry', '_send', '_timeout', 'get', 'session', 'session'].sort(),
    );
  });

  it('offers the changes only for a compared document', async () => {
    await renderLaidOut(callGraphSnapshot('retryingGet'));
    const panel = openMenu();
    const changes = within(panel).getByRole('checkbox', {
      name: 'Only changes and their neighbors',
    });
    expect(changes.hasAttribute('disabled')).toBe(true);
    expect(
      within(panel).getByText(
        'The graph was not compared with a base, so it has no changes to show.',
      ),
    ).toBeDefined();
  });

  it('turns edge kinds off, resets, and closes with Escape', async () => {
    const page = await renderLaidOut(callGraphSnapshot('retryingGet'));
    const button = screen.getByRole('button', { name: 'Filters' });
    expect(button.getAttribute('aria-expanded')).toBe('false');
    const panel = openMenu();
    expect(button.getAttribute('aria-expanded')).toBe('true');
    expect(button.getAttribute('aria-controls')).toBe(panel.id);
    const kinds = within(within(panel).getByRole('group', { name: 'Edge kinds' })).getAllByRole(
      'checkbox',
    );
    expect(kinds.map((kind) => kind.parentElement?.textContent)).toEqual([
      'Calls',
      'Raises',
      'Catches',
    ]);
    await nextLayout(page.host, () => {
      fireEvent.click(within(panel).getByRole('checkbox', { name: 'Raises' }));
    });
    expect(page.container.querySelectorAll('.elk-edge--raises')).toHaveLength(0);
    expect(page.layout.getViewState().filters.hiddenEdgeKinds).toEqual(['raises']);
    await nextLayout(page.host, () => {
      fireEvent.click(within(panel).getByRole('button', { name: 'Reset filters' }));
    });
    expect(page.container.querySelectorAll('.elk-edge--raises').length).toBeGreaterThan(0);
    fireEvent.keyDown(within(panel).getByRole('checkbox', { name: 'Raises' }), { key: 'Escape' });
    await waitFor(() => {
      expect(button.getAttribute('aria-expanded')).toBe('false');
    });
    expect(document.activeElement).toBe(button);
  });

  it('names its choices in German', async () => {
    l10n.config({ contents: german });
    await renderLaidOut(callGraphSnapshot('retryingGet'));
    fireEvent.click(screen.getByRole('button', { name: german.Filters }));
    const panel = screen.getByRole('group', { name: german.Filters });
    for (const name of [german['Private members'], german['Dunder members']]) {
      expect(within(panel).getByRole('checkbox', { name })).toBeDefined();
    }
    expect(within(panel).getByRole('radio', { name: german['Certain edges only'] })).toBeDefined();
  });
});
