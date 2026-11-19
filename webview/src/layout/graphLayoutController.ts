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
  | { readonly status: 'failed'; readonly document: GraphDocument };

export interface GraphLayoutControllerOptions {
  readonly client: Pick<LayoutClient, 'layout' | 'prewarm'>;
  readonly store: Pick<ViewStateStore, 'select' | 'layout' | 'putLayout'>;
  /** Posts a message to the host. */
  readonly report: (message: WebviewToHostMessage) => void;
  readonly now: () => number;
  /** Runs the callback once the next frame, which shows the committed state, is drawn. */
  readonly afterNextFrame: (callback: () => void) => void;
  /** Durations of the long tasks since a time, or undefined where they cannot be observed. */
  readonly longTasksSince: (since: number) => number[] | undefined;
  /** Builds the ELK graph of a document; the view builders replace buildGeneric. */
  readonly build?: (document: GraphDocument) => ElkNode;
}

const EMPTY: GraphLayoutSnapshot = Object.freeze({ status: 'empty' });

/** In the browser: after the next animation frame (jsdom without rAF: after a timeout). */
export function afterNextAnimationFrame(callback: () => void): void {
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      callback();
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

  /** Shows the document of a setGraph message that arrived at `receivedAt`. */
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
            this.failed(document, `The layout failed: ${outcome.message}`);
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

  private failed(document: GraphDocument, message: string): void {
    this.set({ status: 'failed', document });
    this.options.report({ type: 'error', message: truncate(message) });
  }

  private reportDone(sequence: number, receivedAt: number, layoutMs: number, cached: boolean) {
    this.options.afterNextFrame(() => {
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
