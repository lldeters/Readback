// The keyboard model and the screen reader names of the canvas (WP23, P1-115, P1-116), on the
// page with the real ELK: one node in the tab order, the arrow keys to the next box in their
// direction, Enter and Shift+Enter open the node (openNode), a click and a double-click too,
// Escape leaves the focus mode and the search, and the role names follow the display language.
import { fireEvent, screen, waitFor, within } from '@testing-library/react';
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../l10n/bundle.l10n.de.json';
import { neighborOf, placedBoxes, type PlacedBox } from '../src/hooks/useKeyboardModel';
import { nextLayout, renderLaidOut } from './app';
import { anatomyDocument, callGraphSnapshot, id, moduleGraphSnapshot } from './graph/fixtures';

afterEach(() => {
  l10n.config({ contents: {} });
});

const GET = 'py:retrying_client.RetryingClient.get';
const RETRY = 'py:retrying_client.RetryingClient._request_with_retry';

function nodes(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>('.react-flow__node')];
}

function node(container: HTMLElement, id: string): HTMLElement {
  const found = nodes(container).find((element) => element.dataset.id === id);
  if (found === undefined) {
    throw new Error(`${id} is not rendered`);
  }
  return found;
}

describe('the keyboard model of the canvas', () => {
  it('puts one node in the tab order, the one the view was opened for (P1-115)', async () => {
    const { container } = await renderLaidOut(callGraphSnapshot('retryingGet'));
    const tabbable = nodes(container).filter((element) => element.tabIndex === 0);
    expect(tabbable.map((element) => element.dataset.id)).toEqual([GET]);
    expect(nodes(container).filter((element) => element.tabIndex === -1)).toHaveLength(5);
    // Edges are not focusable; the details pane lists them as buttons.
    for (const edge of container.querySelectorAll('.react-flow__edge')) {
      expect(edge.getAttribute('tabindex')).toBeNull();
    }
  });

  it('keeps the buttons inside the boxes out of the tab order (P1-115)', async () => {
    /** Everything inside the canvas's boxes that Tab stops at. */
    const tabStops = (container: HTMLElement): HTMLElement[] =>
      [
        ...container.querySelectorAll<HTMLElement>(
          '.react-flow__node, .react-flow__node button, .react-flow__node [tabindex]',
        ),
      ].filter((element) => element.tabIndex >= 0);
    // The module graph's external packages have a button that lists their names.
    const modules = await renderLaidOut(moduleGraphSnapshot('workspace'));
    expect(modules.container.querySelectorAll('.module-box__toggle').length).toBeGreaterThan(0);
    expect(tabStops(modules.container)).toHaveLength(1);
    modules.unmount();
    // A collapsed class card has a button that shows its members.
    const cards = await renderLaidOut(anatomyDocument());
    await nextLayout(cards.host, () => {
      cards.layout.updateViewState({ collapsed: { [id('BaseClient')]: true } });
    });
    expect(cards.container.querySelectorAll('.class-card__expand')).toHaveLength(1);
    expect(tabStops(cards.container)).toHaveLength(1);
  });

  it('opens a node with Enter, and moves to the editor with Shift+Enter (P1-115)', async () => {
    const { container, host } = await renderLaidOut(callGraphSnapshot('retryingGet'));
    const get = node(container, GET);
    get.focus();
    expect(document.activeElement).toBe(get);
    fireEvent.keyDown(get, { key: 'Enter' });
    fireEvent.keyDown(get, { key: 'Enter', shiftKey: true });
    expect(host.ofType('openNode')).toEqual([
      { type: 'openNode', nodeId: GET, focusEditor: false },
      { type: 'openNode', nodeId: GET, focusEditor: true },
    ]);
    // Enter also selects the node.
    await waitFor(() => {
      expect(node(container, GET).classList.contains('selected')).toBe(true);
    });
  });

  it('opens a node on a click, and moves to the editor on a double-click', async () => {
    const { container, host } = await renderLaidOut(callGraphSnapshot('retryingGet'));
    fireEvent.click(node(container, RETRY));
    fireEvent.doubleClick(node(container, RETRY));
    expect(host.ofType('openNode')).toEqual([
      { type: 'openNode', nodeId: RETRY, focusEditor: false },
      { type: 'openNode', nodeId: RETRY, focusEditor: true },
    ]);
    await waitFor(() => {
      expect(node(container, RETRY).tabIndex).toBe(0);
    });
    expect(node(container, GET).tabIndex).toBe(-1);
  });

  it('moves the focus and the selection to the next box with the arrow keys', async () => {
    const { container, host } = await renderLaidOut(callGraphSnapshot('retryingGet'));
    const get = node(container, GET);
    get.focus();
    // The call graph runs from left to right: get calls _request_with_retry.
    fireEvent.keyDown(get, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(document.activeElement).toBe(node(container, RETRY));
    });
    expect(node(container, RETRY).tabIndex).toBe(0);
    expect(node(container, RETRY).classList.contains('selected')).toBe(true);
    fireEvent.keyDown(node(container, RETRY), { key: 'ArrowLeft' });
    await waitFor(() => {
      expect(document.activeElement).toBe(node(container, GET));
    });
    // Moving opens nothing.
    expect(host.ofType('openNode')).toEqual([]);
  });

  it('finds the box ahead in each direction, straight ahead before one off to the side', () => {
    const box = (id: string, x: number, y: number) => ({
      id,
      type: 'function',
      position: { x, y },
      width: 40,
      height: 20,
      data: {},
    });
    const boxes = placedBoxes([
      box('center', 100, 100),
      box('right', 200, 100),
      box('nearUpRight', 150, 40),
      box('below', 100, 200),
    ]);
    expect(neighborOf(boxes, 'center', 'ArrowRight')).toBe('right');
    expect(neighborOf(boxes, 'center', 'ArrowDown')).toBe('below');
    expect(neighborOf(boxes, 'center', 'ArrowUp')).toBe('nearUpRight');
    expect(neighborOf(boxes, 'center', 'ArrowLeft')).toBeUndefined();
    expect(neighborOf(boxes, 'missing', 'ArrowLeft')).toBeUndefined();
  });

  it('moves left and right between columns only, never within one', () => {
    // A call graph from left to right as ELK lays it out: the last column holds boxes of
    // different widths, aligned on the left (RetryingClient.get with callers and callees).
    const box = (id: string, x: number, y: number, width: number) => ({
      id,
      type: 'function',
      position: { x, y },
      width,
      height: 41,
      data: {},
    });
    const boxes = placedBoxes([
      box('caller', 420, 530, 240),
      box('timeoutError', 726, 412, 156),
      box('send', 726, 548, 227),
      box('logRetry', 726, 616, 271),
      box('runtimeError', 726, 684, 180),
    ]);
    expect(neighborOf(boxes, 'send', 'ArrowLeft')).toBe('caller');
    expect(neighborOf(boxes, 'logRetry', 'ArrowLeft')).toBe('caller');
    expect(neighborOf(boxes, 'send', 'ArrowRight')).toBeUndefined();
    expect(neighborOf(boxes, 'runtimeError', 'ArrowRight')).toBeUndefined();
    expect(neighborOf(boxes, 'caller', 'ArrowRight')).toBe('send');
    // Up and down move within the column.
    expect(neighborOf(boxes, 'send', 'ArrowUp')).toBe('timeoutError');
    expect(neighborOf(boxes, 'send', 'ArrowDown')).toBe('logRetry');
  });

  it('moves into a package box and out to it again', () => {
    // The module graph with package boxes: shop encloses its modules, so none of them lies
    // beyond its edge, and the box around a module lies beyond none of the module's edges.
    const box = (id: string, x: number, y: number, width: number, height: number) => ({
      id,
      type: 'module',
      position: { x, y },
      width,
      height,
      data: {},
    });
    const boxes = placedBoxes([
      box('ring', 48, 212, 345, 103),
      box('shop', 476, 132, 500, 187),
      { ...box('shop.orders', 16, 46, 130, 36), parentId: 'shop' },
      { ...box('shop.pricing', 196, 68, 138, 36), parentId: 'shop' },
      { ...box('shop.audit', 196, 124, 122, 36), parentId: 'shop' },
      { ...box('shop.models', 354, 40, 130, 36), parentId: 'shop' },
      box('ujson', 1029, 200, 103, 36),
    ]);
    expect(boxes.find((placed) => placed.id === 'shop.audit')).toMatchObject({
      x: 672,
      y: 256,
      parent: 'shop',
    });
    // From the package box into its modules, measured between the centers.
    expect(neighborOf(boxes, 'shop', 'ArrowRight')).toBe('shop.pricing');
    expect(neighborOf(boxes, 'shop', 'ArrowDown')).toBe('shop.audit');
    // A sibling ahead inside the package box is nearer than the box's edge (50 px against 196).
    expect(neighborOf(boxes, 'shop.pricing', 'ArrowLeft')).toBe('shop.orders');
    expect(neighborOf(boxes, 'shop.audit', 'ArrowLeft')).toBe('shop.orders');
    // From a module at the package box's edge out to the box, measured edge to edge, also where
    // a box beyond it lies straight ahead (16 px to the package box's edge against 69 to ujson).
    expect(neighborOf(boxes, 'shop.orders', 'ArrowLeft')).toBe('shop');
    expect(neighborOf(boxes, 'shop.models', 'ArrowUp')).toBe('shop');
    expect(neighborOf(boxes, 'shop.models', 'ArrowRight')).toBe('shop');
    expect(neighborOf(boxes, 'ujson', 'ArrowRight')).toBeUndefined();
    // Other boxes keep the edge rule, inside the package box and beyond it.
    expect(neighborOf(boxes, 'shop.pricing', 'ArrowRight')).toBe('shop.models');
    expect(neighborOf(boxes, 'ujson', 'ArrowLeft')).toBe('shop');
    expect(neighborOf(boxes, 'shop', 'ArrowLeft')).toBe('ring');
    expect(neighborOf(boxes, 'ring', 'ArrowRight')).toBe('shop');
  });

  it('moves between two modules side by side in a package box, not out to it', () => {
    // The package box's center lies between the modules, nearer to each of them than the other
    // module: measured between the centers, the box would win.
    const boxes: PlacedBox[] = [
      { id: 'pkg', x: 0, y: 0, width: 300, height: 100 },
      { id: 'pkg.left', x: 40, y: 40, width: 60, height: 36, parent: 'pkg' },
      { id: 'pkg.right', x: 200, y: 40, width: 60, height: 36, parent: 'pkg' },
    ];
    expect(neighborOf(boxes, 'pkg.right', 'ArrowLeft')).toBe('pkg.left');
    expect(neighborOf(boxes, 'pkg.left', 'ArrowRight')).toBe('pkg.right');
    expect(neighborOf(boxes, 'pkg.left', 'ArrowLeft')).toBe('pkg');
    expect(neighborOf(boxes, 'pkg.right', 'ArrowRight')).toBe('pkg');
    expect(neighborOf(boxes, 'pkg.left', 'ArrowUp')).toBe('pkg');
    expect(neighborOf(boxes, 'pkg', 'ArrowLeft')).toBe('pkg.left');
    expect(neighborOf(boxes, 'pkg', 'ArrowRight')).toBe('pkg.right');
  });

  it('reaches every box of a package from every other one without leaving it, on the page', async () => {
    const page = await renderLaidOut(moduleGraphSnapshot('workspace'));
    await nextLayout(page.host, () => {
      page.layout.updateViewState({ nested: true });
    });
    const keys = ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'] as const;
    /** Where each arrow key moves the focus from a box (the page moves it within the key event). */
    const movesFrom = (from: string): (string | undefined)[] =>
      keys.map((key) => {
        const start = node(page.container, from);
        start.focus();
        fireEvent.keyDown(start, { key });
        return (document.activeElement as HTMLElement | null)?.dataset.id;
      });
    const packages = {
      'py:ring': ['py:ring.a', 'py:ring.b', 'py:ring.c'],
      'py:plugins': ['py:plugins.loader', 'py:plugins.csv_export'],
      'py:shop': ['py:shop.audit', 'py:shop.models', 'py:shop.orders', 'py:shop.pricing'],
    };
    for (const [box, modules] of Object.entries(packages)) {
      // Every box of the package reaches every other one by the arrow keys without leaving it.
      const inside = [box, ...modules];
      const moves = new Map(inside.map((id) => [id, movesFrom(id)]));
      for (const from of inside) {
        const reached = new Set([from]);
        const queue = [from];
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
          for (const target of moves.get(next) ?? []) {
            if (target !== undefined && inside.includes(target) && !reached.has(target)) {
              reached.add(target);
              queue.push(target);
            }
          }
        }
        expect([...reached].sort(), from).toEqual([...inside].sort());
      }
    }
    expect(movesFrom('py:plugins.loader')).toContain('py:plugins');
  });

  it('leaves the focus mode with Escape (P1-115)', async () => {
    const page = await renderLaidOut(callGraphSnapshot('retryingGet'));
    const focusMode = screen.getByRole('button', { name: 'Focus mode' });
    expect(focusMode.hasAttribute('disabled')).toBe(true);
    fireEvent.click(node(page.container, RETRY));
    const before = page.host.ofType('layoutDone').length;
    fireEvent.click(focusMode);
    expect(page.layout.getViewState().focus).toBe(RETRY);
    expect(focusMode.getAttribute('aria-pressed')).toBe('true');
    await waitFor(() => {
      expect(page.host.ofType('layoutDone').length).toBeGreaterThan(before);
    });
    fireEvent.keyDown(node(page.container, RETRY), { key: 'Escape' });
    expect(page.layout.getViewState().focus).toBeUndefined();
    expect(focusMode.getAttribute('aria-pressed')).toBe('false');
    expect(screen.getByText('The focus mode is off.')).toBeDefined();
  });

  it('leaves the search with Escape and comes back to the canvas (P1-115)', async () => {
    const { container } = await renderLaidOut(callGraphSnapshot('retryingGet'));
    const field = screen.getByRole('combobox', { name: 'Search the graph' });
    fireEvent.change(field, { target: { value: '_send' } });
    expect(field.getAttribute('aria-expanded')).toBe('true');
    // The first Escape closes the list, the second clears the search and leaves it.
    fireEvent.keyDown(field, { key: 'Escape' });
    expect(field.getAttribute('aria-expanded')).toBe('false');
    expect((field as HTMLInputElement).value).toBe('_send');
    fireEvent.keyDown(field, { key: 'Escape' });
    expect((field as HTMLInputElement).value).toBe('');
    await waitFor(() => {
      expect(document.activeElement).toBe(node(container, GET));
    });
  });

  it('names the nodes, the edges and their roles for screen readers in German (P1-116)', async () => {
    l10n.config({ contents: german });
    const { container } = await renderLaidOut(callGraphSnapshot('retryingGet'));
    const get = node(container, GET);
    expect(get.getAttribute('aria-roledescription')).toBe(german.node);
    expect(get.getAttribute('aria-label')).toBe(`${german.Method} RetryingClient.get`);
    const hint = document.getElementById(get.getAttribute('aria-describedby') ?? '');
    expect(hint?.textContent).toBe(
      german[
        'Arrow keys move between the nodes, Enter shows the selected node in the editor and Shift+Enter moves the focus there, Escape leaves the focus mode. The details pane lists the edges of the selected node.'
      ],
    );
    const edge = container.querySelector(`.react-flow__edge[data-id="e:calls:${GET}->${RETRY}"]`);
    expect(edge?.getAttribute('aria-roledescription')).toBe(german.edge);
    expect(edge?.getAttribute('aria-label')).toBe(
      german['{source} calls {target}']
        .replace('{source}', 'RetryingClient.get')
        .replace('{target}', 'RetryingClient._request_with_retry'),
    );
    expect(
      within(screen.getByRole('group', { name: german['Graph toolbar'] })).getByRole('combobox', {
        name: german['Search the graph'],
      }),
    ).toBeDefined();
  });
});
