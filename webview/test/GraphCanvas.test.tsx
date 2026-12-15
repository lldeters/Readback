// The canvas on its own (WP23): React Flow's errors about the shown graph reach the page's report,
// while those of the last layout's edges in the moment React Flow takes a new graph do not
// (FilterMenu.test.tsx shows that moment); and a canvas outside the page keeps its own selection.
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { Panel, type Edge, type Node } from '@xyflow/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GraphCanvas, RENDER_VISIBLE_ONLY_ABOVE, zoomLayout } from '../src/components/GraphCanvas';

afterEach(() => {
  vi.restoreAllMocks();
});

/**
 * Two tests render 301 boxes in jsdom, which takes about 1.5 s alone and several times that on a
 * loaded machine (parallel test files, CI). The file's tests get a longer timeout than the default
 * 5 s, and wait up to 4 s for the canvas, like the page tests that wait for a real layout
 * (app.tsx).
 */
const CANVAS_TIMEOUT = { timeout: 20_000 } as const;
const CANVAS_WAIT = { timeout: 4_000 } as const;

const NODES: Node[] = [
  {
    id: 'a',
    position: { x: 0, y: 0 },
    width: 80,
    height: 30,
    measured: { width: 80, height: 30 },
    data: { label: 'a' },
  },
  {
    id: 'b',
    position: { x: 200, y: 0 },
    width: 80,
    height: 30,
    measured: { width: 80, height: 30 },
    data: { label: 'b' },
  },
];

describe('GraphCanvas', CANVAS_TIMEOUT, () => {
  it('reports an edge of the shown graph whose handle does not exist (error 008)', async () => {
    const errors: string[] = [];
    const edges: Edge[] = [{ id: 'e1', source: 'a', target: 'b', sourceHandle: 'missing' }];
    render(
      <GraphCanvas
        colorMode="dark"
        onFlowError={(message) => errors.push(message)}
        nodes={NODES}
        edges={edges}
      />,
    );
    await waitFor(() => {
      expect(errors.some((message) => message.startsWith('React Flow error 008:'))).toBe(true);
    });
    expect(errors[0]).toMatch(/edge id: e1\.$/);
  });

  it('keeps a selection of its own outside the page', () => {
    const { container } = render(
      <GraphCanvas colorMode="dark" onFlowError={() => undefined} nodes={NODES} edges={[]} />,
    );
    const nodes = [...container.querySelectorAll<HTMLElement>('.react-flow__node')];
    expect(nodes.map((node) => node.tabIndex)).toEqual([0, -1]);
    fireEvent.click(nodes[1] ?? container);
    const after = [...container.querySelectorAll<HTMLElement>('.react-flow__node')];
    expect(after[1]?.classList.contains('selected')).toBe(true);
    expect(after.map((node) => node.tabIndex)).toEqual([-1, 0]);
  });

  it('keeps a large graph in the tab order while its box in the tab order is out of view (P1-115)', async () => {
    // A long row of boxes: fitted at the lowest zoom, only the middle is in the view, so React
    // Flow renders neither the first box (the one in the tab order) nor the last.
    const count = RENDER_VISIBLE_ONLY_ABOVE + 1;
    const nodes: Node[] = Array.from({ length: count }, (_, index) => ({
      id: `n${String(index)}`,
      position: { x: index * 400, y: 0 },
      width: 80,
      height: 30,
      measured: { width: 80, height: 30 },
      data: { label: `n${String(index)}` },
    }));
    const { container } = render(
      <GraphCanvas colorMode="dark" onFlowError={() => undefined} nodes={nodes} edges={[]} />,
    );
    const rendered = () =>
      [...container.querySelectorAll<HTMLElement>('.react-flow__node')].map(
        (node) => node.dataset.id,
      );
    await waitFor(() => {
      expect(rendered().length).toBeLessThan(count);
    }, CANVAS_WAIT);
    expect(rendered()).not.toContain('n0');
    // The stand-in is the canvas's one tab stop, and it hands the focus on to the first box.
    const stop = container.querySelector<HTMLElement>('.graph-canvas__tab-stop');
    expect(stop?.tabIndex).toBe(0);
    expect(stop?.getAttribute('aria-label')).toBe('Graph canvas');
    stop?.focus();
    await waitFor(() => {
      expect((document.activeElement as HTMLElement | null)?.dataset.id).toBe('n0');
    }, CANVAS_WAIT);
    expect(container.querySelector('.graph-canvas__tab-stop')).toBeNull();
    // Like Tab onto a rendered box, entering through the stand-in selects nothing.
    expect(container.querySelector('.react-flow__node.selected')).toBeNull();
  });

  it('leaves the focus where the user moved it before the stand-in could hand it on (P1-115)', async () => {
    const count = RENDER_VISIBLE_ONLY_ABOVE + 1;
    const nodes: Node[] = Array.from({ length: count }, (_, index) => ({
      id: `n${String(index)}`,
      position: { x: index * 400, y: 0 },
      width: 80,
      height: 30,
      measured: { width: 80, height: 30 },
      data: { label: `n${String(index)}` },
    }));
    const { container } = render(
      <>
        <GraphCanvas colorMode="dark" onFlowError={() => undefined} nodes={nodes} edges={[]} />
        <button type="button">Next</button>
      </>,
    );
    const rendered = () =>
      [...container.querySelectorAll<HTMLElement>('.react-flow__node')].map(
        (node) => node.dataset.id,
      );
    await waitFor(() => {
      expect(container.querySelector('.graph-canvas__tab-stop')).not.toBeNull();
    }, CANVAS_WAIT);
    const stop = container.querySelector<HTMLElement>('.graph-canvas__tab-stop');
    const next = container.querySelector<HTMLElement>(
      'button[type="button"]:not(.react-flow__controls-button)',
    );
    expect(next?.textContent).toBe('Next');
    // Tab, then Tab again before the canvas has brought the first box into view.
    stop?.focus();
    next?.focus();
    await waitFor(() => {
      expect(rendered()).toContain('n0');
    }, CANVAS_WAIT);
    // Give the canvas the frames it would wait for the box.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(document.activeElement).toBe(next);
  });
});

// A short canvas (a small panel with banners and the details pane): the zoom controls give way to
// the panels in the top corners instead of covering them or leaving the canvas (ADR 017).
describe('zoomLayout', () => {
  const BUTTON = 26;

  it('keeps the column wherever it fits below the panels in the top corners', () => {
    // 15 px margin, three buttons of 26 px, 15 px margin.
    expect(zoomLayout(108, 0, BUTTON)).toBe('vertical');
    // The panels end 39 px below the top; 4 px between them and the controls.
    expect(zoomLayout(39 + 4 + 78 + 15, 39, BUTTON)).toBe('vertical');
    // Not measured yet (jsdom, a page that is still loading).
    expect(zoomLayout(0, 0, BUTTON)).toBe('vertical');
  });

  it('lays the controls out in a row where the column does not fit', () => {
    expect(zoomLayout(107, 0, BUTTON)).toBe('horizontal');
    expect(zoomLayout(39 + 4 + 78 + 14, 39, BUTTON)).toBe('horizontal');
    expect(zoomLayout(39 + 4 + 26 + 15, 39, BUTTON)).toBe('horizontal');
  });

  it('leaves them out where not even the row fits', () => {
    expect(zoomLayout(39 + 4 + 26 + 14, 39, BUTTON)).toBe('hidden');
    expect(zoomLayout(55, 0, BUTTON)).toBe('hidden');
  });
});

describe('the zoom controls on a short canvas', CANVAS_TIMEOUT, () => {
  /** Lays the canvas out `height` px tall, its panels in the top corners `panel` px tall. */
  function measured(height: number, panel: number): void {
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('react-flow')) {
        return new DOMRect(0, 0, 240, height);
      }
      if (this.classList.contains('react-flow__panel') && this.classList.contains('top')) {
        return new DOMRect(15, 15, 150, panel);
      }
      if (this.classList.contains('react-flow__controls-button')) {
        return new DOMRect(0, 0, 26, 26);
      }
      return new DOMRect(0, 0, 0, 0);
    });
  }

  function renderCanvas(): void {
    render(
      <GraphCanvas colorMode="dark" onFlowError={() => undefined} nodes={NODES} edges={[]}>
        <Panel position="top-left">
          <button type="button">Call levels</button>
        </Panel>
      </GraphCanvas>,
    );
  }

  function controls(): HTMLElement | null {
    return document.querySelector<HTMLElement>('.react-flow__controls');
  }

  it('keeps the column where it fits', async () => {
    measured(400, 24);
    renderCanvas();
    await waitFor(() => {
      expect(controls()?.classList.contains('vertical')).toBe(true);
    });
  });

  it('lays them out in a row below the panels where the column does not fit', async () => {
    measured(120, 24);
    renderCanvas();
    await waitFor(() => {
      expect(controls()?.classList.contains('horizontal')).toBe(true);
    });
    expect(screen.getByRole('group', { name: 'Graph controls' })).toBeTruthy();
    for (const name of ['Zoom in', 'Zoom out', 'Fit view']) {
      expect(screen.getByRole('button', { name }).tabIndex).toBe(0);
    }
  });

  it('leaves them out where not even the row fits', async () => {
    measured(74, 24);
    renderCanvas();
    await waitFor(() => {
      expect(controls()).toBeNull();
    });
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull();
    // The panels stay.
    expect(screen.getByRole('button', { name: 'Call levels' })).toBeTruthy();
  });
});
