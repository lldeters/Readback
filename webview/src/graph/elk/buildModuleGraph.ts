// The ELK input of the module graph (WP20, WP22): flat by default, one box per module, package and
// external package, imports from left to right (direction RIGHT). Nested package boxes are an
// option that applies only up to MAX_NESTED_BOXES boxes, with INCLUDE_CHILDREN and ROOT
// coordinates (ADR 018: 4.4 s at 300 modules). An external package lists the names behind its
// edges once the user expands it (collapse choice false); until then it is one box whose title line
// has room for the toggle. An unresolved import shows its localized reason below its label, as in
// the call graph. Every edge carries the import cycle it belongs to and the flags of its imports.
import * as l10n from '@vscode/l10n';
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import type { ImportCycle, ImportFlag, Node } from '../../../../src/shared/generated/graph';
import { IMPORT_FLAG_ORDER, isImportCycle, isImportFlag } from '../aria';
import type { DerivedEdge, DerivedGraph } from '../derive';
import { edgeHasKind, edgePropsOf, hasKind, propsOf } from '../documentIndex';
import type { MeasureText } from '../measure';
import { BOX_CHROME_WIDTH, BOX_HEIGHT, BOX_MAX_WIDTH, BOX_MIN_WIDTH, rootId } from './boxes';
import { callGraphBox } from './buildCallGraph';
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
/** One name of an expanded external package (theme.css .module-box__name). */
export const NAME_ROW_HEIGHT = 20;
/** Room beside a name: the box's padding on both sides and the indent of the list. */
export const NAME_CHROME_WIDTH = 24;
/**
 * Room for the toggle of an external package beside its label: the button and the gap before it
 * (theme.css .module-box__toggle).
 */
export const TOGGLE_WIDTH = 20;
/** Padding of a package box around its children; the top leaves room for its title. */
export const PACKAGE_PADDING = '[top=40,left=16,bottom=16,right=16]';

export interface ModuleGraphOptions {
  /** Nested package boxes, which apply only up to MAX_NESTED_BOXES boxes. */
  readonly nested?: boolean;
}

/** The names behind an external package's edges (ExternalProps.names), or undefined. */
export function externalNames(node: Node): string[] | undefined {
  if (!hasKind(node, 'external')) {
    return undefined;
  }
  const names = propsOf(node)?.names;
  if (!Array.isArray(names)) {
    return undefined;
  }
  const shown = names.filter((name): name is string => typeof name === 'string' && name !== '');
  return shown.length === 0 ? undefined : shown;
}

/** Whether the user expanded the external package (its collapse choice is false). */
export function isExpanded(node: Node, choices: Readonly<Record<string, boolean>>): boolean {
  return Object.hasOwn(choices, node.id) && choices[node.id] === false;
}

/** The note below the names of an expanded external package that lists only some of them. */
export function moreNamesText(count: number): string {
  return l10n.t('{count} more', { count: String(count) });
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
    // An unresolved import shows its reason, like an unresolved call.
    const box = callGraphBox(node, collapsed, measure);
    return parent === undefined ? box : { ...box, parent };
  }
  const names = container ? undefined : externalNames(node);
  let width = measure(node.label, 'code') + BOX_CHROME_WIDTH;
  let height = BOX_HEIGHT;
  if (names !== undefined) {
    width += TOGGLE_WIDTH;
  }
  const common = {
    type: 'module' as const,
    id: node.id,
    node,
    expandable: names !== undefined,
    container,
    ...(parent === undefined ? {} : { parent }),
  };
  if (names !== undefined && isExpanded(node, derived.choices)) {
    const shown = names.slice(0, MAX_EXTERNAL_NAMES);
    const more = names.length - shown.length;
    height += (shown.length + (more > 0 ? 1 : 0)) * NAME_ROW_HEIGHT;
    for (const name of shown) {
      width = Math.max(width, measure(name, 'code') + NAME_CHROME_WIDTH);
    }
    if (more > 0) {
      width = Math.max(width, measure(moreNamesText(more), 'ui') + NAME_CHROME_WIDTH);
    }
    const model: ModuleBoxModel = {
      ...common,
      width: clampWidth(width, BOX_MIN_WIDTH, BOX_MAX_WIDTH),
      height,
      names: shown,
      ...(more > 0 ? { moreNames: more } : {}),
    };
    return model;
  }
  return { ...common, width: clampWidth(width, BOX_MIN_WIDTH, BOX_MAX_WIDTH), height };
}

/** The cycle and the flags of the imports behind an edge (ImportEdgeProps), checked. */
function importFacts(edge: DerivedEdge): Pick<EdgeModel, 'cycle' | 'importFlags'> {
  let cycle: ImportCycle | undefined;
  let shared: Set<ImportFlag> | undefined;
  for (const original of edge.edges) {
    const props = edgeHasKind(original, 'imports') ? edgePropsOf(original) : undefined;
    const candidate: unknown = props?.cycle;
    if (
      isImportCycle(candidate) &&
      (cycle === undefined || (cycle.kind === 'soft' && candidate.kind === 'hard'))
    ) {
      cycle = { index: candidate.index, kind: candidate.kind };
    }
    const flags: unknown = props?.flags;
    const own = new Set(Array.isArray(flags) ? flags.filter(isImportFlag) : []);
    shared = shared === undefined ? own : new Set([...shared].filter((flag) => own.has(flag)));
  }
  const importFlags = IMPORT_FLAG_ORDER.filter((flag) => shared?.has(flag) === true);
  return {
    ...(cycle === undefined ? {} : { cycle }),
    ...(importFlags.length === 0 ? {} : { importFlags }),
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
    ...importFacts(edge),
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
