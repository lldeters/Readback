// Turns the documents the host sends into laid-out graphs: builds the ELK graph, takes the layout
// from the view-state cache or from the worker, and reports every finished layout to the host
// (layoutDone). React reads the current state through subscribe() and getSnapshot().
import type { ElkNode } from 'elkjs/lib/elk-api';
import type { GraphDocument } from '../../../src/shared/generated/graph';
import type {
  LayoutDoneMessage,
  SetGraphMessage,
  WebviewToHostMessage,
} from '../../../src/shared/webviewProtocol';
import { buildGeneric } from '../graph/elk/buildGeneric';
import { layoutCacheKey, targetKey, type ViewStateStore } from '../state/viewState';
import { describeError, truncate } from '../text';
import type { LayoutClient } from './layoutClient';

export type GraphLayoutSnapshot =
  | { readonly status: 'empty' }
  | { readonly status: 'pending'; readonly document: GraphDocument }
  | {
      readonly status: 'done';
      readonly document: GraphDocument;
      readonly graph: ElkNode;
      readonly cached: boolean;
    }
  | {
      readonly status: 'failed';
      readonly document: GraphDocument;
      /** tooLarge: the graph is too large for ELK; the page says so instead of a generic error. */
      readonly reason?: 'tooLarge';
    };

export interface GraphLayoutControllerOptions {
  readonly client: Pick<LayoutClient, 'layout' | 'prewarm'>;
  readonly store: Pick<ViewStateStore, 'select' | 'layout' | 'putLayout'>;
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
  /** Builds the ELK graph of a document; the view builders replace buildGeneric. */
  readonly build?: (document: GraphDocument) => ElkNode;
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

export class GraphLayoutController {
  private snapshot: GraphLayoutSnapshot = EMPTY;
  private readonly listeners = new Set<() => void>();
  /** Bumped for every document, so that results for an older one are dropped. */
  private sequence = 0;
  private shownFirst = false;
  private disposed = false;
  private readonly build: (document: GraphDocument) => ElkNode;

  constructor(private readonly options: GraphLayoutControllerOptions) {
    this.build = options.build ?? ((document) => buildGeneric(document));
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
    const sequence = ++this.sequence;
    const { document, target } = message;
    if (document === null) {
      this.set(EMPTY);
      return;
    }
    if (target !== null) {
      this.options.store.select(document.view, targetKey(target.root, target.nodeId));
    }
    let graph: ElkNode;
    try {
      graph = this.build(document);
    } catch (error) {
      this.failed(document, `Building the layout input failed: ${describeError(error)}`);
      return;
    }
    const key = layoutCacheKey(graph);
    const cached = this.options.store.layout(key);
    if (cached !== undefined) {
      this.set({ status: 'done', document, graph: cached, cached: true });
      this.reportDone(sequence, receivedAt, 0, true);
      return;
    }
    this.set({ status: 'pending', document });
    void this.options.client.layout(graph).then((outcome) => {
      if (sequence !== this.sequence || this.disposed) {
        return;
      }
      switch (outcome.status) {
        case 'done':
          this.options.store.putLayout(key, outcome.graph);
          this.set({ status: 'done', document, graph: outcome.graph, cached: false });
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
              outcome.reason === 'tooLarge',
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
