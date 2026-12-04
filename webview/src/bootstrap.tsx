// Starts the webview app. main.tsx calls this with the real window and VS Code API; tests call it
// with fakes. It also assembles the layout pipeline: view state, layout worker client and the
// controller that the app subscribes to.
import * as l10n from '@vscode/l10n';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './App';
import { ROOT_ELEMENT_ID } from '../../src/shared/webviewProtocol';
import { readBootData } from './bootData';
import { ErrorBoundary } from './components/ErrorBoundary';
import { ViewError } from './components/ViewError';
import { installDiagnostics, isStylesheetApplied } from './diagnostics';
import { createCanvasMeasure, watchFonts } from './graph/measure';
import type { HostApi } from './hostApi';
import { GraphLayoutController, afterNextPaint } from './layout/graphLayoutController';
import { LayoutClient } from './layout/layoutClient';
import { recordLongTasks } from './layout/longTasks';
import { ViewStateStore } from './state/viewState';
import { describeError, truncate } from './text';
import { browserWorkerStarter, type StartLayoutWorker, type WorkerScripts } from './workerCheck';

export { ROOT_ELEMENT_ID };

export interface BootstrapOptions {
  readonly view: Window;
  readonly host: HostApi;
  /** Creates the starter of the layout worker; tests pass a fake (jsdom has no Worker). */
  readonly createWorkerStarter?: (scripts: WorkerScripts) => StartLayoutWorker;
}

export interface RunningWebview {
  /** Unmounts the app, stops the worker and removes the listeners (used by tests). */
  dispose(): void;
}

export function bootstrap({
  view,
  host,
  createWorkerStarter = browserWorkerStarter,
}: BootstrapOptions): RunningWebview {
  // First of all, so that problems during startup are reported as well.
  const removeDiagnostics = installDiagnostics(view, host);
  const reportError = (message: string): void => {
    host.postMessage({ type: 'error', message: truncate(message) });
  };

  if (!isStylesheetApplied(view)) {
    reportError('The stylesheet main.css was not applied.');
  }
  const document = view.document;
  let container = document.getElementById(ROOT_ELEMENT_ID);
  if (container === null) {
    reportError(`The #${ROOT_ELEMENT_ID} element is missing.`);
    container = document.body.appendChild(document.createElement('div'));
  }
  const root = createRoot(container);
  const cleanups: (() => void)[] = [];

  const boot = readBootData(document);
  if (boot.ok) {
    // Before the first render: l10n.t() reads the bundle that is configured at call time.
    if (boot.data.l10nBundle !== undefined) {
      l10n.config({ contents: boot.data.l10nBundle });
    }
    const store = new ViewStateStore(host);
    const longTasks = recordLongTasks();
    // The worker starts with the first layout, or early on setBusy (ADR 018).
    const client = new LayoutClient({
      startWorker: createWorkerStarter(boot.data),
      onWorkerReady: (roundTripMs) => {
        host.postMessage({ type: 'workerReady', roundTripMs });
      },
      onWorkerError: (message) => {
        host.postMessage({ type: 'workerError', message: truncate(message) });
      },
      // Reported like the page's own violations (diagnostics.ts).
      onCspViolation: ({ directive, blockedUri }) => {
        host.postMessage({
          type: 'cspViolation',
          directive: truncate(directive),
          blockedUri: truncate(blockedUri),
        });
      },
    });
    const measure = createCanvasMeasure(view);
    const layout = new GraphLayoutController({
      client,
      store,
      report: (message) => {
        host.postMessage(message);
      },
      now: () => performance.now(),
      afterNextPaint,
      longTasksSince: longTasks.since,
      measure,
    });
    // Widths measured in an old editor font would cut texts or leave gaps: lay out again.
    const stopWatchingFonts = watchFonts(view, measure, () => {
      layout.refresh();
    });
    // A hidden panel loses its page; save what is pending before that.
    const save = (): void => {
      store.flush();
    };
    const saveWhenHidden = (): void => {
      if (document.visibilityState === 'hidden') {
        store.flush();
      }
    };
    view.addEventListener('pagehide', save);
    document.addEventListener('visibilitychange', saveWhenHidden);
    cleanups.push(() => {
      stopWatchingFonts();
      view.removeEventListener('pagehide', save);
      document.removeEventListener('visibilitychange', saveWhenHidden);
      layout.dispose();
      client.dispose();
      longTasks.dispose();
      store.flush();
      store.dispose();
    });
    root.render(
      <StrictMode>
        <ErrorBoundary
          onError={(error) => {
            reportError(`Rendering failed: ${describeError(error)}`);
          }}
        >
          <App host={host} boot={boot.data} layout={layout} />
        </ErrorBoundary>
      </StrictMode>,
    );
  } else {
    // Without valid boot data there is no l10n bundle either, so the message stays English.
    reportError(`Invalid boot data: ${boot.reason}.`);
    root.render(<ViewError />);
  }

  return {
    dispose: () => {
      root.unmount();
      for (const cleanup of cleanups) {
        cleanup();
      }
      removeDiagnostics();
    },
  };
}
