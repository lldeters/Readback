// The view state of the page (P1-117) for React: what the user chose (filters, hops, focus mode,
// package boxes, the details pane, the viewport). The store (state/viewState.ts) keeps it across
// hide and show with getState and setState, throttled; the layout controller changes it and lays
// out again where the layout depends on the change.
import { useSyncExternalStore } from 'react';
import type { GraphLayoutController } from '../layout/graphLayoutController';
import type { ViewState } from '../state/viewState';

export function useViewState(
  layout: Pick<GraphLayoutController, 'subscribeViewState' | 'getViewState'>,
): ViewState {
  return useSyncExternalStore(layout.subscribeViewState, layout.getViewState);
}
