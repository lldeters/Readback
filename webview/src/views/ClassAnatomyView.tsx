// The class anatomy and the state matrix (WP21, spec 6.1): the laid-out class cards with their
// member rows and edges, toggles per edge kind (P1-061), and a details pane with the method
// resolution order (P1-062) and the state matrix (P1-064 to P1-066) of one class. The pane shows the
// class the view was opened for, or the one the user picks or clicks. The state matrix view is the
// same page with the matrix first. While a new layout is computed, the last one stays visible.
import * as l10n from '@vscode/l10n';
import { Panel, type EdgeTypes, type NodeMouseHandler, type NodeTypes } from '@xyflow/react';
import { useCallback, useId, useMemo, useState } from 'react';
import type { EdgeKind } from '../../../src/shared/generated/graph';
import { ClassCard } from '../components/nodes/ClassCard';
import { FunctionNode } from '../components/nodes/FunctionNode';
import { SummaryNode } from '../components/nodes/SummaryNode';
import { ElkEdge, ElkEdgeMarkers } from '../components/edges/ElkEdge';
import { GraphCanvas } from '../components/GraphCanvas';
import { MroPanel } from '../components/MroPanel';
import { StateMatrix } from '../components/StateMatrix';
import { classNames } from '../components/ChangeMark';
import { edgeKindText } from '../graph/aria';
import { classOf, detailClasses } from '../graph/classDetails';
import type { DocumentIndex } from '../graph/documentIndex';
import { toReactFlow, type FlowGraph, type GraphEdge, type GraphNode } from '../graph/toReactFlow';
import type { FlowColorMode } from '../hooks/useThemeKind';
import type { GraphLayoutSnapshot } from '../layout/graphLayoutController';
import type { ViewState } from '../state/viewState';
import { GraphActionsContext, type GraphActions } from './graphActions';

// Module constants: React Flow reports new objects on every render as an error.
const NODE_TYPES: NodeTypes = {
  classCard: ClassCard,
  function: FunctionNode,
  summary: SummaryNode,
};
const EDGE_TYPES: EdgeTypes = { elk: ElkEdge };
const NO_NODES: GraphNode[] = [];
const NO_EDGES: GraphEdge[] = [];

/** The edge kinds of the class anatomy (P1-141 to P1-148), in the order the toggles show them. */
export const CLASS_ANATOMY_EDGE_KINDS: readonly EdgeKind[] = [
  'calls',
  'reads',
  'writes',
  'mutates',
  'overrides',
  'inherits',
];

export type ShownSnapshot = Extract<GraphLayoutSnapshot, { status: 'pending' | 'done' }>;

export interface ClassAnatomyViewProps {
  readonly snapshot: ShownSnapshot;
  readonly colorMode: FlowColorMode;
  readonly onFlowError: (message: string) => void;
  /** Changes the view state and lays the graph out again (updateViewState of the controller). */
  readonly onViewStateChange: (change: Partial<ViewState>) => void;
}

/** The class anatomy's edge kinds, then any other kind the document has. */
function edgeKindsOf(index: DocumentIndex): EdgeKind[] {
  const kinds = [...CLASS_ANATOMY_EDGE_KINDS];
  for (const edge of index.edges) {
    if (!kinds.includes(edge.kind)) {
      kinds.push(edge.kind);
    }
  }
  return kinds;
}

interface EdgeKindTogglesProps {
  readonly kinds: readonly EdgeKind[];
  readonly hidden: readonly EdgeKind[];
  readonly onToggle: (kind: EdgeKind) => void;
}

/** One toggle button per edge kind; pressed means shown. */
export function EdgeKindToggles({ kinds, hidden, onToggle }: EdgeKindTogglesProps) {
  return (
    <div className="edge-toggles" role="group" aria-label={l10n.t('Edge kinds')}>
      {kinds.map((kind) => (
        <button
          key={kind}
          type="button"
          className={`edge-toggle edge-toggle--${kind}`}
          aria-pressed={!hidden.includes(kind)}
          onClick={() => {
            onToggle(kind);
          }}
        >
          {edgeKindText(kind)}
        </button>
      ))}
    </div>
  );
}

export function ClassAnatomyView({
  snapshot,
  colorMode,
  onFlowError,
  onViewStateChange,
}: ClassAnatomyViewProps) {
  const { derived } = snapshot;
  const { index, filters } = derived;
  // While a new layout is computed (status pending), the last laid-out graph stays visible.
  const flow = useMemo(
    () => (snapshot.status === 'done' ? toReactFlow(snapshot.input, snapshot.graph) : undefined),
    [snapshot],
  );
  const [shown, setShown] = useState<FlowGraph | undefined>(flow);
  if (flow !== undefined && flow !== shown) {
    setShown(flow);
  }

  const toggleEdgeKind = useCallback(
    (kind: EdgeKind) => {
      const hidden = filters.hiddenEdgeKinds;
      onViewStateChange({
        filters: {
          ...filters,
          hiddenEdgeKinds: hidden.includes(kind)
            ? hidden.filter((other) => other !== kind)
            : [...hidden, kind],
        },
      });
    },
    [filters, onViewStateChange],
  );
  const actions = useMemo<GraphActions>(
    () => ({
      expand: (nodeId) => {
        onViewStateChange({ collapsed: { ...derived.choices, [nodeId]: false } });
      },
    }),
    [derived.choices, onViewStateChange],
  );

  // The details pane: the class the user chose, else the one the view was opened for.
  const classes = useMemo(() => detailClasses(index), [index]);
  const [chosen, setChosen] = useState<string | undefined>();
  const preferred = classOf(derived.anchor, index);
  const current =
    classes.find((node) => node.id === chosen) ??
    classes.find((node) => node.id === preferred) ??
    classes[0];
  const choose = useCallback<NodeMouseHandler<GraphNode>>(
    (_event, node) => {
      const owner = classOf(node.id, index);
      if (owner !== undefined && classes.some((candidate) => candidate.id === owner)) {
        setChosen(owner);
      }
    },
    [classes, index],
  );
  const [detailsOpen, setDetailsOpen] = useState(true);
  const paneId = useId();
  const pickerId = useId();
  const matrixFirst = derived.view === 'stateMatrix';

  return (
    <GraphActionsContext.Provider value={actions}>
      <div className={classNames('class-anatomy', matrixFirst && 'class-anatomy--matrix')}>
        <div className="class-anatomy__canvas">
          <GraphCanvas<GraphNode, GraphEdge>
            colorMode={colorMode}
            onFlowError={onFlowError}
            nodes={shown?.nodes ?? NO_NODES}
            edges={shown?.edges ?? NO_EDGES}
            nodeTypes={NODE_TYPES}
            edgeTypes={EDGE_TYPES}
            onNodeClick={choose}
          >
            <ElkEdgeMarkers />
            <Panel position="top-left" className="graph-panel">
              <EdgeKindToggles
                kinds={edgeKindsOf(index)}
                hidden={filters.hiddenEdgeKinds}
                onToggle={toggleEdgeKind}
              />
            </Panel>
            {current === undefined ? null : (
              <Panel position="top-right" className="graph-panel">
                <button
                  type="button"
                  className="graph-panel__button"
                  aria-expanded={detailsOpen}
                  aria-controls={paneId}
                  onClick={() => {
                    setDetailsOpen((open) => !open);
                  }}
                >
                  {l10n.t('Class details')}
                </button>
              </Panel>
            )}
          </GraphCanvas>
        </div>
        {current === undefined ? null : (
          <aside
            id={paneId}
            className="class-details"
            aria-label={l10n.t('Class details')}
            hidden={!detailsOpen}
          >
            {classes.length > 1 ? (
              <div className="class-details__picker">
                <label htmlFor={pickerId}>{l10n.t('Class')}</label>
                <select
                  id={pickerId}
                  value={current.id}
                  onChange={(event) => {
                    setChosen(event.target.value);
                  }}
                >
                  {classes.map((node) => (
                    <option key={node.id} value={node.id}>
                      {node.label}
                    </option>
                  ))}
                </select>
              </div>
            ) : (
              <h2 className="class-details__title">{current.label}</h2>
            )}
            {matrixFirst ? (
              <>
                <StateMatrix classNode={current} index={index} />
                <MroPanel classNode={current} index={index} />
              </>
            ) : (
              <>
                <MroPanel classNode={current} index={index} />
                <StateMatrix classNode={current} index={index} />
              </>
            )}
          </aside>
        )}
      </div>
    </GraphActionsContext.Provider>
  );
}
