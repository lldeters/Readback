// Test doubles shared by the webview tests.
import type { ElkNode } from 'elkjs/lib/elk-api';
import type { GraphDocument } from '../../src/shared/generated/graph';
import type {
  SetGraphMessage,
  WebviewBootData,
  WebviewToHostMessage,
} from '../../src/shared/webviewProtocol';
import { EMPTY_GRAPH_MESSAGE } from '../../src/shared/webviewProtocol';
import type { HostApi } from '../src/hostApi';
import type { LayoutWorkerRequest, LayoutWorkerResponse } from '../src/layout/layoutProtocol';
import type {
  StartLayoutWorker,
  WorkerConnection,
  WorkerHandlers,
  WorkerStartResult,
} from '../src/workerCheck';

/** Records every message the page posts to the extension host and keeps the saved state. */
export class FakeHost implements HostApi {
  readonly messages: WebviewToHostMessage[] = [];
  /** Every state passed to setState, in order. */
  readonly savedStates: unknown[] = [];
  state: unknown;

  constructor(state?: unknown) {
    this.state = state;
  }

  postMessage(message: WebviewToHostMessage): void {
    this.messages.push(message);
  }

  getState(): unknown {
    return this.state;
  }

  setState(state: unknown): void {
    // VS Code stores a JSON copy; a page that keeps mutating its object must not change it.
    this.state = JSON.parse(JSON.stringify(state)) as unknown;
    this.savedStates.push(this.state);
  }

  /** The message types in the order they were posted. */
  types(): string[] {
    return this.messages.map((message) => message.type);
  }

  ofType<T extends WebviewToHostMessage['type']>(
    type: T,
  ): Extract<WebviewToHostMessage, { type: T }>[] {
    return this.messages.filter(
      (message): message is Extract<WebviewToHostMessage, { type: T }> => message.type === type,
    );
  }
}

export const WORKER_URI = 'https://webview.test/dist/webview/layout.worker.js';
export const ELK_URI = 'https://webview.test/dist/webview/elkjs/elk.bundled.js';

export function bootData(overrides: Partial<WebviewBootData> = {}): WebviewBootData {
  return {
    view: 'graph',
    locale: 'en',
    l10nBundle: undefined,
    workerUri: WORKER_URI,
    elkUri: ELK_URI,
    testMode: false,
    ...overrides,
  };
}

/** Places every child of an ELK graph in a row, like a trivial layout engine. */
export function fakeLayout(graph: ElkNode): ElkNode {
  return {
    ...graph,
    x: 0,
    y: 0,
    width: (graph.children?.length ?? 0) * 100,
    height: 40,
    children: graph.children?.map((child, index) => ({ ...child, x: index * 100, y: 0 })),
  };
}

/**
 * Stands in for a started layout worker. With `autoAnswer` it answers every request in a
 * microtask (layouts through fakeLayout); otherwise the test answers with answer().
 */
export class FakeLayoutWorker implements WorkerConnection {
  readonly posted: LayoutWorkerRequest[] = [];
  terminated = false;

  constructor(
    readonly handlers: WorkerHandlers,
    private readonly autoAnswer: boolean,
    private readonly layoutMs = 12,
  ) {}

  readonly post = (message: LayoutWorkerRequest): void => {
    this.posted.push(message);
    if (this.autoAnswer) {
      // A microtask, not a timer: tests with fake timers control time only through the clock.
      queueMicrotask(() => {
        this.answer(message);
      });
    }
  };

  readonly terminate = (): void => {
    this.terminated = true;
  };

  /** Answers a request as the real worker would, or with the given response. */
  answer(request: LayoutWorkerRequest, response?: LayoutWorkerResponse): void {
    if (this.terminated) {
      return;
    }
    if (response !== undefined) {
      this.handlers.onMessage(response);
      return;
    }
    switch (request.type) {
      case 'ping':
        this.handlers.onMessage({ type: 'pong', id: request.id });
        return;
      case 'warmUp':
        this.handlers.onMessage({ type: 'warmedUp', id: request.id, layoutMs: 3 });
        return;
      case 'layout':
        this.handlers.onMessage({
          type: 'layoutResult',
          id: request.id,
          layoutMs: this.layoutMs,
          graph: fakeLayout(request.graph),
        });
        return;
    }
  }

  /** The last request of a kind. */
  last<T extends LayoutWorkerRequest['type']>(
    type: T,
  ): Extract<LayoutWorkerRequest, { type: T }> | undefined {
    return this.posted
      .filter(
        (message): message is Extract<LayoutWorkerRequest, { type: T }> => message.type === type,
      )
      .at(-1);
  }
}

/**
 * A worker starter for tests: every start succeeds (or fails with `failWith`) in a microtask and
 * records the worker it created.
 */
export function fakeWorkerStarter(
  options: { autoAnswer?: boolean; failWith?: string; roundTripMs?: number } = {},
): StartLayoutWorker & { readonly workers: FakeLayoutWorker[]; readonly signals: AbortSignal[] } {
  const workers: FakeLayoutWorker[] = [];
  const signals: AbortSignal[] = [];
  const start: StartLayoutWorker = (handlers, signal) => {
    signals.push(signal);
    return new Promise<WorkerStartResult>((resolve) => {
      queueMicrotask(() => {
        if (signal.aborted) {
          resolve({ ok: false, message: 'The worker start was cancelled.' });
        } else if (options.failWith !== undefined) {
          resolve({ ok: false, message: options.failWith });
        } else {
          const worker = new FakeLayoutWorker(handlers, options.autoAnswer ?? true);
          workers.push(worker);
          resolve({ ok: true, worker, roundTripMs: options.roundTripMs ?? 40 });
        }
      });
    });
  };
  return Object.assign(start, { workers, signals });
}

/** A small schema v2 document with two nodes and an edge. */
export const DOCUMENT: GraphDocument = {
  schemaVersion: 2,
  view: 'callGraph',
  focus: 'py:m.f',
  nodes: [
    { id: 'py:m.f', kind: 'function', label: 'f' },
    { id: 'py:m.g', kind: 'function', label: 'g' },
  ],
  edges: [
    {
      id: 'e:calls:f->g',
      kind: 'calls',
      source: 'py:m.f',
      target: 'py:m.g',
      confidence: 'certain',
    },
  ],
  diagnostics: [],
  meta: { engineVersion: '0.0.1', durationMs: 4 },
};

/** The setGraph message that shows a document. */
export function graphMessage(document: GraphDocument = DOCUMENT): SetGraphMessage {
  return {
    ...EMPTY_GRAPH_MESSAGE,
    document,
    target: { root: '/work', ...(document.focus === undefined ? {} : { nodeId: document.focus }) },
  };
}

/** Sends a message to the page the way VS Code delivers host messages. */
export function postFromHost(data: unknown): void {
  window.dispatchEvent(new MessageEvent('message', { data }));
}
