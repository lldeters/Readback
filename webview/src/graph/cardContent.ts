// What a class card shows besides its geometry (WP21): the text, the note and the badges of every
// member row and the change note of the header. The class anatomy builder measures them and
// ClassCard renders them, so a card is exactly as wide as its content. The geometry constants
// live here too; ClassCard and theme.css draw rows and headers with the same sizes.
import * as l10n from '@vscode/l10n';
import type {
  AccessorKind,
  ChangeDetail,
  FactConfidence,
  Node,
  SideEffect,
  SideEffectCategory,
} from '../../../src/shared/generated/graph';
import { hasKind, propsOf, type DocumentIndex } from './documentIndex';
import type { MeasureText } from './measure';

/** The class name line. */
export const CARD_TITLE_HEIGHT = 28;
/** The bases line and the decorators line, each when present. */
export const CARD_LINE_HEIGHT = 20;
/** The title of a section. */
export const SECTION_TITLE_HEIGHT = 20;
/** A member row: a fixed height, and text that does not fit ends in an ellipsis. */
export const ROW_HEIGHT = 20;
export const CARD_PADDING_BOTTOM = 8;
export const CARD_MIN_WIDTH = 160;
export const CARD_MAX_WIDTH = 480;
/** Indentation per nesting level of a function nested in a method. */
export const ROW_INDENT = 12;
/** Horizontal padding of rows and header lines, on each side. */
export const ROW_PADDING = 6;
/** The slot of the change symbol (+, ~ or −) at the start of a row or the title. */
export const CHANGE_MARK_WIDTH = 10;
/** A kind icon and the gap after it. */
export const ICON_WIDTH = 14;
export const ICON_GAP = 4;
/** Room beside a row's text: the padding, the change symbol and the kind icon. */
export const ROW_CHROME_WIDTH = 2 * ROW_PADDING + CHANGE_MARK_WIDTH + ICON_WIDTH + ICON_GAP;
/** Room beside the header texts: the padding, the change symbol and the class icon. */
export const HEADER_CHROME_WIDTH = ROW_CHROME_WIDTH;
/** The marker of a context card (a class of another file) in its title. */
export const CONTEXT_MARK_WIDTH = 18;
/** The gap before a note (assignment places, the class of an inherited member, a change note). */
export const NOTE_GAP = 6;
/** A badge: the gap before it, its padding on both sides and its icon. */
export const BADGE_GAP = 4;
export const BADGE_PADDING = 4;
export const BADGE_ICON_WIDTH = 12;
/** The gap between a badge's icon and its text. */
export const BADGE_ICON_GAP = 2;
/** At most this many assignment places are listed; a count stands for the rest. */
export const MAX_PLACES = 3;

/** Where an instance attribute is assigned. */
export interface AssignmentPlace {
  /** The name of the method that assigns it; undefined for the class body. */
  readonly method: string | undefined;
  /** The line, one-based as editors show it. */
  readonly line: number;
}

/** The side effects of one category that a function has. */
export interface EffectGroup {
  readonly category: SideEffectCategory;
  /** certain when any of them is certain. */
  readonly confidence: FactConfidence;
  readonly effects: readonly SideEffect[];
}

export type RowBadge =
  /** A short note on how the member changed, e.g. "docstring only" (ChangeDetail). */
  | { readonly kind: 'changeNote'; readonly text: string }
  | { readonly kind: 'async' }
  /** One accessor of a property, with its signature. */
  | { readonly kind: 'accessor'; readonly accessor: AccessorKind; readonly signature?: string }
  /** The method does not use its receiver (self-unused). */
  | { readonly kind: 'selfUnused' }
  /** The attribute is first assigned outside the initializers (attribute-outside-init). */
  | { readonly kind: 'outsideInit'; readonly method: string | undefined }
  | ({ readonly kind: 'effect' } & EffectGroup)
  /** Cyclomatic complexity and nesting depth (neutral, never a warning). */
  | { readonly kind: 'complexity'; readonly complexity: number; readonly nesting: number }
  /** A collapsed method: the number of visible nodes it hides (its nested functions). */
  | { readonly kind: 'hidden'; readonly count: number };

export interface RowContent {
  readonly name: string;
  /** A function's signature, or an attribute's ': annotation = default'; may be empty. */
  readonly detail: string;
  /** Instance attributes: where they are assigned, at most MAX_PLACES. */
  readonly places: readonly AssignmentPlace[];
  /** The number of assignment places left out of `places`. */
  readonly morePlaces: number;
  /** Inherited rows: the name of the class along the MRO that defines the member. */
  readonly inheritedFrom?: string;
  readonly badges: readonly RowBadge[];
}

const ACCESSOR_ORDER: readonly AccessorKind[] = ['get', 'set', 'delete'];

/** The visible text of an accessor badge: Python's own words for them. */
const ACCESSOR_LABELS: Readonly<Record<AccessorKind, string>> = {
  get: 'get',
  set: 'set',
  delete: 'del',
};

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The text after a member's name: a function's signature or an attribute's annotation and default. */
export function memberDetail(node: Node): string {
  if (hasKind(node, 'attribute')) {
    const props = propsOf(node);
    const annotation = typeof props?.annotation === 'string' ? `: ${props.annotation}` : '';
    const value = typeof props?.default === 'string' ? ` = ${props.default}` : '';
    return `${annotation}${value}`;
  }
  if (hasKind(node, 'function', 'method')) {
    const signature = propsOf(node)?.signature;
    return typeof signature === 'string' ? signature : '';
  }
  return '';
}

/** The text of a row as the card shows it: the name and the detail. */
export function rowText(node: Node): string {
  return `${node.label}${memberDetail(node)}`;
}

/**
 * The change notes of a node (ChangeDetail): short texts such as "docstring only", in the display
 * language. The status itself is shown by its symbol.
 */
export function changeNotes(node: Pick<Node, 'changeDetail'>): string[] {
  const detail: unknown = node.changeDetail;
  if (!isRecord(detail)) {
    return [];
  }
  const flags = detail as Readonly<ChangeDetail>;
  const notes: string[] = [];
  if (flags.formattingOnly === true) {
    notes.push(l10n.t('formatting only'));
  }
  if (flags.docstringOnly === true) {
    notes.push(l10n.t('docstring only'));
  }
  if (flags.importsReorderedOnly === true) {
    notes.push(l10n.t('imports reordered only'));
  }
  if (flags.membersReorderedOnly === true) {
    notes.push(l10n.t('members reordered only'));
  }
  if (typeof flags.renamedFrom === 'string' && flags.renamedFrom !== '') {
    // The old id carries the ~<path> suffix of a file that imports cannot reach (ADR 013).
    const id = flags.renamedFrom.split('~')[0] ?? flags.renamedFrom;
    const name = id.split(/[.:]/).at(-1) ?? id;
    notes.push(l10n.t('renamed from {name}', { name }));
  }
  return notes;
}

function placesOf(node: Node, index: DocumentIndex): AssignmentPlace[] {
  if (!hasKind(node, 'attribute')) {
    return [];
  }
  const props = propsOf(node);
  if (props?.scope !== 'instance' || !Array.isArray(props.assignments)) {
    return [];
  }
  const places: AssignmentPlace[] = [];
  for (const assignment of props.assignments as readonly unknown[]) {
    if (!isRecord(assignment) || !isRecord(assignment.range)) {
      continue;
    }
    const start = assignment.range.start;
    const line = isRecord(start) ? start.line : undefined;
    if (typeof line !== 'number' || !Number.isInteger(line) || line < 0) {
      continue;
    }
    const method =
      typeof assignment.method === 'string'
        ? (index.node(assignment.method)?.label ?? assignment.method.split('.').at(-1))
        : undefined;
    places.push({ method, line: line + 1 });
  }
  return places;
}

/** The method that first assigns an attribute outside the initializers, from its diagnostic. */
function outsideInitMethod(node: Node, index: DocumentIndex): string | undefined {
  for (const diagnostic of index.document.diagnostics as readonly unknown[]) {
    if (
      isRecord(diagnostic) &&
      diagnostic.code === 'attribute-outside-init' &&
      diagnostic.nodeId === node.id &&
      isRecord(diagnostic.args) &&
      typeof diagnostic.args.method === 'string'
    ) {
      return diagnostic.args.method;
    }
  }
  return undefined;
}

/** The side effects of a function by category, in the order of their first appearance. */
export function effectGroups(node: Node): EffectGroup[] {
  if (!hasKind(node, 'function', 'method')) {
    return [];
  }
  const effects = propsOf(node)?.sideEffects;
  if (!Array.isArray(effects)) {
    return [];
  }
  const groups = new Map<string, { category: SideEffectCategory; effects: SideEffect[] }>();
  for (const effect of effects as readonly unknown[]) {
    if (!isRecord(effect) || typeof effect.category !== 'string') {
      continue;
    }
    const typed = effect as unknown as SideEffect;
    const group = groups.get(typed.category);
    if (group === undefined) {
      groups.set(typed.category, { category: typed.category, effects: [typed] });
    } else {
      group.effects.push(typed);
    }
  }
  return [...groups.values()].map((group) => ({
    ...group,
    confidence: group.effects.some((effect) => effect.confidence === 'certain')
      ? 'certain'
      : 'inferred',
  }));
}

function badgesOf(node: Node, index: DocumentIndex, inherited: boolean): RowBadge[] {
  const badges: RowBadge[] = [];
  // An inherited row stands for the base's member, whose own row shows how it changed.
  if (!inherited) {
    for (const text of changeNotes(node)) {
      badges.push({ kind: 'changeNote', text });
    }
  }
  if (hasKind(node, 'function', 'method')) {
    const props = propsOf(node);
    if (props?.async === true) {
      badges.push({ kind: 'async' });
    }
    if (props?.selfUnused === true) {
      badges.push({ kind: 'selfUnused' });
    }
    for (const group of effectGroups(node)) {
      badges.push({ kind: 'effect', ...group });
    }
    const metrics: unknown = props?.metrics;
    if (isRecord(metrics) && typeof metrics.complexity === 'number') {
      badges.push({
        kind: 'complexity',
        complexity: metrics.complexity,
        nesting: typeof metrics.nesting === 'number' ? metrics.nesting : 0,
      });
    }
  } else if (hasKind(node, 'property')) {
    const accessors: unknown = propsOf(node)?.accessors;
    const present = Array.isArray(accessors) ? accessors.filter(isRecord) : [];
    for (const accessor of ACCESSOR_ORDER) {
      const found = present.find((candidate) => candidate.kind === accessor);
      if (found !== undefined) {
        badges.push({
          kind: 'accessor',
          accessor,
          ...(typeof found.signature === 'string' ? { signature: found.signature } : {}),
        });
      }
    }
  } else if (hasKind(node, 'attribute') && propsOf(node)?.outsideInit === true) {
    badges.push({ kind: 'outsideInit', method: outsideInitMethod(node, index) });
  }
  return badges;
}

/** Everything a member row shows. */
export function rowContent(
  row: {
    readonly node: Node;
    readonly inheritedFrom?: string | undefined;
    readonly collapsed?: number | undefined;
  },
  index: DocumentIndex,
): RowContent {
  const { node } = row;
  const places = placesOf(node, index);
  const inherited = row.inheritedFrom !== undefined;
  const badges = badgesOf(node, index, inherited);
  if (row.collapsed !== undefined) {
    badges.push({ kind: 'hidden', count: row.collapsed });
  }
  return {
    name: node.label,
    detail: memberDetail(node),
    places: places.slice(0, MAX_PLACES),
    morePlaces: Math.max(0, places.length - MAX_PLACES),
    ...(inherited
      ? { inheritedFrom: index.node(row.inheritedFrom)?.label ?? row.inheritedFrom }
      : {}),
    badges,
  };
}

/** The visible text of the assignment places, e.g. "__init__:11, reset:20, +2". */
export function placesText(content: Pick<RowContent, 'places' | 'morePlaces'>): string {
  const parts = content.places.map((place) =>
    place.method === undefined ? String(place.line) : `${place.method}:${String(place.line)}`,
  );
  if (content.morePlaces > 0) {
    parts.push(`+${String(content.morePlaces)}`);
  }
  return parts.join(', ');
}

/** The muted note after a row's text: assignment places, or the class an inherited member is from. */
export function rowNote(content: RowContent): string {
  if (content.inheritedFrom !== undefined) {
    return l10n.t('from {name}', { name: content.inheritedFrom });
  }
  return placesText(content);
}

/** The visible text of a badge; empty for badges that show an icon only. */
export function badgeText(badge: RowBadge): string {
  switch (badge.kind) {
    case 'changeNote':
      return badge.text;
    case 'async':
      return 'async';
    case 'accessor':
      return ACCESSOR_LABELS[badge.accessor];
    case 'selfUnused':
      return 'self';
    case 'complexity':
      return String(badge.complexity);
    case 'hidden':
      return `+${String(badge.count)}`;
    case 'outsideInit':
    case 'effect':
      return '';
  }
}

/** Whether a badge shows an icon. */
export function badgeHasIcon(badge: RowBadge): boolean {
  return badge.kind === 'effect' || badge.kind === 'outsideInit' || badge.kind === 'complexity';
}

/** The width of a badge, the gap before it included. */
export function badgeWidth(badge: RowBadge, measure: MeasureText): number {
  const text = badgeText(badge);
  const icon = badgeHasIcon(badge);
  return (
    BADGE_GAP +
    2 * BADGE_PADDING +
    (icon ? BADGE_ICON_WIDTH : 0) +
    (icon && text !== '' ? BADGE_ICON_GAP : 0) +
    (text === '' ? 0 : measure(text, 'ui'))
  );
}

/** The width a row needs at a nesting depth. */
export function rowWidth(content: RowContent, depth: number, measure: MeasureText): number {
  const note = rowNote(content);
  return (
    ROW_CHROME_WIDTH +
    depth * ROW_INDENT +
    measure(`${content.name}${content.detail}`, 'code') +
    (note === '' ? 0 : NOTE_GAP + measure(note, 'ui')) +
    content.badges.reduce((sum, badge) => sum + badgeWidth(badge, measure), 0)
  );
}

/** The width the title line of a card needs. */
export function titleWidth(
  node: Node,
  context: boolean,
  notes: readonly string[],
  measure: MeasureText,
): number {
  return (
    HEADER_CHROME_WIDTH +
    measure(node.label, 'codeStrong') +
    (context ? CONTEXT_MARK_WIDTH : 0) +
    notes.reduce((sum, note) => sum + NOTE_GAP + measure(note, 'ui'), 0)
  );
}

/** The bases line as the card shows it, e.g. "(BaseClient, Generic[T])". */
export function basesText(bases: readonly string[]): string {
  return `(${bases.join(', ')})`;
}

/** The decorators line as the card shows it, e.g. "@dataclass(frozen=True) @total_ordering". */
export function decoratorsText(decorators: readonly string[]): string {
  return decorators.map((decorator) => `@${decorator}`).join(' ');
}
