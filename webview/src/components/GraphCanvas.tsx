// The pannable, zoomable canvas of every view (WP21, WP22, WP23). Hearback graphs are read-only:
// nothing can be moved, connected or deleted. The canvas draws the selection, the node at the
// editor's cursor and the search matches that the page shares (views/interaction.ts), and it owns
// the keyboard model (hooks/useKeyboardModel.ts): one box is in the tab order, the arrow keys move
// between boxes, Enter opens a node, Escape leaves the focus mode, and '+', '-' and '0' zoom and
// fit by the zoom controls' steps, with or without them, keeping the focused box in view
// (ZoomKeys). Edges are not focusable; the details pane lists them as buttons. A new graph is
// fitted into the view, the first one of a page takes the viewport the page saved instead, and a
// graph laid out again with the same view state (a new analysis of the same target) keeps the
// viewport. Above 300 boxes only the visible part is rendered; while the box in the tab order is
// outside the view, a stand-in keeps the graph in the tab order and moves the focus to that box.
import * as l10n from '@vscode/l10n';
import {
  Background,
  Controls,
  getNodesBounds,
  getViewportForBounds,
  ReactFlow,
  useNodesStore,
  useOptionsStore,
  useReactFlow,
  useReactFlowStoreApi,
  useViewportStore,
  type AriaLabelConfig,
  type Edge,
  type EdgeTypes,
  type FitViewOptions,
  type InternalNode,
  type Node,
  type NodeMouseHandler,
  type NodesStore,
  type NodeTypes,
  type OnMoveEnd,
  type ReactFlowState,
  type ReactFlowStoreApi,
  type ViewportStore,
  type XYPosition,
} from '@xyflow/react';
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import type { FlowColorMode } from '../hooks/useThemeKind';
import {
  placedBoxes,
  useKeyboardModel,
  ZOOM_KEY_SHORTCUTS,
  type ZoomAction,
} from '../hooks/useKeyboardModel';
import type { Viewport } from '../state/viewState';
import {
  nextFocusRequest,
  useGraphInteraction,
  type FocusRequest,
  type GraphInteraction,
  type ViewportRequest,
} from '../views/interaction';

// Stable empty arrays: new ones on every render would make React Flow resynchronize its store.
const NO_NODES: Node[] = [];
const NO_EDGES: Edge[] = [];
const NO_MATCHES: ReadonlySet<string> = new Set();

/** Above this many boxes, only the boxes and edges in the viewport are rendered. */
export const RENDER_VISIBLE_ONLY_ABOVE = 300;

/** How long a move to a node takes, unless motion is reduced. */
const MOVE_DURATION_MS = 200;

/** How many frames the canvas waits for a box to be rendered before it gives up focusing it. */
const MAX_FOCUS_FRAMES = 30;

export interface GraphCanvasProps<N extends Node = Node, E extends Edge = Edge> {
  readonly colorMode: FlowColorMode;
  /** Receives React Flow's own error reports (for example a container without size). */
  readonly onFlowError: (message: string) => void;
  /** The laid-out graph. */
  readonly nodes?: N[];
  readonly edges?: E[];
  /**
   * What the graph was laid out for (FlowGraph.fitKey): the canvas fits a graph into the view when
   * this changes, and keeps the viewport for a new layout with the same key. Without one, every
   * new array of nodes is fitted.
   */
  readonly fitKey?: string;
  /** Module constants: React Flow reports new objects on every render as an error. */
  readonly nodeTypes?: NodeTypes;
  readonly edgeTypes?: EdgeTypes;
  /** Called after the canvas handled a click on a node (selection and openNode). */
  readonly onNodeClick?: NodeMouseHandler<N>;
  /** Rendered inside the canvas, e.g. panels and SVG definitions. */
  readonly children?: ReactNode;
}

/**
 * Room around the graph when it is fitted into the view: above it for the panels in the top
 * corners (the edge toggles, the hop control), on the left for the zoom controls.
 */
const FIT_VIEW_OPTIONS: FitViewOptions = {
  padding: { top: '56px', right: '24px', bottom: '24px', left: '56px' },
};

/**
 * How the Fit view button and '0' fit the graph into the view, given here so that '0' can work out
 * where the fit puts a box (ZoomKeys): 1/22 of the canvas's width and height on each side, the
 * default padding of React Flow 12's fitView() (0.1). React Flow 13 reads a number as pixels and
 * defaults to 5%, so the same padding is given as a percentage.
 */
export const REFIT_OPTIONS = { padding: `${100 / 22}%` } as const satisfies FitViewOptions;

/** React Flow's step of zoomIn() and zoomOut(), which the zoom buttons take. */
const ZOOM_STEP = 1.2;

/** The member rows of class cards, by member id: the card that shows the row. */
function rowOwners(nodes: readonly Node[]): Map<string, string> {
  const owners = new Map<string, string>();
  for (const node of nodes) {
    const model = (node.data as { readonly model?: unknown } | undefined)?.model;
    if (typeof model !== 'object' || model === null || !('sections' in model)) {
      continue;
    }
    const sections = (model as { readonly sections: readonly unknown[] }).sections;
    for (const section of sections) {
      for (const row of (section as { readonly rows: readonly unknown[] }).rows) {
        const { node: member, inheritedFrom } = row as {
          readonly node: { readonly id: string };
          readonly inheritedFrom?: string;
        };
        // An inherited row stands for the base's member, whose own row is in the base's card.
        if (inheritedFrom === undefined || !owners.has(member.id)) {
          owners.set(member.id, node.id);
        }
      }
    }
  }
  return owners;
}

interface Decoration {
  readonly selected: boolean;
  readonly tabbable: boolean;
  readonly className: string;
  readonly roleText: string;
  readonly hintId: string;
}

// The decorated copy of each node for its last decoration: a selection change replaces only the
// nodes whose decoration changed, so React Flow re-renders only those.
const decoratedNodes = new WeakMap<Node, { readonly key: string; readonly node: Node }>();

function decorateNode<N extends Node>(node: N, decoration: Decoration): N {
  const key = JSON.stringify(decoration);
  const cached = decoratedNodes.get(node);
  if (cached?.key === key) {
    return cached.node as N;
  }
  const decorated: N = {
    ...node,
    selected: decoration.selected,
    ...(decoration.className === '' ? {} : { className: decoration.className }),
    // React Flow puts every focusable node in the tab order and names its role in English.
    domAttributes: {
      tabIndex: decoration.tabbable ? 0 : -1,
      'aria-roledescription': decoration.roleText,
      'aria-describedby': decoration.hintId,
    },
  };
  decoratedNodes.set(node, { key, node: decorated });
  return decorated;
}

const decoratedEdges = new WeakMap<Edge, { readonly key: string; readonly edge: Edge }>();

function decorateEdge<E extends Edge>(edge: E, roleText: string): E {
  const cached = decoratedEdges.get(edge);
  if (cached?.key === roleText) {
    return cached.edge as E;
  }
  const decorated: E = { ...edge, domAttributes: { 'aria-roledescription': roleText } };
  decoratedEdges.set(edge, { key: roleText, edge: decorated });
  return decorated;
}

/** Whether a click landed on a control inside a node (a button that expands, say). */
function onControl(event: { readonly target: EventTarget | null }): boolean {
  return event.target instanceof Element && event.target.closest('button, input, select') !== null;
}

const selectPanZoom = (state: ReactFlowState): ReactFlowState['panZoom'] => state.panZoom;
const selectTransform = (state: ViewportStore): ViewportStore['transform'] => state.transform;
const selectDomNode = (state: ReactFlowState): ReactFlowState['domNode'] => state.domNode;

/** React Flow's margin around a panel (.react-flow__panel in its stylesheet). */
const PANEL_MARGIN = 15;
/** The room kept between the panels in the top corners and the zoom controls below them. */
const PANEL_GAP = 4;
/** Zoom in, zoom out and fit view. */
const ZOOM_BUTTONS = 3;
/** The height of a zoom button in React Flow's stylesheet, until one is measured. */
const ZOOM_BUTTON_HEIGHT = 26;

/** React Flow's class of each zoom button (Controls). */
const ZOOM_BUTTON_CLASSES: Readonly<Record<ZoomAction, string>> = {
  zoomIn: 'react-flow__controls-zoomin',
  zoomOut: 'react-flow__controls-zoomout',
  fitView: 'react-flow__controls-fitview',
};

/** How the zoom controls sit in the canvas's bottom-left corner (zoomLayout). */
export type ZoomLayout = 'vertical' | 'horizontal' | 'hidden';

/**
 * How the zoom controls fit a canvas `height` px tall whose panels in the top corners (the call
 * graph's hop control and comparison, the edge toggles) end `panelBottom` px below its top, 0
 * without such panels: in a column as React Flow draws them, else in a row, else not at all, so
 * that they never cover a panel or leave the canvas (ADR 017); the zoom keys of the keyboard model
 * work without them. A canvas that is not measured yet keeps the column.
 */
export function zoomLayout(height: number, panelBottom: number, button: number): ZoomLayout {
  if (height <= 0) {
    return 'vertical';
  }
  const top = panelBottom > 0 ? panelBottom + PANEL_GAP : PANEL_MARGIN;
  const room = height - top - PANEL_MARGIN;
  if (room >= ZOOM_BUTTONS * button) {
    return 'vertical';
  }
  return room >= button ? 'horizontal' : 'hidden';
}

/**
 * What compactPanels() reads from a canvas whose panels in the top corners show their buttons'
 * full labels.
 */
export interface PanelFit {
  /** The canvas's height. */
  readonly height: number;
  /** How far below the canvas's top the panels in the top corners end. */
  readonly panelBottom: number;
  /** The label of a compactable button wraps inside the button. */
  readonly labelWraps: boolean;
  /** A compactable button starts a row of its own below another control of its panel. */
  readonly ownRow: boolean;
  /** The height of a zoom button. */
  readonly button: number;
}

/**
 * Whether the compactable buttons of the panels in the top corners (the call graph's "Compare
 * with language server") show their icons in place of their labels (ADR 017): where a label would
 * wrap inside its button, and where a button on a row of its own leaves no room below the panels
 * for even a row of zoom controls, or leaves the canvas. A canvas that is not measured yet keeps
 * the labels.
 */
export function compactPanels(fit: PanelFit): boolean {
  if (fit.height <= 0) {
    return false;
  }
  return (
    fit.labelWraps ||
    (fit.ownRow && zoomLayout(fit.height, fit.panelBottom, fit.button) === 'hidden')
  );
}

/** The class with which the canvas shows its panels' compactable buttons as icons (theme.css). */
export const COMPACT_PANELS_CLASS = 'graph-canvas--compact';

/** A canvas's size, in px: for example when its panels became compact (CanvasControls). */
interface Size {
  readonly width: number;
  readonly height: number;
}

/** Reads a PanelFit's labelWraps and ownRow from the compactable buttons of one top panel. */
function compactableFit(panel: HTMLElement): { labelWraps: boolean; ownRow: boolean } {
  let labelWraps = false;
  let ownRow = false;
  for (const button of panel.querySelectorAll<HTMLElement>('.graph-panel__button--compactable')) {
    // An inline label has one client rect per line.
    const lines = button.querySelector('.graph-panel__label')?.getClientRects().length ?? 0;
    labelWraps ||= lines > 1;
    const top = button.getBoundingClientRect().top;
    ownRow ||= [...panel.children].some(
      (other) =>
        other !== button &&
        !other.contains(button) &&
        top >= other.getBoundingClientRect().bottom - 1,
    );
  }
  return { labelWraps, ownRow };
}

/**
 * The zoom controls, laid out by zoomLayout(), and the compact panels of compactPanels(): the
 * canvas is measured whenever its size changes (which also rewraps the panels in the top corners)
 * and whenever the canvas renders. Compact panels hide the full labels they would be measured by,
 * so they stay compact until the canvas grows beyond the size at which they became compact; then
 * the labels come back and are measured again before the browser paints. The buttons name their
 * keys (aria-keyshortcuts, ZOOM_KEY_SHORTCUTS).
 */
function CanvasControls({
  label,
  onCompactChange,
}: {
  readonly label: string;
  readonly onCompactChange: (compact: boolean) => void;
}) {
  const domNode = useOptionsStore(selectDomNode);
  const group = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<ZoomLayout>('vertical');
  const button = useRef(ZOOM_BUTTON_HEIGHT);
  const compactAt = useRef<Size | undefined>(undefined);
  const measure = useCallback(() => {
    if (domNode === null) {
      return;
    }
    const canvas = domNode.getBoundingClientRect();
    let panelBottom = 0;
    let labelWraps = false;
    let ownRow = false;
    for (const panel of domNode.querySelectorAll<HTMLElement>('.react-flow__panel.top')) {
      panelBottom = Math.max(panelBottom, panel.getBoundingClientRect().bottom - canvas.top);
      const fit = compactableFit(panel);
      labelWraps ||= fit.labelWraps;
      ownRow ||= fit.ownRow;
    }
    const measured = domNode
      .querySelector<HTMLElement>('.react-flow__controls-button')
      ?.getBoundingClientRect().height;
    if (measured !== undefined && measured > 0) {
      button.current = measured;
    }
    if (domNode.classList.contains(COMPACT_PANELS_CLASS)) {
      const at = compactAt.current;
      if (at === undefined || canvas.width > at.width + 0.5 || canvas.height > at.height + 0.5) {
        compactAt.current = undefined;
        onCompactChange(false);
      }
    } else if (
      compactPanels({
        height: canvas.height,
        panelBottom,
        labelWraps,
        ownRow,
        button: button.current,
      })
    ) {
      compactAt.current = { width: canvas.width, height: canvas.height };
      onCompactChange(true);
    }
    setLayout(zoomLayout(canvas.height, panelBottom, button.current));
  }, [domNode, onCompactChange]);
  useLayoutEffect(() => {
    measure();
  });
  // React Flow's buttons take no aria-keyshortcuts. React leaves an attribute it does not render
  // alone, and buttons that come back with the controls get it after the render that adds them.
  useLayoutEffect(() => {
    for (const [action, keys] of Object.entries(ZOOM_KEY_SHORTCUTS)) {
      group.current
        ?.querySelector(`.${ZOOM_BUTTON_CLASSES[action as ZoomAction]}`)
        ?.setAttribute('aria-keyshortcuts', keys);
    }
  });
  useEffect(() => {
    if (domNode === null) {
      return undefined;
    }
    const observer = new ResizeObserver(measure);
    observer.observe(domNode);
    return () => {
      observer.disconnect();
    };
  }, [domNode, measure]);
  if (layout === 'hidden') {
    return null;
  }
  // React Flow names the control panel but gives it no role; the group makes the name count.
  return (
    <div ref={group} role="group" aria-label={label}>
      <Controls showInteractive={false} orientation={layout} fitViewOptions={REFIT_OPTIONS} />
    </div>
  );
}

/** A rectangle: a box in the flow's coordinates, or the part of one in view in the canvas's px. */
export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Where React Flow places a box, in the flow's coordinates. */
function boxRect(node: InternalNode): Rect {
  const { x, y } = node.internals.positionAbsolute;
  return {
    x,
    y,
    width: node.measured.width ?? node.width ?? node.initialWidth ?? 0,
    height: node.measured.height ?? node.height ?? node.initialHeight ?? 0,
  };
}

/**
 * The part of a box (in the flow's coordinates) that a viewport shows on a canvas, in the canvas's
 * px; undefined when none of it is in view.
 */
export function shownPart(box: Rect, viewport: Viewport, canvas: Size): Rect | undefined {
  const { x, y, zoom } = viewport;
  const left = Math.max(0, box.x * zoom + x);
  const top = Math.max(0, box.y * zoom + y);
  const right = Math.min(canvas.width, (box.x + box.width) * zoom + x);
  const bottom = Math.min(canvas.height, (box.y + box.height) * zoom + y);
  return right > left && bottom > top
    ? { x: left, y: top, width: right - left, height: bottom - top }
    : undefined;
}

/** The viewport at another zoom that keeps a point of the canvas (px) on the same flow point. */
export function zoomAround(viewport: Viewport, zoom: number, point: XYPosition): Viewport {
  const scale = zoom / viewport.zoom;
  return {
    x: point.x - (point.x - viewport.x) * scale,
    y: point.y - (point.y - viewport.y) * scale,
    zoom,
  };
}

/** Where fitView(REFIT_OPTIONS) puts the viewport (fitViewport() of @xyflow/system). */
function fittedViewport(stores: ReactFlowStoreApi): Viewport | undefined {
  const { nodeLookup } = stores.nodesStore.getState();
  const { width, height } = stores.viewportStore.getState();
  const { minZoom, maxZoom } = stores.optionsStore.getState();
  // fitView() fits the measured boxes that are not hidden.
  const boxes = [...nodeLookup.values()].filter(
    (node) =>
      (node.measured.width ?? 0) > 0 && (node.measured.height ?? 0) > 0 && node.hidden !== true,
  );
  if (boxes.length === 0 || width <= 0 || height <= 0) {
    return undefined;
  }
  return getViewportForBounds(
    getNodesBounds(boxes, { nodeLookup }),
    width,
    height,
    minZoom,
    maxZoom,
    REFIT_OPTIONS.padding,
  );
}

/** The box of this canvas that has the keyboard focus, or a control in it, if one does. */
function focusedBox(
  stores: ReactFlowStoreApi,
  target: EventTarget | null,
): InternalNode | undefined {
  const element =
    target instanceof Element ? target.closest<HTMLElement>('.react-flow__node') : null;
  const id = element?.dataset.id;
  const { domNode } = stores.optionsStore.getState();
  if (element === null || id === undefined || domNode?.contains(element) !== true) {
    return undefined;
  }
  return stores.nodesStore.getState().nodeLookup.get(id);
}

/**
 * Hands the canvas's key handler, which sits outside React Flow's store, what the zoom keys do,
 * whether or not zoomLayout() shows the zoom buttons. The keys take the buttons' steps (React
 * Flow's zoomIn() and zoomOut() by ZOOM_STEP, fitView() with REFIT_OPTIONS), but keep the box that
 * has the keyboard focus, or a control in it, in view: '+' and '-' zoom around the middle of the
 * part of it in view, which keeps its place, where the buttons zoom around the canvas's middle;
 * and where only the boxes in view are rendered (above RENDER_VISIBLE_ONLY_ABOVE boxes) and the
 * fitted view leaves that box out, '0' zooms out as far as the fit does and centers the box.
 * Otherwise React Flow would take the box's element off the page, and the keyboard focus with it
 * (P1-115). With the focus elsewhere in the canvas (the stand-in tab stop, a button on it) the
 * keys do what the buttons do.
 */
function ZoomKeys({
  zoomRef,
  onlyVisible,
}: {
  readonly zoomRef: RefObject<
    ((action: ZoomAction, target: EventTarget | null) => void) | undefined
  >;
  readonly onlyVisible: boolean;
}) {
  const stores = useReactFlowStoreApi();
  const { zoomIn, zoomOut, fitView, setViewport, setCenter } = useReactFlow();
  useLayoutEffect(() => {
    const zoomBy = (action: 'zoomIn' | 'zoomOut', box: InternalNode | undefined) => {
      const { transform, width, height } = stores.viewportStore.getState();
      const { minZoom, maxZoom } = stores.optionsStore.getState();
      const [x, y, zoom] = transform;
      const part =
        box === undefined ? undefined : shownPart(boxRect(box), { x, y, zoom }, { width, height });
      if (part === undefined) {
        return action === 'zoomIn' ? zoomIn() : zoomOut();
      }
      const step = action === 'zoomIn' ? zoom * ZOOM_STEP : zoom / ZOOM_STEP;
      const next = Math.min(maxZoom, Math.max(minZoom, step));
      const middle = { x: part.x + part.width / 2, y: part.y + part.height / 2 };
      return setViewport(zoomAround({ x, y, zoom }, next, middle));
    };
    const fit = (box: InternalNode | undefined) => {
      const fitted = onlyVisible && box !== undefined ? fittedViewport(stores) : undefined;
      if (box !== undefined && fitted !== undefined) {
        const rect = boxRect(box);
        if (shownPart(rect, fitted, stores.viewportStore.getState()) === undefined) {
          return setCenter(rect.x + rect.width / 2, rect.y + rect.height / 2, {
            zoom: fitted.zoom,
          });
        }
      }
      return fitView(REFIT_OPTIONS);
    };
    zoomRef.current = (action, target) => {
      const box = focusedBox(stores, target);
      void (action === 'fitView' ? fit(box) : zoomBy(action, box));
    };
    return () => {
      zoomRef.current = undefined;
    };
  }, [zoomRef, onlyVisible, stores, zoomIn, zoomOut, fitView, setViewport, setCenter]);
  return null;
}

/** Reports every viewport the canvas shows (test mode, GraphInteraction.viewportShown). */
function ViewportReporter({ onChange }: { readonly onChange: (viewport: Viewport) => void }) {
  const [x, y, zoom] = useViewportStore(selectTransform);
  useEffect(() => {
    onChange({ x, y, zoom });
  }, [x, y, zoom, onChange]);
  return null;
}

interface ViewportKeeperProps {
  readonly nodes: readonly Node[];
  readonly fitKey: unknown;
  readonly savedViewport: Viewport | undefined;
  readonly request: FocusRequest | undefined;
  readonly viewportRequest: ViewportRequest | undefined;
  readonly boxOf: (nodeId: string) => string | undefined;
  readonly reduceMotion: boolean;
}

/**
 * Fits or restores the viewport for each new graph and carries out focus requests: it centers the
 * box that shows the node when it is not entirely in view and, when asked, moves the keyboard
 * focus to it once it is rendered. A request for a node that a new layout will show waits for it.
 */
function ViewportKeeper({
  nodes,
  fitKey,
  savedViewport,
  request,
  viewportRequest,
  boxOf,
  reduceMotion,
}: ViewportKeeperProps) {
  const flow = useReactFlow();
  const stores = useReactFlowStoreApi();
  // React Flow's pan and zoom instance: a viewport set on one that is then replaced is lost.
  const panZoom = useOptionsStore(selectPanZoom);
  const fitted = useRef<
    { readonly key: unknown; readonly panZoom: unknown; readonly restored: boolean } | undefined
  >(undefined);
  const handled = useRef<number | undefined>(undefined);
  // Only the first graph of the canvas takes the saved viewport.
  const [initialViewport] = useState(savedViewport);

  useEffect(() => {
    if (nodes.length === 0 || panZoom === null) {
      return;
    }
    const last = fitted.current;
    if (last !== undefined && last.key === fitKey && last.panZoom === panZoom) {
      return;
    }
    // A new instance for the same graph repeats what the last one did: React's StrictMode mounts
    // React Flow twice in development builds (F5, the integration tests), and the viewport set on
    // the first instance is gone.
    const restored =
      initialViewport !== undefined &&
      (last === undefined || (last.key === fitKey && last.restored));
    fitted.current = { key: fitKey, panZoom, restored };
    if (restored) {
      void flow.setViewport(initialViewport);
    } else {
      void flow.fitView(FIT_VIEW_OPTIONS);
    }
  }, [nodes, fitKey, flow, initialViewport, panZoom]);

  useEffect(() => {
    if (viewportRequest !== undefined) {
      void flow.setViewport(viewportRequest.viewport);
    }
  }, [viewportRequest, flow]);

  useEffect(() => {
    if (request === undefined || handled.current === request.sequence) {
      return;
    }
    const boxId = boxOf(request.nodeId);
    const box = boxId === undefined ? undefined : flow.getInternalNode(boxId);
    if (boxId === undefined || box === undefined) {
      return;
    }
    handled.current = request.sequence;
    const { width, height } = stores.viewportStore.getState();
    const { domNode } = stores.optionsStore.getState();
    const { x, y, zoom } = flow.getViewport();
    const size = { width: box.measured.width ?? 0, height: box.measured.height ?? 0 };
    const at = box.internals.positionAbsolute;
    const left = at.x * zoom + x;
    const top = at.y * zoom + y;
    const visible =
      left >= 0 &&
      top >= 0 &&
      left + size.width * zoom <= width &&
      top + size.height * zoom <= height;
    if (!visible) {
      void flow.setCenter(at.x + size.width / 2, at.y + size.height / 2, {
        zoom,
        duration: reduceMotion ? 0 : MOVE_DURATION_MS,
      });
    }
    if (!request.moveFocus || domNode === null) {
      return;
    }
    // Off-screen boxes are rendered only once they are in view (onlyRenderVisibleElements). The
    // focus moves only while it is where the request came from, or nowhere: the element it came
    // from may have left the page (the stand-in tab stop does once the box is rendered).
    const { from } = request;
    const ownerDocument = domNode.ownerDocument;
    let frames = 0;
    const tryFocus = (): void => {
      const active = ownerDocument.activeElement;
      if (active !== from && active !== null && active !== ownerDocument.body) {
        return;
      }
      const element = [...domNode.querySelectorAll<HTMLElement>('.react-flow__node')].find(
        (candidate) => candidate.dataset.id === boxId,
      );
      if (element !== undefined) {
        element.focus({ preventScroll: true });
      } else if (++frames < MAX_FOCUS_FRAMES) {
        requestAnimationFrame(tryFocus);
      }
    };
    tryFocus();
  }, [request, nodes, boxOf, flow, stores, reduceMotion]);
  return null;
}

/**
 * Whether React Flow renders the box: with onlyRenderVisibleElements (a viewport given) only the
 * boxes that overlap the viewport, and those it has not measured yet (getNodesInside() of
 * @xyflow/system).
 */
function rendersBox(
  nodes: NodesStore,
  viewport: ViewportStore | undefined,
  boxId: string,
): boolean {
  if (viewport === undefined) {
    return true;
  }
  const node = nodes.nodeLookup.get(boxId);
  if (node === undefined) {
    return false;
  }
  if (node.internals.handleBounds === undefined) {
    return true;
  }
  const [x, y, zoom] = viewport.transform;
  return shownPart(boxRect(node), { x, y, zoom }, viewport) !== undefined;
}

interface TabStopProps {
  /** The box in the tab order (the roving tabindex). */
  readonly boxId: string | undefined;
  readonly onlyVisible: boolean;
  readonly label: string;
  /** Moves the keyboard focus to the box, centering it first. */
  readonly onEnter: () => void;
}

/**
 * Keeps the graph in the tab order while the box in the tab order is not rendered (above
 * RENDER_VISIBLE_ONLY_ABOVE boxes, outside the viewport): a stand-in that Tab reaches, which hands
 * the focus on to that box once the canvas has moved it into view (P1-115).
 */
function TabStop({ boxId, onlyVisible, label, onEnter }: TabStopProps) {
  // Like React Flow's own choice of the boxes it renders (useVisibleNodeIds()).
  const viewport = useViewportStore((state) => (onlyVisible ? state : undefined));
  const rendered = useNodesStore(
    useCallback(
      (state: NodesStore) => boxId === undefined || rendersBox(state, viewport, boxId),
      [boxId, viewport],
    ),
  );
  if (rendered) {
    return null;
  }
  return (
    <div
      className="graph-canvas__tab-stop visually-hidden"
      tabIndex={0}
      role="group"
      aria-label={label}
      onFocus={onEnter}
    />
  );
}

/** The interaction of a canvas rendered without the page (tests): its own selection only. */
function useOwnInteraction(): GraphInteraction {
  const [selected, setSelected] = useState<string | undefined>();
  const [focusRequest, setFocusRequest] = useState<FocusRequest | undefined>();
  return useMemo<GraphInteraction>(
    () => ({
      selected,
      highlighted: undefined,
      matches: NO_MATCHES,
      focusRequest,
      savedViewport: undefined,
      reduceMotion: true,
      defaultNode: undefined,
      select: setSelected,
      moveTo: (nodeId) => {
        setSelected(nodeId);
        const from = document.activeElement;
        setFocusRequest((last) => nextFocusRequest(last, nodeId, true, from));
      },
      focusBox: (boxId) => {
        const from = document.activeElement;
        setFocusRequest((last) => nextFocusRequest(last, boxId, true, from));
      },
      open: () => undefined,
      escape: () => undefined,
      viewportChanged: () => undefined,
    }),
    [selected, focusRequest],
  );
}

export function GraphCanvas<N extends Node = Node, E extends Edge = Edge>({
  colorMode,
  onFlowError,
  nodes,
  edges,
  fitKey,
  nodeTypes,
  edgeTypes,
  onNodeClick,
  children,
}: GraphCanvasProps<N, E>) {
  const shared = useGraphInteraction();
  const own = useOwnInteraction();
  const interaction = shared ?? own;
  const { selected, highlighted, matches, select, open, escape, moveTo } = interaction;
  // Read after l10n.config() has run, so these must not be module constants.
  const ariaLabels = useMemo(() => flowAriaLabels(), []);
  const controlsLabel = ariaLabels['controls.ariaLabel'];
  const [compactPanelsShown, setCompactPanelsShown] = useState(false);
  const hintId = useId();
  // The ids of the edges shown now; set before React Flow's store takes the new graph.
  const shownEdgeIds = useRef<ReadonlySet<string>>(new Set());
  const handleError = useCallback(
    (code: string, message: string) => {
      // A new layout reaches React Flow's store with its boxes first and its edges after them:
      // for a moment the edges of the last layout meet the new boxes, and those whose row is gone
      // (a filter hid a member) report error 008. The next update drops them; only an edge of the
      // shown graph without its handle is an error.
      if (code === '008') {
        const edgeId = /edge id: (.*)\.$/s.exec(message)?.[1];
        if (edgeId !== undefined && !shownEdgeIds.current.has(edgeId)) {
          return;
        }
      }
      onFlowError(`React Flow error ${code}: ${message}`);
    },
    [onFlowError],
  );

  const source = nodes ?? (NO_NODES as N[]);
  const owners = useMemo(() => rowOwners(source), [source]);
  const ids = useMemo(() => new Set(source.map((node) => node.id)), [source]);
  const boxOf = useCallback(
    (nodeId: string): string | undefined => (ids.has(nodeId) ? nodeId : owners.get(nodeId)),
    [ids, owners],
  );
  const boxes = useMemo(() => placedBoxes(source), [source]);
  const selectedBox = selected === undefined ? undefined : boxOf(selected);
  const defaultBox =
    interaction.defaultNode === undefined ? undefined : boxOf(interaction.defaultNode);
  // The roving tabindex: the selected box, else the one the view was opened for, else the first.
  const current = selectedBox ?? defaultBox ?? boxes[0]?.id;

  const shownNodes = useMemo(() => {
    const roleText = l10n.t('node');
    return source.map((node) =>
      decorateNode(node, {
        selected: node.id === selected,
        tabbable: node.id === current,
        className: [
          node.id === highlighted ? 'is-highlighted' : '',
          matches.has(node.id) ? 'is-search-match' : '',
        ]
          .filter((name) => name !== '')
          .join(' '),
        roleText,
        hintId,
      }),
    );
  }, [source, selected, current, highlighted, matches, hintId]);
  const shownEdges = useMemo(() => {
    const roleText = l10n.t('edge');
    return (edges ?? (NO_EDGES as E[])).map((edge) => decorateEdge(edge, roleText));
  }, [edges]);
  // Layout effects run before the passive effect in which React Flow takes the new props.
  useLayoutEffect(() => {
    shownEdgeIds.current = new Set(shownEdges.map((edge) => edge.id));
  }, [shownEdges]);

  const selectedIn = useCallback(
    (boxId: string): string | undefined =>
      selected !== undefined && boxOf(selected) === boxId ? selected : undefined,
    [selected, boxOf],
  );
  // What the zoom keys do, from ZoomKeys inside React Flow's store.
  const zoomRef = useRef<((action: ZoomAction, target: EventTarget | null) => void) | undefined>(
    undefined,
  );
  const zoom = useCallback((action: ZoomAction, target: EventTarget | null) => {
    zoomRef.current?.(action, target);
  }, []);
  const onKeyDown = useKeyboardModel({ boxes, selectedIn, moveTo, select, open, escape, zoom });
  // Like Tab onto a rendered box: the focus only, without selecting.
  const { focusBox } = interaction;
  const enterGraph = useCallback(() => {
    if (current !== undefined) {
      focusBox(current);
    }
  }, [current, focusBox]);
  const onlyVisible = source.length > RENDER_VISIBLE_ONLY_ABOVE;

  const handleNodeClick = useCallback<NodeMouseHandler<N>>(
    (event, node) => {
      if (onControl(event)) {
        return;
      }
      select(node.id);
      open(node.id, false);
      onNodeClick?.(event, node);
    },
    [select, open, onNodeClick],
  );
  const handleNodeDoubleClick = useCallback<NodeMouseHandler<N>>(
    (event, node) => {
      if (!onControl(event)) {
        open(node.id, true);
      }
    },
    [open],
  );
  const handlePaneClick = useCallback(() => {
    select(undefined);
  }, [select]);
  const handleMoveEnd = useCallback<OnMoveEnd>(
    (_event, viewport) => {
      interaction.viewportChanged(viewport);
    },
    [interaction],
  );

  return (
    <ReactFlow<N, E>
      nodes={shownNodes}
      edges={shownEdges}
      {...(nodeTypes === undefined ? {} : { nodeTypes })}
      {...(edgeTypes === undefined ? {} : { edgeTypes })}
      onNodeClick={handleNodeClick}
      onNodeDoubleClick={handleNodeDoubleClick}
      onPaneClick={handlePaneClick}
      onMoveEnd={handleMoveEnd}
      onKeyDown={onKeyDown}
      forceColorMode={colorMode}
      fitView={false}
      minZoom={0.1}
      nodesDraggable={false}
      nodesConnectable={false}
      nodesFocusable
      edgesFocusable={false}
      // React Flow 13 draws the edges of the selected box above the other boxes by default; they
      // stay in their place, as in React Flow 12.
      elevateEdgesOnSelect={false}
      disableKeyboardA11y
      autoPanOnNodeFocus={false}
      selectionKeyCode={null}
      multiSelectionKeyCode={null}
      panActivationKeyCode={null}
      deleteKeyCode={null}
      zoomOnDoubleClick={false}
      onlyRenderVisibleElements={onlyVisible}
      className={compactPanelsShown ? COMPACT_PANELS_CLASS : ''}
      aria-label={l10n.t('Graph canvas')}
      ariaLabelConfig={ariaLabels}
      onError={handleError}
    >
      <ViewportKeeper
        nodes={source}
        fitKey={fitKey ?? source}
        savedViewport={interaction.savedViewport}
        request={interaction.focusRequest}
        viewportRequest={interaction.viewportRequest}
        boxOf={boxOf}
        reduceMotion={interaction.reduceMotion}
      />
      {interaction.viewportShown === undefined ? null : (
        <ViewportReporter onChange={interaction.viewportShown} />
      )}
      <TabStop
        boxId={current}
        onlyVisible={onlyVisible}
        label={l10n.t('Graph canvas')}
        onEnter={enterGraph}
      />
      <div id={hintId} className="visually-hidden">
        {ariaLabels['node.a11yDescription.default']}
      </div>
      <Background />
      <ZoomKeys zoomRef={zoomRef} onlyVisible={onlyVisible} />
      <CanvasControls label={controlsLabel} onCompactChange={setCompactPanelsShown} />
      {children}
    </ReactFlow>
  );
}

function flowAriaLabels(): Partial<AriaLabelConfig> & {
  'controls.ariaLabel': string;
  'node.a11yDescription.default': string;
} {
  const keys = l10n.t(
    'Arrow keys move between the nodes, Enter shows the selected node in the editor and Shift+Enter moves the focus there, Escape leaves the focus mode. Plus and Minus zoom in and out, 0 fits the graph into the view. The details pane lists the edges of the selected node.',
  );
  return {
    'controls.ariaLabel': l10n.t('Graph controls'),
    'controls.zoomIn.ariaLabel': l10n.t('Zoom in'),
    'controls.zoomOut.ariaLabel': l10n.t('Zoom out'),
    'controls.fitView.ariaLabel': l10n.t('Fit view'),
    // React Flow shows one of these depending on disableKeyboardA11y; the nodes point to the
    // canvas's own copy (aria-describedby), React Flow's stays unused.
    'node.a11yDescription.default': keys,
    'node.a11yDescription.keyboardDisabled': keys,
    'edge.a11yDescription.default': keys,
  };
}
