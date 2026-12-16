// The call graph (WP22, spec 6.1): functions, methods, external packages and unresolved targets as
// boxes, calls from left to right, raises and catches edges to exception classes. An unresolved
// target shows its localized reason (FunctionNode). The hop control chooses how many call levels
// the graph follows: the choice is the view state's k (also of the focus mode and the changed-nodes
// filter), and the page asks the host for the call graph with as many levels (requestView). 'Compare
// with language server' asks the host for resolution step 4 (compareWithLanguageServer, WP24).
// While a new layout is computed, the last one stays visible.
import * as l10n from '@vscode/l10n';
import { Panel, type EdgeTypes, type NodeTypes } from '@xyflow/react';
import { useCallback, useId } from 'react';
import { MAX_HOPS, MIN_HOPS, type PanelView } from '../../../src/shared/webviewProtocol';
import { ElkEdge, ElkEdgeMarkers } from '../components/edges/ElkEdge';
import { GraphCanvas } from '../components/GraphCanvas';
import { Icon } from '../components/icons/Icon';
import { FunctionNode } from '../components/nodes/FunctionNode';
import { SummaryNode } from '../components/nodes/SummaryNode';
import type { GraphEdge, GraphNode } from '../graph/toReactFlow';
import { GraphActionsContext } from './graphActions';
import { useGraphActionsFor, useLaidOutFlow, type GraphViewProps } from './graphView';

// Module constants: React Flow reports new objects on every render as an error.
const NODE_TYPES: NodeTypes = { function: FunctionNode, summary: SummaryNode };
const EDGE_TYPES: EdgeTypes = { elk: ElkEdge };
const NO_NODES: GraphNode[] = [];
const NO_EDGES: GraphEdge[] = [];

/** Every number of call levels the hop control offers. */
export const HOP_CHOICES: readonly number[] = Array.from(
  { length: MAX_HOPS - MIN_HOPS + 1 },
  (_, offset) => MIN_HOPS + offset,
);

/** What the page asks the host for: a view of a node (requestView without its type). */
export interface ViewRequest {
  readonly view: PanelView;
  readonly nodeId?: string;
  readonly hops?: number;
}

export interface CallGraphViewProps extends GraphViewProps {
  /** Asks the host for a view (requestView): here the call graph with other hops. */
  readonly onRequestView: (request: ViewRequest) => void;
  /** Asks the host to compare the call graph with the language server (WP24). */
  readonly onCompareWithLanguageServer: () => void;
}

export function CallGraphView({
  snapshot,
  colorMode,
  onFlowError,
  onViewStateChange,
  onRequestView,
  onCompareWithLanguageServer,
}: CallGraphViewProps) {
  const { derived } = snapshot;
  const shown = useLaidOutFlow(snapshot);
  const actions = useGraphActionsFor(derived, onViewStateChange);
  const hopsId = useId();
  const compareLabel = l10n.t('Compare with language server');
  const { anchor, hops } = derived;
  const changeHops = useCallback(
    (value: string) => {
      const chosen = Number(value);
      if (!HOP_CHOICES.includes(chosen) || chosen === hops) {
        return;
      }
      // The user's choice is the view's k from now on; the host analyzes as many levels.
      onViewStateChange({ hops: chosen });
      onRequestView({
        view: 'callGraph',
        ...(anchor === undefined ? {} : { nodeId: anchor }),
        hops: chosen,
      });
    },
    [anchor, hops, onRequestView, onViewStateChange],
  );
  return (
    <GraphActionsContext.Provider value={actions}>
      <GraphCanvas<GraphNode, GraphEdge>
        colorMode={colorMode}
        onFlowError={onFlowError}
        nodes={shown?.nodes ?? NO_NODES}
        fitKey={shown?.fitKey}
        edges={shown?.edges ?? NO_EDGES}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
      >
        <ElkEdgeMarkers />
        {/* One corner for both controls: in a narrow panel they wrap instead of overlapping. */}
        <Panel position="top-left" className="graph-panel graph-panel__row">
          <div className="hop-control">
            <label htmlFor={hopsId}>{l10n.t('Call levels')}</label>
            <select
              id={hopsId}
              value={String(hops)}
              onChange={(event) => {
                changeHops(event.target.value);
              }}
            >
              {HOP_CHOICES.map((choice) => (
                <option key={choice} value={String(choice)}>
                  {String(choice)}
                </option>
              ))}
            </select>
          </div>
          {/* Where the canvas makes its panels compact (compactPanels()), the stylesheet shows
              only the icon: the label stays the button's name, and the title names it for the
              pointer. */}
          <button
            type="button"
            className="graph-panel__button graph-panel__button--compactable"
            title={compareLabel}
            onClick={() => {
              onCompareWithLanguageServer();
            }}
          >
            <CompareIcon />
            <span className="graph-panel__label">{compareLabel}</span>
          </button>
        </Panel>
      </GraphCanvas>
    </GraphActionsContext.Provider>
  );
}

/** Two opposite arrows: the comparison with the language server, in a compact panel. */
function CompareIcon() {
  return (
    <Icon className="graph-panel__icon">
      <path d="M2.5 5.5h10M10 3l2.5 2.5L10 8" />
      <path d="M13.5 10.5h-10M6 8l-2.5 2.5L6 13" />
    </Icon>
  );
}
