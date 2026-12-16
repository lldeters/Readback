// Renders the whole page (App) with the layout pipeline that bootstrap assembles: the view state
// store on a fake host, the layout client on a fake worker (a trivial layout in a row) or on a
// worker that runs the real ELK in the test, and the controller.
import { act, render, waitFor } from '@testing-library/react';
import { expect } from 'vitest';
import ELK from 'elkjs/lib/elk.bundled.js';
import type { GraphDocument } from '../../src/shared/generated/graph';
import type { WebviewBootData, WebviewSettings } from '../../src/shared/webviewProtocol';
import { App } from '../src/App';
import { GraphLayoutController, afterNextPaint } from '../src/layout/graphLayoutController';
import { LayoutClient } from '../src/layout/layoutClient';
import type { LayoutWorkerRequest } from '../src/layout/layoutProtocol';
import { ViewStateStore } from '../src/state/viewState';
import { truncate } from '../src/text';
import type { StartLayoutWorker, WorkerConnection } from '../src/workerCheck';
import { stripLayout } from '../worker/layout.worker';
import { FakeHost, bootData, fakeWorkerStarter, graphMessage, postFromHost } from './fakes';

const elk = new ELK();

/**
 * How long a test waits for a layout of the real ELK, which runs in the test's own thread: on a
 * loaded machine (parallel test files, CI) it can take longer than waitFor's default second.
 */
const REAL_LAYOUT_WAIT = { timeout: 4_000 } as const;

/** A worker starter whose worker lays out with the real ELK, in the test's own thread. */
export function elkWorkerStarter(): StartLayoutWorker {
  return (handlers) =>
    Promise.resolve({
      ok: true,
      roundTripMs: 1,
      worker: {
        post: (request: LayoutWorkerRequest) => {
          switch (request.type) {
            case 'ping':
              handlers.onMessage({ type: 'pong', id: request.id });
              return;
            case 'warmUp':
              handlers.onMessage({ type: 'warmedUp', id: request.id, layoutMs: 1 });
              return;
            case 'layout':
              void elk.layout(structuredClone(request.graph)).then((graph) => {
                handlers.onMessage({
                  type: 'layoutResult',
                  id: request.id,
                  layoutMs: 1,
                  graph: stripLayout(graph),
                });
              });
              return;
          }
        },
        terminate: () => undefined,
      } satisfies WorkerConnection,
    });
}

export interface AppOptions {
  readonly boot?: WebviewBootData;
  readonly starter?: StartLayoutWorker;
  /** The host, e.g. one with a saved state; a new FakeHost unless given. */
  readonly host?: FakeHost;
  /** Renders in React's StrictMode, as bootstrap does: effects run twice in development. */
  readonly strict?: boolean;
}

/** Renders the app with the layout pipeline that bootstrap assembles, on a fake worker. */
export function renderApp(options: AppOptions = {}) {
  const host = options.host ?? new FakeHost();
  const starter = options.starter ?? fakeWorkerStarter();
  const client = new LayoutClient({
    startWorker: starter,
    onWorkerReady: (roundTripMs) => {
      host.postMessage({ type: 'workerReady', roundTripMs });
    },
    onWorkerError: (message) => {
      host.postMessage({ type: 'workerError', message: truncate(message) });
    },
  });
  const store = new ViewStateStore(host);
  const layout = new GraphLayoutController({
    client,
    store,
    report: (message) => {
      host.postMessage(message);
    },
    now: () => performance.now(),
    afterNextPaint,
    longTasksSince: () => undefined,
  });
  const view = render(<App host={host} boot={options.boot ?? bootData()} layout={layout} />, {
    reactStrictMode: options.strict === true,
  });
  return {
    host,
    starter: starter as ReturnType<typeof fakeWorkerStarter>,
    client,
    store,
    layout,
    ...view,
  };
}

/**
 * Renders the app on the real ELK, shows a document and waits until its layout is drawn (the
 * host received layoutDone).
 */
export async function renderLaidOut(
  document: GraphDocument,
  options: AppOptions & { readonly settings?: WebviewSettings } = {},
) {
  const page = renderApp({ starter: elkWorkerStarter(), ...options });
  const before = page.host.ofType('layoutDone').length;
  act(() => {
    postFromHost({
      ...graphMessage(document),
      ...(options.settings === undefined ? {} : { settings: options.settings }),
    });
  });
  await waitFor(() => {
    expect(page.host.ofType('layoutDone').length).toBeGreaterThan(before);
  }, REAL_LAYOUT_WAIT);
  return page;
}

/** Waits for the next layout the page reports. */
export async function nextLayout(host: FakeHost, change: () => void): Promise<void> {
  const before = host.ofType('layoutDone').length;
  act(change);
  await waitFor(() => {
    expect(host.ofType('layoutDone').length).toBeGreaterThan(before);
  }, REAL_LAYOUT_WAIT);
}

/**
 * The viewport a canvas in `container` shows: React Flow writes it to its viewport element's
 * transform, translate(x px, y px) scale(zoom).
 */
export function shownViewport(container: ParentNode): { x: number; y: number; zoom: number } {
  const transform =
    container.querySelector<HTMLElement>('.react-flow__viewport')?.style.transform ?? '';
  const parts = /translate\(([^,]+)px,\s*([^)]+)px\)\s*scale\(([^)]+)\)/.exec(transform);
  if (parts === null) {
    throw new Error(`No viewport transform: "${transform}"`);
  }
  const [x, y, zoom] = parts.slice(1, 4).map(Number);
  return { x: x ?? Number.NaN, y: y ?? Number.NaN, zoom: zoom ?? Number.NaN };
}
