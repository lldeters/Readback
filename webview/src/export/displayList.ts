// The display list of an export (WP25, D13, ADR 019): the visible graph as drawing primitives in
// flow coordinates, built from the finished layout (LayoutInput and the laid-out ELK graph, through
// toReactFlow(), never from the DOM: above 300 boxes React Flow renders only the boxes in view).
// svg.ts and png.ts draw the same list, so both formats show the same picture. Colors, line styles
// and fonts come from a StyleSource (styles.ts), which in the page reads the theme the user sees.
// What the canvas shows besides the graph (the dot background, controls, panels, selection, search
// matches and focus) and what lies outside it (toolbar, banners, details pane, legend) is left out.
import { Position, type XYPosition } from '@xyflow/react';
import type { ElkNode } from 'elkjs/lib/elk-api';
import type { ViewKind } from '../../../src/shared/generated/graph';
import {
  HIDDEN_CHANGES_SYMBOL,
  changeClass,
  changeSymbol,
  classNames,
  slotHiddenChanges,
} from '../components/ChangeMark';
import { decisionPoints } from '../components/nodes/FlowNode';
import { rowLoopPath } from '../components/edges/ElkEdge';
import { FLOW_NODE_KINDS, cycleNumber, hiddenMembersText } from '../graph/aria';
import {
  BADGE_GAP,
  BADGE_ICON_GAP,
  BADGE_ICON_WIDTH,
  BADGE_PADDING,
  CARD_LINE_HEIGHT,
  CARD_TITLE_HEIGHT,
  CHANGE_MARK_WIDTH,
  CONTEXT_MARK_WIDTH,
  ICON_GAP,
  ICON_WIDTH,
  NOTE_GAP,
  ROW_HEIGHT,
  ROW_INDENT,
  ROW_PADDING,
  SECTION_TITLE_HEIGHT,
  badgeHasIcon,
  badgeText,
  basesText,
  decoratorsText,
  rowNote,
  type RowBadge,
} from '../graph/cardContent';
import { changeOf, hasKind, propsOf } from '../graph/documentIndex';
import {
  ARROW_LENGTH,
  CYCLE_MARK_CHROME,
  LABEL_HEIGHT,
  LABEL_MAX_WIDTH,
  placeLabels,
  placeLabelsInOrder,
  trimEnd,
} from '../graph/edgeLabels';
import { BOX_PADDING, REASON_LINE_HEIGHT } from '../graph/elk/boxes';
import { NAME_ROW_HEIGHT, moreNamesText } from '../graph/elk/buildModuleGraph';
import type {
  BoxModel,
  CardRow,
  ClassCardModel,
  FlowBoxModel,
  FlowShape,
  FunctionBoxModel,
  LayoutInput,
  ModuleBoxModel,
  SummaryBoxModel,
} from '../graph/elk/layoutModel';
import { toReactFlow, type GraphEdge, type GraphNode } from '../graph/toReactFlow';
import { sectionTitle } from '../l10n/facts';
import { BLACK, WHITE, isInvisible, over, withOpacity, type Rgba } from './color';
import { ICONS, effectIcon, kindIcon, type IconShape } from './icons';
import { probe, type Font, type Line, type Look, type ProbeNode, type StyleSource } from './styles';
import {
  baselineIn,
  fitRuns,
  fitText,
  shrinkToFit,
  type TextMeasure,
  type TextRun,
} from './textFit';

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface StrokeStyle {
  readonly color: Rgba;
  readonly width: number;
  /** A dash pattern in px; undefined for a solid line. */
  readonly dash?: readonly number[];
  readonly cap?: 'butt' | 'round' | 'square';
}

export interface RectPrimitive {
  readonly kind: 'rect';
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly radius: number;
  readonly fill?: Rgba;
  readonly stroke?: StrokeStyle;
}

export interface PolygonPrimitive {
  readonly kind: 'polygon';
  readonly points: readonly Point[];
  readonly fill?: Rgba;
  readonly stroke?: StrokeStyle;
}

/** A segment of a path: a straight line, or a cubic Bézier curve (a row loop) when it has controls. */
export interface PathSegment {
  readonly to: Point;
  readonly controls?: readonly [Point, Point];
}

export interface PathPrimitive {
  readonly kind: 'path';
  readonly start: Point;
  readonly segments: readonly PathSegment[];
  readonly stroke: StrokeStyle;
}

export interface TextPrimitive {
  readonly kind: 'text';
  /** The start of the text, or its center with anchor middle. */
  readonly x: number;
  /** The baseline. */
  readonly y: number;
  readonly text: string;
  readonly font: Font;
  readonly color: Rgba;
  readonly anchor: 'start' | 'middle';
  /** The measured width of the text. */
  readonly width: number;
  /** The full text, when the drawn one was cut with an ellipsis. */
  readonly title?: string;
}

export interface IconPrimitive {
  readonly kind: 'icon';
  readonly x: number;
  readonly y: number;
  /** The drawn size of the 16 × 16 icon. */
  readonly size: number;
  readonly shape: IconShape;
  readonly color: Rgba;
}

export type Primitive =
  RectPrimitive | PolygonPrimitive | PathPrimitive | TextPrimitive | IconPrimitive;

export interface DisplayList {
  /** What the picture shows, e.g. "Class anatomy: RetryingClient" (the SVG title). */
  readonly title: string;
  /** The top left corner of the picture in flow coordinates. */
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  /** The canvas color, opaque. */
  readonly background: Rgba;
  /** In drawing order: later primitives cover earlier ones. */
  readonly items: readonly Primitive[];
}

/** Room around the drawing. */
export const EXPORT_MARGIN = 16;

export interface DisplayListOptions {
  readonly styles: StyleSource;
  readonly measure: TextMeasure;
  readonly title: string;
}

/** A finished layout: what the layout controller's snapshot has once its status is done. */
export interface LaidOutGraph {
  readonly input: LayoutInput;
  readonly graph: ElkNode;
}

interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** The padding of each control-flow shape on both sides (theme.css .flow-box--<shape>). */
const FLOW_PADDING: Readonly<Record<FlowShape, number>> = {
  decision: 28,
  loop: 15,
  terminal: 16,
  handler: 11,
  block: 12,
};

/** The toggle of an expandable external package and the gap before it (theme.css). */
const TOGGLE_SIZE = 16;
const TOGGLE_GAP = 4;
/** The title line of a package box that contains others (theme.css .module-box--container). */
const CONTAINER_TITLE_HEIGHT = 32;
/** The title line of an expanded external package (theme.css .module-box--expanded). */
const EXPANDED_TITLE_HEIGHT = 36;
/** The indent of an expanded external package's names (theme.css .module-box__names). */
const NAMES_INDENT = 8;
/** A line of text in a box (theme.css line-height). */
const LINE_HEIGHT = 20;
/** A badge, and its gap to the top of its row (theme.css .badge). */
const BADGE_HEIGHT = 16;
const BADGE_ICON_SIZE = 12;
/** The count of a summary box: its gap before it and its padding (theme.css .graph-box__count). */
const COUNT_GAP = 6;
const COUNT_PADDING = 4;
/** A cycle mark: padding, icon, gap (theme.css .elk-edge__cycle-mark). */
const MARK_PADDING = 4;
const MARK_ICON_SIZE = 12;
const MARK_GAP = 2;
/** The padding of a branch label (theme.css .elk-edge__label). */
const LABEL_PADDING = 4;
/** The arrowhead (ElkEdgeMarkers): 9 × 9 px, the tip 0.9 px past the end of the route. */
const ARROW_TIP = 0.9;
const ARROW_BASE = 8.1;
const ARROW_HALF_WIDTH = 4.5;

function finite(...values: readonly number[]): boolean {
  return values.every((value) => Number.isFinite(value));
}

/** A dash pattern for a CSS line style of a width (the decision shapes' 2 3 and 6 4 at 2 px). */
export function dashOf(style: Line['style'], width: number): number[] | undefined {
  switch (style) {
    case 'dotted':
      return [width, width * 1.5];
    case 'dashed':
      return [width * 3, width * 2];
    case 'solid':
      return undefined;
  }
}

/** Collects primitives and the looks they use. */
export class Painter {
  readonly items: Primitive[] = [];

  constructor(
    readonly styles: StyleSource,
    readonly measure: TextMeasure,
    readonly fallback: Rgba,
  ) {}

  look(...chain: readonly ProbeNode[]): Look {
    return this.styles.look(chain);
  }

  color(look: Look): Rgba {
    return look.color ?? this.fallback;
  }

  /** A box's background and its outline, drawn inside it as CSS draws an inset outline. */
  frame(box: Rect, look: Look, fill = true): void {
    const background = fill && !isInvisible(look.background) ? look.background : undefined;
    if (background !== undefined) {
      this.items.push({
        kind: 'rect',
        ...box,
        radius: look.radius,
        fill: withOpacity(background, look.opacity),
      });
    }
    this.outline(box, look);
  }

  outline(box: Rect, look: Look): void {
    const outline = look.outline;
    if (outline === undefined || isInvisible(outline.color)) {
      return;
    }
    // The outline's middle lies offset + width / 2 outside the box (inside for a negative offset).
    const grow = look.outlineOffset + outline.width / 2;
    const dash = dashOf(outline.style, outline.width);
    this.items.push({
      kind: 'rect',
      x: box.x - grow,
      y: box.y - grow,
      width: Math.max(0, box.width + 2 * grow),
      height: Math.max(0, box.height + 2 * grow),
      radius: Math.max(0, look.radius + grow),
      stroke: {
        color: withOpacity(outline.color, look.opacity),
        width: outline.width,
        ...(dash === undefined ? {} : { dash }),
      },
    });
  }

  /** A line of text that is cut with an ellipsis where it does not fit. */
  text(
    text: string,
    x: number,
    top: number,
    height: number,
    room: number,
    look: Look,
    anchor: 'start' | 'middle' = 'start',
  ): number {
    const fitted = fitText(text, Math.max(0, room), look.font, this.measure);
    if (fitted.text !== '') {
      this.items.push({
        kind: 'text',
        x,
        y: baselineIn(top, height, look.font),
        text: fitted.text,
        font: look.font,
        color: withOpacity(this.color(look), look.opacity),
        anchor,
        width: fitted.width,
        ...(fitted.cut ? { title: text } : {}),
      });
    }
    return fitted.width;
  }

  /** Text runs of one line, cut together (one element with text-overflow: ellipsis). */
  runs(runs: readonly TextRun<Rgba>[], x: number, top: number, height: number, room: number): void {
    const fitted = fitRuns(runs, Math.max(0, room), this.measure);
    const full = runs.map((run) => run.text).join('');
    for (const run of fitted.runs) {
      this.items.push({
        kind: 'text',
        x: x + run.x,
        y: baselineIn(top, height, run.font),
        text: run.text,
        font: run.font,
        color: run.color,
        anchor: 'start',
        width: run.width,
        ...(fitted.cut ? { title: full } : {}),
      });
    }
  }

  icon(shape: IconShape, x: number, y: number, size: number, look: Look): void {
    this.items.push({ kind: 'icon', x, y, size, shape, color: this.color(look) });
  }

  /** The change symbol, or the hidden-changes dot, centered in its 10 px slot. */
  changeMark(
    chain: readonly ProbeNode[],
    change: string | undefined,
    hiddenChanges: number | undefined,
    x: number,
    top: number,
    height: number,
  ): void {
    const symbol = hiddenChanges === undefined ? changeSymbol(change) : HIDDEN_CHANGES_SYMBOL;
    if (symbol === undefined) {
      return;
    }
    const markClass =
      hiddenChanges === undefined
        ? `change-mark ${changeClass(change)}`
        : 'change-mark change--modified change-mark--inside';
    const look = this.look(...chain, probe('span', markClass));
    this.text(symbol, x + CHANGE_MARK_WIDTH / 2, top, height, Infinity, look, 'middle');
  }
}

/** The absolute positions of the laid-out boxes (React Flow's are relative to the parent box). */
function absolutePlaces(nodes: readonly GraphNode[]): Map<string, Rect> {
  const places = new Map<string, Rect>();
  // Parents come before their children (toReactFlow()).
  for (const node of nodes) {
    const parent = node.parentId === undefined ? undefined : places.get(node.parentId);
    places.set(node.id, {
      x: node.position.x + (parent?.x ?? 0),
      y: node.position.y + (parent?.y ?? 0),
      width: node.width ?? 0,
      height: node.height ?? 0,
    });
  }
  return places;
}

// ---------------------------------------------------------------------------------------------
// Boxes

function drawCard(painter: Painter, box: ClassCardModel, at: Rect): void {
  const change = changeOf(box.node);
  const card = probe(
    'div',
    classNames(
      'class-card',
      changeClass(change),
      box.context && 'is-context',
      box.collapsed !== undefined && 'is-collapsed',
    ),
  );
  painter.frame(at, painter.look(card));
  const title = probe('div', 'class-card__title');
  const right = at.x + at.width - ROW_PADDING;
  let x = at.x + ROW_PADDING;
  painter.changeMark([card, title], change, undefined, x, at.y, CARD_TITLE_HEIGHT);
  x += CHANGE_MARK_WIDTH;
  painter.icon(
    ICONS.class,
    x,
    at.y + (CARD_TITLE_HEIGHT - ICON_WIDTH) / 2,
    ICON_WIDTH,
    painter.look(card, title, probe('svg', 'icon icon--kind')),
  );
  x += ICON_WIDTH + ICON_GAP;
  // The name, the context marker and the notes share the line; name and notes shrink (flex).
  const nameLook = painter.look(card, title, probe('span', 'class-card__name'));
  const noteLook = painter.look(card, title, probe('span', 'class-card__note'));
  const widths = [painter.measure(box.node.label, nameLook.font)];
  const shrinkable = [true];
  if (box.context) {
    widths.push(CONTEXT_MARK_WIDTH);
    shrinkable.push(false);
  }
  for (const note of box.notes) {
    widths.push(NOTE_GAP, painter.measure(note, noteLook.font));
    shrinkable.push(false, true);
  }
  const shrunk = shrinkToFit(widths, shrinkable, right - x);
  let slot = 0;
  const take = (): number => shrunk[slot++] ?? 0;
  const nameWidth = take();
  painter.text(box.node.label, x, at.y, CARD_TITLE_HEIGHT, nameWidth, nameLook);
  x += nameWidth;
  if (box.context) {
    const width = take();
    const contextProbe = probe('span', 'class-card__context');
    painter.icon(
      ICONS.context,
      x + (width - BADGE_ICON_SIZE) / 2,
      at.y + (CARD_TITLE_HEIGHT - BADGE_ICON_SIZE) / 2,
      BADGE_ICON_SIZE,
      painter.look(card, title, contextProbe, probe('svg', 'icon icon--badge')),
    );
    x += width;
  }
  for (const note of box.notes) {
    x += take();
    const room = take();
    painter.text(note, x, at.y, CARD_TITLE_HEIGHT, room, noteLook);
    x += room;
  }
  let y = at.y + CARD_TITLE_HEIGHT;
  const headerLines: [readonly string[], string, (items: readonly string[]) => string][] = [
    [box.bases, 'class-card__line class-card__bases', basesText],
    [box.decorators, 'class-card__line class-card__decorators', decoratorsText],
  ];
  for (const [items, className, text] of headerLines) {
    if (items.length === 0) {
      continue;
    }
    const lineStart = at.x + ROW_PADDING + CHANGE_MARK_WIDTH + ICON_WIDTH + ICON_GAP;
    painter.text(
      text(items),
      lineStart,
      y,
      CARD_LINE_HEIGHT,
      right - lineStart,
      painter.look(card, probe('div', className)),
    );
    y += CARD_LINE_HEIGHT;
  }
  if (box.collapsed !== undefined) {
    drawCollapsedRow(painter, card, box, at, y, box.collapsed);
    return;
  }
  for (const section of box.sections) {
    const titleTop = at.y + section.y;
    const titleLook = painter.look(
      card,
      probe('div', 'class-card__section'),
      probe('div', 'class-card__section-title'),
    );
    if (titleLook.shadowColor !== undefined && !isInvisible(titleLook.shadowColor)) {
      painter.items.push({
        kind: 'rect',
        x: at.x,
        y: titleTop,
        width: at.width,
        height: 1,
        radius: 0,
        fill: titleLook.shadowColor,
      });
    }
    painter.text(
      sectionTitle(section.kind, section.group),
      at.x + ROW_PADDING,
      titleTop,
      SECTION_TITLE_HEIGHT,
      at.width - 2 * ROW_PADDING,
      titleLook,
    );
    for (const row of section.rows) {
      drawRow(painter, card, row, at);
    }
  }
}

function drawCollapsedRow(
  painter: Painter,
  card: ProbeNode,
  box: ClassCardModel,
  at: Rect,
  top: number,
  hidden: number,
): void {
  const row = probe('div', 'class-card__row class-card__summary');
  const x = at.x + ROW_PADDING;
  painter.changeMark([card, row], undefined, box.changedInside, x, top, ROW_HEIGHT);
  const start = x + CHANGE_MARK_WIDTH;
  painter.text(
    hiddenMembersText(hidden),
    start,
    top,
    ROW_HEIGHT,
    at.x + at.width - ROW_PADDING - start,
    painter.look(card, row, probe('button', 'class-card__expand')),
  );
}

function badgeProbe(badge: RowBadge): ProbeNode {
  const classes = ['badge', `badge--${badge.kind}`];
  if (badge.kind === 'effect') {
    classes.push(`badge--${badge.confidence}`, `badge--effect-${badge.category}`);
  }
  // The '+N' of a collapsed method is a button in the page (ClassCard's HiddenBadge).
  return probe(badge.kind === 'hidden' ? 'button' : 'span', classes.join(' '));
}

function badgeIcon(badge: RowBadge): IconShape | undefined {
  switch (badge.kind) {
    case 'effect':
      return effectIcon(badge.category);
    case 'complexity':
      return ICONS.complexity;
    case 'outsideInit':
      return ICONS.outsideInit;
    default:
      return undefined;
  }
}

function drawRow(painter: Painter, card: ProbeNode, row: CardRow, at: Rect): void {
  const { content } = row;
  // An inherited row stands for the base's member, whose own row shows how it changed.
  const change = row.inheritedFrom === undefined ? changeOf(row.node) : undefined;
  const hiddenChanges = slotHiddenChanges(change, row.changedInside);
  const rowProbe = probe(
    'div',
    classNames(
      'class-card__row',
      changeClass(change),
      row.inheritedFrom !== undefined && 'is-inherited',
    ),
  );
  const top = at.y + row.y;
  if (changeSymbol(change) !== undefined) {
    const stripe = painter.styles.look([card, rowProbe], '::before').borderLeft;
    if (stripe !== undefined && !isInvisible(stripe.color)) {
      const dash = dashOf(stripe.style, stripe.width);
      painter.items.push({
        kind: 'path',
        start: { x: at.x + stripe.width / 2, y: top },
        segments: [{ to: { x: at.x + stripe.width / 2, y: top + ROW_HEIGHT } }],
        stroke: {
          color: stripe.color,
          width: stripe.width,
          ...(dash === undefined ? {} : { dash }),
        },
      });
    }
  }
  const depth = Math.min(row.depth, 6);
  let x = at.x + ROW_PADDING + depth * ROW_INDENT;
  painter.changeMark([card, rowProbe], change, hiddenChanges, x, top, ROW_HEIGHT);
  x += CHANGE_MARK_WIDTH;
  painter.icon(
    kindIcon(row.node),
    x,
    top + (ROW_HEIGHT - ICON_WIDTH) / 2,
    ICON_WIDTH,
    painter.look(card, rowProbe, probe('svg', 'icon icon--kind')),
  );
  x += ICON_WIDTH + ICON_GAP;
  const right = at.x + at.width - ROW_PADDING;
  // Badges keep their width at the end of the row; the text takes the rest (flex: 1 1 auto).
  const badges = content.badges.map((badge) => {
    const element = badgeProbe(badge);
    const look = painter.look(card, rowProbe, element);
    const text = badgeText(badge);
    const icon = badgeIcon(badge);
    const textWidth = text === '' ? 0 : painter.measure(text, look.font);
    const width =
      2 * BADGE_PADDING +
      (badgeHasIcon(badge) ? BADGE_ICON_WIDTH : 0) +
      (badgeHasIcon(badge) && text !== '' ? BADGE_ICON_GAP : 0) +
      textWidth;
    return { badge, element, look, text, icon, width };
  });
  const badgesWidth = badges.reduce((sum, badge) => sum + BADGE_GAP + badge.width, 0);
  const textProbe = probe('span', 'class-card__text');
  const memberLook = painter.look(card, rowProbe, textProbe, probe('span', 'class-card__member'));
  const detailLook = painter.look(card, rowProbe, textProbe, probe('span', 'class-card__detail'));
  const noteLook = painter.look(card, rowProbe, textProbe, probe('span', 'class-card__note'));
  painter.runs(
    [
      { text: content.name, font: memberLook.font, color: painter.color(memberLook) },
      { text: content.detail, font: detailLook.font, color: painter.color(detailLook) },
      {
        text: rowNote(content),
        font: noteLook.font,
        color: painter.color(noteLook),
        gap: NOTE_GAP,
      },
    ],
    x,
    top,
    ROW_HEIGHT,
    right - x - badgesWidth,
  );
  let badgeX = Math.max(x, right - badgesWidth);
  for (const { element, look, text, icon, width } of badges) {
    badgeX += BADGE_GAP;
    const badgeTop = top + (ROW_HEIGHT - BADGE_HEIGHT) / 2;
    painter.frame({ x: badgeX, y: badgeTop, width, height: BADGE_HEIGHT }, look);
    let inner = badgeX + BADGE_PADDING;
    if (icon !== undefined) {
      painter.icon(
        icon,
        inner,
        badgeTop + (BADGE_HEIGHT - BADGE_ICON_SIZE) / 2,
        BADGE_ICON_SIZE,
        painter.look(card, rowProbe, element, probe('svg', 'icon icon--badge')),
      );
      inner += BADGE_ICON_WIDTH + (text === '' ? 0 : BADGE_ICON_GAP);
    }
    if (text !== '') {
      painter.text(text, inner, badgeTop, BADGE_HEIGHT, Infinity, look);
    }
    badgeX += width;
  }
}

/** The vertical middle line of a box's content: its top for a line of the given height. */
function centered(at: Rect, height: number): number {
  return at.y + (at.height - height) / 2;
}

function drawFunctionBox(painter: Painter, box: FunctionBoxModel, at: Rect): void {
  const change = changeOf(box.node);
  const reason = box.reason ?? [];
  const element = probe(
    'div',
    classNames(
      'graph-box',
      changeClass(change),
      hasKind(box.node, 'unresolved') && 'is-unresolved',
      reason.length > 0 && 'graph-box--reason',
    ),
  );
  painter.frame(at, painter.look(element));
  const line = probe('div', 'graph-box__line');
  const top = centered(at, LINE_HEIGHT + reason.length * REASON_LINE_HEIGHT);
  let x = at.x + BOX_PADDING;
  painter.changeMark([element, line], change, undefined, x, top, LINE_HEIGHT);
  x += CHANGE_MARK_WIDTH;
  painter.icon(
    kindIcon(box.node),
    x,
    top + (LINE_HEIGHT - ICON_WIDTH) / 2,
    ICON_WIDTH,
    painter.look(element, line, probe('svg', 'icon icon--kind')),
  );
  x += ICON_WIDTH + ICON_GAP;
  const right = at.x + at.width - BOX_PADDING;
  painter.text(
    box.node.label,
    x,
    top,
    LINE_HEIGHT,
    right - x,
    painter.look(element, line, probe('span', 'graph-box__label')),
  );
  const reasonLook = painter.look(element, probe('span', 'graph-box__reason'));
  for (const [position, text] of reason.entries()) {
    painter.text(
      text,
      at.x + BOX_PADDING,
      top + LINE_HEIGHT + position * REASON_LINE_HEIGHT,
      REASON_LINE_HEIGHT,
      at.width - 2 * BOX_PADDING,
      reasonLook,
    );
  }
}

function drawSummaryBox(painter: Painter, box: SummaryBoxModel, at: Rect): void {
  const change = changeOf(box.node);
  const element = probe('div', classNames('graph-box', 'is-summary', changeClass(change)));
  painter.frame(at, painter.look(element));
  const top = centered(at, LINE_HEIGHT);
  let x = at.x + BOX_PADDING;
  painter.changeMark(
    [element],
    change,
    slotHiddenChanges(change, box.changedInside),
    x,
    top,
    LINE_HEIGHT,
  );
  x += CHANGE_MARK_WIDTH;
  painter.icon(
    kindIcon(box.node),
    x,
    top + (LINE_HEIGHT - ICON_WIDTH) / 2,
    ICON_WIDTH,
    painter.look(element, probe('svg', 'icon icon--kind')),
  );
  x += ICON_WIDTH + ICON_GAP;
  const countLook = painter.look(element, probe('button', 'graph-box__count'));
  const count = `+${String(box.hidden)}`;
  const countWidth = painter.measure(count, countLook.font) + 2 * COUNT_PADDING;
  const right = at.x + at.width - BOX_PADDING;
  painter.text(
    box.node.label,
    x,
    top,
    LINE_HEIGHT,
    right - x - COUNT_GAP - countWidth,
    painter.look(element, probe('span', 'graph-box__label')),
  );
  painter.text(
    count,
    Math.max(x, right - countWidth) + COUNT_PADDING,
    top,
    LINE_HEIGHT,
    Infinity,
    countLook,
  );
}

function drawModuleBox(painter: Painter, box: ModuleBoxModel, at: Rect): void {
  const change = changeOf(box.node);
  const expanded = box.names !== undefined;
  const element = box.container
    ? probe('div', classNames('module-box', 'module-box--container', changeClass(change)))
    : probe(
        'div',
        classNames(
          'graph-box',
          'module-box',
          changeClass(change),
          expanded && 'module-box--expanded',
        ),
      );
  // A package that contains other boxes is a frame without fill (theme.css).
  painter.frame(at, painter.look(element), !box.container);
  const title = probe('div', 'graph-box__line module-box__title');
  const titleHeight = box.container
    ? CONTAINER_TITLE_HEIGHT
    : expanded
      ? EXPANDED_TITLE_HEIGHT
      : at.height;
  const top = at.y + (titleHeight - LINE_HEIGHT) / 2;
  let x = at.x + BOX_PADDING;
  painter.changeMark([element, title], change, undefined, x, top, LINE_HEIGHT);
  x += CHANGE_MARK_WIDTH;
  painter.icon(
    kindIcon(box.node),
    x,
    top + (LINE_HEIGHT - ICON_WIDTH) / 2,
    ICON_WIDTH,
    painter.look(element, title, probe('svg', 'icon icon--kind')),
  );
  x += ICON_WIDTH + ICON_GAP;
  const right = at.x + at.width - BOX_PADDING;
  const toggle = box.expandable ? TOGGLE_GAP + TOGGLE_SIZE : 0;
  painter.text(
    box.node.label,
    x,
    top,
    LINE_HEIGHT,
    right - x - toggle,
    painter.look(element, title, probe('span', 'graph-box__label')),
  );
  if (box.expandable) {
    const toggleX = Math.max(x, right - TOGGLE_SIZE);
    painter.icon(
      expanded ? ICONS.chevronDown : ICONS.chevronRight,
      toggleX + (TOGGLE_SIZE - ICON_WIDTH) / 2,
      top + (LINE_HEIGHT - ICON_WIDTH) / 2,
      ICON_WIDTH,
      painter.look(
        element,
        title,
        probe('button', 'module-box__toggle'),
        probe('svg', 'icon icon--toggle'),
      ),
    );
  }
  if (box.names === undefined) {
    return;
  }
  const list = probe('ul', 'module-box__names');
  const nameX = at.x + BOX_PADDING + NAMES_INDENT;
  const room = at.width - 2 * BOX_PADDING - NAMES_INDENT;
  let y = at.y + EXPANDED_TITLE_HEIGHT;
  const nameLook = painter.look(element, list, probe('li', 'module-box__name'));
  for (const name of box.names) {
    painter.text(name, nameX, y, NAME_ROW_HEIGHT, room, nameLook);
    y += NAME_ROW_HEIGHT;
  }
  if (box.moreNames !== undefined) {
    painter.text(
      moreNamesText(box.moreNames),
      nameX,
      y,
      NAME_ROW_HEIGHT,
      room,
      painter.look(element, list, probe('li', 'module-box__name module-box__more')),
    );
  }
}

/** The points of decisionPoints() (FlowNode.tsx), which draws the decision's hexagon. */
function decisionCorners(at: Rect): Point[] {
  return decisionPoints(at.width, at.height)
    .split(' ')
    .map((pair) => {
      const [x, y] = pair.split(',').map(Number);
      return { x: at.x + (x ?? 0), y: at.y + (y ?? 0) };
    });
}

function drawFlowBox(painter: Painter, box: FlowBoxModel, at: Rect): void {
  const { node, shape, text, removed } = box;
  const change = changeOf(node);
  const unreachable = hasKind(node, ...FLOW_NODE_KINDS) && propsOf(node)?.unreachable === true;
  const element = probe(
    'div',
    classNames(
      'flow-box',
      `flow-box--${shape}`,
      changeClass(change),
      hasKind(node, 'exit') && 'flow-box--exit',
      unreachable && 'is-unreachable',
    ),
  );
  const look = painter.look(element);
  if (shape === 'decision') {
    const polygon = painter.look(element, probe('svg', 'flow-box__frame'), probe('polygon'));
    const dash = polygon.dash;
    painter.items.push({
      kind: 'polygon',
      points: decisionCorners(at),
      ...(isInvisible(polygon.fill) ? {} : { fill: polygon.fill }),
      ...(polygon.stroke === undefined || isInvisible(polygon.stroke)
        ? {}
        : {
            stroke: {
              color: withOpacity(polygon.stroke, polygon.strokeOpacity),
              width: polygon.strokeWidth,
              ...(dash === undefined ? {} : { dash }),
            },
          }),
    });
  } else {
    painter.frame(at, look);
  }
  const top = centered(at, LINE_HEIGHT);
  const padding = FLOW_PADDING[shape];
  const room = at.width - 2 * padding;
  const icon = shape === 'loop' ? ICONS.loop : shape === 'handler' ? ICONS.handler : undefined;
  const labelLook = painter.look(element, probe('span', 'flow-box__label'));
  const removedLook = painter.look(element, probe('span', 'flow-box__removed'));
  // The items of the line: the change symbol, the icon, the label (which shrinks), the note.
  const marked = changeSymbol(change) !== undefined;
  const widths = [
    marked ? CHANGE_MARK_WIDTH : 0,
    icon === undefined ? 0 : ICON_WIDTH + ICON_GAP,
    painter.measure(text, labelLook.font),
    removed === undefined ? 0 : NOTE_GAP + painter.measure(removed, removedLook.font),
  ];
  const [markWidth = 0, iconWidth = 0, labelWidth = 0, removedWidth = 0] = shrinkToFit(
    widths,
    [false, false, true, false],
    room,
  );
  const used = markWidth + iconWidth + labelWidth + removedWidth;
  const centeredLine = shape === 'terminal' || shape === 'decision';
  let x = at.x + padding + (centeredLine ? Math.max(0, (room - used) / 2) : 0);
  if (marked) {
    painter.changeMark([element], change, undefined, x, top, LINE_HEIGHT);
    x += markWidth;
  }
  if (icon !== undefined) {
    painter.icon(
      icon,
      x,
      top + (LINE_HEIGHT - ICON_WIDTH) / 2,
      ICON_WIDTH,
      painter.look(element, probe('svg', 'icon icon--kind')),
    );
    x += iconWidth;
  }
  painter.text(text, x, top, LINE_HEIGHT, labelWidth, labelLook);
  x += labelWidth;
  if (removed !== undefined) {
    painter.text(removed, x + NOTE_GAP, top, LINE_HEIGHT, Infinity, removedLook);
  }
}

function drawBox(painter: Painter, box: BoxModel, at: Rect): void {
  switch (box.type) {
    case 'classCard':
      drawCard(painter, box, at);
      return;
    case 'function':
      drawFunctionBox(painter, box, at);
      return;
    case 'summary':
      drawSummaryBox(painter, box, at);
      return;
    case 'module':
      drawModuleBox(painter, box, at);
      return;
    case 'flow':
      drawFlowBox(painter, box, at);
      return;
  }
}

// ---------------------------------------------------------------------------------------------
// Edges

/** Where React Flow puts a handle's point: the middle of the side it sits on. */
function handlePoint(
  node: GraphNode,
  place: Rect,
  id: string | null,
  type: 'source' | 'target',
): Point {
  const handle =
    node.handles?.find((candidate) => candidate.type === type && candidate.id === id) ??
    node.handles?.find((candidate) => candidate.type === type);
  if (handle === undefined) {
    return { x: place.x + place.width / 2, y: place.y + place.height / 2 };
  }
  const x = place.x + handle.x;
  const y = place.y + handle.y;
  const width = handle.width ?? 1;
  const height = handle.height ?? 1;
  switch (handle.position) {
    case Position.Left:
      return { x, y: y + height / 2 };
    case Position.Right:
      return { x: x + width, y: y + height / 2 };
    case Position.Top:
      return { x: x + width / 2, y };
    case Position.Bottom:
      return { x: x + width / 2, y: y + height };
  }
}

/** The arrowhead at the end of a route coming from `from`. */
function arrowHead(from: Point, end: Point): Point[] | undefined {
  const dx = end.x - from.x;
  const dy = end.y - from.y;
  const length = Math.hypot(dx, dy);
  if (length === 0 || !finite(dx, dy)) {
    return undefined;
  }
  const ux = dx / length;
  const uy = dy / length;
  const tip = { x: end.x + ux * ARROW_TIP, y: end.y + uy * ARROW_TIP };
  const base = { x: end.x - ux * ARROW_BASE, y: end.y - uy * ARROW_BASE };
  return [
    tip,
    { x: base.x - uy * ARROW_HALF_WIDTH, y: base.y + ux * ARROW_HALF_WIDTH },
    { x: base.x + uy * ARROW_HALF_WIDTH, y: base.y - ux * ARROW_HALF_WIDTH },
  ];
}

function strokeOf(look: Look, fallback: Rgba): StrokeStyle | undefined {
  const color = look.stroke ?? fallback;
  const alpha = withOpacity(color, look.strokeOpacity * look.opacity);
  if (isInvisible(alpha) || look.strokeWidth <= 0) {
    return undefined;
  }
  return {
    color: alpha,
    width: look.strokeWidth,
    ...(look.dash === undefined ? {} : { dash: look.dash }),
    ...(look.linecap === 'butt' ? {} : { cap: look.linecap }),
  };
}

function polyline(points: readonly Point[], stroke: StrokeStyle): PathPrimitive | undefined {
  const [start, ...rest] = points;
  if (start === undefined || rest.length === 0) {
    return undefined;
  }
  return { kind: 'path', start, segments: rest.map((to) => ({ to })), stroke };
}

interface EdgeLabelItem {
  readonly kind: 'label';
  readonly text: string;
  readonly at: XYPosition;
}

interface CycleMarkItem {
  readonly kind: 'cycle';
  readonly cycleKind: string;
  readonly text: string;
  readonly at: XYPosition;
}

/** Draws an edge and returns its label and cycle mark, which go above every edge. */
function drawEdge(
  painter: Painter,
  edge: GraphEdge,
  nodes: ReadonlyMap<string, GraphNode>,
  places: ReadonlyMap<string, Rect>,
  background: Rgba,
): (EdgeLabelItem | CycleMarkItem)[] {
  const data = edge.data;
  if (data === undefined) {
    return [];
  }
  const { model } = data;
  const derived = model.edge;
  const change = derived.change;
  const source = nodes.get(edge.source);
  const sourcePlace = places.get(edge.source);
  const target = nodes.get(edge.target);
  const targetPlace = places.get(edge.target);
  let route: Point[];
  let path: PathPrimitive['segments'];
  let start: Point;
  let arrowFrom: Point | undefined;
  if (model.rowLoop) {
    if (source === undefined || sourcePlace === undefined) {
      return [];
    }
    const handle = handlePoint(source, sourcePlace, edge.sourceHandle ?? null, 'source');
    // The loop of rowLoopPath() (ElkEdge.tsx): out of the handle and back into it.
    const numbers = rowLoopPath(handle.x, handle.y)
      .replace(/[MC]/g, ' ')
      .trim()
      .split(/\s+/)
      .map(Number);
    const [sx = 0, sy = 0, c1x = 0, c1y = 0, c2x = 0, c2y = 0, ex = 0, ey = 0] = numbers;
    start = { x: sx, y: sy };
    const end = { x: ex, y: ey };
    path = [
      {
        to: end,
        controls: [
          { x: c1x, y: c1y },
          { x: c2x, y: c2y },
        ],
      },
    ];
    route = [];
    arrowFrom = { x: c2x, y: c2y };
  } else {
    route =
      data.points.length >= 2
        ? data.points.map((point) => ({ x: point.x, y: point.y }))
        : source === undefined ||
            sourcePlace === undefined ||
            target === undefined ||
            targetPlace === undefined
          ? []
          : [
              handlePoint(source, sourcePlace, edge.sourceHandle ?? null, 'source'),
              handlePoint(target, targetPlace, edge.targetHandle ?? null, 'target'),
            ];
    const [first, ...rest] = route;
    if (
      first === undefined ||
      rest.length === 0 ||
      !route.every((point) => finite(point.x, point.y))
    ) {
      return [];
    }
    start = first;
    path = rest.map((to) => ({ to }));
    arrowFrom = route.at(-2);
  }
  const svg = probe('svg');
  const cycle = model.cycle;
  if (cycle !== undefined && route.length >= 2) {
    const rails = trimEnd(route, ARROW_LENGTH);
    const railLook = painter.look(
      svg,
      probe('path', `elk-edge__cycle elk-edge__cycle--${cycle.kind}`),
    );
    const gapLook = painter.look(svg, probe('path', 'elk-edge__cycle-gap'));
    for (const [look, fallback] of [
      [railLook, painter.fallback],
      [gapLook, background],
    ] as const) {
      const stroke = strokeOf(look, fallback);
      const line = stroke === undefined ? undefined : polyline(rails, stroke);
      if (line !== undefined) {
        painter.items.push(line);
      }
    }
  }
  const changed = changeSymbol(change) !== undefined;
  if (changed) {
    const band = strokeOf(
      painter.look(svg, probe('path', `elk-edge__change ${changeClass(change)}`)),
      painter.fallback,
    );
    if (band !== undefined) {
      painter.items.push({ kind: 'path', start, segments: path, stroke: band });
    }
  }
  const lineLook = painter.look(
    svg,
    probe(
      'path',
      classNames(
        'react-flow__edge-path',
        'elk-edge',
        `elk-edge--${derived.kind}`,
        `elk-edge--${derived.confidence}`,
        model.exceptional === true && 'elk-edge--exceptional',
        cycle !== undefined && 'elk-edge--cycle',
        changeClass(change),
      ),
    ),
  );
  const line = strokeOf(lineLook, painter.fallback);
  if (line !== undefined) {
    painter.items.push({ kind: 'path', start, segments: path, stroke: line });
  }
  const end = path.at(-1)?.to;
  const head = arrowFrom === undefined || end === undefined ? undefined : arrowHead(arrowFrom, end);
  if (head !== undefined) {
    const headLook = painter.look(svg, probe('path', `edge-marker__head ${changeClass(change)}`));
    const fill = headLook.fill ?? lineLook.stroke ?? painter.fallback;
    // The marker belongs to the line's element, so the line's opacity applies to it too.
    painter.items.push({
      kind: 'polygon',
      points: head,
      fill: withOpacity(fill, lineLook.opacity),
    });
  }
  const labels: (EdgeLabelItem | CycleMarkItem)[] = [];
  const label = data.label;
  if (label !== undefined && label !== '') {
    const at = data.labelAt ?? placeLabels([{ id: '', points: route, label }]).get('') ?? undefined;
    if (at !== undefined) {
      labels.push({ kind: 'label', text: label, at });
    }
  }
  if (cycle !== undefined && data.cycleAt !== null) {
    const at =
      data.cycleAt ??
      placeLabelsInOrder([
        {
          id: '',
          points: route,
          label: cycleNumber(cycle),
          at: 'middle',
          extraWidth: CYCLE_MARK_CHROME,
        },
      ])[0] ??
      undefined;
    if (at !== undefined) {
      labels.push({ kind: 'cycle', cycleKind: cycle.kind, text: cycleNumber(cycle), at });
    }
  }
  return labels;
}

function drawLabel(painter: Painter, item: EdgeLabelItem | CycleMarkItem): void {
  if (!finite(item.at.x, item.at.y)) {
    return;
  }
  const top = item.at.y - LABEL_HEIGHT / 2;
  if (item.kind === 'label') {
    const look = painter.look(probe('div', 'elk-edge__label'));
    const fitted = fitText(item.text, LABEL_MAX_WIDTH, look.font, painter.measure);
    const width = fitted.width + 2 * LABEL_PADDING;
    const left = item.at.x - width / 2;
    painter.frame({ x: left, y: top, width, height: LABEL_HEIGHT }, look);
    painter.text(item.text, left + LABEL_PADDING, top, LABEL_HEIGHT, LABEL_MAX_WIDTH, look);
    return;
  }
  const mark = probe('div', `elk-edge__cycle-mark elk-edge__cycle-mark--${item.cycleKind}`);
  const look = painter.look(mark);
  const textWidth = painter.measure(item.text, look.font);
  const width = 2 * MARK_PADDING + MARK_ICON_SIZE + MARK_GAP + textWidth;
  const left = item.at.x - width / 2;
  painter.frame({ x: left, y: top, width, height: LABEL_HEIGHT }, look);
  painter.icon(
    ICONS.cycle,
    left + MARK_PADDING,
    top + (LABEL_HEIGHT - MARK_ICON_SIZE) / 2,
    MARK_ICON_SIZE,
    painter.look(mark, probe('svg', 'icon icon--cycle')),
  );
  painter.text(
    item.text,
    left + MARK_PADDING + MARK_ICON_SIZE + MARK_GAP,
    top,
    LABEL_HEIGHT,
    Infinity,
    look,
  );
}

// ---------------------------------------------------------------------------------------------
// The list

/** The canvas color: opaque, since the cycle rails' gap is drawn in it. */
export function backgroundOf(styles: StyleSource): Rgba {
  const color = styles.look([probe('div', 'react-flow__background')]).background;
  return color === undefined ? WHITE : color.a >= 1 ? color : over(color, WHITE);
}

/** The text color of the nodes, for anything whose look has no color. */
function foregroundOf(styles: StyleSource): Rgba {
  return styles.look([probe('div', 'class-card')]).color ?? BLACK;
}

/** The area the primitives cover, stroke widths included. */
export function boundsOf(items: readonly Primitive[]): Rect | undefined {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  const add = (x: number, y: number, grow = 0): void => {
    if (!finite(x, y, grow)) {
      return;
    }
    left = Math.min(left, x - grow);
    top = Math.min(top, y - grow);
    right = Math.max(right, x + grow);
    bottom = Math.max(bottom, y + grow);
  };
  for (const item of items) {
    switch (item.kind) {
      case 'rect': {
        const grow = (item.stroke?.width ?? 0) / 2;
        add(item.x, item.y, grow);
        add(item.x + item.width, item.y + item.height, grow);
        break;
      }
      case 'polygon':
        for (const point of item.points) {
          add(point.x, point.y, (item.stroke?.width ?? 0) / 2);
        }
        break;
      case 'path': {
        const grow = item.stroke.width / 2;
        add(item.start.x, item.start.y, grow);
        for (const segment of item.segments) {
          add(segment.to.x, segment.to.y, grow);
          for (const control of segment.controls ?? []) {
            add(control.x, control.y, grow);
          }
        }
        break;
      }
      case 'text': {
        const left = item.anchor === 'middle' ? item.x - item.width / 2 : item.x;
        add(left, item.y - item.font.size);
        add(left + item.width, item.y + 0.35 * item.font.size);
        break;
      }
      case 'icon':
        add(item.x, item.y);
        add(item.x + item.size, item.y + item.size);
        break;
    }
  }
  return left === Infinity
    ? undefined
    : { x: left, y: top, width: right - left, height: bottom - top };
}

/** The list around its primitives, with a margin. */
export function framed(title: string, background: Rgba, items: readonly Primitive[]): DisplayList {
  const bounds = boundsOf(items) ?? { x: 0, y: 0, width: 0, height: 0 };
  return {
    title,
    x: Math.floor(bounds.x - EXPORT_MARGIN),
    y: Math.floor(bounds.y - EXPORT_MARGIN),
    width: Math.ceil(bounds.width + 2 * EXPORT_MARGIN),
    height: Math.ceil(bounds.height + 2 * EXPORT_MARGIN),
    background,
    items,
  };
}

/**
 * The display list of a laid-out graph of any of the graph views: the background, the frames of
 * the package boxes that contain others, the edges (rails, change band, line, arrowhead), their
 * labels and cycle marks, then the boxes.
 */
export function buildDisplayList(laidOut: LaidOutGraph, options: DisplayListOptions): DisplayList {
  const { styles, measure, title } = options;
  const background = backgroundOf(styles);
  const painter = new Painter(styles, measure, foregroundOf(styles));
  const flow = toReactFlow(laidOut.input, laidOut.graph);
  const places = absolutePlaces(flow.nodes);
  const nodes = new Map(flow.nodes.map((node) => [node.id, node]));
  const boxes = laidOut.input.boxes;
  const containers = boxes.filter((box) => box.type === 'module' && box.container);
  for (const box of containers) {
    const at = places.get(box.id);
    if (at !== undefined) {
      drawBox(painter, box, at);
    }
  }
  const labels: (EdgeLabelItem | CycleMarkItem)[] = [];
  for (const edge of flow.edges) {
    labels.push(...drawEdge(painter, edge, nodes, places, background));
  }
  for (const label of labels) {
    drawLabel(painter, label);
  }
  for (const box of boxes) {
    const at = places.get(box.id);
    if (at !== undefined && !(box.type === 'module' && box.container)) {
      drawBox(painter, box, at);
    }
  }
  return framed(title, background, painter.items);
}

/** The views whose canvas the display list draws; the state matrix is drawn as a table. */
export function drawsGraph(view: ViewKind): boolean {
  return view !== 'stateMatrix';
}
