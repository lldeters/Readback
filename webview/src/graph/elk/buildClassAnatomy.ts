// The ELK input of the class anatomy (WP20, D12): one card per class with a fixed west and east
// port per member row (FIXED_POS), so that edges dock at the row they belong to. Attribute
// accesses (reads, writes, mutates) run between west ports, calls and overrides between east
// ports, inheritance from card to card; base classes lie above their subclasses (direction UP).
// The port layout follows the pinned perf corpus (scripts/gen-perf-graphs.mjs).
import type { ElkExtendedEdge, ElkNode, ElkPort } from 'elkjs/lib/elk-api';
import type { MethodGroup, Node } from '../../../../src/shared/generated/graph';
import type { DerivedEdge, DerivedGraph } from '../derive';
import { hasKind, isOneOf, propsOf, type NodeOfKind } from '../documentIndex';
import { visibilityOf } from '../filters';
import type { MeasureText } from '../measure';
import {
  IdAllocator,
  clampWidth,
  usedIds,
  type BoxModel,
  type CardRow,
  type CardSection,
  type CardSectionKind,
  type ClassCardModel,
  type EdgeModel,
  type LayoutInput,
} from './layoutModel';
import { plainBox, rootId } from './boxes';
import { withLayoutOptions } from './options';

/** The class name line. */
export const CARD_TITLE_HEIGHT = 28;
/** The bases line and the decorators line, each when present. */
export const CARD_LINE_HEIGHT = 20;
/** The title of a section. */
export const SECTION_TITLE_HEIGHT = 20;
/** A member row (WP21: fixed height with ellipsis). */
export const ROW_HEIGHT = 20;
export const CARD_PADDING_BOTTOM = 8;
export const CARD_MIN_WIDTH = 160;
export const CARD_MAX_WIDTH = 360;
/** Indentation per nesting level of a function nested in a method. */
export const ROW_INDENT = 12;
/** Room beside a row's text: padding, the kind icon and the badges (async, complexity, effects). */
export const ROW_CHROME_WIDTH = 72;
/** Room beside the header texts: padding and the context or change marker. */
export const HEADER_CHROME_WIDTH = 40;

/** The method groups in display order: the schema's MethodGroup order. */
export const METHOD_GROUPS: readonly MethodGroup[] = [
  'public',
  'private',
  'dunder',
  'static',
  'class',
  'abstract',
];

const GROUPS: Readonly<Record<MethodGroup, true>> = {
  public: true,
  private: true,
  dunder: true,
  static: true,
  class: true,
  abstract: true,
};

/** The method group of a method or function: FunctionProps.group, else derived from its props. */
export function methodGroupOf(node: Node): MethodGroup {
  if (hasKind(node, 'function', 'method')) {
    const props = propsOf(node);
    if (isOneOf(GROUPS, props?.group)) {
      return props.group;
    }
    if (props?.abstract === true) {
      return 'abstract';
    }
    if (props?.methodKind === 'static' || props?.methodKind === 'class') {
      return props.methodKind;
    }
  }
  return visibilityOf(node) ?? 'public';
}

/** The text of a row as the card shows it: attributes with annotation and default. */
export function rowText(node: Node): string {
  if (hasKind(node, 'attribute')) {
    const props = propsOf(node);
    const annotation = typeof props?.annotation === 'string' ? `: ${props.annotation}` : '';
    const value = typeof props?.default === 'string' ? ` = ${props.default}` : '';
    return `${node.label}${annotation}${value}`;
  }
  return node.label;
}

/** The class props a card shows, checked: engine output arrives unchecked. */
function headerOf(node: NodeOfKind<'class'>): {
  bases: string[];
  decorators: string[];
  context: boolean;
  mro: string[];
} {
  const props = propsOf(node);
  const strings = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
  return {
    bases: strings(props?.bases),
    decorators: strings(props?.decorators),
    context: props?.context === true,
    mro: strings(props?.mro),
  };
}

const MEMBER_KINDS = ['attribute', 'property', 'method', 'function'] as const;

interface PendingRow {
  readonly key: string;
  readonly node: Node;
  readonly depth: number;
  readonly inheritedFrom?: string;
  readonly collapsed?: number;
}

/** Which section a direct member of the card's class goes into. */
function sectionOf(
  node: Node,
  cardId: string,
): { kind: CardSectionKind; group?: MethodGroup; owner?: string } {
  if (hasKind(node, 'attribute')) {
    const props = propsOf(node);
    if (typeof props?.owner === 'string' && props.owner !== cardId) {
      return { kind: 'inherited', owner: props.owner };
    }
    return { kind: props?.scope === 'class' ? 'classAttributes' : 'instanceAttributes' };
  }
  if (hasKind(node, 'property')) {
    return { kind: 'properties' };
  }
  return { kind: 'methods', group: methodGroupOf(node) };
}

function sectionKey(kind: CardSectionKind, group?: MethodGroup): string {
  return group === undefined ? kind : `${kind}:${group}`;
}

/** Section keys in display order. */
const SECTION_ORDER: readonly string[] = [
  'classAttributes',
  'instanceAttributes',
  'inherited',
  'properties',
  ...METHOD_GROUPS.map((group) => sectionKey('methods', group)),
];

/**
 * The ELK input of a class anatomy: cards in document order, then the boxes of nodes outside
 * every card (unresolved placeholders) in document order, and the edges in derived order.
 */
export function buildClassAnatomy(derived: DerivedGraph, measure: MeasureText): LayoutInput {
  const { index } = derived;
  const drawn = new Set(derived.nodes.map((node) => node.id));
  const ids = new IdAllocator(usedIds(index.nodes, derived.edges));
  const root = rootId(ids);

  /** The card that shows a node as a row, by the node id (own rows only). */
  const rowCard = new Map<string, { card: string; row: CardRow }>();
  const boxes: BoxModel[] = [];
  const children: ElkNode[] = [];
  const placed = new Set<string>();

  // Members drawn as rows of a card; everything else becomes a box of its own.
  for (const node of derived.nodes) {
    if (!hasKind(node, 'class')) {
      continue;
    }
    const card = buildCard(node, derived, drawn, measure, ids);
    boxes.push(card.model);
    children.push(card.elk);
    placed.add(node.id);
    for (const section of card.model.sections) {
      for (const row of section.rows) {
        // A row of a base's member (an MRO row) only refers to it; its own row is in the base's card.
        if (row.key === row.node.id) {
          placed.add(row.node.id);
          rowCard.set(row.node.id, { card: node.id, row });
        }
      }
    }
  }
  for (const node of derived.nodes) {
    if (placed.has(node.id)) {
      continue;
    }
    const box = plainBox(node, derived.collapsed.get(node.id), measure);
    boxes.push(box);
    children.push({ id: box.id, width: box.width, height: box.height });
  }

  const edges: EdgeModel[] = [];
  const elkEdges: ElkExtendedEdge[] = [];
  for (const edge of derived.edges) {
    const model = dockEdge(edge, rowCard);
    edges.push(model);
    if (!model.rowLoop) {
      elkEdges.push({
        id: model.id,
        sources: [model.sourceHandle ?? edge.source],
        targets: [model.targetHandle ?? edge.target],
      });
    }
  }
  return {
    view: derived.view,
    graph: withLayoutOptions({ id: root, children, edges: elkEdges }, derived.view),
    boxes,
    edges,
  };
}

/** Attribute accesses dock west, calls, overrides and anything else east, inherits at the card. */
function dockEdge(
  edge: DerivedEdge,
  rowCard: ReadonlyMap<string, { card: string; row: CardRow }>,
): EdgeModel {
  const source = rowCard.get(edge.source)?.card ?? edge.source;
  const target = rowCard.get(edge.target)?.card ?? edge.target;
  if (edge.kind === 'inherits') {
    return { id: edge.id, edge, source, target, rowLoop: false };
  }
  const west = edge.kind === 'reads' || edge.kind === 'writes' || edge.kind === 'mutates';
  const port = (id: string): string | undefined => {
    const row = rowCard.get(id)?.row;
    return row === undefined ? undefined : west ? row.ports.west : row.ports.east;
  };
  const sourceHandle = port(edge.source);
  const targetHandle = port(edge.target);
  return {
    id: edge.id,
    edge,
    source,
    target,
    ...(sourceHandle === undefined ? {} : { sourceHandle }),
    ...(targetHandle === undefined ? {} : { targetHandle }),
    rowLoop: sourceHandle !== undefined && sourceHandle === targetHandle,
  };
}

function buildCard(
  node: NodeOfKind<'class'>,
  derived: DerivedGraph,
  drawn: ReadonlySet<string>,
  measure: MeasureText,
  ids: IdAllocator,
): { model: ClassCardModel; elk: ElkNode } {
  const header = headerOf(node);
  let height = CARD_TITLE_HEIGHT;
  let width = measure(node.label, 'codeStrong') + HEADER_CHROME_WIDTH;
  if (header.bases.length > 0) {
    height += CARD_LINE_HEIGHT;
    width = Math.max(width, measure(`(${header.bases.join(', ')})`, 'code') + HEADER_CHROME_WIDTH);
  }
  if (header.decorators.length > 0) {
    height += CARD_LINE_HEIGHT;
    const decorators = header.decorators.map((decorator) => `@${decorator}`).join(' ');
    width = Math.max(width, measure(decorators, 'code') + HEADER_CHROME_WIDTH);
  }

  const collapsed = derived.collapsed.get(node.id);
  if (collapsed !== undefined) {
    // The header and one summary row; edges into the hidden members end at the card.
    height += ROW_HEIGHT + CARD_PADDING_BOTTOM;
    const model: ClassCardModel = {
      type: 'classCard',
      id: node.id,
      node,
      width: clampWidth(width, CARD_MIN_WIDTH, CARD_MAX_WIDTH),
      height,
      ...header,
      sections: [],
      collapsed,
    };
    return { model, elk: { id: node.id, width: model.width, height: model.height } };
  }

  const pending = new Map<string, PendingRow[]>();
  const add = (key: string, row: PendingRow): void => {
    const rows = pending.get(key);
    if (rows === undefined) {
      pending.set(key, [row]);
    } else {
      rows.push(row);
    }
  };
  const { index } = derived;
  for (const member of index.children(node.id)) {
    if (!drawn.has(member.id) || !hasKind(member, ...MEMBER_KINDS)) {
      continue;
    }
    const section = sectionOf(member, node.id);
    const key = sectionKey(section.kind, section.group);
    add(key, {
      key: member.id,
      node: member,
      depth: 0,
      ...(section.owner === undefined ? {} : { inheritedFrom: section.owner }),
      ...collapsedOf(derived, member.id),
    });
    // Functions nested in a method follow it, indented.
    if (section.kind === 'methods') {
      const nest = (parent: string, depth: number): void => {
        for (const nested of index.children(parent)) {
          if (drawn.has(nested.id) && hasKind(nested, 'function', 'method')) {
            add(key, { key: nested.id, node: nested, depth, ...collapsedOf(derived, nested.id) });
            nest(nested.id, depth + 1);
          }
        }
      };
      nest(member.id, 1);
    }
  }
  for (const row of inheritedRows(node, header.mro, derived)) {
    add('inherited', row);
  }

  const sections: CardSection[] = [];
  let rowCount = 0;
  const totalRows = [...pending.values()].reduce((sum, rows) => sum + rows.length, 0);
  const ports: ElkPort[] = [];
  for (const key of SECTION_ORDER) {
    const rows = pending.get(key);
    if (rows === undefined || rows.length === 0) {
      continue;
    }
    const [kind, group] = key.split(':') as [CardSectionKind, MethodGroup | undefined];
    const sectionY = height;
    height += SECTION_TITLE_HEIGHT;
    const placedRows: CardRow[] = [];
    for (const row of rows) {
      const west = ids.take(`#w:${row.key}`);
      const east = ids.take(`#e:${row.key}`);
      placedRows.push({ ...row, y: height, ports: { west, east } });
      width = Math.max(
        width,
        measure(rowText(row.node), 'code') + row.depth * ROW_INDENT + ROW_CHROME_WIDTH,
      );
      // Ports as in the perf corpus: west at x -1, east at the card width, both at the row's
      // middle; west indexes count from the bottom row, east ones from the top row.
      ports.push(
        portAt(west, 'WEST', height + ROW_HEIGHT / 2, totalRows - rowCount),
        portAt(east, 'EAST', height + ROW_HEIGHT / 2, rowCount),
      );
      rowCount += 1;
      height += ROW_HEIGHT;
    }
    sections.push({
      kind,
      ...(group === undefined ? {} : { group }),
      y: sectionY,
      rows: placedRows,
    });
  }
  height += CARD_PADDING_BOTTOM;
  const cardWidth = clampWidth(width, CARD_MIN_WIDTH, CARD_MAX_WIDTH);
  for (const port of ports) {
    if (port.layoutOptions?.['elk.port.side'] === 'EAST') {
      port.x = cardWidth;
    }
  }
  const model: ClassCardModel = {
    type: 'classCard',
    id: node.id,
    node,
    width: cardWidth,
    height,
    ...header,
    sections,
  };
  return {
    model,
    elk: {
      id: node.id,
      width: cardWidth,
      height,
      layoutOptions: { 'elk.portConstraints': 'FIXED_POS' },
      ports,
    },
  };
}

function collapsedOf(derived: DerivedGraph, id: string): { collapsed?: number } {
  const hidden = derived.collapsed.get(id);
  return hidden === undefined ? {} : { collapsed: hidden };
}

function portAt(id: string, side: 'WEST' | 'EAST', y: number, index: number): ElkPort {
  return {
    id,
    x: side === 'WEST' ? -1 : 0,
    y,
    width: 1,
    height: 1,
    layoutOptions: { 'elk.port.side': side, 'elk.port.index': String(index) },
  };
}

/**
 * Members the class inherits from the classes of its MRO in the document: the first class along
 * the MRO that defines a name wins, and a name the class defines itself (also a hidden member)
 * shadows the bases. Only visible members are listed.
 */
function inheritedRows(
  node: NodeOfKind<'class'>,
  mro: readonly string[],
  derived: DerivedGraph,
): PendingRow[] {
  const { index } = derived;
  const names = new Set(index.children(node.id).map((member) => member.label));
  const rows: PendingRow[] = [];
  for (const baseId of mro.slice(1)) {
    const base = index.node(baseId);
    if (base === undefined || !hasKind(base, 'class') || baseId === node.id) {
      continue;
    }
    for (const member of index.children(baseId)) {
      if (!hasKind(member, ...MEMBER_KINDS) || names.has(member.label)) {
        continue;
      }
      names.add(member.label);
      if (derived.shownAs.has(member.id)) {
        rows.push({
          key: JSON.stringify([node.id, member.id]),
          node: member,
          depth: 0,
          inheritedFrom: baseId,
        });
      }
    }
  }
  return rows;
}
