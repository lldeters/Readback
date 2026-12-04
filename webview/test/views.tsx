// Helpers for the call graph, control flow and module graph tests (WP22): the pages rendered from a
// snapshot that anatomy.tsx's laidOut() lays out like the layout controller, with every request
// they make.
import { render, type RenderResult } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { ViewState } from '../src/state/viewState';
import { CallGraphView, type ViewRequest } from '../src/views/CallGraphView';
import { ControlFlowView } from '../src/views/ControlFlowView';
import { ModuleGraphView } from '../src/views/ModuleGraphView';
import type { ShownSnapshot } from '../src/views/graphView';

/** What a page asked for while it was rendered. */
export interface ViewRecord {
  /** Every view state change. */
  readonly changes: Partial<ViewState>[];
  /** Every view asked of the host (requestView). */
  readonly requests: ViewRequest[];
  /** One entry per language-server comparison asked of the host. */
  readonly comparisons: 'compareWithLanguageServer'[];
  /** React Flow's error reports. */
  readonly flowErrors: string[];
}

export interface RenderedView extends RenderResult, ViewRecord {
  /** Renders the page again with another snapshot, as the controller does after a change. */
  readonly show: (snapshot: ShownSnapshot) => void;
}

function renderWith(
  page: (shown: ShownSnapshot, record: ViewRecord) => ReactElement,
  snapshot: ShownSnapshot,
): RenderedView {
  const record: ViewRecord = { changes: [], requests: [], comparisons: [], flowErrors: [] };
  const result = render(page(snapshot, record));
  return {
    ...result,
    ...record,
    show: (shown) => {
      result.rerender(page(shown, record));
    },
  };
}

/** Renders the call graph page for a snapshot. */
export function renderCallGraph(snapshot: ShownSnapshot): RenderedView {
  return renderWith(
    (shown, record) => (
      <CallGraphView
        snapshot={shown}
        colorMode="dark"
        onFlowError={(message) => {
          record.flowErrors.push(message);
        }}
        onViewStateChange={(change) => {
          record.changes.push(change);
        }}
        onRequestView={(request) => {
          record.requests.push(request);
        }}
        onCompareWithLanguageServer={() => {
          record.comparisons.push('compareWithLanguageServer');
        }}
      />
    ),
    snapshot,
  );
}

/** Renders the control flow page for a snapshot. */
export function renderControlFlow(snapshot: ShownSnapshot): RenderedView {
  return renderWith(
    (shown, record) => (
      <ControlFlowView
        snapshot={shown}
        colorMode="dark"
        onFlowError={(message) => {
          record.flowErrors.push(message);
        }}
        onViewStateChange={(change) => {
          record.changes.push(change);
        }}
      />
    ),
    snapshot,
  );
}

/** Renders the module graph page for a snapshot. */
export function renderModuleGraph(snapshot: ShownSnapshot): RenderedView {
  return renderWith(
    (shown, record) => (
      <ModuleGraphView
        snapshot={shown}
        colorMode="dark"
        onFlowError={(message) => {
          record.flowErrors.push(message);
        }}
        onViewStateChange={(change) => {
          record.changes.push(change);
        }}
      />
    ),
    snapshot,
  );
}
