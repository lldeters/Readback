// The class anatomy and the state matrix (WP21, spec 6.1): the laid-out class cards with their
// member rows and edges, and toggles per edge kind (P1-061). The details pane beside the canvas
// (DetailsPanel, WP23) shows the method resolution order (P1-062) and the state matrix (P1-064 to
// P1-066) of the selected class, the state matrix first in the state matrix view. While a new
// layout is computed, the last one stays visible.
import * as l10n from '@vscode/l10n';
import { Panel, type EdgeTypes, type NodeTypes } from '@xyflow/react';
import { useCallback } from 'react';
import type { EdgeKind } from '../../../src/shared/generated/graph';
import { ClassCard } from '../components/nodes/ClassCard';
import { FunctionNode } from '../components/nodes/FunctionNode';
import { SummaryNode } from '../components/nodes/SummaryNode';
import { ElkEdge, ElkEdgeMarkers } from '../components/edges/ElkEdge';
import { GraphCanvas } from '../components/GraphCanvas';
import { edgeKindText } from '../graph/aria';
import type { DocumentIndex } from '../graph/documentIndex';
import type { GraphEdge, GraphNode } from '../graph/toReactFlow';
import { GraphActionsContext } from './graphActions';
import { useGraphActionsFor, useLaidOutFlow, type GraphViewProps } from './graphView';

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

export type { ShownSnapshot } from './graphView';

export type ClassAnatomyViewProps = GraphViewProps;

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
  const shown = useLaidOutFlow(snapshot);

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
  const actions = useGraphActionsFor(derived, onViewStateChange);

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
        <Panel position="top-left" className="graph-panel">
          <EdgeKindToggles
            kinds={edgeKindsOf(index)}
            hidden={filters.hiddenEdgeKinds}
            onToggle={toggleEdgeKind}
          />
        </Panel>
      </GraphCanvas>
    </GraphActionsContext.Provider>
  );
}
