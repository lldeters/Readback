// The module graph (WP22, spec 6.1): the workspace's modules and packages as boxes, imports from
// left to right, flat (nested package boxes are a builder option, ADR 018). External packages are
// collapsed into one box each and list the names behind their edges when expanded (P1-083); an
// unresolved import shows why below its label. The edges of an import cycle run between two rails
// and carry the cycle's mark, and a legend explains the marker for the kinds of cycle the graph
// shows (P1-082). Collapsed packages are summary boxes that expand. While a new layout is
// computed, the last one stays visible.
import * as l10n from '@vscode/l10n';
import { Panel, type EdgeTypes, type NodeTypes } from '@xyflow/react';
import { useMemo } from 'react';
import type { CycleKind } from '../../../src/shared/generated/graph';
import { CycleLegend } from '../components/CycleLegend';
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
/** The kinds of cycle in the legend's order. */
const CYCLE_KINDS: readonly CycleKind[] = ['hard', 'soft'];

export type ModuleGraphViewProps = GraphViewProps;

/** The kinds of import cycle among the drawn edges, in the legend's order. */
export function cycleKindsOf(edges: readonly GraphEdge[]): CycleKind[] {
  const present = new Set(edges.map((edge) => edge.data?.model.cycle?.kind));
  return CYCLE_KINDS.filter((kind) => present.has(kind));
}

export function ModuleGraphView({
  snapshot,
  colorMode,
  onFlowError,
  onViewStateChange,
}: ModuleGraphViewProps) {
  const shown = useLaidOutFlow(snapshot);
  const actions = useGraphActionsFor(snapshot.derived, onViewStateChange);
  const edges = shown?.edges ?? NO_EDGES;
  const cycles = useMemo(() => cycleKindsOf(edges), [edges]);
  return (
    <GraphActionsContext.Provider value={actions}>
      <GraphCanvas<GraphNode, GraphEdge>
        colorMode={colorMode}
        onFlowError={onFlowError}
        nodes={shown?.nodes ?? NO_NODES}
        edges={edges}
        nodeTypes={NODE_TYPES}
        edgeTypes={EDGE_TYPES}
      >
        <ElkEdgeMarkers />
        {cycles.length === 0 ? null : (
          <Panel position="top-left" className="graph-panel">
            <CycleLegend kinds={cycles} label={l10n.t('Legend')} />
          </Panel>
        )}
      </GraphCanvas>
    </GraphActionsContext.Provider>
  );
}
