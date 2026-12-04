// Turns the documents the host sends into laid-out graphs: derives the shown graph from the
// document, the settings and the view state (derive.ts), builds the ELK input of its view
// (elk/buildLayoutInput.ts), takes the layout from the view-state cache or from the worker, and
// reports every finished layout to the host (layoutDone). React reads the current state through
// subscribe() and getSnapshot().
import type { ElkNode } from 'elkjs/lib/elk-api';
import type { GraphDocument } from '../../../src/shared/generated/graph';
import type {
  LayoutDoneMessage,
  SetGraphMessage,
  WebviewSettings,
  WebviewToHostMessage,
} from '../../../src/shared/webviewProtocol';
import { deriveGraph, type DerivedGraph } from '../graph/derive';
import { buildLayoutInput } from '../graph/elk/buildLayoutInput';
import type { LayoutInput } from '../graph/elk/layoutModel';
import { estimateLayoutCost, layoutVariantFor } from '../graph/elk/options';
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
}

/** The derived graph and its ELK input. */
export interface BuiltGraph {
  readonly derived: DerivedGraph;
  readonly input: LayoutInput;
}

/** The default builder: deriveGraph() with the view state, then the view's ELK builder. */
export function buildGraph(context: BuildContext, measure: MeasureText): BuiltGraph {
  const { document, anchor, settings, state } = context;
  const derived = deriveGraph({
    document,
    filters: state.filters,
    hops: hopsOf(state, settings),
    focus: state.focus,
    collapsed: state.collapsed,
    maxNodes: settings.maxNodes,
    anchor,
  });
  return { derived, input: buildLayoutInput(derived, measure) };
}

export type GraphLayoutSnapshot =
  | { readonly status: 'empty' }
  | ({ readonly status: 'pending'; readonly document: GraphDocument } & BuiltGraph)
  | ({
      readonly status: 'done';
      readonly document: GraphDocument;
      /** The laid-out ELK graph, without $H and layout options (toReactFlow() reads it). */
      readonly graph: ElkNode;
      readonly cached: boolean;
    } & BuiltGraph)
  | {
      readonly status: 'failed';
      readonly document: GraphDocument;
      /** tooLarge: the graph is too large for ELK; the page says so instead of a generic error. */
      readonly reason?: 'tooLarge';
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
 * the graph is too large and suggests a lower maxNodes instead of showing a generic failure.
 */
export function isLarge(document: GraphDocument, input: LayoutInput): boolean {
  return (
    document.meta.truncated === true || layoutVariantFor(estimateLayoutCost(input.graph)) === 'fast'
  );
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
      this.set(EMPTY);
      return;
    }
    this.message = { ...message, document };
    if (target !== null) {
      this.options.store.select(document.view, targetKey(target.root, target.nodeId));
    }
    this.layOut(receivedAt);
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
   * Changes the view state (filters, hops, focus, collapse choices) and lays the shown document out
   * again with it.
   */
  updateViewState(change: Partial<ViewState>, receivedAt: number = this.options.now()): void {
    if (this.disposed) {
      return;
    }
    this.options.store.update(change);
    this.refresh(receivedAt);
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
    let built: BuiltGraph;
    try {
      built = this.build({
        document,
        anchor: message.target?.nodeId,
        settings: message.settings,
        state: this.options.store.state,
      });
    } catch (error) {
      this.failed(document, `Building the layout input failed: ${describeError(error)}`);
      return;
    }
    const key = layoutCacheKey(built.input.graph);
    const cached = this.options.store.layout(key);
    if (cached !== undefined) {
      this.set({ status: 'done', document, ...built, graph: cached, cached: true });
      this.reportDone(sequence, receivedAt, 0, true);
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
          this.reportDone(sequence, receivedAt, outcome.layoutMs, false);
          return;
        case 'superseded':
          return;
        case 'failed':
          // A worker that cannot start or crashed reports itself as workerError.
          if (outcome.reason === 'workerFailed') {
            this.set({ status: 'failed', document });
          } else {
            this.failed(
              document,
              `The layout failed: ${outcome.message}`,
              outcome.reason === 'tooLarge' ||
                (outcome.reason === 'timeout' && isLarge(document, built.input)),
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
  }

  /** Shows the failure and reports it to the host's log, a graph too large for ELK included. */
  private failed(document: GraphDocument, message: string, tooLarge = false): void {
    this.set(
      tooLarge
        ? { status: 'failed', document, reason: 'tooLarge' }
        : { status: 'failed', document },
    );
    this.options.report({ type: 'error', message: truncate(message) });
  }

  /**
   * Reports the layout once the frame that shows it has been drawn: the first view then includes
   * the rendering, and the long tasks include the frame's own (style, layout and paint).
   */
  private reportDone(sequence: number, receivedAt: number, layoutMs: number, cached: boolean) {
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
      };
      this.options.report(report);
    });
  }

  private set(snapshot: GraphLayoutSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of [...this.listeners]) {
      listener();
    }
  }
}
