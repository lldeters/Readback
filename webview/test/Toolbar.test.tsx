// The toolbar (WP23, D14) on the page with the real ELK: the view switcher and the history ask the
// host (requestView, navigate), the focus mode shows the neighbors within k hops (P1-107), the
// module graph's package boxes, the details pane, and the live region after each layout.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import { isWebviewToHostMessage } from '../../src/shared/webviewProtocol';
import { nextLayout, renderLaidOut } from './app';
import { anatomyDocument, callGraphSnapshot, id, moduleGraphSnapshot } from './graph/fixtures';

afterEach(() => {
  l10n.config({ contents: {} });
});

function toolbar(name = 'Graph toolbar'): HTMLElement {
  return screen.getByRole('group', { name });
}

function rowNames(container: HTMLElement): string[] {
  return [...container.querySelectorAll('.class-card__member')].map((member) => member.textContent);
}

describe('the toolbar', () => {
  it('switches the view through the host, for the node the view was opened for', async () => {
    const page = await renderLaidOut(anatomyDocument(), {
      settings: { maxNodes: 300, defaultHops: 3 },
    });
    const views = within(toolbar()).getByRole<HTMLSelectElement>('combobox', {
      name: 'Visualization',
    });
    expect(views.value).toBe('classAnatomy');
    expect([...views.options].map((option) => option.textContent)).toEqual([
      'Class anatomy',
      'State matrix',
      'Call graph',
      'Control flow',
      'Module graph',
    ]);
    fireEvent.change(views, { target: { value: 'callGraph' } });
    fireEvent.change(views, { target: { value: 'controlFlow' } });
    expect(page.host.ofType('requestView')).toEqual([
      { type: 'requestView', view: 'callGraph', nodeId: id('RetryingClient.get'), hops: 3 },
      { type: 'requestView', view: 'controlFlow', nodeId: id('RetryingClient.get') },
    ]);
    fireEvent.click(within(toolbar()).getByRole('button', { name: 'Back' }));
    fireEvent.click(within(toolbar()).getByRole('button', { name: 'Forward' }));
    expect(page.host.ofType('navigate')).toEqual([
      { type: 'navigate', direction: 'back' },
      { type: 'navigate', direction: 'forward' },
    ]);
    for (const message of [...page.host.ofType('requestView'), ...page.host.ofType('navigate')]) {
      expect(isWebviewToHostMessage(message)).toBe(true);
    }
  });

  it('shows get, _request_with_retry and _cache in the focus mode on get with k = 1 (P1-107)', async () => {
    const page = await renderLaidOut(anatomyDocument());
    const get = [...page.container.querySelectorAll<HTMLElement>('.class-card__row')].find(
      (row) => row.querySelector('.class-card__member')?.textContent === 'get',
    );
    fireEvent.click(get ?? document.body);
    expect(page.host.ofType('openNode')).toEqual([
      { type: 'openNode', nodeId: id('RetryingClient.get'), focusEditor: false },
    ]);
    await nextLayout(page.host, () => {
      fireEvent.click(within(toolbar()).getByRole('button', { name: 'Focus mode' }));
    });
    expect(screen.getByText('Focus mode: get and its neighbors within 2 hops.')).toBeDefined();
    await nextLayout(page.host, () => {
      fireEvent.change(within(toolbar()).getByRole('combobox', { name: 'Hops' }), {
        target: { value: '1' },
      });
    });
    expect(rowNames(page.container).sort()).toEqual(['_cache', '_request_with_retry', 'get']);
    await nextLayout(page.host, () => {
      fireEvent.click(within(toolbar()).getByRole('button', { name: 'Focus mode' }));
    });
    expect(rowNames(page.container)).toContain('_send');
    expect(within(toolbar()).queryByRole('combobox', { name: 'Hops' })).toBeNull();
  });

  it('draws packages as boxes around their modules in the module graph', async () => {
    const page = await renderLaidOut(moduleGraphSnapshot('workspace'));
    const boxes = within(toolbar()).getByRole('button', { name: 'Package boxes' });
    expect(boxes.getAttribute('aria-pressed')).toBe('false');
    expect(page.container.querySelector('.module-box--container')).toBeNull();
    await nextLayout(page.host, () => {
      fireEvent.click(boxes);
    });
    expect(boxes.getAttribute('aria-pressed')).toBe('true');
    expect(page.layout.getViewState().nested).toBe(true);
    expect(page.container.querySelectorAll('.module-box--container').length).toBeGreaterThan(0);
  });

  it('turns package boxes off above 100 boxes, where the module graph stays flat', async () => {
    const modules = Array.from({ length: 101 }, (_, index) => ({
      id: `py:big.m${String(index)}`,
      kind: 'module' as const,
      label: `big.m${String(index)}`,
    }));
    const document = moduleGraphSnapshot('retryingClient');
    const page = await renderLaidOut({
      ...document,
      nodes: [...document.nodes, ...modules],
    });
    const count = document.nodes.length + modules.length;
    await nextLayout(page.host, () => {
      page.layout.updateViewState({ nested: true });
    });
    const boxes = within(toolbar()).getByRole('button', { name: 'Package boxes' });
    expect(boxes.hasAttribute('disabled')).toBe(true);
    expect(boxes.getAttribute('aria-pressed')).toBe('false');
    expect(boxes.getAttribute('title')).toBe(
      `Package boxes are drawn only up to 100 boxes; this graph has ${String(count)}.`,
    );
    expect(page.container.querySelector('.module-box--container')).toBeNull();
  });

  it('offers package boxes only in the module graph', async () => {
    await renderLaidOut(callGraphSnapshot('retryingGet'));
    expect(within(toolbar()).queryByRole('button', { name: 'Package boxes' })).toBeNull();
  });

  it('closes and opens the details pane, which the page remembers', async () => {
    const page = await renderLaidOut(anatomyDocument());
    const button = within(toolbar()).getByRole('button', { name: 'Details' });
    const pane = screen.getByRole('complementary', { name: 'Details' });
    expect(button.getAttribute('aria-controls')).toBe(pane.id);
    expect(button.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(button);
    expect(button.getAttribute('aria-expanded')).toBe('false');
    expect(pane.hidden).toBe(true);
    expect(page.layout.getViewState().showDetails).toBe(false);
    fireEvent.click(button);
    expect(pane.hidden).toBe(false);
  });

  it('announces each layout politely', async () => {
    await renderLaidOut(callGraphSnapshot('retryingGet'));
    await waitFor(() => {
      expect(screen.getByText('6 nodes and 6 edges shown.')).toBeDefined();
    });
  });

  it('speaks German', async () => {
    l10n.config({ contents: german });
    await renderLaidOut(moduleGraphSnapshot('workspace'));
    const bar = toolbar(german['Graph toolbar']);
    for (const name of [
      german.Back,
      german.Forward,
      german['Focus mode'],
      german['Package boxes'],
      german.Details,
    ]) {
      expect(within(bar).getByRole('button', { name })).toBeDefined();
    }
    expect(
      within(within(bar).getByRole('combobox', { name: german.Visualization })).getByRole(
        'option',
        {
          name: german['Module graph'],
        },
      ),
    ).toBeDefined();
  });
});
