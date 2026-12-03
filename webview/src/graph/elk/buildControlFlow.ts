// The ELK input of the control flow (WP20, D12): one box per node in the shape of its kind, top to
// bottom (direction DOWN, loops broken depth first). Every return and raise is a terminal of its
// own: the edges from a return or raise to an exit stay out, and an exit that only they reached is
// not drawn, since one shared exit made ELK take 73 s at 1,000 nodes (ADR 018). Back edges reach
// ELK reversed, as FlowEdgeProps.back asks. The `with` node that contains its body is drawn as a
// box before it; nothing is nested.
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import type { FlowBranch, NodeKind } from '../../../../src/shared/generated/graph';
import type { DerivedEdge, DerivedGraph } from '../derive';
import { edgeHasKind, edgePropsOf, isOneOf } from '../documentIndex';
import type { MeasureText } from '../measure';
import { plainBox, rootId } from './boxes';
import {
  IdAllocator,
  clampWidth,
  usedIds,
  type BoxModel,
  type EdgeModel,
  type FlowBoxModel,
  type FlowShape,
  type LayoutInput,
} from './layoutModel';
import { withLayoutOptions } from './options';

/** The size of each shape: height, minimum width and the room beside the label. */
export const FLOW_SHAPE_SIZES: Readonly<
  Record<FlowShape, { readonly height: number; readonly minWidth: number; readonly chrome: number }>
> = {
  decision: { height: 56, minWidth: 120, chrome: 56 },
  loop: { height: 40, minWidth: 120, chrome: 48 },
  terminal: { height: 32, minWidth: 90, chrome: 32 },
  handler: { height: 32, minWidth: 80, chrome: 40 },
  block: { height: 32, minWidth: 80, chrome: 24 },
};

export const FLOW_MAX_WIDTH = 360;

/** The shape of each control-flow kind; every other kind is a block. */
export function flowShapeOf(kind: NodeKind): FlowShape {
  switch (kind) {
    case 'condition':
    case 'match':
    case 'case':
      return 'decision';
    case 'loop':
      return 'loop';
    case 'entry':
    case 'exit':
    case 'return':
    case 'raise':
    case 'break':
    case 'continue':
      return 'terminal';
    case 'handler':
    case 'finally':
      return 'handler';
    default:
      return 'block';
  }
}

/** An edge from a return or raise to an exit: the return or raise is the terminal itself. */
function intoSharedExit(edge: DerivedEdge, kindOf: (id: string) => NodeKind | undefined): boolean {
  const source = kindOf(edge.source);
  return (source === 'return' || source === 'raise') && kindOf(edge.target) === 'exit';
}

const FLOW_BRANCHES: Readonly<Record<FlowBranch, true>> = {
  true: true,
  false: true,
  loopNext: true,
  loopDone: true,
  loopElse: true,
  case: true,
  noMatch: true,
  exception: true,
  finallyThen: true,
  back: true,
};

/**
 * FlowEdgeProps of the edges a derived edge stands for: the label when they all agree, exceptional
 * and back when they all are.
 */
function flowLabel(
  edge: DerivedEdge,
): Pick<EdgeModel, 'branch' | 'text' | 'exceptional' | 'reversed'> {
  const labels = edge.edges.map((original) => {
    const props = edgeHasKind(original, 'flow') ? edgePropsOf(original) : undefined;
    return {
      branch: isOneOf(FLOW_BRANCHES, props?.branch) ? props.branch : undefined,
      text: typeof props?.text === 'string' ? props.text : undefined,
      exceptional: props?.exceptional === true,
      back: props?.back === true,
    };
  });
  const [first] = labels;
  if (first === undefined) {
    return {};
  }
  const same = labels.every((label) => label.branch === first.branch && label.text === first.text);
  return {
    ...(same && first.branch !== undefined ? { branch: first.branch } : {}),
    ...(same && first.text !== undefined ? { text: first.text } : {}),
    ...(labels.every((label) => label.exceptional) ? { exceptional: true } : {}),
    ...(labels.every((label) => label.back) ? { reversed: true } : {}),
  };
}

export function buildControlFlow(derived: DerivedGraph, measure: MeasureText): LayoutInput {
  const { index } = derived;
  const ids = new IdAllocator(usedIds(index.nodes, derived.edges));
  const root = rootId(ids);
  const kindOf = (id: string): NodeKind | undefined => index.node(id)?.kind;

  const kept: DerivedEdge[] = [];
  const dropped = new Set<string>();
  for (const edge of derived.edges) {
    if (intoSharedExit(edge, kindOf)) {
      dropped.add(edge.target);
    } else {
      kept.push(edge);
    }
  }
  // An exit that only dropped edges reached is not drawn.
  const connected = new Set(kept.flatMap((edge) => [edge.source, edge.target]));
  const boxes: BoxModel[] = [];
  for (const node of derived.nodes) {
    if (dropped.has(node.id) && !connected.has(node.id)) {
      continue;
    }
    const collapsed = derived.collapsed.get(node.id);
    if (collapsed !== undefined) {
      boxes.push(plainBox(node, collapsed, measure));
      continue;
    }
    const shape = flowShapeOf(node.kind);
    const size = FLOW_SHAPE_SIZES[shape];
    const box: FlowBoxModel = {
      type: 'flow',
      id: node.id,
      node,
      shape,
      width: clampWidth(measure(node.label, 'code') + size.chrome, size.minWidth, FLOW_MAX_WIDTH),
      height: size.height,
    };
    boxes.push(box);
  }
  const children: ElkNode[] = boxes.map(({ id, width, height }) => ({ id, width, height }));
  const edges: EdgeModel[] = kept.map((edge) => ({
    id: edge.id,
    edge,
    source: edge.source,
    target: edge.target,
    rowLoop: false,
    ...flowLabel(edge),
  }));
  // A back edge runs from the header down to the end of the body for ELK (FlowEdgeProps.back).
  const elkEdges: ElkExtendedEdge[] = edges.map(({ id, edge, reversed }) => ({
    id,
    sources: [reversed === true ? edge.target : edge.source],
    targets: [reversed === true ? edge.source : edge.target],
  }));
  return {
    view: derived.view,
    graph: withLayoutOptions({ id: root, children, edges: elkEdges }, 'controlFlow'),
    boxes,
    edges,
  };
}
