// The class cards of the class anatomy (WP21, spec 6.1) on the engine's real output for
// retrying_client.py and anatomy_cases.py: header, sections, rows with their notes and badges, the
// change status as symbol, text and line style (P1-043), and one handle per row side (P1-059).
import { fireEvent, waitFor, within } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import { MAX_PLACES, changeNotes } from '../src/graph/cardContent';
import type { ClassCardModel } from '../src/graph/elk/layoutModel';
import { cardRow, flowNode, laidOut, renderAnatomy, withNode, withProps } from './anatomy';
import {
  anatomyCasesDocument,
  anatomyDocument,
  documentOf,
  edge,
  id,
  node,
} from './graph/fixtures';

const RETRYING_CLIENT = id('RetryingClient');

function cases(name: string): string {
  return `py:anatomy_cases.${name}`;
}

afterEach(() => {
  l10n.config({ contents: {} });
});

/** The visible texts of a row's badges. */
function badgeTexts(row: HTMLElement): string[] {
  return [...row.querySelectorAll('.badge')].map(
    (badge) => badge.querySelector('.badge__text')?.textContent ?? badge.textContent,
  );
}

/** The titles (full descriptions) of a row's badges. */
function badgeTitles(row: HTMLElement): string[] {
  return [...row.querySelectorAll('.badge')].map((badge) => badge.getAttribute('title') ?? '');
}

/** The section titles of a card with the names of their rows. */
function sectionsOf(card: HTMLElement): [string, string[]][] {
  return [...card.querySelectorAll('.class-card__section')].map((section) => [
    section.querySelector('.class-card__section-title')?.textContent ?? '',
    [...section.querySelectorAll('.class-card__member')].map((member) => member.textContent),
  ]);
}

async function renderRetryingClient(document = anatomyDocument()) {
  const snapshot = await laidOut(document);
  const page = renderAnatomy(snapshot);
  return { ...page, snapshot, card: flowNode(page.container, RETRYING_CLIENT) };
}

describe('ClassCard', () => {
  // P1-052
  it('shows the bases and the decorators in the header', async () => {
    const { card } = await renderRetryingClient();
    expect(card.querySelector('.class-card__name')?.textContent).toBe('RetryingClient');
    expect(card.querySelector('.class-card__bases')?.textContent).toBe('Bases: (BaseClient)');
    expect(card.querySelector('.class-card__decorators')).toBeNull();

    const page = renderAnatomy(await laidOut(anatomyCasesDocument()));
    const point = flowNode(page.container, cases('Point'));
    expect(point.querySelector('.class-card__decorators')?.textContent).toBe(
      '@dataclass(frozen=True)',
    );
  });

  // P1-053 to P1-057
  it('groups the members into sections', async () => {
    const { card } = await renderRetryingClient();
    expect(sectionsOf(card)).toEqual([
      ['Class attributes', ['max_retries']],
      ['Instance attributes', ['_timeout', '_cache']],
      ['Inherited', ['session']],
      ['Properties', ['timeout']],
      ['Public methods', ['get', 'call_by_name']],
      ['Private methods', ['_request_with_retry', '_send', '_log_retry']],
      ['Dunder methods', ['__init__']],
    ]);
  });

  // P1-053
  it('shows the annotation and the default of a class attribute', async () => {
    const { card } = await renderRetryingClient();
    const row = cardRow(card, 'max_retries');
    expect(row.querySelector('.class-card__detail')?.textContent).toBe(': int = 3');
    expect(row.querySelector('.icon--kind')).not.toBeNull();
  });

  // P1-054: the document's lines are zero-based (10 and 11); the card shows the editor's lines.
  it('shows where an instance attribute is assigned', async () => {
    const { card, snapshot } = await renderRetryingClient();
    const timeout = snapshot.document.nodes.find(
      (node) => node.id === id('RetryingClient._timeout'),
    );
    expect(JSON.stringify(timeout)).toContain('"line":10');
    expect(cardRow(card, '_timeout').querySelector('.class-card__note')?.textContent).toBe(
      '__init__:11',
    );
    expect(cardRow(card, '_cache').querySelector('.class-card__note')?.textContent).toBe(
      '__init__:12',
    );
    expect(cardRow(card, '_cache').querySelector('.class-card__detail')?.textContent).toBe(
      ': dict[str, bytes]',
    );
  });

  it('lists at most a few assignment places and counts the rest', async () => {
    const document = withProps(anatomyDocument(), id('RetryingClient._cache'), (props) => {
      const [first] = props.assignments as [{ range: { start: { line: number } } }];
      props.assignments = [0, 1, 2, 3, 4].map((offset) => ({
        ...first,
        range: { ...first.range, start: { ...first.range.start, line: 20 + offset } },
      }));
    });
    const { card } = await renderRetryingClient(document);
    expect(MAX_PLACES).toBe(3);
    expect(cardRow(card, '_cache').querySelector('.class-card__note')?.textContent).toBe(
      '__init__:21, __init__:22, __init__:23, +2',
    );
  });

  it('marks an attribute first assigned outside the initializer', async () => {
    const page = renderAnatomy(await laidOut(anatomyCasesDocument()));
    const row = cardRow(flowNode(page.container, cases('Session')), 'late');
    expect(badgeTitles(row)).toContain('First assigned outside the initializer, in open');
    expect(row.querySelector('.badge--outsideInit .icon--badge')).not.toBeNull();
  });

  // P1-055
  it('lists an inherited member with the class it comes from', async () => {
    const { card } = await renderRetryingClient();
    const row = cardRow(card, 'session');
    expect(row.classList.contains('is-inherited')).toBe(true);
    expect(row.querySelector('.class-card__note')?.textContent).toBe('from BaseClient');
  });

  // P1-056
  it('shows the accessors of a property', async () => {
    const { card } = await renderRetryingClient();
    const timeout = cardRow(card, 'timeout');
    expect(badgeTexts(timeout)).toEqual(['get']);
    expect(badgeTitles(timeout)).toEqual(['Getter (self) -> float']);

    const page = renderAnatomy(await laidOut(anatomyCasesDocument()));
    const celsius = cardRow(flowNode(page.container, cases('Temperature')), 'celsius');
    expect(badgeTexts(celsius)).toEqual(['get', 'set', 'del']);
  });

  // P1-058
  it('shows signatures, side effects with their confidence and the async flag', async () => {
    // The engine's own snapshot: _send's request through an attribute of unknown type is inferred.
    const { card } = await renderRetryingClient(anatomyDocument());
    const send = cardRow(card, '_send');
    expect(send.querySelector('.class-card__detail')?.textContent).toBe(
      '(self, method: str, url: str) -> bytes',
    );
    const badge = send.querySelector<HTMLElement>('.badge--effect');
    if (badge === null) {
      throw new Error('_send has no side-effect badge');
    }
    expect(badge.classList.contains('badge--inferred')).toBe(true);
    expect(badge.classList.contains('badge--effect-network')).toBe(true);
    expect(badge.getAttribute('title')).toBe(
      'Side effect: Network, inferred: self.session.request',
    );
    expect(within(badge).getByText(/Side effect: Network/).className).toBe('visually-hidden');
    // P1-151: _log_retry prints, which is certain.
    const print = cardRow(card, '_log_retry').querySelector<HTMLElement>('.badge--effect');
    expect(print?.classList.contains('badge--effect-output')).toBe(true);
    expect(print?.classList.contains('badge--inferred')).toBe(false);
    expect(print?.getAttribute('title')).toBe('Side effect: Console output, certain: print');

    const page = renderAnatomy(await laidOut(anatomyCasesDocument()));
    const fetch = cardRow(flowNode(page.container, cases('Fetcher')), 'fetch');
    expect(badgeTexts(fetch)).toContain('async');
    expect(badgeTitles(fetch)).toContain('Asynchronous (async def)');
  });

  // P1-066 and P1-088
  it('marks methods that do not use self and shows the complexity as a plain number', async () => {
    const { card } = await renderRetryingClient();
    const logRetry = cardRow(card, '_log_retry');
    expect(badgeTitles(logRetry)).toContain('Does not use self');
    const get = cardRow(card, 'get');
    expect(badgeTexts(get)).toEqual(['2']);
    expect(badgeTitles(get)).toEqual(['Cyclomatic complexity 2, nesting depth 1']);
    expect(get.querySelector('.badge--complexity')?.className).toBe('badge badge--complexity');
  });

  // P1-059: every row has a handle per side whose id is its port id; the card has its own two.
  it('renders the handles of every row with the ports of the layout', async () => {
    const { card, snapshot } = await renderRetryingClient();
    const model = snapshot.input.boxes.find(
      (box): box is ClassCardModel => box.type === 'classCard' && box.id === RETRYING_CLIENT,
    );
    const rows = model?.sections.flatMap((section) => section.rows) ?? [];
    expect(rows.length).toBe(11);
    for (const row of rows) {
      for (const [side, port] of [
        ['west', row.ports.west],
        ['east', row.ports.east],
      ] as const) {
        const handles = card.querySelectorAll(
          `.row-handle--${side}[data-handleid="${port.replaceAll('"', '\\"')}"]`,
        );
        expect(handles.length).toBe(2);
      }
    }
    expect(card.querySelectorAll('.node-handle').length).toBe(2);
  });

  it('gives every row its full text as a tooltip', async () => {
    const { card } = await renderRetryingClient();
    expect(cardRow(card, '_request_with_retry').getAttribute('title')).toBe(
      '_request_with_retry(self, method: str, url: str) -> bytes',
    );
    expect(cardRow(card, '_timeout').getAttribute('title')).toBe('_timeout  __init__:11');
  });

  // P1-043: a ghost is dashed (change--deleted) and shows '−' as text, with its name for readers.
  it('draws ghosts with the deleted style and the minus sign', async () => {
    const document = withNode(anatomyDocument(), id('RetryingClient._log_retry'), (node) => ({
      ...node,
      change: 'deleted',
    }));
    const { card } = await renderRetryingClient(document);
    const row = cardRow(card, '_log_retry');
    expect(row.classList.contains('change--deleted')).toBe(true);
    const mark = row.querySelector('.change-mark');
    expect(mark?.classList.contains('change--deleted')).toBe(true);
    expect(mark?.querySelector('[aria-hidden="true"]')?.textContent).toBe('−');
    expect(mark?.querySelector('.visually-hidden')?.textContent).toBe('deleted');
    expect(cardRow(card, '_send').querySelector('.change-mark')?.textContent).toBe('');
  });

  it('draws a deleted class as a ghost card', async () => {
    const document = withNode(anatomyDocument(), RETRYING_CLIENT, (node) => ({
      ...node,
      change: 'deleted',
    }));
    const { card } = await renderRetryingClient(document);
    const frame = card.querySelector('.class-card');
    expect(frame?.classList.contains('change--deleted')).toBe(true);
    expect(frame?.querySelector('.class-card__title .change-mark')?.textContent).toBe('−deleted');
  });

  it('shows change details as a short note beside the change symbol', async () => {
    let document = withNode(anatomyDocument(), id('RetryingClient._send'), (node) => ({
      ...node,
      change: 'modified',
      changeDetail: { docstringOnly: true },
    }));
    document = withNode(document, RETRYING_CLIENT, (node) => ({
      ...node,
      change: 'modified',
      changeDetail: { renamedFrom: 'py:retrying_client.Client' },
    }));
    const { card } = await renderRetryingClient(document);
    const send = cardRow(card, '_send');
    expect(send.querySelector('.change-mark [aria-hidden="true"]')?.textContent).toBe('~');
    expect(send.querySelector('.badge--changeNote')?.textContent).toBe('docstring only');
    expect(card.querySelector('.class-card__title .class-card__note')?.textContent).toBe(
      'renamed from Client',
    );
    // The old id of a file that imports cannot reach carries its ~<path> suffix (ADR 013).
    expect(
      changeNotes({ changeDetail: { renamedFrom: 'py:shop.Special.old_name~shop.py' } }),
    ).toEqual(['renamed from old_name']);
  });

  it('marks a class of another file', async () => {
    const page = renderAnatomy(await laidOut(anatomyCasesDocument()));
    const plugin = flowNode(page.container, 'py:anatomy_bases.Plugin');
    expect(plugin.querySelector('.class-card')?.classList.contains('is-context')).toBe(true);
    expect(plugin.querySelector('.class-card__context')?.getAttribute('title')).toBe(
      'Defined in another file',
    );
  });

  it('draws a function nested in a property as an indented row of the card', async () => {
    const document = documentOf(
      [
        node('py:m.C', 'class', {
          label: 'C',
          props: { bases: [], decorators: [], mro: ['py:m.C'] },
        }),
        node('py:m.C.expensive', 'property', { label: 'expensive', parent: 'py:m.C' }),
        node('py:m.C.expensive.compute', 'function', {
          label: 'compute',
          parent: 'py:m.C.expensive',
        }),
      ],
      [edge('calls', 'py:m.C.expensive', 'py:m.C.expensive.compute')],
      'classAnatomy',
    );
    const page = renderAnatomy(await laidOut(document));
    const card = flowNode(page.container, 'py:m.C');
    expect(cardRow(card, 'compute')).toBeDefined();
    expect(page.container.querySelector('[data-id="py:m.C.expensive.compute"]')).toBeNull();
  });

  it('collapses a card to one row that expands it again', async () => {
    const snapshot = await laidOut(anatomyDocument(), { collapsed: { [RETRYING_CLIENT]: true } });
    const page = renderAnatomy(snapshot);
    const card = flowNode(page.container, RETRYING_CLIENT);
    expect(card.querySelectorAll('.class-card__section')).toHaveLength(0);
    const expand = within(card).getByRole('button', { hidden: true });
    // Its 10 members, the inherited session and the placeholder only its members reach.
    expect(expand.textContent).toBe('12 hidden members');
    expect(expand.getAttribute('title')).toBe('Show the members of RetryingClient');
    fireEvent.click(expand);
    expect(page.changes).toEqual([{ collapsed: { [RETRYING_CLIENT]: false } }]);
  });

  // P1-110: a method whose nested functions the size policy or the user collapsed expands again.
  it('expands a method row whose nested functions are collapsed', async () => {
    const run = cases('Outer.run');
    const snapshot = await laidOut(anatomyCasesDocument(), { collapsed: { [run]: true } });
    const page = renderAnatomy(snapshot);
    const card = flowNode(page.container, cases('Outer'));
    const row = cardRow(card, 'run');
    expect(
      [...card.querySelectorAll('.class-card__member')].map((name) => name.textContent),
    ).not.toContain('helper');
    const expand = within(row).getByRole('button', { hidden: true });
    expect(expand.classList.contains('badge')).toBe(true);
    expect(expand.querySelector('.badge__text')?.textContent).toBe('+1');
    expect(expand.getAttribute('title')).toBe('Show the members of run');
    fireEvent.click(expand);
    expect(page.changes).toEqual([{ collapsed: { [run]: false } }]);
  });

  it('labels sections and badges in German', async () => {
    l10n.config({ contents: german });
    const { card } = await renderRetryingClient();
    await waitFor(() => {
      expect(sectionsOf(card).map(([title]) => title)).toContain(german['Instance attributes']);
    });
    expect(badgeTitles(cardRow(card, '_log_retry'))).toContain(german['Does not use self']);
    expect(cardRow(card, 'session').querySelector('.class-card__note')?.textContent).toBe(
      german['from {name}'].replace('{name}', 'BaseClient'),
    );
  });

  it('renders without React Flow errors', async () => {
    const { flowErrors } = await renderRetryingClient();
    expect(flowErrors).toEqual([]);
  });
});
