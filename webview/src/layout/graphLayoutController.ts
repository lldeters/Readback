// Turns the documents the host sends into laid-out graphs: derives the shown graph from the
// document, the settings and the view state (derive.ts), builds the ELK input of its view
// (elk/buildLayoutInput.ts), takes the layout from the view-state cache or from the worker, and
// reports every finished layout to the host (layoutDone). React reads the current state through
// subscribe() and getSnapshot().
import type { ElkNode } from 'elkjs/lib/elk-api';
import type { GraphDocument } from '../../../src/shared/generated/graph';
import {
  MIN_MAX_NODES,
  type LayoutDoneMessage,
  type SetGraphMessage,
  type WebviewSettings,
  type WebviewToHostMessage,
} from '../../../src/shared/webviewProtocol';
import { deriveGraph, type DerivedGraph } from '../graph/derive';
import { buildLayoutInput } from '../graph/elk/buildLayoutInput';
import type { LayoutInput } from '../graph/elk/layoutModel';
import { estimateLayoutCost, layoutVariantFor, type LayoutCost } from '../graph/elk/options';
import { estimateTextWidth, type MeasureText } from '../graph/measure';
import {
  hopsOf,
  layoutCacheKey,
  targetKey,
  type ViewState,
  type ViewStateStore,
} from '../state/viewState';
import { describeError, truncate } from '../text';
import type { LayoutClient } from './layoutClient';

/** What the graph of a document depends on besides the document. */
export interface BuildContext {
  readonly document: GraphDocument;
  /** The node the panel target names (ViewTarget.nodeId), else undefined. */
  readonly anchor: string | undefined;
  readonly settings: WebviewSettings;
  readonly state: ViewState;
  /** The panel target (targetKey()), when the document has one. */
  readonly target?: string | undefined;
}

/** The derived graph and its ELK input. */
export interface BuiltGraph {
  readonly derived: DerivedGraph;
  readonly input: LayoutInput;
  /**
   * What the graph was laid out for: the target, the view state and the settings. The canvas fits
   * a graph whose key changed into the view and keeps the viewport for a new analysis of the same
   * target with the same view state.
   */
  readonly fitKey?: string;
}

/** The default builder: deriveGraph() with the view state, then the view's ELK builder. */
export function buildGraph(context: BuildContext, measure: MeasureText): BuiltGraph {
  const { document, anchor, settings, state, target } = context;
  const derived = deriveGraph({
    document,
    filters: state.filters,
    hops: hopsOf(state, settings),
    focus: state.focus,
    collapsed: state.collapsed,
    maxNodes: settings.maxNodes,
    anchor,
  });
  const nested = state.nested && derived.view === 'moduleGraph';
  return {
    derived,
    input: buildLayoutInput(derived, measure, { nested }),
    fitKey: JSON.stringify([
      target ?? null,
      document.view,
      derived.anchor ?? null,
      state.filters,
      derived.hops,
      derived.focus ?? null,
      state.collapsed,
      nested,
      settings.maxNodes,
    ]),
  };
}

/** The view state fields a layout depends on; a change of the others needs no new layout. */
const LAYOUT_FIELDS: readonly (keyof ViewState)[] = [
  'filters',
  'hops',
  'focus',
  'collapsed',
  'nested',
];

/**
 * Whether a document is the engine's answer for a file it could not parse: no nodes, and a
 * syntax-error or newer-syntax diagnostic (P1-025).
 */
export function isUnparsed(document: GraphDocument): boolean {
  return (
    document.nodes.length === 0 &&
    (document.diagnostics as readonly unknown[]).some((diagnostic) => {
      const code = (diagnostic as { code?: unknown } | null)?.code;
      return code === 'syntax-error' || code === 'newer-syntax';
    })
  );
}

/**
 * A newer document of the shown target that the engine could not parse (isUnparsed()): it carries
 * only its syntax error, so the page keeps showing the last graph and says why (P1-025). The
 * diagnostics the banners show are this document's.
 */
export interface BrokenDocument {
  readonly broken?: GraphDocument;
}

export type GraphLayoutSnapshot =
  | { readonly status: 'empty' }
  | ({ readonly status: 'pending'; readonly document: GraphDocument } & BuiltGraph & BrokenDocument)
  | ({
      readonly status: 'done';
      readonly document: GraphDocument;
      /** The laid-out ELK graph, without $H and layout options (toReactFlow() reads it). */
      readonly graph: ElkNode;
      readonly cached: boolean;
    } & BuiltGraph &
      BrokenDocument)
  | {
      readonly status: 'failed';
      readonly document: GraphDocument;
      /** tooLarge: the graph is too large for ELK; the page says so instead of a generic error. */
      readonly reason?: 'tooLarge';
      /**
       * With tooLarge: a lower hearback.graph.maxNodes would make the graph smaller
       * (lowerMaxNodesShrinks()), so the page suggests it.
       */
      readonly lowerMaxNodes?: true;
    };

export interface GraphLayoutControllerOptions {
  readonly client: Pick<LayoutClient, 'layout' | 'prewarm'>;
  readonly store: Pick<ViewStateStore, 'select' | 'layout' | 'putLayout' | 'state' | 'update'>;
  /** Posts a message to the host. */
  readonly report: (message: WebviewToHostMessage) => void;
  readonly now: () => number;
  /** Runs the callback once the next frame, which shows the committed state, has been drawn. */
  readonly afterNextPaint: (callback: () => void) => void;
  /**
   * Durations of the long tasks that ended after a time (a task running at that time included),
   * or undefined where they cannot be observed.
   */
  readonly longTasksSince: (since: number) => number[] | undefined;
  /** Text widths for the box sizes; the page measures with a canvas (createCanvasMeasure). */
  readonly measure?: MeasureText;
  /** Builds the shown graph and its ELK input; buildGraph() unless a test replaces it. */
  readonly build?: (context: BuildContext) => BuiltGraph;
}

const EMPTY: GraphLayoutSnapshot = Object.freeze({ status: 'empty' });

/**
 * In the browser: in the first task after the next frame has been drawn. Animation frame
 * callbacks run before that frame's style, layout and paint, in the same task, so the callback
 * waits one more task; by then the frame is drawn and its long task, if any, has been reported.
 * Without requestAnimationFrame (jsdom): after a timeout.
 */
export function afterNextPaint(callback: () => void): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      setTimeout(callback, 0);
    });
  } else {
    setTimeout(callback, 0);
  }
}

/**
 * Whether a layout that ran into the timeout failed for the graph's size: one above the limits of
 * the fast variant, or a document the engine cut at its cap (meta.truncated). The page then says
 * the graph is too large instead of showing a generic failure.
 */
export function isLarge(document: GraphDocument, input: LayoutInput): boolean {
  return (
    document.meta.truncated === true || layoutVariantFor(estimateLayoutCost(input.graph)) === 'fast'
  );
}

/**
 * The engine's cap on a result for hearback.graph.maxNodes m: ENGINE_NODE_FACTOR × m nodes (and at
 * most 3,000 or 10,000, by view) and ENGINE_EDGE_FACTOR times as many edges as nodes
 * (`_CAP_FACTOR` and `EDGE_FACTOR` in engine/hearback_engine/graph.py; ADR 018).
 */
export const ENGINE_NODE_FACTOR = 10;
export const ENGINE_EDGE_FACTOR = 4;

function sizeOf(cost: LayoutCost): number {
  return cost.boxes + cost.ports + cost.edges;
}

/**
 * Whether the lowest hearback.graph.maxNodes would give a smaller graph than the one that was too
 * large to lay out: the engine would cut a document with more nodes or edges than its cap at that
 * setting, or the size policy would close more groups. Otherwise a lower setting cannot help, as
 * for a control flow of a few hundred nodes, which has no groups to close (ADR 018).
 */
export function lowerMaxNodesShrinks(
  context: BuildContext,
  built: BuiltGraph,
  build: (context: BuildContext) => BuiltGraph,
): boolean {
  const { document, settings } = context;
  if (settings.maxNodes <= MIN_MAX_NODES) {
    return false;
  }
  const nodeCap = ENGINE_NODE_FACTOR * MIN_MAX_NODES;
  if (document.nodes.length > nodeCap || document.edges.length > ENGINE_EDGE_FACTOR * nodeCap) {
    return true;
  }
  try {
    const smallest = build({ ...context, settings: { ...settings, maxNodes: MIN_MAX_NODES } });
    return (
      sizeOf(estimateLayoutCost(smallest.input.graph)) <
      sizeOf(estimateLayoutCost(built.input.graph))
    );
  } catch {
    return false;
  }
}

export class GraphLayoutController {
  private snapshot: GraphLayoutSnapshot = EMPTY;
  private readonly listeners = new Set<() => void>();
  /** Bumped for every document, so that results for an older one are dropped. */
  private sequence = 0;
  private shownFirst = false;
  private disposed = false;
  /** The latest setGraph message with a document, which refresh() lays out again. */
  private message: (SetGraphMessage & { readonly document: GraphDocument }) | undefined;
  /** A newer document of the same target without a syntax tree, shown over the last graph. */
  private broken: GraphDocument | undefined;
  private readonly viewStateListeners = new Set<() => void>();
  private readonly build: (context: BuildContext) => BuiltGraph;

  constructor(private readonly options: GraphLayoutControllerOptions) {
    const measure = options.measure ?? estimateTextWidth;
    this.build = options.build ?? ((context) => buildGraph(context, measure));
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): GraphLayoutSnapshot => this.snapshot;

  /** Calls the listener whenever the view state changes (useViewState). */
  readonly subscribeViewState = (listener: () => void): (() => void) => {
    this.viewStateListeners.add(listener);
    return () => {
      this.viewStateListeners.delete(listener);
    };
  };

  /** The current view state; the same object until it changes. */
  readonly getViewState = (): ViewState => this.options.store.state;

  /** The panel target of the shown document; it changes only together with the snapshot. */
  readonly getTarget = (): SetGraphMessage['target'] | undefined => this.message?.target;

  /**
   * Shows the document of a setGraph message. `receivedAt` is the time its message event began to
   * be handled; the first view and the long tasks of the report are measured from it.
   */
  show(message: SetGraphMessage, receivedAt: number): void {
    if (this.disposed) {
      return;
    }
    const { document, target } = message;
    if (document === null) {
      ++this.sequence;
      this.message = undefined;
      this.broken = undefined;
      this.set(EMPTY);
      return;
    }
    if (isUnparsed(document) && this.showsTarget(document, target)) {
      // Keep the last graph that parsed; the banners show the new syntax error (P1-025).
      this.broken = document;
      const shown = this.snapshot;
      if (shown.status === 'pending' || shown.status === 'done') {
        this.set({ ...shown, broken: document });
      }
      return;
    }
    this.broken = undefined;
    this.message = { ...message, document };
    if (target !== null) {
      this.options.store.select(document.view, targetKey(target.root, target.nodeId));
      this.notifyViewState();
    }
    this.layOut(receivedAt);
  }

  /**
   * Whether the page shows a graph (being laid out or laid out) of the view and target of a new
   * document.
   */
  private showsTarget(document: GraphDocument, target: SetGraphMessage['target']): boolean {
    const shown = this.snapshot;
    const current = this.message;
    return (
      (shown.status === 'pending' || shown.status === 'done') &&
      current !== undefined &&
      target !== null &&
      current.target !== null &&
      current.document.view === document.view &&
      targetKey(current.target.root, current.target.nodeId) ===
        targetKey(target.root, target.nodeId)
    );
  }

  /**
   * Lays the shown document out again with the current view state, after a change of filters,
   * hops, focus or collapse choices (store.update()).
   */
  refresh(receivedAt: number = this.options.now()): void {
    if (!this.disposed && this.message !== undefined) {
      this.layOut(receivedAt);
    }
  }

  /**
   * Changes the view state and, when the change concerns the layout (filters, hops, focus,
   * collapse choices, nested package boxes), lays the shown document out again with it. The
   * viewport and the details pane need no new layout.
   */
  updateViewState(change: Partial<ViewState>, receivedAt: number = this.options.now()): void {
    if (this.disposed) {
      return;
    }
    this.options.store.update(change);
    this.notifyViewState();
    if (LAYOUT_FIELDS.some((field) => Object.hasOwn(change, field))) {
      this.refresh(receivedAt);
    }
  }

  /** Applies new settings (maxNodes, defaultHops) to the shown document. */
  updateSettings(settings: WebviewSettings, receivedAt: number = this.options.now()): void {
    if (!this.disposed && this.message !== undefined) {
      this.message = { ...this.message, settings };
      this.layOut(receivedAt);
    }
  }

  private layOut(receivedAt: number): void {
    const message = this.message;
    if (message === undefined) {
      return;
    }
    const sequence = ++this.sequence;
    const { document } = message;
    const context: BuildContext = {
      document,
      anchor: message.target?.nodeId,
      settings: message.settings,
      state: this.options.store.state,
      target:
        message.target === null ? undefined : targetKey(message.target.root, message.target.nodeId),
    };
    let built: BuiltGraph;
    try {
      built = this.build(context);
    } catch (error) {
      this.failed(document, `Building the layout input failed: ${describeError(error)}`);
      return;
    }
    const key = layoutCacheKey(built.input.graph);
    const cached = this.options.store.layout(key);
    const { serial } = message;
    if (cached !== undefined) {
      this.set({ status: 'done', document, ...built, graph: cached, cached: true });
      this.reportDone(sequence, receivedAt, serial, 0, true);
      return;
    }
    this.set({ status: 'pending', document, ...built });
    void this.options.client.layout(built.input.graph).then((outcome) => {
      if (sequence !== this.sequence || this.disposed) {
        return;
      }
      switch (outcome.status) {
        case 'done':
          this.options.store.putLayout(key, outcome.graph);
          this.set({ status: 'done', document, ...built, graph: outcome.graph, cached: false });
          this.reportDone(sequence, receivedAt, serial, outcome.layoutMs, false);
          return;
        case 'superseded':
          return;
        case 'failed':
          // A worker that cannot start or crashed reports itself as workerError.
          if (outcome.reason === 'workerFailed') {
            this.set({ status: 'failed', document });
          } else {
            const tooLarge =
              outcome.reason === 'tooLarge' ||
              (outcome.reason === 'timeout' && isLarge(document, built.input));
            this.failed(
              document,
              `The layout failed: ${outcome.message}`,
              tooLarge
                ? { lowerMaxNodes: lowerMaxNodesShrinks(context, built, this.build) }
                : undefined,
            );
          }
          return;
      }
    });
  }

  /** Starts the worker early, while the engine is busy (setBusy). */
  prewarm(): void {
    if (!this.disposed) {
      this.options.client.prewarm();
    }
  }

  /** Whether the shown document has a node with this id. */
  hasNode(nodeId: string): boolean {
    const shown = this.snapshot;
    return (
      shown.status !== 'empty' &&
      (shown.document.nodes as readonly unknown[]).some(
        (node) =>
          typeof node === 'object' && node !== null && (node as { id?: unknown }).id === nodeId,
      )
    );
  }

  dispose(): void {
    this.disposed = true;
    this.listeners.clear();
    this.viewStateListeners.clear();
  }

  private notifyViewState(): void {
    for (const listener of [...this.viewStateListeners]) {
      listener();
    }
  }

  /**
   * Shows the failure and reports it to the host's log; tooLarge marks a graph too large for ELK,
   * with whether a lower maxNodes would make it smaller.
   */
  private failed(
    document: GraphDocument,
    message: string,
    tooLarge?: { readonly lowerMaxNodes: boolean },
  ): void {
    this.set(
      tooLarge === undefined
        ? { status: 'failed', document }
        : {
            status: 'failed',
            document,
            reason: 'tooLarge',
            ...(tooLarge.lowerMaxNodes ? { lowerMaxNodes: true } : {}),
          },
    );
    this.options.report({ type: 'error', message: truncate(message) });
  }

  /**
   * Reports the layout once the frame that shows it has been drawn: the first view then includes
   * the rendering, and the long tasks include the frame's own (style, layout and paint). `serial`
   * is that of the setGraph message whose document was laid out.
   */
  private reportDone(
    sequence: number,
    receivedAt: number,
    serial: number | undefined,
    layoutMs: number,
    cached: boolean,
  ) {
    this.options.afterNextPaint(() => {
      if (sequence !== this.sequence || this.disposed) {
        return;
      }
      const firstView = !this.shownFirst;
      this.shownFirst = true;
      const longTasks = this.options.longTasksSince(receivedAt);
      const report: LayoutDoneMessage = {
        type: 'layoutDone',
        layoutMs,
        cached,
        ...(firstView ? { firstViewMs: Math.max(0, this.options.now() - receivedAt) } : {}),
        ...(longTasks === undefined ? {} : { longTasks }),
        ...(serial === undefined ? {} : { serial }),
      };
      this.options.report(report);
    });
  }

  private set(snapshot: GraphLayoutSnapshot): void {
    // A graph laid out again (other filters, say) keeps showing the newer syntax error.
    this.snapshot =
      this.broken !== undefined &&
      (snapshot.status === 'pending' || snapshot.status === 'done') &&
      snapshot.broken !== this.broken
        ? { ...snapshot, broken: this.broken }
        : snapshot;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}
