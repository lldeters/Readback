import '@xyflow/react/dist/style.css';
import './theme.css';
import { useCallback, useSyncExternalStore, type ReactNode } from 'react';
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
import { CallGraphView, type ViewRequest } from './views/CallGraphView';
import { ClassAnatomyView } from './views/ClassAnatomyView';
import { ControlFlowView } from './views/ControlFlowView';
import { ModuleGraphView } from './views/ModuleGraphView';

export interface AppProps {
  readonly host: HostApi;
  readonly boot: WebviewBootData;
  /** Lays out the documents the host sends (created by bootstrap with the layout worker). */
  readonly layout: GraphLayoutController;
}

/**
 * The graph view: the page of the shown document's view (class anatomy and state matrix, call
 * graph, control flow, module graph), else an empty canvas, plus the empty state while there is
 * nothing to draw.
 */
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
  const requestView = useCallback(
    (request: ViewRequest) => {
      host.postMessage({ type: 'requestView', ...request });
    },
    [host],
  );
  const compareWithLanguageServer = useCallback(() => {
    host.postMessage({ type: 'compareWithLanguageServer' });
  }, [host]);
  let content: ReactNode;
  if (shown.status === 'pending' || shown.status === 'done') {
    const common = {
      snapshot: shown,
      colorMode,
      onFlowError: reportFlowError,
      onViewStateChange: changeViewState,
    };
    switch (shown.document.view) {
      case 'classAnatomy':
      case 'stateMatrix':
        content = <ClassAnatomyView {...common} />;
        break;
      case 'callGraph':
        content = (
          <CallGraphView
            {...common}
            onRequestView={requestView}
            onCompareWithLanguageServer={compareWithLanguageServer}
          />
        );
        break;
      case 'controlFlow':
        content = <ControlFlowView {...common} />;
        break;
      case 'moduleGraph':
        content = <ModuleGraphView {...common} />;
        break;
      default:
        // The SQL views follow with Phase 2; until then their canvas stays empty.
        content = <GraphCanvas colorMode={colorMode} onFlowError={reportFlowError} />;
    }
  } else {
    content = <GraphCanvas colorMode={colorMode} onFlowError={reportFlowError} />;
  }
  return (
    <main className="graph-view">
      {content}
      {shown.status === 'empty' ? <EmptyState /> : null}
      {shown.status === 'failed' ? <ViewError reason={shown.reason} /> : null}
    </main>
  );
}
