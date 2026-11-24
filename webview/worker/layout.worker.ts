// Entry point of the layout Web Worker (dist/webview/layout.worker.js). Webviews cannot start
// workers from their resource URLs, so the page fetches the unmodified elk.bundled.js and this
// file and starts one classic worker from both, joined into one blob (ADR 018). elk.bundled.js
// runs first and defines the global ELK; this script then serves Hearback's messages.
//
// Never load anything from inside the worker (no import(), importScripts() or fetch()): webview
// workers cannot reach webview resources, and since VS Code 1.118 such requests hang
// (microsoft/vscode#315494). esbuild inlines the pure modules imported here.
import type { ELK, ELKConstructorArguments, ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import { BASE_LAYOUT_OPTIONS, VIEW_LAYOUT_OPTIONS } from '../src/graph/elk/options';
import {
  MAX_WORKER_MESSAGE_LENGTH,
  isLayoutWorkerRequest,
  type CspViolationNotice,
  type LayoutWorkerRequest,
  type LayoutWorkerResponse,
} from '../src/layout/layoutProtocol';
import { describeError, truncate } from '../src/text';

/** The part of the worker scope the service uses; tests pass a fake. */
export interface LayoutWorkerScope {
  /** ELK's own message dispatcher lands here (see serveLayouts). */
  onmessage: unknown;
  addEventListener(type: 'message', listener: (event: MessageEvent<unknown>) => void): void;
  postMessage(message: LayoutWorkerResponse): void;
}

/** The part of the worker scope that reports Content Security Policy violations. */
export interface ViolationScope {
  addEventListener(
    type: 'securitypolicyviolation',
    listener: (
      event: Pick<SecurityPolicyViolationEvent, 'violatedDirective' | 'blockedURI'>,
    ) => void,
  ): void;
  postMessage(message: CspViolationNotice): void;
}

/**
 * Forwards the worker's CSP violations to the page. They fire only on the worker's global scope,
 * so the page's own listener never sees them; the page passes them on to the host like its own.
 */
export function forwardCspViolations(scope: ViolationScope): void {
  scope.addEventListener('securitypolicyviolation', (event) => {
    scope.postMessage({
      type: 'cspViolation',
      directive: truncate(event.violatedDirective, MAX_WORKER_MESSAGE_LENGTH),
      blockedUri: truncate(event.blockedURI, MAX_WORKER_MESSAGE_LENGTH),
    });
  });
}

/** What the service needs from ELK. */
export type LayoutEngine = Pick<ELK, 'layout'>;

/** Creates the engine; in the worker, the ELK constructor from elk.bundled.js. */
export type CreateLayoutEngine = (args: ELKConstructorArguments) => LayoutEngine;

/**
 * How ELK is constructed: the layered algorithm only, and neither workerUrl nor workerFactory.
 * Without them, elk.bundled.js runs the layout in the calling thread (its FakeWorker), which here
 * is this worker.
 */
export const ELK_ARGUMENTS: ELKConstructorArguments = Object.freeze({ algorithms: ['layered'] });

/**
 * Copies a layout result without ELK's $H identity hashes, which differ between runs, and
 * without the input's layout options, which the page already has.
 */
export function stripLayout(graph: ElkNode): ElkNode {
  return JSON.parse(
    JSON.stringify(graph, (key, value: unknown) =>
      key === '$H' || key === 'layoutOptions' ? undefined : value,
    ),
  ) as ElkNode;
}

/**
 * Small graphs that take the code paths of the real layouts: class cards with fixed ports and
 * self-loops, and a call-graph-like DAG. Deterministic, like everything ELK gets.
 */
export function warmUpGraphs(): ElkNode[] {
  const rows = 5;
  const cards: ElkNode[] = Array.from({ length: 4 }, (_, card) => ({
    id: `c${card}`,
    width: 240,
    height: 44 + rows * 20 + 8,
    layoutOptions: { 'elk.portConstraints': 'FIXED_POS' },
    ports: Array.from({ length: rows }, (_, row) => [
      { id: `c${card}.r${row}.w`, x: -1, y: 54 + row * 20, width: 1, height: 1 },
      { id: `c${card}.r${row}.e`, x: 240, y: 54 + row * 20, width: 1, height: 1 },
    ]).flat(),
  }));
  const cardEdges = cards.flatMap((card, index) => [
    { id: `${card.id}.a`, sources: [`${card.id}.r0.e`], targets: [`${card.id}.r3.e`] },
    { id: `${card.id}.b`, sources: [`${card.id}.r1.w`], targets: [`${card.id}.r4.w`] },
    ...(index > 0 ? [{ id: `${card.id}.base`, sources: [card.id], targets: ['c0'] }] : []),
  ]);
  const functions = 24;
  const calls: ElkExtendedEdge[] = [];
  for (let index = 0; index < functions; index++) {
    for (const target of [index + 1, index + 3]) {
      if (target < functions) {
        calls.push({ id: `f${index}-f${target}`, sources: [`f${index}`], targets: [`f${target}`] });
      }
    }
  }
  return [
    {
      id: 'warm-up-cards',
      layoutOptions: { ...BASE_LAYOUT_OPTIONS, ...VIEW_LAYOUT_OPTIONS.classAnatomy },
      children: cards,
      edges: cardEdges,
    },
    {
      id: 'warm-up-calls',
      layoutOptions: { ...BASE_LAYOUT_OPTIONS, ...VIEW_LAYOUT_OPTIONS.callGraph },
      children: Array.from({ length: functions }, (_, index) => ({
        id: `f${index}`,
        width: 80 + (index % 5) * 30,
        height: 36,
      })),
      edges: calls,
    },
  ];
}

/**
 * Serves the worker's requests one at a time and answers each exactly once. ELK is constructed
 * here, once per worker.
 */
export function serveLayouts(
  scope: LayoutWorkerScope,
  createEngine: CreateLayoutEngine | undefined,
  now: () => number,
): void {
  let engine: LayoutEngine | undefined;
  let unavailable: string | undefined;
  if (createEngine === undefined) {
    unavailable = 'elkjs is not loaded: the worker blob lacks elk.bundled.js.';
  } else {
    try {
      engine = createEngine(ELK_ARGUMENTS);
    } catch (error) {
      unavailable = `ELK could not be created: ${describeError(error)}`;
    }
  }
  // elk.bundled.js installs ELK's own message dispatcher as self.onmessage when it runs in a
  // worker (exportLayout in elk-worker.js, called by the constructor above). It would answer, or
  // crash on, every message; only Hearback's protocol may.
  scope.onmessage = null;

  const respond = (message: LayoutWorkerResponse): void => {
    scope.postMessage(message);
  };
  const fail = (id: number, message: string, reason?: 'tooLarge'): void => {
    respond({
      type: 'failed',
      id,
      message: truncate(message, MAX_WORKER_MESSAGE_LENGTH),
      ...(reason === undefined ? {} : { reason }),
    });
  };

  const answer = async (request: LayoutWorkerRequest): Promise<void> => {
    if (engine === undefined) {
      fail(request.id, unavailable ?? 'ELK is not available.');
      return;
    }
    try {
      switch (request.type) {
        case 'ping':
          respond({ type: 'pong', id: request.id });
          return;
        case 'warmUp': {
          const started = now();
          for (const graph of warmUpGraphs()) {
            await engine.layout(graph);
          }
          respond({ type: 'warmedUp', id: request.id, layoutMs: Math.max(0, now() - started) });
          return;
        }
        case 'layout': {
          const started = now();
          const result = await engine.layout(request.graph);
          const layoutMs = Math.max(0, now() - started);
          respond({ type: 'layoutResult', id: request.id, layoutMs, graph: stripLayout(result) });
          return;
        }
      }
    } catch (error) {
      // A RangeError: ELK ran out of stack (long chains in a dedicated worker) or another limit.
      // The same ELK keeps working for smaller graphs.
      fail(request.id, describeError(error), error instanceof RangeError ? 'tooLarge' : undefined);
    }
  };

  // One request at a time, so that layoutMs measures only that layout. answer() rejects only when
  // postMessage throws for its answer and for the failure that reports it; that request then goes
  // unanswered (the page times it out), but a rejected queue must not drop every later request.
  let queue = Promise.resolve();
  scope.addEventListener('message', (event) => {
    const request = event.data;
    if (isLayoutWorkerRequest(request)) {
      queue = queue.then(() => answer(request)).catch(() => undefined);
    }
  });
}

type ElkConstructor = new (args?: ELKConstructorArguments) => ELK;

/** The global that elk.bundled.js defines when it runs ahead of this script in the blob. */
function globalElk(): ElkConstructor | undefined {
  const candidate = (globalThis as { ELK?: unknown }).ELK;
  return typeof candidate === 'function' ? (candidate as ElkConstructor) : undefined;
}

// Only a real worker serves; the page and the tests import this module for its functions.
if ('WorkerGlobalScope' in globalThis) {
  // Violation events are queued as tasks, so this also sees those of elk.bundled.js, which ran
  // first in the blob.
  forwardCspViolations(self);
  // The worker's global scope (the page's DOM types, which tests compile with, call it a Window).
  const scope = self as unknown as LayoutWorkerScope;
  const Elk = globalElk();
  serveLayouts(scope, Elk === undefined ? undefined : (args) => new Elk(args), () =>
    performance.now(),
  );
}
