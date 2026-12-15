// The canvas on its own (WP23): React Flow's errors about the shown graph reach the page's report,
// while those of the last layout's edges in the moment React Flow takes a new graph do not
// (FilterMenu.test.tsx shows that moment); and a canvas outside the page keeps its own selection.
import { fireEvent, render, waitFor } from '@testing-library/react';
import type { Edge, Node } from '@xyflow/react';
import { describe, expect, it } from 'vitest';
import { GraphCanvas, RENDER_VISIBLE_ONLY_ABOVE } from '../src/components/GraphCanvas';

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
