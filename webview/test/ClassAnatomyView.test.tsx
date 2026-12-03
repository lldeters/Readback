// The class anatomy page (WP21): a toggle per edge kind (P1-061), the details pane with the MRO
// and the state matrix of the chosen class, the state matrix view, and the last layout staying on
// screen while the next one is computed.
import { fireEvent, screen, within } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import type { EdgeKind } from '../../src/shared/generated/graph';
import { CLASS_ANATOMY_EDGE_KINDS } from '../src/views/ClassAnatomyView';
import { flowNode, laidOut, renderAnatomy } from './anatomy';
import { anatomyCasesDocument, anatomyDocument, id } from './graph/fixtures';

afterEach(() => {
  l10n.config({ contents: {} });
});

const KIND_NAMES: Readonly<Record<string, string>> = {
  calls: 'Calls',
  reads: 'Reads',
  writes: 'Writes',
  mutates: 'Mutations',
  overrides: 'Overrides',
  inherits: 'Inheritance',
};

function edgesOfKind(container: HTMLElement, kind: EdgeKind): number {
  return container.querySelectorAll(`.react-flow__edge-path.elk-edge--${kind}`).length;
}

function toggle(kind: EdgeKind): HTMLElement {
  const group = screen.getByRole('group', { name: 'Edge kinds' });
  return within(group).getByRole('button', { name: KIND_NAMES[kind] });
}

describe('ClassAnatomyView', () => {
  it('offers the edge kinds of the class anatomy in a fixed order', async () => {
    renderAnatomy(await laidOut(anatomyDocument()));
    const group = screen.getByRole('group', { name: 'Edge kinds' });
    expect(
      within(group)
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual(CLASS_ANATOMY_EDGE_KINDS.map((kind) => KIND_NAMES[kind]));
  });

  // P1-061: one toggle test per edge kind.
  it.each(CLASS_ANATOMY_EDGE_KINDS)('hides and shows %s edges with their toggle', async (kind) => {
    const document = anatomyDocument();
    const page = renderAnatomy(await laidOut(document));
    expect(edgesOfKind(page.container, kind)).toBeGreaterThan(0);
    expect(toggle(kind).getAttribute('aria-pressed')).toBe('true');

    fireEvent.click(toggle(kind));
    expect(page.changes).toHaveLength(1);
    expect(page.changes[0]?.filters?.hiddenEdgeKinds).toEqual([kind]);

    // The controller lays the graph out again with the new filters.
    page.show(await laidOut(document, { filters: { hiddenEdgeKinds: [kind] } }));
    expect(edgesOfKind(page.container, kind)).toBe(0);
    for (const other of CLASS_ANATOMY_EDGE_KINDS.filter((candidate) => candidate !== kind)) {
      expect(edgesOfKind(page.container, other)).toBeGreaterThan(0);
    }
    expect(toggle(kind).getAttribute('aria-pressed')).toBe('false');

    fireEvent.click(toggle(kind));
    expect(page.changes[1]?.filters?.hiddenEdgeKinds).toEqual([]);
    page.show(await laidOut(document));
    expect(edgesOfKind(page.container, kind)).toBeGreaterThan(0);
  });

  it('keeps the other filters when a toggle changes', async () => {
    const page = renderAnatomy(
      await laidOut(anatomyDocument(), {
        filters: { showPrivate: false, hiddenEdgeKinds: ['reads'] },
      }),
    );
    fireEvent.click(toggle('calls'));
    expect(page.changes[0]?.filters).toMatchObject({
      showPrivate: false,
      hiddenEdgeKinds: ['reads', 'calls'],
    });
  });

  it('shows the details of the class the view was opened for', async () => {
    renderAnatomy(await laidOut(anatomyDocument()));
    const pane = screen.getByRole('complementary', { name: 'Class details' });
    const picker = within(pane).getByRole('combobox', { name: 'Class' });
    expect((picker as HTMLSelectElement).value).toBe(id('RetryingClient'));
    expect(
      within(pane).getByRole('table', { name: 'Attribute accesses of RetryingClient' }),
    ).toBeDefined();
    const headings = within(pane)
      .getAllByRole('heading')
      .map((heading) => heading.textContent);
    expect(headings).toEqual(['Method resolution order', 'State matrix']);
  });

  it('shows the details of the class the user picks or clicks', async () => {
    const page = renderAnatomy(await laidOut(anatomyDocument()));
    const pane = screen.getByRole('complementary', { name: 'Class details' });
    const picker = within(pane).getByRole('combobox', { name: 'Class' });
    fireEvent.change(picker, { target: { value: id('BaseClient') } });
    expect(
      within(pane)
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['BaseClientthis class', 'objectoutside the workspace']);

    // A click on a row of RetryingClient chooses its class.
    const card = flowNode(page.container, id('RetryingClient'));
    fireEvent.click(card);
    expect((picker as HTMLSelectElement).value).toBe(id('RetryingClient'));
  });

  it('puts the state matrix first in the state matrix view', async () => {
    const document = { ...anatomyDocument(), view: 'stateMatrix' as const };
    const page = renderAnatomy(await laidOut(document));
    expect(page.container.querySelector('.class-anatomy--matrix')).not.toBeNull();
    const pane = screen.getByRole('complementary', { name: 'Class details' });
    const headings = within(pane)
      .getAllByRole('heading')
      .map((heading) => heading.textContent);
    expect(headings).toEqual(['State matrix', 'Method resolution order']);
  });

  it('shows the hint for a class of independent parts in the pane', async () => {
    const document = { ...anatomyCasesDocument(), focus: 'py:anatomy_cases.Halves.push_left' };
    renderAnatomy(await laidOut(document));
    const pane = screen.getByRole('complementary', { name: 'Class details' });
    expect(within(pane).getByText('This class consists of 2 independent parts.')).toBeDefined();
  });

  it('closes and opens the details pane', async () => {
    renderAnatomy(await laidOut(anatomyDocument()));
    const button = screen.getByRole('button', { name: 'Class details' });
    const pane = screen.getByRole('complementary', { name: 'Class details' });
    expect(button.getAttribute('aria-controls')).toBe(pane.id);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(pane.hidden).toBe(true);
    fireEvent.click(button);
    expect(pane.hidden).toBe(false);
  });

  it('keeps the last layout on screen while the next one is computed', async () => {
    const done = await laidOut(anatomyDocument());
    const page = renderAnatomy(done);
    expect(page.container.querySelectorAll('.react-flow__node')).toHaveLength(3);
    const { graph: _graph, cached: _cached, ...built } = done;
    page.show({ ...built, status: 'pending' });
    expect(page.container.querySelectorAll('.react-flow__node')).toHaveLength(3);
  });

  it('labels the toggles and the pane in German', async () => {
    l10n.config({ contents: german });
    renderAnatomy(await laidOut(anatomyDocument()));
    expect(screen.getByRole('group', { name: german['Edge kinds'] })).toBeDefined();
    expect(screen.getByRole('complementary', { name: german['Class details'] })).toBeDefined();
  });
});
