// What the views of the graph panel share (WP21, WP22): the props the app passes, the laid-out graph
// that stays on screen while the next layout is computed, and the actions the nodes can ask for.
import { useMemo, useState } from 'react';
import type { DerivedGraph } from '../graph/derive';
import { toReactFlow, type FlowGraph } from '../graph/toReactFlow';
import type { FlowColorMode } from '../hooks/useThemeKind';
import type { GraphLayoutSnapshot } from '../layout/graphLayoutController';
import type { ViewState } from '../state/viewState';
import type { GraphActions } from './graphActions';

/** A snapshot with a document: being laid out, or laid out. */
export type ShownSnapshot = Extract<GraphLayoutSnapshot, { status: 'pending' | 'done' }>;

export interface GraphViewProps {
  readonly snapshot: ShownSnapshot;
  readonly colorMode: FlowColorMode;
  readonly onFlowError: (message: string) => void;
  /** Changes the view state and lays the graph out again (updateViewState of the controller). */
  readonly onViewStateChange: (change: Partial<ViewState>) => void;
}

/**
 * The React Flow graph of the snapshot's layout. While a new layout is computed (status pending),
 * the last laid-out graph stays visible; undefined before the first one.
 */
export function useLaidOutFlow(snapshot: ShownSnapshot): FlowGraph | undefined {
  const flow = useMemo(
    () =>
      snapshot.status === 'done'
        ? {
            ...toReactFlow(snapshot.input, snapshot.graph),
            ...(snapshot.fitKey === undefined ? {} : { fitKey: snapshot.fitKey }),
          }
        : undefined,
    [snapshot],
  );
  const [shown, setShown] = useState<FlowGraph | undefined>(flow);
  if (flow !== undefined && flow !== shown) {
    setShown(flow);
  }
  return flow ?? shown;
}

/**
 * Expanding a collapsed group sets the user's collapse choice for it to false, collapsing sets it to
 * true.
 */
export function useGraphActionsFor(
  derived: DerivedGraph,
  onViewStateChange: (change: Partial<ViewState>) => void,
): GraphActions {
  return useMemo<GraphActions>(
    () => ({
      expand: (nodeId) => {
        onViewStateChange({ collapsed: { ...derived.choices, [nodeId]: false } });
      },
      collapse: (nodeId) => {
        onViewStateChange({ collapsed: { ...derived.choices, [nodeId]: true } });
      },
    }),
    [derived.choices, onViewStateChange],
  );
}
