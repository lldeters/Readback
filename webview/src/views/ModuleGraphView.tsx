// The module graph (WP22, spec 6.1): the workspace's modules and packages as boxes, imports from
// left to right, flat unless the toolbar's package boxes are on (nested boxes, up to 100, ADR 018).
// External packages are collapsed into one box each and list the names behind their edges when
// expanded (P1-083); an unresolved import shows why below its label. The edges of an import cycle
// run between two rails and carry the cycle's mark; the legend of the details pane explains the
// marker for the kinds of cycle the graph shows (P1-082, WP23). Collapsed packages are summary
// boxes that expand. While a new layout is computed, the last one stays visible.
import type { EdgeTypes, NodeTypes } from '@xyflow/react';
import { ElkEdge, ElkEdgeMarkers } from '../components/edges/ElkEdge';
import { GraphCanvas } from '../components/GraphCanvas';
import { FunctionNode } from '../components/nodes/FunctionNode';
import { ModuleNode } from '../components/nodes/ModuleNode';
import { SummaryNode } from '../components/nodes/SummaryNode';
import type { GraphEdge, GraphNode } from '../graph/toReactFlow';
import { GraphActionsContext } from './graphActions';
import { useGraphActionsFor, useLaidOutFlow, type GraphViewProps } from './graphView';

// Module constants: React Flow reports new objects on every render as an error.
const NODE_TYPES: NodeTypes = { module: ModuleNode, function: FunctionNode, summary: SummaryNode };
const EDGE_TYPES: EdgeTypes = { elk: ElkEdge };
const NO_NODES: GraphNode[] = [];
const NO_EDGES: GraphEdge[] = [];

export type ModuleGraphViewProps = GraphViewProps;

export function ModuleGraphView({
  snapshot,
  colorMode,
  onFlowError,
  onViewStateChange,
}: ModuleGraphViewProps) {
  const shown = useLaidOutFlow(snapshot);
  const actions = useGraphActionsFor(snapshot.derived, onViewStateChange);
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
      </GraphCanvas>
    </GraphActionsContext.Provider>
  );
}
