// The inherited rows of the class cards (WP20, WP21): the members a class gets from the document's
// classes along its MRO. They are member rows of the card like the class's own members, so the
// size policy counts them (D12, P1-110): collapsing the card hides them, and the card's summary
// row counts them. A row only refers to the base's member; its edges dock at the base's own card.
import type { Node, ViewKind } from '../../../src/shared/generated/graph';
import { hasKind, propsOf, type DocumentIndex, type NodeOfKind } from './documentIndex';

/** The kinds of nodes a class card shows as member rows. */
export const MEMBER_KINDS = ['attribute', 'property', 'method', 'function'] as const;

/** The views whose classes are cards with member rows. */
export function hasClassCards(view: ViewKind): boolean {
  return view === 'classAnatomy' || view === 'stateMatrix';
}

/** One inherited row of a class card. */
export interface InheritedMember {
  /** The base's member that the row stands for. */
  readonly node: Node;
  /** The class along the MRO that defines the member. */
  readonly from: string;
}

/** The class's MRO (ClassProps.mro), checked: engine output arrives unchecked. */
export function mroOf(node: NodeOfKind<'class'>): string[] {
  const mro: unknown = propsOf(node)?.mro;
  return Array.isArray(mro) ? mro.filter((item): item is string => typeof item === 'string') : [];
}

/**
 * Calls `visit` for every member a class inherits from the classes of its MRO in the document: the
 * first class along the MRO that defines a name wins, and a name the class defines itself (also a
 * hidden member) shadows the bases. Only members in `visible` are visited.
 */
function forEachInherited(
  index: DocumentIndex,
  node: NodeOfKind<'class'>,
  visible: ReadonlySet<string>,
  visit: (member: Node, from: string) => void,
): void {
  const names = new Set(index.children(node.id).map((member) => member.label));
  for (const baseId of mroOf(node).slice(1)) {
    const base = index.node(baseId);
    if (base === undefined || !hasKind(base, 'class') || baseId === node.id) {
      continue;
    }
    for (const member of index.children(baseId)) {
      if (!hasKind(member, ...MEMBER_KINDS) || names.has(member.label)) {
        continue;
      }
      names.add(member.label);
      if (visible.has(member.id)) {
        visit(member, baseId);
      }
    }
  }
}

/** The members a class inherits from the classes of its MRO in the document (forEachInherited). */
export function inheritedMembersOf(
  index: DocumentIndex,
  node: NodeOfKind<'class'>,
  visible: ReadonlySet<string>,
): InheritedMember[] {
  const rows: InheritedMember[] = [];
  forEachInherited(index, node, visible, (member, from) => {
    rows.push({ node: member, from });
  });
  return rows;
}

/**
 * The number of inherited rows of every visible class that has any, for the views with class
 * cards. The size policy needs the count of every card, but only the drawn cards list their rows
 * (inheritedMembers), so no row is made for a card that is hidden or collapsed: a deep hierarchy
 * has as many rows as classes times MRO entries times members.
 */
export function inheritedCounts(
  index: DocumentIndex,
  visible: ReadonlySet<string>,
): Map<string, number> {
  const result = new Map<string, number>();
  if (!hasClassCards(index.view)) {
    return result;
  }
  for (const node of index.nodes) {
    if (visible.has(node.id) && hasKind(node, 'class')) {
      let count = 0;
      forEachInherited(index, node, visible, () => {
        count += 1;
      });
      if (count > 0) {
        result.set(node.id, count);
      }
    }
  }
  return result;
}

/**
 * The inherited rows of the given classes (the drawn cards that are not collapsed) that have any,
 * for the views with class cards.
 */
export function inheritedMembers(
  index: DocumentIndex,
  classes: Iterable<string>,
  visible: ReadonlySet<string>,
): Map<string, readonly InheritedMember[]> {
  const result = new Map<string, readonly InheritedMember[]>();
  if (!hasClassCards(index.view)) {
    return result;
  }
  for (const id of classes) {
    const node = index.node(id);
    if (node !== undefined && visible.has(id) && hasKind(node, 'class')) {
      const rows = inheritedMembersOf(index, node, visible);
      if (rows.length > 0) {
        result.set(id, rows);
      }
    }
  }
  return result;
}
