import '@xyflow/react/dist/style.css';
import './theme.css';
import { useCallback, useSyncExternalStore } from 'react';
import type { HostToWebviewMessage, WebviewBootData } from '../../src/shared/webviewProtocol';
import { EmptyState } from './components/EmptyState';
import { GraphCanvas } from './components/GraphCanvas';
import { ViewError } from './components/ViewError';
import type { HostApi } from './hostApi';
import { useHostConnection } from './hooks/useHostConnection';
import { useThemeKind } from './hooks/useThemeKind';
import type { GraphLayoutController } from './layout/graphLayoutController';
import { runTestAction } from './testHooks';
import { truncate } from './text';
import type { ViewState } from './state/viewState';
import { ClassAnatomyView } from './views/ClassAnatomyView';

export interface AppProps {
  readonly host: HostApi;
  readonly boot: WebviewBootData;
  /** Lays out the documents the host sends (created by bootstrap with the layout worker). */
  readonly layout: GraphLayoutController;
}

/** The graph view: a canvas plus, while there is nothing to draw, the empty state. */
export function App({ host, boot, layout }: AppProps) {
  const { colorMode } = useThemeKind();
  const shown = useSyncExternalStore(layout.subscribe, layout.getSnapshot);
  useHostConnection(host, (message: HostToWebviewMessage, receivedAt: number) => {
    switch (message.type) {
      case 'setGraph':
        layout.show(message, receivedAt);
        return;
      case 'settings':
        // maxNodes and defaultHops apply to the shown graph at once (P1-123).
        layout.updateSettings(message.settings, receivedAt);
        return;
      case 'setBusy':
        // Start the layout worker while the engine analyses.
        if (message.busy) {
          layout.prewarm();
        }
        return;
      case 'test':
        if (boot.testMode) {
          runTestAction(message.action, layout, host);
        }
        return;
      default:
        // highlight, focusNode, focusSearch, setBanner and exportDone belong to the
        // views, the toolbar and the export of the next work packages.
        return;
    }
  });
  const reportFlowError = useCallback(
    (message: string) => {
      host.postMessage({ type: 'error', message: truncate(message) });
    },
    [host],
  );
  const changeViewState = useCallback(
    (change: Partial<ViewState>) => {
      layout.updateViewState(change);
    },
    [layout],
  );
  const view =
    shown.status === 'pending' || shown.status === 'done' ? shown.document.view : undefined;
  return (
    <main className="graph-view">
      {(shown.status === 'pending' || shown.status === 'done') &&
      (view === 'classAnatomy' || view === 'stateMatrix') ? (
        <ClassAnatomyView
          snapshot={shown}
          colorMode={colorMode}
          onFlowError={reportFlowError}
          onViewStateChange={changeViewState}
        />
      ) : (
        // The other views follow with WP22; until then their canvas stays empty.
        <GraphCanvas colorMode={colorMode} onFlowError={reportFlowError} />
      )}
      {shown.status === 'empty' ? <EmptyState /> : null}
      {shown.status === 'failed' ? <ViewError reason={shown.reason} /> : null}
    </main>
  );
}
