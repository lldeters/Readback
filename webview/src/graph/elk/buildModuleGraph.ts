// The ELK input of the module graph (WP20, D12): flat by default, one box per module, package and
// external package, imports from left to right (direction RIGHT). Nested package boxes are an
// option that applies only up to MAX_NESTED_BOXES boxes, with INCLUDE_CHILDREN and ROOT
// coordinates (ADR 018: 4.4 s at 300 modules). An external package lists the names behind its
// edges once the user expands it (collapse choice false); until then it is one box.
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import type { Node } from '../../../../src/shared/generated/graph';
import type { DerivedGraph } from '../derive';
import { hasKind, propsOf } from '../documentIndex';
import type { MeasureText } from '../measure';
import {
  BOX_CHROME_WIDTH,
  BOX_HEIGHT,
  BOX_MAX_WIDTH,
  BOX_MIN_WIDTH,
  plainBox,
  rootId,
} from './boxes';
import {
  IdAllocator,
  clampWidth,
  usedIds,
  type BoxModel,
  type EdgeModel,
  type LayoutInput,
  type ModuleBoxModel,
} from './layoutModel';
import { MAX_NESTED_BOXES, NESTED_LAYOUT_OPTIONS, withLayoutOptions } from './options';

/** An expanded external package lists at most this many names, then how many more there are. */
export const MAX_EXTERNAL_NAMES = 20;
/** One name of an expanded external package. */
export const NAME_ROW_HEIGHT = 20;
/** Room beside a name: padding. */
export const NAME_CHROME_WIDTH = 24;
/** Padding of a package box around its children; the top leaves room for its title. */
export const PACKAGE_PADDING = '[top=40,left=16,bottom=16,right=16]';

export interface ModuleGraphOptions {
  /** Nested package boxes, which apply only up to MAX_NESTED_BOXES boxes. */
  readonly nested?: boolean;
}

/** The names an expanded external package lists, or undefined while it is collapsed. */
function expandedNames(node: Node, derived: DerivedGraph): string[] | undefined {
  if (!hasKind(node, 'external') || derived.choices[node.id] !== false) {
    return undefined;
  }
  const names = propsOf(node)?.names;
  return Array.isArray(names) ? names.filter((name) => typeof name === 'string') : [];
}

function moduleBox(
  node: Node,
  derived: DerivedGraph,
  measure: MeasureText,
  container: boolean,
  parent: string | undefined,
): BoxModel {
  const collapsed = derived.collapsed.get(node.id);
  if (collapsed !== undefined || !hasKind(node, 'module', 'package', 'external')) {
    return plainBox(node, collapsed, measure, parent);
  }
  let width = measure(node.label, 'code') + BOX_CHROME_WIDTH;
  let height = BOX_HEIGHT;
  const names = expandedNames(node, derived);
  const shown = names?.slice(0, MAX_EXTERNAL_NAMES);
  if (names !== undefined && shown !== undefined) {
    const more = names.length - shown.length;
    height += (shown.length + (more > 0 ? 1 : 0)) * NAME_ROW_HEIGHT;
    for (const name of shown) {
      width = Math.max(width, measure(name, 'code') + NAME_CHROME_WIDTH);
    }
    const model: ModuleBoxModel = {
      type: 'module',
      id: node.id,
      node,
      width: clampWidth(width, BOX_MIN_WIDTH, BOX_MAX_WIDTH),
      height,
      names: shown,
      ...(more > 0 ? { moreNames: more } : {}),
      container,
      ...(parent === undefined ? {} : { parent }),
    };
    return model;
  }
  return {
    type: 'module',
    id: node.id,
    node,
    width: clampWidth(width, BOX_MIN_WIDTH, BOX_MAX_WIDTH),
    height,
    container,
    ...(parent === undefined ? {} : { parent }),
  };
}

export function buildModuleGraph(
  derived: DerivedGraph,
  measure: MeasureText,
  options: ModuleGraphOptions = {},
): LayoutInput {
  const { index } = derived;
  const ids = new IdAllocator(usedIds(index.nodes, derived.edges));
  const root = rootId(ids);
  const nested = options.nested === true && derived.nodes.length <= MAX_NESTED_BOXES;
  const drawn = new Set(derived.nodes.map((node) => node.id));

  // Nested: a drawn node's box goes into the box of its nearest drawn ancestor.
  const parentOf = (id: string): string | undefined =>
    nested ? index.ancestors(id).find((ancestor) => drawn.has(ancestor)) : undefined;
  const containers = new Set(
    derived.nodes.map((node) => parentOf(node.id)).filter((id) => id !== undefined),
  );
  const boxes: BoxModel[] = [];
  const elkNodes = new Map<string, ElkNode>();
  const children: ElkNode[] = [];
  // A container may follow its members in document order, so each box places its container first.
  const place = (node: Node): void => {
    if (elkNodes.has(node.id)) {
      return;
    }
    const parent = parentOf(node.id);
    const parentNode = parent === undefined ? undefined : index.node(parent);
    if (parentNode !== undefined) {
      place(parentNode);
    }
    const container = containers.has(node.id);
    const box = moduleBox(node, derived, measure, container, parent);
    boxes.push(box);
    const elk: ElkNode = container
      ? {
          id: box.id,
          width: box.width,
          height: box.height,
          layoutOptions: { 'elk.padding': PACKAGE_PADDING },
          children: [],
        }
      : { id: box.id, width: box.width, height: box.height };
    elkNodes.set(node.id, elk);
    const siblings = parent === undefined ? children : elkNodes.get(parent)?.children;
    (siblings ?? children).push(elk);
  };
  for (const node of derived.nodes) {
    place(node);
  }

  const edges: EdgeModel[] = derived.edges.map((edge) => ({
    id: edge.id,
    edge,
    source: edge.source,
    target: edge.target,
    rowLoop: false,
  }));
  const elkEdges: ElkExtendedEdge[] = edges.map(({ id, edge }) => ({
    id,
    sources: [edge.source],
    targets: [edge.target],
  }));
  const graph: ElkNode = {
    id: root,
    ...(nested ? { layoutOptions: { ...NESTED_LAYOUT_OPTIONS } } : {}),
    children,
    edges: elkEdges,
  };
  return { view: derived.view, graph: withLayoutOptions(graph, 'moduleGraph'), boxes, edges };
}
