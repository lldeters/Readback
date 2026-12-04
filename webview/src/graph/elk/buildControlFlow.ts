// The ELK input of the control flow (WP20, D12): one box per node in the shape of its kind, top to
// bottom (direction DOWN, loops broken depth first). Every return and raise is a terminal of its
// own: the edges from a return or raise to an exit stay out, and an exit that only they reached is
// not drawn, since one shared exit made ELK take 73 s at 1,000 nodes (ADR 018). For the same
// reason every other edge into an exit that several edges reach gets a terminal of its own, a copy
// of the exit. The implicit exceptions of a try body (an edge from every node that may raise to
// every handler and finally block that may catch it) are one edge from the try node per handler or
// finally block, which stands for all of them: long edges across many layers made ELK take
// seconds for ten branches and minutes for 25. Back edges reach ELK reversed, as
// FlowEdgeProps.back asks. The `with` node that contains its body is drawn as a box before it;
// nothing is nested.
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import type {
  Confidence,
  FlowBranch,
  Node,
  NodeKind,
} from '../../../../src/shared/generated/graph';
import { nodeText, removedLinesText } from '../aria';
import { CHANGE_MARK_WIDTH, NOTE_GAP } from '../cardContent';
import { mergedChange, type DerivedEdge, type DerivedGraph } from '../derive';
import {
  CONFIDENCE_RANK,
  edgeHasKind,
  edgePropsOf,
  hasKind,
  isChanged,
  isOneOf,
} from '../documentIndex';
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

/**
 * The size of each shape: height, minimum width and the room beside the label, which theme.css
 * gives the shape (.flow-box--<shape>): the padding on both sides (a decision's are its pointed
 * ends), plus the icon and its gap for loops and handlers.
 */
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

/**
 * A control-flow node as a box in the shape of its kind, as wide as what it shows: the label in
 * the code font (an exit's localized name in the UI font), the change symbol of a compared node
 * and the note on the base lines deleted at its place.
 */
export function flowBox(node: Node, measure: MeasureText): FlowBoxModel {
  const shape = flowShapeOf(node.kind);
  const size = FLOW_SHAPE_SIZES[shape];
  const text = nodeText(node);
  const removed = removedLinesText(node);
  const content =
    measure(text, hasKind(node, 'exit') ? 'ui' : 'code') +
    (isChanged(node) ? CHANGE_MARK_WIDTH : 0) +
    (removed === undefined ? 0 : NOTE_GAP + measure(removed, 'ui'));
  return {
    type: 'flow',
    id: node.id,
    node,
    shape,
    text,
    ...(removed === undefined ? {} : { removed }),
    width: clampWidth(content + size.chrome, size.minWidth, FLOW_MAX_WIDTH),
    height: size.height,
  };
}

/** The suffix of a handler's or a finally block's path, after its try statement's path. */
const HANDLER_PATH = /\/(?:handler\d+|finalbody)$/;

/**
 * The try node whose handler or finally block `target` is, from the path grammar of the control
 * flow's ids (`<function id>@<try path>/handler<k>`, `@<try path>/finalbody`; ADR 013).
 */
function tryOf(target: string, kindOf: (id: string) => NodeKind | undefined): string | undefined {
  const at = target.lastIndexOf('@');
  if (at < 0) {
    return undefined;
  }
  const path = target.slice(at + 1);
  const match = HANDLER_PATH.exec(path);
  if (match === null) {
    return undefined;
  }
  const candidate = `${target.slice(0, at + 1)}${path.slice(0, match.index)}`;
  return kindOf(candidate) === 'try' ? candidate : undefined;
}

/**
 * An edge that stands only for implicit exceptions into a handler or finally block: exceptional
 * flow of the branch exception, not from a raise statement, whose own edge stays.
 */
function implicitException(
  edge: DerivedEdge,
  kindOf: (id: string) => NodeKind | undefined,
): boolean {
  const target = kindOf(edge.target);
  if ((target !== 'handler' && target !== 'finally') || kindOf(edge.source) === 'raise') {
    return false;
  }
  return edge.edges.every((original) => {
    const props = edgeHasKind(original, 'flow') ? edgePropsOf(original) : undefined;
    return props?.branch === 'exception' && props.exceptional === true;
  });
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
  // The implicit exceptions into each handler or finally block, by the drawn try node.
  const exceptions = new Map<string, { source: string; target: string; edges: DerivedEdge[] }>();
  for (const edge of derived.edges) {
    if (intoSharedExit(edge, kindOf)) {
      dropped.add(edge.target);
      continue;
    }
    const tryNode = implicitException(edge, kindOf) ? tryOf(edge.target, kindOf) : undefined;
    const source = tryNode === undefined ? undefined : derived.shownAs.get(tryNode);
    if (source === undefined || source === edge.target) {
      kept.push(edge);
      continue;
    }
    const key = JSON.stringify([source, edge.target]);
    const group = exceptions.get(key);
    if (group === undefined) {
      exceptions.set(key, { source, target: edge.target, edges: [edge] });
      // The merged edge takes the place of the group's first edge.
      kept.push(edge);
    } else {
      group.edges.push(edge);
    }
  }
  const merged = new Map<DerivedEdge, DerivedEdge>();
  for (const { source, target, edges: group } of exceptions.values()) {
    const [first] = group;
    if (first === undefined) {
      continue;
    }
    const confidence = group.reduce<Confidence>(
      (surest, edge) =>
        CONFIDENCE_RANK[edge.confidence] > CONFIDENCE_RANK[surest] ? edge.confidence : surest,
      first.confidence,
    );
    const edges = group.flatMap((edge) => edge.edges);
    const change = mergedChange(edges);
    merged.set(first, {
      id: ids.take(`#exception:${source}->${target}`),
      kind: 'flow',
      source,
      target,
      confidence,
      // An added except clause adds the exceptions into it (P1-046).
      ...(change === undefined ? {} : { change }),
      edges,
    });
  }
  const shown = kept.map((edge) => merged.get(edge) ?? edge);
  // An exit that only dropped edges reached is not drawn.
  const connected = new Set(shown.flatMap((edge) => [edge.source, edge.target]));
  const boxes: BoxModel[] = [];
  const omitted = new Set<string>();
  for (const node of derived.nodes) {
    if (dropped.has(node.id) && !connected.has(node.id)) {
      omitted.add(node.id);
      continue;
    }
    const collapsed = derived.collapsed.get(node.id);
    if (collapsed !== undefined) {
      boxes.push(plainBox(node, collapsed, measure));
      continue;
    }
    boxes.push(flowBox(node, measure));
  }
  // Every edge into an exit that several edges reach ends at a terminal of its own.
  const into = new Map<string, number>();
  for (const edge of shown) {
    if (kindOf(edge.target) === 'exit') {
      into.set(edge.target, (into.get(edge.target) ?? 0) + 1);
    }
  }
  const exitBoxes = new Map(
    boxes.flatMap((box) => (box.type === 'flow' && into.has(box.id) ? [[box.id, box]] : [])),
  );
  const seen = new Set<string>();
  const edges: EdgeModel[] = shown.map((edge) => {
    let target = edge.target;
    const exit = exitBoxes.get(target);
    if (exit !== undefined && seen.has(target)) {
      target = ids.take(exit.id);
      boxes.push({ ...exit, id: target });
    }
    seen.add(edge.target);
    return { id: edge.id, edge, source: edge.source, target, rowLoop: false, ...flowLabel(edge) };
  });
  const children: ElkNode[] = boxes.map(({ id, width, height }) => ({ id, width, height }));
  // A back edge runs from the header down to the end of the body for ELK (FlowEdgeProps.back).
  const elkEdges: ElkExtendedEdge[] = edges.map(({ id, source, target, reversed }) => ({
    id,
    sources: [reversed === true ? target : source],
    targets: [reversed === true ? source : target],
  }));
  return {
    view: derived.view,
    graph: withLayoutOptions({ id: root, children, edges: elkEdges }, 'controlFlow'),
    boxes,
    edges,
    omitted,
  };
}
