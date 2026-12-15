// The graph search (WP23, P1-104) on the page with the real ELK: typing highlights the matching
// node, Enter moves to it and focuses it, also when a collapsed card hides it; '/', Ctrl+F and the
// host's focusSearch move the focus into the field; identifiers are text (P1-100).
import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it, vi } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import type { GraphDocument } from '../../src/shared/generated/graph';
import { targetKey } from '../src/state/viewState';
import { renderLaidOut } from './app';
import { FakeHost, postFromHost } from './fakes';
import { anatomyDocument, controlFlowSnapshot, id } from './graph/fixtures';

afterEach(() => {
  l10n.config({ contents: {} });
});

function searchField(): HTMLInputElement {
  return screen.getByRole<HTMLInputElement>('combobox', { name: 'Search the graph' });
}

function card(container: HTMLElement, classId: string): HTMLElement {
  const found = [...container.querySelectorAll<HTMLElement>('.react-flow__node')].find(
    (element) => element.dataset.id === classId,
  );
  if (found === undefined) {
    throw new Error(`${classId} is not rendered`);
  }
  return found;
}

describe('the graph search', () => {
  it('highlights the one node that matches _send, and Enter focuses it (P1-104)', async () => {
    const { container } = await renderLaidOut(anatomyDocument());
    const field = searchField();
    fireEvent.change(field, { target: { value: '_send' } });
    const matches = container.querySelectorAll('.is-search-match');
    expect(matches).toHaveLength(1);
    expect(matches[0]?.querySelector('.class-card__member')?.textContent).toBe('_send');
    // The list offers it, with the match marked and the kind named.
    const list = screen.getByRole('listbox', { name: 'Matches' });
    const options = within(list).getAllByRole('option');
    expect(options).toHaveLength(1);
    expect(options[0]?.getAttribute('aria-selected')).toBe('true');
    expect(options[0]?.querySelector('mark')?.textContent).toBe('_send');
    expect(options[0]?.textContent).toBe('_sendMethod');
    expect(field.getAttribute('aria-activedescendant')).toBe(options[0]?.id);
    expect(screen.getByText('1 match')).toBeDefined();

    fireEvent.keyDown(field, { key: 'Enter' });
    // The card that shows the row gets the focus; the row is selected.
    await waitFor(() => {
      expect(document.activeElement).toBe(card(container, id('RetryingClient')));
    });
    const selected = container.querySelector('.class-card__row.is-selected');
    expect(selected?.querySelector('.class-card__member')?.textContent).toBe('_send');
    // The details pane shows the method.
    const pane = screen.getByRole('complementary', { name: 'Details' });
    expect(within(pane).getByRole('heading', { level: 2, name: '_send' })).toBeDefined();
  });

  it('moves through the matches with the arrow keys and accepts the active one', async () => {
    const { container } = await renderLaidOut(anatomyDocument());
    const field = searchField();
    fireEvent.change(field, { target: { value: 'retry' } });
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    // A prefix ranks before word starts, and shorter texts first.
    expect(options.map((option) => option.textContent)).toEqual([
      'RetryingClientClass',
      '_log_retryMethod',
      '_request_with_retryMethod',
    ]);
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    expect(field.getAttribute('aria-activedescendant')).toBe(options[1]?.id);
    fireEvent.keyDown(field, { key: 'ArrowUp' });
    fireEvent.keyDown(field, { key: 'ArrowUp' });
    // Up from the first wraps around to the last.
    expect(field.getAttribute('aria-activedescendant')).toBe(options[2]?.id);
    fireEvent.keyDown(field, { key: 'Enter' });
    await waitFor(() => {
      expect(document.activeElement).toBe(card(container, id('RetryingClient')));
    });
    expect(
      container.querySelector('.class-card__row.is-selected .class-card__member')?.textContent,
    ).toBe('_request_with_retry');
  });

  it('expands the collapsed card that hides a match before it moves there', async () => {
    const document = anatomyDocument();
    // The page saved the card as collapsed for this target.
    const host = new FakeHost({
      version: 1,
      view: {
        view: 'classAnatomy',
        target: targetKey('/work', document.focus),
        collapsed: { [id('RetryingClient')]: true },
      },
      layouts: '[]',
    });
    const { container } = await renderLaidOut(document, { host });
    expect(container.querySelector('.class-card.is-collapsed')).not.toBeNull();
    fireEvent.change(searchField(), { target: { value: '_send' } });
    // The collapsed card stands for the match.
    expect(card(container, id('RetryingClient')).classList.contains('is-search-match')).toBe(true);
    const before = host.ofType('layoutDone').length;
    fireEvent.keyDown(searchField(), { key: 'Enter' });
    await waitFor(() => {
      expect(host.ofType('layoutDone').length).toBeGreaterThan(before);
    });
    await waitFor(() => {
      expect(
        container.querySelector('.class-card__row.is-selected .class-card__member')?.textContent,
      ).toBe('_send');
    });
    expect(container.querySelector('.class-card.is-collapsed')).toBeNull();
  });

  it("focuses the field on /, on Ctrl+F and on the host's focusSearch", async () => {
    await renderLaidOut(anatomyDocument());
    const field = searchField();
    fireEvent.keyDown(window, { key: '/' });
    await waitFor(() => {
      expect(document.activeElement).toBe(field);
    });
    field.blur();
    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });
    await waitFor(() => {
      expect(document.activeElement).toBe(field);
    });
    field.blur();
    act(() => {
      postFromHost({ type: 'focusSearch' });
    });
    await waitFor(() => {
      expect(document.activeElement).toBe(field);
    });
    // In the field, / is text.
    fireEvent.keyDown(field, { key: '/' });
    expect(document.activeElement).toBe(field);
  });

  it("keeps the host's focusSearch in the field when the reveal focuses the panel after it", async () => {
    // VS Code's reveal focuses the webview's host frame, which clears the page's focused element
    // and blurs its window, and then focuses the page's window without an element (focusHold.ts).
    // jsdom has one frame: document.hasFocus() stands in for the window's focus.
    let windowFocused = true;
    vi.spyOn(document, 'hasFocus').mockImplementation(() => windowFocused);
    const revealFocusesThePanel = (): void => {
      windowFocused = false;
      (document.activeElement as HTMLElement | null)?.blur();
      window.dispatchEvent(new FocusEvent('blur'));
      windowFocused = true;
      window.dispatchEvent(new FocusEvent('focus'));
    };
    try {
      const { container } = await renderLaidOut(anatomyDocument());
      const field = searchField();
      const box = card(container, id('RetryingClient'));
      box.focus();
      act(() => {
        postFromHost({ type: 'focusSearch' });
      });
      expect(document.activeElement).toBe(field);
      revealFocusesThePanel();
      await waitFor(() => {
        expect(document.activeElement).toBe(field);
      });
      // Escape leaves the search for the canvas: the user's choice ends the request.
      fireEvent.keyDown(field, { key: 'Escape' });
      await waitFor(() => {
        expect(document.activeElement).toBe(box);
      });
      revealFocusesThePanel();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(document.activeElement).toBe(document.body);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('says when nothing matches, in German too', async () => {
    l10n.config({ contents: german });
    await renderLaidOut(anatomyDocument());
    const field = screen.getByRole('combobox', { name: german['Search the graph'] });
    fireEvent.change(field, { target: { value: 'nothing like it' } });
    expect(screen.getByText(german['No matches'])).toBeDefined();
    expect(field.getAttribute('aria-expanded')).toBe('false');
  });

  it('renders a hostile identifier as text (P1-100)', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const document: GraphDocument = {
      schemaVersion: 2,
      view: 'callGraph',
      focus: 'py:m.f',
      nodes: [{ id: 'py:m.f', kind: 'function', label: hostile }],
      edges: [],
      diagnostics: [],
      meta: { engineVersion: '0.0.1', durationMs: 1 },
    };
    const { container } = await renderLaidOut(document);
    fireEvent.change(searchField(), { target: { value: '<img' } });
    expect(container.querySelector('img')).toBeNull();
    expect(container.querySelector('.graph-box__label')?.textContent).toBe(hostile);
    expect(within(screen.getByRole('listbox')).getByRole('option').textContent).toBe(
      `${hostile}Function`,
    );
    const pane = screen.getByRole('complementary', { name: 'Details' });
    expect(within(pane).getAllByRole('heading', { level: 2 })[0]?.textContent).toBe(hostile);
  });

  it('offers only what the view draws: no exit that only returns and raises reach', async () => {
    // Gateway._request_with_retry: 10 nodes, of which both exits are reached only from the return
    // and the raise, each a terminal of its own, so the control flow draws 8 boxes.
    const { container } = await renderLaidOut(controlFlowSnapshot('retry'));
    expect(container.querySelectorAll('.react-flow__node')).toHaveLength(8);
    expect(screen.getByText(/^8 nodes and \d+ edges shown\.$/)).toBeDefined();
    const legend = screen.getByRole('list', { name: 'Kinds of nodes' });
    expect(within(legend).queryByText('Exit')).toBeNull();
    fireEvent.change(searchField(), { target: { value: 'exit' } });
    expect(screen.getByText('No matches')).toBeDefined();
    // A move to it (the editor's cursor, say) says so instead of selecting nothing visible.
    act(() => {
      postFromHost({ type: 'focusNode', nodeId: 'py:cfg_cases.Gateway._request_with_retry@exit' });
    });
    expect(screen.getByText('Exit is not drawn in this view.')).toBeDefined();
  });

  it('names a drawn exit in the display language', async () => {
    // guarded: the finally block falls through to the exit and may re-raise into the exceptional
    // exit, so both are drawn.
    l10n.config({ contents: german });
    await renderLaidOut(controlFlowSnapshot('guarded'));
    const field = screen.getByRole('combobox', { name: german['Search the graph'] });
    fireEvent.change(field, { target: { value: 'exit' } });
    const options = within(screen.getByRole('listbox')).getAllByRole('option');
    expect(options.map((option) => option.textContent)).toEqual([
      german.Exit,
      german['Exceptional exit'],
    ]);
  });
});
