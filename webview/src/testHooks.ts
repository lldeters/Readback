// Test hooks of the page (D19): actions the integration tests drive through the host's hidden
// test commands. The page honors them only when the boot data has testMode, and in test mode it
// reports its filters and the viewport its canvas shows (viewState) so that a test can check that
// they survive hiding and showing the panel (P1-117), and the banners it shows (banners), so that
// a test can see the syntax error over the last graph (P1-025).
import {
  MAX_REPORTED_BANNERS,
  type ExportFormat,
  type TestAction,
} from '../../src/shared/webviewProtocol';
import type { HostApi } from './hostApi';
import type { ViewState, Viewport } from './state/viewState';

/** What the page offers the test actions. */
export interface TestTarget {
  hasNode(nodeId: string): boolean;
  updateViewState(change: Partial<ViewState>): void;
}

/** Carries out a test action the way the user would trigger it. */
export function runTestAction(
  action: TestAction,
  shown: TestTarget,
  host: Pick<HostApi, 'postMessage'>,
  moveViewport: (viewport: Viewport) => void,
  exportGraph: (format: ExportFormat) => void = () => undefined,
): void {
  switch (action.kind) {
    case 'clickNode':
      // Like a click, which only exists on a node the page shows.
      if (shown.hasNode(action.nodeId)) {
        host.postMessage({
          type: 'openNode',
          nodeId: action.nodeId,
          focusEditor: action.focusEditor,
        });
      }
      return;
    case 'setFilters':
      // Like the filter menu.
      shown.updateViewState({ filters: action.filters });
      return;
    case 'setViewport':
      // Like panning and zooming: the canvas moves, and reports where it ended.
      moveViewport(action.viewport);
      return;
    case 'export':
      // Like the export menu (WP25): the page posts exportFile, which the host writes.
      exportGraph(action.format);
      return;
  }
}

/**
 * The view state report of test mode: the filters of the view state, and the viewport the canvas
 * shows (null before it showed one), not the saved copy, so that a viewport the canvas failed to
 * restore cannot pass for restored.
 */
export function reportViewState(
  state: ViewState,
  shownViewport: Viewport | undefined,
  host: Pick<HostApi, 'postMessage'>,
): void {
  host.postMessage({
    type: 'viewState',
    filters: { ...state.filters, hiddenEdgeKinds: [...state.filters.hiddenEdgeKinds] },
    viewport: shownViewport ?? null,
  });
}

/**
 * What the shown banners report: each one's key, a diagnostic's by its code ('diagnostic:<code>'),
 * then 'more:<N>' when the 'Show N more messages' button hides N diagnostics.
 */
export function bannerKeys(
  banners: readonly { readonly key: string }[],
  source: { readonly diagnostics: readonly unknown[] } | undefined,
  more = 0,
): string[] {
  const keys = banners.map(({ key }) => {
    const index = /^diagnostic:(\d+)$/.exec(key)?.[1];
    if (index === undefined) {
      return key;
    }
    const code = (source?.diagnostics[Number(index)] as { readonly code?: unknown } | undefined)
      ?.code;
    return typeof code === 'string' ? `diagnostic:${code.slice(0, 80)}` : key;
  });
  if (more > 0) {
    keys.push(`more:${String(more)}`);
  }
  return keys.slice(0, MAX_REPORTED_BANNERS);
}

/** The banners report of test mode. */
export function reportBanners(
  banners: readonly string[],
  host: Pick<HostApi, 'postMessage'>,
): void {
  host.postMessage({ type: 'banners', banners: [...banners] });
}
