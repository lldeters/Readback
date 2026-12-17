// The canvas on its own (WP23): React Flow's errors about the shown graph reach the page's report,
// while those of the last layout's edges in the moment React Flow takes a new graph do not
// (FilterMenu.test.tsx shows that moment); a canvas outside the page keeps its own selection and
// draws the edges of the selected box in their place; the Fit view button and '0' fit with React
// Flow 12's padding; the zoom keys keep the focused box of a large graph rendered, also where it
// sticks out of the canvas, and stay within the zoom limits; only a large graph has the stand-in
// tab stop; and the zoom controls give way on a short canvas, where the zoom keys still work.
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  getViewportForBounds,
  Panel,
  Position,
  useReactFlow,
  type Edge,
  type Node,
  type ReactFlowInstance,
  type Rect,
  type Viewport,
} from '@xyflow/react';
import { useEffect } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  COMPACT_PANELS_CLASS,
  compactPanels,
  GraphCanvas,
  REFIT_OPTIONS,
  RENDER_VISIBLE_ONLY_ABOVE,
  shownPart,
  zoomAround,
  zoomLayout,
} from '../src/components/GraphCanvas';
import { shownViewport } from './app';
import { resizeObservedElements } from './setup';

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

  // React Flow 13 draws the edges of a selected box above the other boxes by default
  // (elevateEdgesOnSelect, false in React Flow 12); the canvas keeps them where they are.
  it('keeps the edges of the selected box at the level of the other edges', async () => {
    // Boxes with their handles given, so that React Flow can draw the edge without measuring them.
    const nodes: Node[] = NODES.map((node) => ({
      ...node,
      handles: [
        { type: 'target', position: Position.Left, x: 0, y: 15 },
        { type: 'source', position: Position.Right, x: 80, y: 15 },
      ],
    }));
    const { container } = render(
      <GraphCanvas
        colorMode="dark"
        onFlowError={() => undefined}
        nodes={nodes}
        edges={[{ id: 'e1', source: 'a', target: 'b' }]}
      />,
    );
    const edgeLevels = () =>
      [...container.querySelectorAll<SVGElement>('.react-flow__edges > svg')]
        .filter((svg) => svg.querySelector('.react-flow__edge') !== null)
        .map((svg) => svg.style.zIndex);
    await waitFor(() => {
      expect(edgeLevels()).toEqual(['0']);
    }, CANVAS_WAIT);
    fireEvent.click(container.querySelector('.react-flow__node[data-id="a"]') ?? container);
    expect(container.querySelector('.react-flow__node.selected')?.getAttribute('data-id')).toBe(
      'a',
    );
    expect(edgeLevels()).toEqual(['0']);
  });

  // React Flow 12's fitView() padding of 0.1 left floor((size - size / 1.1) / 2) px, 1/22 of the
  // canvas, on each side; React Flow 13 reads 0.1 as pixels and fits with 5 % by default. The
  // canvas of jsdom is 100 x 100 px: 4 px on each side, where 5 % would leave 5 px and 0.1 none.
  it("fits the graph with React Flow 12's padding with the Fit view button and with '0'", async () => {
    const { container } = render(
      <GraphCanvas colorMode="dark" onFlowError={() => undefined} nodes={NODES} edges={[]} />,
    );
    // The two boxes span 280 x 30 px; the width decides.
    const fitted = { x: 4, y: 50 - 15 * (92 / 280), zoom: 92 / 280 };
    const expectFitted = async () => {
      await waitFor(() => {
        expect(shownViewport(document).zoom).toBeCloseTo(fitted.zoom, 9);
      }, CANVAS_WAIT);
      expect(shownViewport(document).x).toBeCloseTo(fitted.x, 9);
      expect(shownViewport(document).y).toBeCloseTo(fitted.y, 9);
    };
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Fit view' })).toBeTruthy();
    }, CANVAS_WAIT);
    fireEvent.click(screen.getByRole('button', { name: 'Fit view' }));
    await expectFitted();
    const box = container.querySelector<HTMLElement>('.react-flow__node[data-id="a"]');
    box?.focus();
    expect(fireEvent.keyDown(document.activeElement ?? document.body, { key: '+' })).toBe(false);
    await waitFor(() => {
      expect(shownViewport(document).zoom).toBeCloseTo(fitted.zoom * 1.2, 9);
    });
    expect(fireEvent.keyDown(document.activeElement ?? document.body, { key: '0' })).toBe(false);
    await expectFitted();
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

  /** Hands the test React Flow's instance of the canvas, to set a viewport as a wheel would. */
  function FlowHandle({ flow }: { readonly flow: { current?: ReactFlowInstance } }) {
    const instance = useReactFlow();
    useEffect(() => {
      flow.current = instance;
    }, [flow, instance]);
    return null;
  }

  // Up to RENDER_VISIBLE_ONLY_ABOVE boxes React Flow renders every box, wherever the viewport is,
  // so the box in the tab order stays reachable with Tab and needs no stand-in.
  it('keeps no stand-in in a smaller graph while its box in the tab order is out of view', async () => {
    const flow: { current?: ReactFlowInstance } = {};
    const { container } = render(
      <GraphCanvas colorMode="dark" onFlowError={() => undefined} nodes={NODES} edges={[]}>
        <FlowHandle flow={flow} />
      </GraphCanvas>,
    );
    const tabbable = () => container.querySelector<HTMLElement>('.react-flow__node[tabindex="0"]');
    // The first fit puts both boxes in the view at the lowest zoom.
    await waitFor(() => {
      expect(shownViewport(document).zoom).toBeCloseTo(0.1, 6);
    }, CANVAS_WAIT);
    expect(tabbable()?.dataset.id).toBe('a');
    // Box a spans 0 to 80 px of the flow, 0 to 30 px down: far left of the 100 px canvas.
    const viewport = { x: -1000, y: 0, zoom: 1 };
    await act(async () => {
      await flow.current?.setViewport(viewport);
    });
    expect(shownViewport(document)).toEqual(viewport);
    const canvas = { width: 100, height: 100 };
    expect(shownPart({ x: 0, y: 0, width: 80, height: 30 }, viewport, canvas)).toBeUndefined();
    expect(tabbable()?.dataset.id).toBe('a');
    expect(container.querySelector('.graph-canvas__tab-stop')).toBeNull();
  });

  /**
   * A long row of boxes 400 px apart: above RENDER_VISIBLE_ONLY_ABOVE, so that React Flow renders
   * only the boxes in view. Enters the graph through the stand-in, which centers the first box at
   * the lowest zoom, 0.1, in the canvas of 100 x 100 px that jsdom gives it.
   */
  async function renderLargeRow(): Promise<{
    readonly rendered: () => (string | undefined)[];
    readonly setViewport: (viewport: Viewport) => Promise<void>;
  }> {
    const count = RENDER_VISIBLE_ONLY_ABOVE + 1;
    const nodes: Node[] = Array.from({ length: count }, (_, index) => ({
      id: `n${String(index)}`,
      position: { x: index * 400, y: 0 },
      width: 80,
      height: 30,
      measured: { width: 80, height: 30 },
      data: { label: `n${String(index)}` },
    }));
    const flow: { current?: ReactFlowInstance } = {};
    const { container } = render(
      <GraphCanvas colorMode="dark" onFlowError={() => undefined} nodes={nodes} edges={[]}>
        <FlowHandle flow={flow} />
      </GraphCanvas>,
    );
    await waitFor(() => {
      expect(container.querySelector('.graph-canvas__tab-stop')).not.toBeNull();
    }, CANVAS_WAIT);
    container.querySelector<HTMLElement>('.graph-canvas__tab-stop')?.focus();
    await waitFor(() => {
      expect(focusedId()).toBe('n0');
    }, CANVAS_WAIT);
    return {
      rendered: () =>
        [...container.querySelectorAll<HTMLElement>('.react-flow__node')].map(
          (node) => node.dataset.id,
        ),
      setViewport: async (viewport) => {
        await act(async () => {
          await flow.current?.setViewport(viewport);
        });
        expect(shownViewport(document)).toEqual(viewport);
      },
    };
  }

  function focusedId(): string | undefined {
    return (document.activeElement as HTMLElement | null)?.dataset.id;
  }

  /** Where the middle of a box of the row is on the canvas, in px. */
  function shownMiddle(boxIndex: number): number {
    const { x, zoom } = shownViewport(document);
    return x + (boxIndex * 400 + 40) * zoom;
  }

  /** Where the left edge of a box of the row is on the canvas, in px. */
  function shownLeft(boxIndex: number): number {
    const { x, zoom } = shownViewport(document);
    return x + boxIndex * 400 * zoom;
  }

  /** Presses a key on the focused element and waits for the canvas to show the zoom. */
  async function pressForZoom(key: string, zoom: number): Promise<void> {
    expect(fireEvent.keyDown(document.activeElement ?? document.body, { key })).toBe(false);
    await waitFor(() => {
      expect(shownViewport(document).zoom).toBeCloseTo(zoom, 6);
    });
  }

  it("zooms around the focused box with '+' and '-', so that a large graph keeps rendering it", async () => {
    const { rendered } = await renderLargeRow();
    // The next box is in view, right of the centered first one, so the canvas does not move.
    const before = shownViewport(document);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(focusedId()).toBe('n1');
    }, CANVAS_WAIT);
    expect(shownViewport(document)).toEqual(before);
    const middle = shownMiddle(1);
    // Zoomed around the middle of the canvas (100 px wide in jsdom), the box would leave the view
    // at the second step, and its element the page, taking the keyboard focus with it. Around the
    // box, the box stays where it is and grows; at the fifth step it still lies entirely in view.
    const keepsTheBox = async (key: string, factor: number, zoom: number): Promise<number> => {
      expect(fireEvent.keyDown(document.activeElement ?? document.body, { key })).toBe(false);
      await waitFor(() => {
        expect(shownViewport(document).zoom).toBeCloseTo(zoom * factor, 6);
      });
      expect(focusedId()).toBe('n1');
      expect(rendered()).toContain('n1');
      expect(shownMiddle(1)).toBeCloseTo(middle, 6);
      return zoom * factor;
    };
    let zoom = before.zoom;
    for (let step = 0; step < 5; step++) {
      zoom = await keepsTheBox('+', 1.2, zoom);
    }
    for (let step = 0; step < 5; step++) {
      zoom = await keepsTheBox('-', 1 / 1.2, zoom);
    }
    expect(shownViewport(document).x).toBeCloseTo(before.x, 6);
  });

  it('zooms around the part of the focused box in view where the box sticks out of the canvas', async () => {
    const { rendered, setViewport } = await renderLargeRow();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'ArrowRight' });
    await waitFor(() => {
      expect(focusedId()).toBe('n1');
    }, CANVAS_WAIT);
    // Zoomed with the wheel, the box (20 px wide) sticks out past the canvas's right edge: its
    // left edge is 2 px inside, its middle 8 px outside. React Flow still renders it.
    const { y } = shownViewport(document);
    await setViewport({ x: -2, y, zoom: 0.25 });
    expect(shownLeft(1)).toBe(98);
    expect(shownMiddle(1)).toBe(108);
    expect(focusedId()).toBe('n1');
    // Zoomed out around the middle of the whole box, the box would shrink towards a point outside
    // the canvas and leave it at the second step, and its element the page with the keyboard
    // focus. Around the middle of the part in view, its left edge stays inside.
    let zoom = 0.25;
    for (let step = 0; step < 4; step++) {
      zoom /= 1.2;
      await pressForZoom('-', zoom);
      expect(focusedId()).toBe('n1');
      expect(rendered()).toContain('n1');
      expect(shownLeft(1)).toBeGreaterThan(98);
      expect(shownLeft(1)).toBeLessThan(100);
    }
  });

  it('keeps the zoom keys within the zoom limits', async () => {
    const { rendered, setViewport } = await renderLargeRow();
    // React Flow's setViewport(), which the keys zoom with, does not clamp the zoom to its limits
    // as its zoomIn() and zoomOut() do. At the lowest zoom, '-' leaves the zoom at 0.1, so that
    // '+' then takes it one step up.
    expect(shownViewport(document).zoom).toBeCloseTo(0.1, 6);
    await pressForZoom('-', 0.1);
    await pressForZoom('+', 0.12);
    // Near the highest zoom, '+' stops at 2, and '+' again leaves it there.
    await setViewport({ x: 50 - 40 * 1.9, y: 50 - 15 * 1.9, zoom: 1.9 });
    await pressForZoom('+', 2);
    await pressForZoom('+', 2);
    await pressForZoom('-', 2 / 1.2);
    expect(focusedId()).toBe('n0');
    expect(rendered()).toContain('n0');
  });

  it("keeps the focused box in view with '0' where the fitted view of a large graph leaves it out", async () => {
    const { rendered } = await renderLargeRow();
    const centered = shownViewport(document);
    expect(fireEvent.keyDown(document.activeElement ?? document.body, { key: '+' })).toBe(false);
    await waitFor(() => {
      expect(shownViewport(document).zoom).toBeCloseTo(centered.zoom * 1.2, 6);
    });
    // Fitted, the row is centered at the lowest zoom, far from the first box: '0' zooms out as
    // far as the fit does and keeps the box at the center instead.
    expect(fireEvent.keyDown(document.activeElement ?? document.body, { key: '0' })).toBe(false);
    await waitFor(() => {
      expect(shownViewport(document).zoom).toBeCloseTo(0.1, 6);
    });
    expect(shownViewport(document).x).toBeCloseTo(centered.x, 6);
    expect(focusedId()).toBe('n0');
    expect(rendered()).toContain('n0');
    // Where the fitted view shows the focused box, '0' fits as the Fit view button does.
    fireEvent.click(screen.getByRole('button', { name: 'Fit view' }));
    await waitFor(() => {
      expect(rendered()).not.toContain('n0');
    });
    const fitted = shownViewport(document);
    const middle = [...document.querySelectorAll<HTMLElement>('.react-flow__node')].at(1);
    middle?.focus();
    const middleId = focusedId();
    expect(middleId).toBeDefined();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: '+' });
    await waitFor(() => {
      expect(shownViewport(document).zoom).toBeCloseTo(fitted.zoom * 1.2, 6);
    });
    fireEvent.keyDown(document.activeElement ?? document.body, { key: '0' });
    await waitFor(() => {
      expect(shownViewport(document)).toEqual(fitted);
    });
    expect(focusedId()).toBe(middleId);
  });
});

// Where the zoom keys zoom around: the middle of the part of the focused box in view (ZoomKeys).
describe('shownPart', () => {
  // Wider than high, so that a mix-up of the width and the height shows.
  const CANVAS = { width: 100, height: 60 };
  const BOX = { x: 400, y: 0, width: 80, height: 30 };

  it('gives the box in the canvas px where it lies entirely in view', () => {
    expect(shownPart(BOX, { x: -60, y: 10, zoom: 0.25 }, CANVAS)).toEqual({
      x: 40,
      y: 10,
      width: 20,
      height: 7.5,
    });
  });

  it('gives only the part in view where the box sticks out of the canvas', () => {
    // Past the right edge: 98 to 118 px across, 2 px of it in view.
    expect(shownPart(BOX, { x: -2, y: 10, zoom: 0.25 }, CANVAS)).toEqual({
      x: 98,
      y: 10,
      width: 2,
      height: 7.5,
    });
    // Past the left and the top edge: -10 to 40 px across, -12.5 to 6.25 px down.
    expect(shownPart(BOX, { x: -260, y: -12.5, zoom: 0.625 }, CANVAS)).toEqual({
      x: 0,
      y: 0,
      width: 40,
      height: 6.25,
    });
    // Past every edge: -50 to 190 px across, -15 to 75 px down.
    expect(shownPart(BOX, { x: -1250, y: -15, zoom: 3 }, CANVAS)).toEqual({
      x: 0,
      y: 0,
      width: 100,
      height: 60,
    });
  });

  it('gives nothing where no part of the box is in view', () => {
    expect(shownPart(BOX, { x: 0, y: 10, zoom: 0.25 }, CANVAS)).toBeUndefined();
    expect(shownPart(BOX, { x: -120, y: 10, zoom: 0.25 }, CANVAS)).toBeUndefined();
    expect(shownPart(BOX, { x: -60, y: 60, zoom: 0.25 }, CANVAS)).toBeUndefined();
    expect(shownPart(BOX, { x: -60, y: -7.5, zoom: 0.25 }, CANVAS)).toBeUndefined();
  });
});

// '0' and the Fit view button keep the padding of React Flow 12's fitView() (owner decision of
// 2026-12-16): its 0.1 left floor((size - size / 1.1) / 2) px of the canvas's width and height on
// each side, which React Flow 13 is given as a percentage of the canvas; its own default is 5 %.
describe('REFIT_OPTIONS', () => {
  /** The padding in px that React Flow 12 made of 0.1 (parsePadding() of @xyflow/system 0.0.x). */
  function paddingOf12(size: number): `${number}px` {
    return `${String(Math.floor((size - size / (1 + 0.1)) * 0.5))}px` as `${number}px`;
  }

  const BOUNDS: Rect[] = [
    { x: 0, y: 0, width: 280, height: 30 },
    { x: -40, y: 25, width: 600, height: 900 },
    { x: 10, y: 10, width: 4000, height: 120 },
  ];
  const SIZES = [
    [100, 100],
    [240, 420],
    [1234, 567],
    [1919, 1001],
    [3840, 2160],
  ] as const;

  it('leaves the room around the graph that React Flow 12 left, for every canvas size', () => {
    for (const bounds of BOUNDS) {
      for (const [width, height] of SIZES) {
        const label = `${JSON.stringify(bounds)} in ${String(width)} x ${String(height)}`;
        expect(
          getViewportForBounds(bounds, width, height, 0.1, 2, REFIT_OPTIONS.padding),
          label,
        ).toEqual(
          getViewportForBounds(bounds, width, height, 0.1, 2, {
            x: paddingOf12(width),
            y: paddingOf12(height),
          }),
        );
      }
    }
  });

  it("is not React Flow 13's default padding", () => {
    const bounds = { x: 0, y: 0, width: 280, height: 30 };
    for (const [width, height] of SIZES) {
      // Without zoom limits, so that every difference in the padding shows in the zoom.
      const zoomWith = (padding: Parameters<typeof getViewportForBounds>[5]) =>
        getViewportForBounds(bounds, width, height, 0, Infinity, padding).zoom;
      expect(zoomWith(REFIT_OPTIONS.padding)).toBeCloseTo(
        (width - 2 * Math.floor(width / 22)) / 280,
        12,
      );
      expect(zoomWith(REFIT_OPTIONS.padding)).not.toBeCloseTo(zoomWith('5%'), 9);
    }
  });
});

describe('zoomAround', () => {
  it('keeps the point of the canvas on the same point of the flow', () => {
    const viewport = { x: -2, y: 10, zoom: 0.25 };
    const point = { x: 99, y: 13.75 };
    // The flow point under (99, 13.75) px is (404, 15).
    for (const zoom of [0.5, 0.25 / 1.2, 2]) {
      const zoomed = zoomAround(viewport, zoom, point);
      expect(zoomed.zoom).toBe(zoom);
      expect(404 * zoom + zoomed.x).toBeCloseTo(99, 9);
      expect(15 * zoom + zoomed.y).toBeCloseTo(13.75, 9);
    }
    expect(zoomAround(viewport, 0.5, point)).toEqual({ x: -103, y: 6.25, zoom: 0.5 });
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

// Where a compactable button's label would wrap, or where the button on a row of its own leaves no
// room for even a row of zoom controls, the canvas shows it as its icon (ADR 017).
describe('compactPanels', () => {
  const FIT = { height: 400, panelBottom: 69, labelWraps: false, ownRow: true, button: 26 };

  it('keeps the labels where a row of zoom controls fits below the wrapped panel', () => {
    expect(compactPanels(FIT)).toBe(false);
    expect(compactPanels({ ...FIT, height: 69 + 4 + 26 + 15 })).toBe(false);
  });

  it('shows the icons where the wrapped panel leaves no room for a row of zoom controls', () => {
    expect(compactPanels({ ...FIT, height: 69 + 4 + 26 + 14 })).toBe(true);
    // The wrapped panel leaves the canvas.
    expect(compactPanels({ ...FIT, height: 56 })).toBe(true);
  });

  it('keeps the labels of a panel in one row, however short the canvas', () => {
    expect(compactPanels({ ...FIT, height: 56, panelBottom: 41, ownRow: false })).toBe(false);
  });

  it('shows the icons wherever a label would wrap inside its button', () => {
    expect(compactPanels({ ...FIT, labelWraps: true, ownRow: false })).toBe(true);
  });

  it('keeps the labels in a canvas that is not measured yet', () => {
    expect(compactPanels({ ...FIT, height: 0, labelWraps: true })).toBe(false);
  });
});

describe('the canvas controls on a short canvas', CANVAS_TIMEOUT, () => {
  /** What the mocked layout reports (layOut). */
  interface Geometry {
    /** The canvas's size. */
    width: number;
    height: number;
    /** The plain panel's height, when the test renders one. */
    panel: number;
    /** Lines of the compactable button's label with its full label. */
    labelLines: number;
  }

  let geometry: Geometry;
  /** How often the compactable button's full label was measured (its client rects read). */
  let fullLabelReads: number;

  /**
   * Mocks the layout: the canvas `geometry.width` × `geometry.height` px; the call graph's panel
   * (renderCallGraphPanel) on two rows with its full labels (hop control 15 to 39 px, the button
   * 45 to 69 px) and on one row of 26 px where the canvas makes it compact; the zoom buttons 26 px.
   */
  function layOut(initial: Geometry): void {
    geometry = initial;
    fullLabelReads = 0;
    const compact = (): boolean =>
      document.querySelector('.react-flow')?.classList.contains(COMPACT_PANELS_CLASS) === true;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: HTMLElement,
    ) {
      if (this.classList.contains('react-flow')) {
        return new DOMRect(0, 0, geometry.width, geometry.height);
      }
      if (this.classList.contains('react-flow__panel') && this.classList.contains('top')) {
        if (this.classList.contains('graph-panel__row')) {
          return new DOMRect(15, 15, 200, compact() ? 26 : 54);
        }
        return new DOMRect(15, 15, 150, geometry.panel);
      }
      if (this.classList.contains('hop-control')) {
        return new DOMRect(15, 15, 110, 24);
      }
      if (this.classList.contains('graph-panel__button--compactable')) {
        return compact() ? new DOMRect(137, 15, 30, 26) : new DOMRect(15, 45, 180, 24);
      }
      if (this.classList.contains('react-flow__controls-button')) {
        return new DOMRect(0, 0, 26, 26);
      }
      return new DOMRect(0, 0, 0, 0);
    });
    vi.spyOn(HTMLElement.prototype, 'getClientRects').mockImplementation(function (
      this: HTMLElement,
    ) {
      const full = this.classList.contains('graph-panel__label') && !compact();
      if (full) {
        fullLabelReads += 1;
      }
      const lines = full ? geometry.labelLines : 1;
      return Array.from({ length: lines }, () => new DOMRect()) as unknown as DOMRectList;
    });
  }

  /** The canvas with one panel in the top-left corner that has no compactable button. */
  function renderCanvas(): void {
    render(
      <GraphCanvas colorMode="dark" onFlowError={() => undefined} nodes={NODES} edges={[]}>
        <Panel position="top-left">
          <button type="button">Call levels</button>
        </Panel>
      </GraphCanvas>,
    );
  }

  /** The canvas with a panel like the call graph's (CallGraphView.tsx). */
  function renderCallGraphPanel(): void {
    render(
      <GraphCanvas colorMode="dark" onFlowError={() => undefined} nodes={NODES} edges={[]}>
        <Panel position="top-left" className="graph-panel graph-panel__row">
          <div className="hop-control">
            <select aria-label="Call levels" />
          </div>
          <button type="button" className="graph-panel__button graph-panel__button--compactable">
            <span className="graph-panel__label">Compare with language server</span>
          </button>
        </Panel>
      </GraphCanvas>,
    );
  }

  function controls(): HTMLElement | null {
    return document.querySelector<HTMLElement>('.react-flow__controls');
  }

  function compactShown(): boolean {
    return document.querySelector('.react-flow')?.classList.contains(COMPACT_PANELS_CLASS) === true;
  }

  /** Changes the mocked size and lets the canvas's resize observer report it. */
  function resize(width: number, height: number): void {
    geometry = { ...geometry, width, height };
    act(() => {
      resizeObservedElements();
    });
  }

  it('keeps the column where it fits', async () => {
    layOut({ width: 240, height: 400, panel: 24, labelLines: 1 });
    renderCanvas();
    await waitFor(() => {
      expect(controls()?.classList.contains('vertical')).toBe(true);
    });
  });

  it('lays them out in a row below the panels where the column does not fit', async () => {
    layOut({ width: 240, height: 120, panel: 24, labelLines: 1 });
    renderCanvas();
    await waitFor(() => {
      expect(controls()?.classList.contains('horizontal')).toBe(true);
    });
    expect(screen.getByRole('group', { name: 'Graph controls' })).toBeTruthy();
    for (const name of ['Zoom in', 'Zoom out', 'Fit view']) {
      expect(screen.getByRole('button', { name }).tabIndex).toBe(0);
    }
    // The buttons name their keys in the row too.
    expect(
      ['Zoom in', 'Zoom out', 'Fit view'].map((name) =>
        screen.getByRole('button', { name }).getAttribute('aria-keyshortcuts'),
      ),
    ).toEqual(['Plus =', '-', '0']);
  });

  it('leaves them out where not even the row fits', async () => {
    layOut({ width: 240, height: 74, panel: 24, labelLines: 1 });
    renderCanvas();
    await waitFor(() => {
      expect(controls()).toBeNull();
    });
    expect(screen.queryByRole('button', { name: 'Zoom in' })).toBeNull();
    // The panels stay.
    expect(screen.getByRole('button', { name: 'Call levels' })).toBeTruthy();
    expect(compactShown()).toBe(false);
  });

  // Owner decision of 2026-12-16: the keys zoom and fit at every size, also without the buttons.
  it('zooms and fits with the keys where the zoom controls are left out', async () => {
    layOut({ width: 240, height: 74, panel: 24, labelLines: 1 });
    renderCanvas();
    await waitFor(() => {
      expect(controls()).toBeNull();
    });
    const box = document.querySelector<HTMLElement>('.react-flow__node[data-id="a"]');
    expect(box?.tabIndex).toBe(0);
    box?.focus();
    const target = document.activeElement ?? document.body;
    expect(target).toBe(box);
    const start = shownViewport(document).zoom;
    expect(fireEvent.keyDown(target, { key: '+' })).toBe(false);
    await waitFor(() => {
      expect(shownViewport(document).zoom).toBeCloseTo(start * 1.2, 6);
    });
    expect(fireEvent.keyDown(target, { key: '0' })).toBe(false);
    await waitFor(() => {
      expect(shownViewport(document).zoom).not.toBeCloseTo(start * 1.2, 6);
    });
    const fit = shownViewport(document);
    // Fitting again from another zoom lands on the same view.
    expect(fireEvent.keyDown(target, { key: '-' })).toBe(false);
    await waitFor(() => {
      expect(shownViewport(document).zoom).toBeCloseTo(fit.zoom / 1.2, 6);
    });
    fireEvent.keyDown(target, { key: '0' });
    await waitFor(() => {
      expect(shownViewport(document)).toEqual(fit);
    });
    expect(controls()).toBeNull();
    expect(document.activeElement).toBe(box);
  });

  // Banners arriving, the details pane opening or the panel being resized make a canvas short.
  it('lays the controls out again when the canvas is resized', async () => {
    layOut({ width: 240, height: 400, panel: 24, labelLines: 1 });
    renderCanvas();
    await waitFor(() => {
      expect(controls()?.classList.contains('vertical')).toBe(true);
    });
    resize(240, 120);
    await waitFor(() => {
      expect(controls()?.classList.contains('horizontal')).toBe(true);
    });
    resize(240, 74);
    await waitFor(() => {
      expect(controls()).toBeNull();
    });
    resize(240, 400);
    await waitFor(() => {
      expect(controls()?.classList.contains('vertical')).toBe(true);
    });
  });

  it('keeps the full labels on two rows where the zoom controls still fit below them', async () => {
    layOut({ width: 300, height: 400, panel: 0, labelLines: 1 });
    renderCallGraphPanel();
    await waitFor(() => {
      expect(controls()?.classList.contains('vertical')).toBe(true);
    });
    expect(compactShown()).toBe(false);
  });

  it('shows the icon where the wrapped panel leaves no room for the zoom controls', async () => {
    // Two rows end 69 px below the top: 69 + 4 + 26 + 15 = 114 px would fit a row of controls.
    layOut({ width: 300, height: 100, panel: 0, labelLines: 1 });
    renderCallGraphPanel();
    await waitFor(() => {
      expect(compactShown()).toBe(true);
    });
    // In one row of 26 px the panel ends 41 px below the top, which leaves room for a row.
    await waitFor(() => {
      expect(controls()?.classList.contains('horizontal')).toBe(true);
    });
    const button = screen.getByRole('button', { name: 'Compare with language server' });
    expect(button.tabIndex).toBe(0);
  });

  it('shows the icon wherever the label would wrap inside the button', async () => {
    layOut({ width: 230, height: 400, panel: 0, labelLines: 2 });
    renderCallGraphPanel();
    await waitFor(() => {
      expect(compactShown()).toBe(true);
    });
    expect(controls()?.classList.contains('vertical')).toBe(true);
  });

  // The compact panel cannot measure its full labels: it stays compact while the canvas does not
  // grow beyond the size at which it became compact, and measures them again once it does.
  it('measures the full labels again once the canvas grows', async () => {
    layOut({ width: 300, height: 400, panel: 0, labelLines: 1 });
    renderCallGraphPanel();
    await waitFor(() => {
      expect(controls()?.classList.contains('vertical')).toBe(true);
    });
    resize(300, 100);
    await waitFor(() => {
      expect(compactShown()).toBe(true);
    });
    // Smaller still: compact, although the compact panel alone would not ask for it.
    resize(280, 90);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(compactShown()).toBe(true);
    // Wider, but the full labels still leave no room: compact again after measuring them.
    resize(320, 100);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(compactShown()).toBe(true);
    resize(320, 400);
    await waitFor(() => {
      expect(compactShown()).toBe(false);
    });
    expect(controls()?.classList.contains('vertical')).toBe(true);
  });

  // A wrapping label makes the panel compact whatever the canvas's height, so a canvas that only
  // gets wider has to measure the full label again too.
  it('measures the full labels again once the canvas only gets wider', async () => {
    layOut({ width: 230, height: 400, panel: 0, labelLines: 2 });
    renderCallGraphPanel();
    await waitFor(() => {
      expect(compactShown()).toBe(true);
    });
    // Wider, but the label still wraps: compact again after measuring it.
    fullLabelReads = 0;
    resize(260, 400);
    await waitFor(() => {
      expect(fullLabelReads).toBeGreaterThan(0);
    });
    expect(compactShown()).toBe(true);
    // Wider still, and the label fits on one line: the full labels stay.
    geometry.labelLines = 1;
    fullLabelReads = 0;
    resize(300, 400);
    await waitFor(() => {
      expect(compactShown()).toBe(false);
    });
    expect(fullLabelReads).toBeGreaterThan(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(compactShown()).toBe(false);
    expect(controls()?.classList.contains('vertical')).toBe(true);
  });
});
