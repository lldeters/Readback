// From a finished ELK layout to React Flow nodes and edges (WP20). The node data are the box models
// of the view builders, typed per node type; edges carry their model and the route ELK computed.
// Handle ids of class cards are the ELK port ids (P1-059): each port is a source and a target
// handle, since a row is the source of one edge and the target of another. Labels for screen
// readers come from aria.ts, so call this after l10n.config().
import { Position, type Edge, type Node, type NodeHandle, type XYPosition } from '@xyflow/react';
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import { cycleNumber, edgeAriaLabel, flowEdgeLabel, nodeAriaLabel, nodeText } from './aria';
import { CYCLE_MARK_CHROME, placeLabelsInOrder, type LabeledRoute } from './edgeLabels';
import { languageServerFlag, languageServerFlagLabel, resolutionTexts } from './languageServer';
import { ROW_HEIGHT } from './elk/buildClassAnatomy';
import type {
  BoxModel,
  ClassCardModel,
  EdgeModel,
  FlowBoxModel,
  FunctionBoxModel,
  LayoutInput,
  ModuleBoxModel,
  SummaryBoxModel,
} from './elk/layoutModel';

export type ClassCardNode = Node<{ readonly model: ClassCardModel }, 'classCard'>;
export type FunctionNode = Node<{ readonly model: FunctionBoxModel }, 'function'>;
export type SummaryNode = Node<{ readonly model: SummaryBoxModel }, 'summary'>;
export type FlowNode = Node<{ readonly model: FlowBoxModel }, 'flow'>;
export type ModuleNode = Node<{ readonly model: ModuleBoxModel }, 'module'>;
export type GraphNode = ClassCardNode | FunctionNode | SummaryNode | FlowNode | ModuleNode;

export type GraphEdge = Edge<
  {
    readonly model: EdgeModel;
    /**
     * ELK's route in flow coordinates, from the source to the target: start point, bend points and
     * end point. Empty for a row loop, which the view draws at its handle, and for an edge ELK did
     * not route.
     */
    readonly points: readonly XYPosition[];
    /** Control flow: the localized branch label, if any. */
    readonly label?: string;
    /** Where the label's center sits, on the route near its start (placeLabelsInOrder()). */
    readonly labelAt?: XYPosition;
    /**
     * Module graph: where the mark of the edge's import cycle (EdgeModel.cycle) sits, on the
     * route near its middle (placeLabelsInOrder()); null where an identical mark of another edge
     * of the cycle covers the only places, which then stands for this one.
     */
    readonly cycleAt?: XYPosition | null;
  },
  'elk'
>;
export type GraphEdgeData = NonNullable<GraphEdge['data']>;

export interface FlowGraph {
  readonly nodes: GraphNode[];
  readonly edges: GraphEdge[];
  /** What the graph was laid out for (BuiltGraph.fitKey); the canvas refits when it changes. */
  readonly fitKey?: string;
}

interface Placed {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Absolute positions of every laid-out node, from relative or ROOT coordinates. */
function placements(graph: ElkNode, rootCoordinates: boolean): Map<string, Placed> {
  const result = new Map<string, Placed>();
  const visit = (node: ElkNode, offsetX: number, offsetY: number): void => {
    for (const child of node.children ?? []) {
      const x = (child.x ?? 0) + (rootCoordinates ? 0 : offsetX);
      const y = (child.y ?? 0) + (rootCoordinates ? 0 : offsetY);
      result.set(child.id, { x, y, width: child.width ?? 0, height: child.height ?? 0 });
      visit(child, x, y);
    }
  };
  visit(graph, 0, 0);
  return result;
}

/** Every laid-out edge by id, at every level, with the offset of the node that contains it. */
function routes(
  graph: ElkNode,
  rootCoordinates: boolean,
  placed: ReadonlyMap<string, Placed>,
): Map<string, XYPosition[]> {
  const result = new Map<string, XYPosition[]>();
  const visit = (node: ElkNode): void => {
    const offset = node === graph || rootCoordinates ? undefined : placed.get(node.id);
    for (const edge of node.edges ?? []) {
      result.set(edge.id, routeOf(edge, offset?.x ?? 0, offset?.y ?? 0));
    }
    for (const child of node.children ?? []) {
      visit(child);
    }
  };
  visit(graph);
  return result;
}

function routeOf(edge: ElkExtendedEdge, dx: number, dy: number): XYPosition[] {
  const points: XYPosition[] = [];
  for (const section of edge.sections ?? []) {
    for (const point of [section.startPoint, ...(section.bendPoints ?? []), section.endPoint]) {
      const last = points.at(-1);
      const next = { x: point.x + dx, y: point.y + dy };
      if (last?.x !== next.x || last.y !== next.y) {
        points.push(next);
      }
    }
  }
  return points;
}

/**
 * The handles of a card. First the card's own handles, without an id, for the edges that end at
 * the card (inheritance, and edges into a collapsed card): React Flow takes the first handle when
 * an edge names none. Inheritance points up, so the source handle sits on the top border and the
 * target handle on the bottom one. Then the source and target handles of every port, with the
 * port's geometry: 1 × 1 px at the middle of the row, west just outside the left border, east on
 * the right one.
 */
export function cardHandles(model: ClassCardModel): NodeHandle[] {
  const center = Math.floor(model.width / 2);
  const handles: NodeHandle[] = [
    { id: null, type: 'source', x: center, y: -1, width: 1, height: 1, position: Position.Top },
    {
      id: null,
      type: 'target',
      x: center,
      y: model.height,
      width: 1,
      height: 1,
      position: Position.Bottom,
    },
  ];
  for (const section of model.sections) {
    for (const row of section.rows) {
      const y = row.y + ROW_HEIGHT / 2;
      const sides = [
        { id: row.ports.west, x: -1, position: Position.Left },
        { id: row.ports.east, x: model.width, position: Position.Right },
      ];
      for (const { id, x, position } of sides) {
        handles.push(
          { id, type: 'source', x, y, width: 1, height: 1, position },
          { id, type: 'target', x, y, width: 1, height: 1, position },
        );
      }
    }
  }
  return handles;
}

/**
 * The two handles of a box other than a card, where its component draws them (.node-handle--*): a
 * target and a source without an id, 1 × 1 px at the middle of a side, left and right for plain
 * and summary boxes, top and bottom for the control flow's boxes, which runs down. React Flow
 * draws an edge only between handles it knows; given here, it needs no measurement of the DOM
 * first.
 */
export function boxHandles(width: number, height: number, down: boolean): NodeHandle[] {
  if (down) {
    const center = Math.floor(width / 2);
    return [
      { id: null, type: 'target', x: center, y: -1, width: 1, height: 1, position: Position.Top },
      {
        id: null,
        type: 'source',
        x: center,
        y: height,
        width: 1,
        height: 1,
        position: Position.Bottom,
      },
    ];
  }
  const middle = Math.floor(height / 2);
  return [
    { id: null, type: 'target', x: -1, y: middle, width: 1, height: 1, position: Position.Left },
    {
      id: null,
      type: 'source',
      x: width,
      y: middle,
      width: 1,
      height: 1,
      position: Position.Right,
    },
  ];
}

/** The name an edge end has in an aria label: a row's member, else the box's node. */
function endNames(input: LayoutInput): Map<string, string> {
  const names = new Map<string, string>();
  for (const box of input.boxes) {
    names.set(box.id, nodeText(box.node));
    if (box.type === 'classCard') {
      for (const section of box.sections) {
        for (const row of section.rows) {
          if (row.key === row.node.id) {
            names.set(row.node.id, row.node.label);
          }
        }
      }
    }
  }
  return names;
}

function nodeOf(box: BoxModel, position: XYPosition, size: Placed | undefined): GraphNode {
  const width = size?.width ?? box.width;
  const height = size?.height ?? box.height;
  const common = {
    id: box.id,
    position,
    width,
    height,
    // The size is known, so React Flow needs no measurement before it fits the view: without it, a
    // new layout whose boxes mostly keep their size would be fitted to the few that changed, the
    // only ones its ResizeObserver reports.
    measured: { width, height },
    ...(box.parent === undefined ? {} : { parentId: box.parent }),
    draggable: false,
    connectable: false,
  };
  switch (box.type) {
    case 'classCard':
      return {
        ...common,
        type: 'classCard',
        data: { model: box },
        handles: cardHandles(box),
        ariaLabel: nodeAriaLabel(
          box.node,
          box.collapsed === undefined
            ? {}
            : {
                hidden: box.collapsed,
                ...(box.changedInside === undefined ? {} : { changedInside: box.changedInside }),
              },
        ),
      };
    case 'function':
      return {
        ...common,
        type: 'function',
        data: { model: box },
        handles: boxHandles(width, height, false),
        ariaLabel: nodeAriaLabel(box.node),
      };
    case 'summary':
      return {
        ...common,
        type: 'summary',
        data: { model: box },
        handles: boxHandles(width, height, false),
        ariaLabel: nodeAriaLabel(box.node, {
          hidden: box.hidden,
          ...(box.changedInside === undefined ? {} : { changedInside: box.changedInside }),
        }),
      };
    case 'flow':
      return {
        ...common,
        type: 'flow',
        data: { model: box },
        handles: boxHandles(width, height, true),
        ariaLabel: nodeAriaLabel(box.node),
      };
    case 'module':
      return {
        ...common,
        type: 'module',
        data: { model: box },
        handles: boxHandles(width, height, false),
        ariaLabel: nodeAriaLabel(box.node),
      };
  }
}

/**
 * The React Flow graph of a layout: nodes in the order of the boxes (parents first, as React Flow
 * requires), positions relative to the parent box, edges in input order.
 */
export function toReactFlow(input: LayoutInput, laidOut: ElkNode): FlowGraph {
  const rootCoordinates = input.graph.layoutOptions?.['elk.json.shapeCoords'] === 'ROOT';
  const placed = placements(laidOut, rootCoordinates);
  const routed = routes(laidOut, rootCoordinates, placed);
  const nodes = input.boxes.map((box) => {
    const at = placed.get(box.id);
    const parent = box.parent === undefined ? undefined : placed.get(box.parent);
    const position = { x: (at?.x ?? 0) - (parent?.x ?? 0), y: (at?.y ?? 0) - (parent?.y ?? 0) };
    return nodeOf(box, position, at);
  });
  const names = endNames(input);
  const shown = input.edges.map((model) => {
    const route = model.rowLoop ? [] : (routed.get(model.id) ?? []);
    const points = model.reversed === true ? [...route].reverse() : route;
    const branch =
      model.branch === undefined && model.text === undefined
        ? undefined
        : flowEdgeLabel(model.branch, model.text);
    // A call graph's edge on which the language server disagrees (WP24) is flagged with a label.
    const flag = branch === undefined ? languageServerFlag(model.edge.edges) : undefined;
    const label = branch ?? (flag === undefined ? undefined : languageServerFlagLabel(flag));
    return { model, points, label, branch };
  });
  // Branch labels sit near the start of their route, the language server's flags and cycle marks
  // near the middle; placed together, so that none covers another.
  const labeled: LabeledRoute[] = [];
  const owners: { readonly edge: number; readonly cycle: boolean }[] = [];
  for (const [position, { model, points, label, branch }] of shown.entries()) {
    if (label !== undefined) {
      // A flag sits in the middle: near the start, the call graph's edges leave one box together.
      labeled.push({
        id: model.id,
        points,
        label,
        ...(branch === undefined ? { at: 'middle' } : {}),
      });
      owners.push({ edge: position, cycle: false });
    }
    if (model.cycle !== undefined) {
      labeled.push({
        id: model.id,
        points,
        label: cycleNumber(model.cycle),
        at: 'middle',
        extraWidth: CYCLE_MARK_CHROME,
        shareable: true,
      });
      owners.push({ edge: position, cycle: true });
    }
  }
  const labelAts = new Map<number, XYPosition>();
  const cycleAts = new Map<number, XYPosition | null>();
  for (const [position, place] of placeLabelsInOrder(labeled).entries()) {
    const owner = owners[position];
    if (owner === undefined || place === undefined) {
      continue;
    }
    if (owner.cycle) {
      cycleAts.set(owner.edge, place);
    } else if (place !== null) {
      labelAts.set(owner.edge, place);
    }
  }
  const edges = shown.map(({ model, points, label, branch }, position): GraphEdge => {
    const { edge } = model;
    const labelAt = labelAts.get(position);
    const cycleAt = cycleAts.get(position);
    return {
      id: model.id,
      source: model.source,
      target: model.target,
      sourceHandle: model.sourceHandle ?? null,
      targetHandle: model.targetHandle ?? null,
      type: 'elk',
      data: {
        model,
        points,
        ...(label === undefined ? {} : { label }),
        ...(labelAt === undefined ? {} : { labelAt }),
        ...(cycleAt === undefined ? {} : { cycleAt }),
      },
      ariaLabel: edgeAriaLabel(
        names.get(edge.source) ?? edge.source,
        names.get(edge.target) ?? edge.target,
        {
          kind: edge.kind,
          confidence: edge.confidence,
          ...(edge.change === undefined ? {} : { change: edge.change }),
          count: edge.edges.length,
          ...(branch === undefined ? {} : { branch }),
          ...(model.importFlags === undefined ? {} : { importFlags: model.importFlags }),
          ...(model.cycle === undefined ? {} : { cycle: model.cycle }),
          resolution: resolutionTexts(edge.edges),
        },
      ),
    };
  });
  return { nodes, edges };
}
