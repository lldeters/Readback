// The control flow of one function (WP22, spec 6.1): its statements top to bottom in the shapes of
// their kinds (FlowNode), every return and raise a terminal of its own, branch labels in the
// display language and exception edges dashed (ElkEdge). A `with` statement is a box before its
// body (P1-077). Collapsed groups are summary boxes that expand. While a new layout is computed,
// the last one stays visible.
import type { EdgeTypes, NodeTypes } from '@xyflow/react';
import { ElkEdge, ElkEdgeMarkers } from '../components/edges/ElkEdge';
import { GraphCanvas } from '../components/GraphCanvas';
import { FlowNode } from '../components/nodes/FlowNode';
import { SummaryNode } from '../components/nodes/SummaryNode';
import type { GraphEdge, GraphNode } from '../graph/toReactFlow';
import { GraphActionsContext } from './graphActions';
import { useGraphActionsFor, useLaidOutFlow, type GraphViewProps } from './graphView';

// Module constants: React Flow reports new objects on every render as an error.
const NODE_TYPES: NodeTypes = { flow: FlowNode, summary: SummaryNode };
const EDGE_TYPES: EdgeTypes = { elk: ElkEdge };
const NO_NODES: GraphNode[] = [];
const NO_EDGES: GraphEdge[] = [];

export type ControlFlowViewProps = GraphViewProps;

export function ControlFlowView({
  snapshot,
  colorMode,
  onFlowError,
  onViewStateChange,
}: ControlFlowViewProps) {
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
