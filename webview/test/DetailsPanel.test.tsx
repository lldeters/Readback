// The details pane (WP23): the selected node, or the one the view was opened for, with its side
// effects in the rules' localized texts, the exceptions it may raise and catch and "may raise
// more" (WP05), its diagnostics, members and edges as buttons; the class details with the MRO and
// the state matrix (WP21: P1-062, P1-064, P1-065), the matrix first in the state matrix view.
import { fireEvent, render, screen, within } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import type { GraphDocument } from '../../src/shared/generated/graph';
import { DetailsPanel } from '../src/components/DetailsPanel';
import type { ShownSnapshot } from '../src/views/graphView';
import { laidOut } from './anatomy';
import {
  LANGUAGE_SERVER_POST,
  anatomyCasesDocument,
  anatomyDocument,
  id,
  languageServerDocument,
  moduleGraphSnapshot,
} from './graph/fixtures';

afterEach(() => {
  l10n.config({ contents: {} });
});

interface Calls {
  readonly selected: string[];
  readonly moved: string[];
  readonly opened: [string, boolean][];
  readonly compared: string[];
  readonly expanded: string[];
}

function renderDetails(snapshot: ShownSnapshot, selected?: string) {
  const calls: Calls = { selected: [], moved: [], opened: [], compared: [], expanded: [] };
  const element = (shown: string | undefined) => (
    <DetailsPanel
      id="details"
      snapshot={snapshot}
      selected={shown}
      hidden={false}
      onSelect={(nodeId) => calls.selected.push(nodeId)}
      onMoveTo={(nodeId) => calls.moved.push(nodeId)}
      onOpen={(nodeId, focusEditor) => calls.opened.push([nodeId, focusEditor])}
      onDiff={(nodeId) => calls.compared.push(nodeId)}
      onExpand={(nodeId) => calls.expanded.push(nodeId)}
    />
  );
  const view = render(element(selected));
  return {
    ...view,
    calls,
    select: (nodeId: string | undefined) => {
      view.rerender(element(nodeId));
    },
  };
}

function pane(name = 'Details'): HTMLElement {
  return screen.getByRole('complementary', { name });
}

function section(name: string): HTMLElement {
  return within(pane()).getByRole('region', { name });
}

describe('the details pane', () => {
  it('shows the node the view was opened for until one is selected', async () => {
    renderDetails(await laidOut(anatomyDocument()));
    const heading = within(pane()).getAllByRole('heading', { level: 2 })[0];
    expect(heading?.textContent).toBe('get');
    expect(within(pane()).getByText('(self, url: str) -> bytes')).toBeDefined();
  });

  it('lists the exceptions a method may raise and says it may raise more (WP05)', async () => {
    renderDetails(await laidOut(anatomyDocument()), id('RetryingClient.get'));
    const details = section('get');
    expect(
      within(details).getByText('RuntimeError, inferred, through _request_with_retry'),
    ).toBeDefined();
    expect(
      within(details).getByText(
        'May raise more: calls whose target is unknown can add exceptions and side effects that the analysis cannot see.',
      ),
    ).toBeDefined();
    expect(within(details).getByText('None found.')).toBeDefined();
  });

  it('lists the exceptions a method catches, and no "may raise more" when it knows them all', async () => {
    const page = renderDetails(await laidOut(anatomyDocument()), id('RetryingClient._log_retry'));
    expect(within(section('_log_retry')).queryByText(/^May raise more/)).toBeNull();
    page.select(id('RetryingClient._request_with_retry'));
    const details = section('_request_with_retry');
    const lists = within(details).getAllByRole('list');
    expect(lists.map((list) => list.textContent)).toEqual(
      expect.arrayContaining(['RuntimeError', 'TimeoutError']),
    );
  });

  it('describes side effects with the localized text of the rule that found them', async () => {
    const page = renderDetails(await laidOut(anatomyDocument()), id('RetryingClient._log_retry'));
    expect(
      within(section('_log_retry')).getByText(
        'Console output: Writes to standard output with print(). (print)',
      ),
    ).toBeDefined();
    // Diagnostics of the node show with it.
    expect(within(section('_log_retry')).getByText('_log_retry does not use self.')).toBeDefined();
    l10n.config({ contents: german });
    page.select(id('RetryingClient._send'));
    const details = section('_send');
    expect(
      within(details).getByText(
        `${german.Network}: ${german['Sends a request through the request() method of a client or session.']} (self.session.request, ${german.inferred})`,
      ),
    ).toBeDefined();
    expect(within(details).getByRole('heading', { name: german['Side effects'] })).toBeDefined();
  });

  it('lists the edges as buttons that move to the other end', async () => {
    const page = renderDetails(await laidOut(anatomyDocument()), id('RetryingClient._send'));
    const details = section('_send');
    const buttons = within(details).getAllByRole('button');
    expect(buttons.map((button) => button.textContent)).toEqual([
      'Show in editor',
      '_send reads session',
      '_send reads _timeout',
      '_request_with_retry calls _send',
    ]);
    fireEvent.click(
      within(details).getByRole('button', { name: '_request_with_retry calls _send' }),
    );
    fireEvent.click(within(details).getByRole('button', { name: '_send reads session' }));
    expect(page.calls.moved).toEqual([
      id('RetryingClient._request_with_retry'),
      id('BaseClient.session'),
    ]);
    fireEvent.click(within(details).getByRole('button', { name: 'Show in editor' }));
    expect(page.calls.opened).toEqual([[id('RetryingClient._send'), false]]);
  });

  it('lists the members of a class and offers to expand a collapsed group', async () => {
    const page = renderDetails(await laidOut(anatomyDocument()), id('BaseClient'));
    expect(
      within(section('BaseClient'))
        .getAllByRole('button')
        .map((button) => button.textContent),
    ).toEqual([
      'Show in editor',
      'Attribute session',
      'Method __init__',
      'RetryingClient inherits from BaseClient',
    ]);
    page.unmount();
    const collapsed = renderDetails(
      await laidOut(anatomyDocument(), { collapsed: { [id('RetryingClient')]: true } }),
      id('RetryingClient'),
    );
    fireEvent.click(
      within(section('RetryingClient')).getByRole('button', {
        name: 'Show the members of RetryingClient',
      }),
    );
    expect(collapsed.calls.expanded).toEqual([id('RetryingClient')]);
  });

  it('shows the class details of the selection, else of the class the view was opened for', async () => {
    const page = renderDetails(await laidOut(anatomyDocument()));
    const classDetails = section('Class details');
    const picker = within(classDetails).getByRole<HTMLSelectElement>('combobox', {
      name: 'Class',
    });
    expect(picker.value).toBe(id('RetryingClient'));
    expect(
      within(classDetails).getByRole('table', { name: 'Attribute accesses of RetryingClient' }),
    ).toBeDefined();
    expect(
      within(classDetails)
        .getAllByRole('heading')
        .map((heading) => heading.textContent),
    ).toEqual(['Method resolution order', 'State matrix']);
    // Picking a class selects it.
    fireEvent.change(picker, { target: { value: id('BaseClient') } });
    expect(page.calls.selected).toEqual([id('BaseClient')]);
    page.select(id('BaseClient'));
    expect(
      within(section('Class details'))
        .getAllByRole('listitem')
        .map((item) => item.textContent),
    ).toEqual(['BaseClientthis class', 'objectoutside the workspace']);
    // A member's class follows the selection too.
    page.select(id('RetryingClient._send'));
    expect(
      within(section('Class details')).getByRole<HTMLSelectElement>('combobox', { name: 'Class' })
        .value,
    ).toBe(id('RetryingClient'));
  });

  it('puts the class details and the state matrix first in the state matrix view', async () => {
    const document: GraphDocument = { ...anatomyDocument(), view: 'stateMatrix' };
    renderDetails(await laidOut(document));
    const regions = within(pane()).getAllByRole('region');
    expect(regions[0]?.getAttribute('aria-label')).toBe('Class details');
    expect(
      within(section('Class details'))
        .getAllByRole('heading')
        .map((heading) => heading.textContent),
    ).toEqual(['State matrix', 'Method resolution order']);
  });

  it('shows the hint for a class of independent parts', async () => {
    const document = { ...anatomyCasesDocument(), focus: 'py:anatomy_cases.Halves.push_left' };
    renderDetails(await laidOut(document));
    expect(
      within(section('Class details')).getByText('This class consists of 2 independent parts.'),
    ).toBeDefined();
  });

  it('has no class details outside the class views, and names import flags on edges', async () => {
    renderDetails(await laidOut(moduleGraphSnapshot('workspace')), 'py:shop.orders');
    expect(within(pane()).queryByRole('region', { name: 'Class details' })).toBeNull();
    const buttons = within(section('shop.orders'))
      .getAllByRole('button')
      .map((button) => button.textContent);
    expect(buttons).toEqual(
      expect.arrayContaining([
        'shop.orders imports shop.models, only for type checking',
        'shop.orders imports shop.audit, inside a function, part of import cycle 2 through deferred or type-only imports',
      ]),
    );
  });

  it('names what Jedi and the language server say about each call (WP24)', async () => {
    const page = renderDetails(
      await laidOut(languageServerDocument()),
      'py:shop.orders.place_order',
    );
    const buttons = within(section('place_order'))
      .getAllByRole('button')
      .map((button) => button.textContent);
    expect(buttons).toEqual(
      expect.arrayContaining([
        'place_order calls validate, confirmed by the language server',
        'place_order calls total, not reported by the language server',
        'place_order calls json, found by Jedi',
        'place_order calls post, inferred, reported only by the language server',
      ]),
    );
    // The node the language server added opens in the editor like the engine's nodes.
    page.select(LANGUAGE_SERVER_POST);
    expect(within(section('post')).getByRole('button', { name: 'Show in editor' })).toBeDefined();
  });

  it('compares a ghost with the working tree, besides showing its base version (WP17)', async () => {
    const document = anatomyDocument();
    const ghost = document.nodes.find((node) => node.id === id('RetryingClient._log_retry'));
    if (ghost?.range === undefined) {
      throw new Error('no _log_retry');
    }
    ghost.change = 'deleted';
    ghost.range = { ...ghost.range, revision: '0123456789abcdef0123456789abcdef01234567' };
    const page = renderDetails(await laidOut(document), ghost.id);
    // The heading starts with the change mark of a deleted node.
    const details = within(pane()).getByRole('region', { name: /_log_retry$/ });
    fireEvent.click(within(details).getByRole('button', { name: 'Compare with Working Tree' }));
    fireEvent.click(within(details).getByRole('button', { name: 'Show in editor' }));
    expect(page.calls.compared).toEqual([ghost.id]);
    expect(page.calls.opened).toEqual([[ghost.id, false]]);
    // A node of the working tree offers no comparison.
    page.select(id('RetryingClient._send'));
    expect(
      within(section('_send')).queryByRole('button', { name: 'Compare with Working Tree' }),
    ).toBeNull();
  });

  it('explains why an external package has no location, and offers no editor for a package (WP17)', async () => {
    const page = renderDetails(await laidOut(moduleGraphSnapshot('workspace')), 'py:json');
    const json = section('json');
    expect(
      within(json).getByText(
        'Outside the workspace: Hearback has no location to show for the standard library or installed packages.',
      ),
    ).toBeDefined();
    expect(within(json).queryByRole('button', { name: 'Show in editor' })).toBeNull();
    // A package directory has no file to show; an unresolved import opens at its evidence.
    page.select('py:ring');
    expect(within(section('ring')).queryByRole('button', { name: 'Show in editor' })).toBeNull();
    page.select('unresolved:py:plugins.loader/plugins.legacy');
    const unresolved = within(pane()).getAllByRole('region')[0];
    if (unresolved === undefined) {
      throw new Error('no section');
    }
    fireEvent.click(within(unresolved).getByRole('button', { name: 'Show in editor' }));
    expect(page.calls.opened).toEqual([['unresolved:py:plugins.loader/plugins.legacy', false]]);
  });

  it('names the pane and its parts in German', async () => {
    l10n.config({ contents: german });
    renderDetails(await laidOut(anatomyDocument()));
    expect(pane(german.Details)).toBeDefined();
    expect(
      within(pane(german.Details)).getByRole('region', { name: german['Class details'] }),
    ).toBeDefined();
    expect(
      within(pane(german.Details)).getByRole('button', { name: german['Show in editor'] }),
    ).toBeDefined();
  });
});
