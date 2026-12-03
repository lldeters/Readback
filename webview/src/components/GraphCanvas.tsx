import * as l10n from '@vscode/l10n';
import {
  Background,
  Controls,
  ReactFlow,
  useReactFlow,
  type AriaLabelConfig,
  type Edge,
  type EdgeTypes,
  type FitViewOptions,
  type Node,
  type NodeMouseHandler,
  type NodeTypes,
} from '@xyflow/react';
import { useCallback, useEffect, useMemo, type ReactNode } from 'react';
import type { FlowColorMode } from '../hooks/useThemeKind';

// Stable empty arrays: new ones on every render would make React Flow resynchronize its store.
const NO_NODES: Node[] = [];
const NO_EDGES: Edge[] = [];

export interface GraphCanvasProps<N extends Node = Node, E extends Edge = Edge> {
  readonly colorMode: FlowColorMode;
  /** Receives React Flow's own error reports (for example a container without size). */
  readonly onFlowError: (message: string) => void;
  /** The laid-out graph; the canvas fits it into the view whenever it changes. */
  readonly nodes?: N[];
  readonly edges?: E[];
  /** Module constants: React Flow reports new objects on every render as an error. */
  readonly nodeTypes?: NodeTypes;
  readonly edgeTypes?: EdgeTypes;
  readonly onNodeClick?: NodeMouseHandler<N>;
  /** Rendered inside the canvas, e.g. panels and SVG definitions. */
  readonly children?: ReactNode;
}

/**
 * Room around the graph when it is fitted into the view: above it for the panels in the top
 * corners (the edge toggles, the details button), on the left for the zoom controls.
 */
const FIT_VIEW_OPTIONS: FitViewOptions = {
  padding: { top: '56px', right: '24px', bottom: '24px', left: '56px' },
};

/** Fits the graph into the view when it changes (React Flow waits until the nodes are measured). */
function FitOnChange({ graph }: { readonly graph: unknown }) {
  const { fitView } = useReactFlow();
  useEffect(() => {
    if (graph !== NO_NODES) {
      void fitView(FIT_VIEW_OPTIONS);
    }
  }, [graph, fitView]);
  return null;
}

/** The pannable, zoomable canvas. Hearback graphs are read-only: nothing can be moved or deleted. */
export function GraphCanvas<N extends Node = Node, E extends Edge = Edge>({
  colorMode,
  onFlowError,
  nodes,
  edges,
  nodeTypes,
  edgeTypes,
  onNodeClick,
  children,
}: GraphCanvasProps<N, E>) {
  // Read after l10n.config() has run, so these must not be module constants.
  const ariaLabels = useMemo(() => flowAriaLabels(), []);
  const controlsLabel = ariaLabels['controls.ariaLabel'];
  const handleError = useCallback(
    (code: string, message: string) => {
      onFlowError(`React Flow error ${code}: ${message}`);
    },
    [onFlowError],
  );
  const shownNodes = nodes ?? (NO_NODES as N[]);
  return (
    <ReactFlow<N, E>
      nodes={shownNodes}
      edges={edges ?? (NO_EDGES as E[])}
      {...(nodeTypes === undefined ? {} : { nodeTypes })}
      {...(edgeTypes === undefined ? {} : { edgeTypes })}
      {...(onNodeClick === undefined ? {} : { onNodeClick })}
      colorMode={colorMode}
      fitView={false}
      minZoom={0.1}
      nodesDraggable={false}
      nodesConnectable={false}
      deleteKeyCode={null}
      aria-label={l10n.t('Graph canvas')}
      ariaLabelConfig={ariaLabels}
      onError={handleError}
    >
      <FitOnChange graph={shownNodes} />
      <Background />
      {/* React Flow names the control panel but gives it no role; the group makes the name count. */}
      <div role="group" aria-label={controlsLabel}>
        <Controls showInteractive={false} />
      </div>
      {children}
    </ReactFlow>
  );
}

function flowAriaLabels(): Partial<AriaLabelConfig> & { 'controls.ariaLabel': string } {
  const selectNode = l10n.t('Press Enter or Space to select a node.');
  return {
    'controls.ariaLabel': l10n.t('Graph controls'),
    'controls.zoomIn.ariaLabel': l10n.t('Zoom in'),
    'controls.zoomOut.ariaLabel': l10n.t('Zoom out'),
    'controls.fitView.ariaLabel': l10n.t('Fit view'),
    // React Flow shows one of these depending on disableKeyboardA11y; nodes cannot move here.
    'node.a11yDescription.default': selectNode,
    'node.a11yDescription.keyboardDisabled': selectNode,
    'edge.a11yDescription.default': l10n.t('Press Enter or Space to select an edge.'),
  };
}
