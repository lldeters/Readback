// The graph size policy of the webview (D12, P1-110, ADR 018): hearback.graph.maxNodes counts the
// visible GraphDocument nodes, member rows included, and the inherited rows of class cards, which
// are member rows without a node of their own. Above it, groups (nodes with visible children or
// inherited rows, such as classes, methods with nested functions, packages and with blocks)
// collapse, the deepest and then the largest first, until at most maxNodes remain or nothing is
// left to collapse. The focused symbol's group stays open, and the user's own choices win.
// Parentless nodes can be attached to a group (the placeholders that only one class card's
// members reach): they count like its children, and collapsing the group hides them.
import type { Node } from '../../../src/shared/generated/graph';
import type { DocumentIndex } from './documentIndex';

export interface CollapseOptions {
  readonly maxNodes: number;
  /** The user's choices per group: true collapsed, false expanded. They win over the policy. */
  readonly choices: Readonly<Record<string, boolean>>;
  /** Groups the policy never collapses: the focused symbol and its containers. */
  readonly keepOpen: ReadonlySet<string>;
  /**
   * Rows a node shows besides its children, by node id: the inherited rows of a class card. They
   * count like children, and collapsing the node hides them.
   */
  readonly extraRows?: ReadonlyMap<string, number>;
  /**
   * Visible nodes without a parent that belong to a group all the same, by node id: the group.
   * Collapsing the group, or a group around it, hides them.
   */
  readonly attached?: ReadonlyMap<string, string>;
}

/**
 * The groups that hide a node when collapsed, nearest first: its ancestors, or for a node attached
 * to a group, that group and its ancestors.
 */
export function hidingGroups(
  index: DocumentIndex,
  id: string,
  attached: ReadonlyMap<string, string> | undefined,
): string[] {
  const group = attached?.get(id);
  return group === undefined ? index.ancestors(id) : [group, ...index.ancestors(group)];
}

export interface CollapseResult {
  /** The collapsed groups that are shown, each with the number of visible nodes and rows it hides. */
  readonly collapsed: ReadonlyMap<string, number>;
  /** The groups the policy collapsed (the user collapsed the others). */
  readonly automatic: ReadonlySet<string>;
  /** Visible nodes before collapsing, member rows and inherited rows included. */
  readonly total: number;
  /** Visible nodes and rows after collapsing; a collapsed group counts once. */
  readonly shown: number;
}

function choiceOf(choices: Readonly<Record<string, boolean>>, id: string): boolean | undefined {
  return Object.hasOwn(choices, id) ? choices[id] : undefined;
}

/**
 * Collapses groups of `visible` (a set that holds the containers of its members) until at most
 * maxNodes nodes remain shown.
 */
export function collapseGroups(
  index: DocumentIndex,
  visible: ReadonlySet<string>,
  options: CollapseOptions,
): CollapseResult {
  const members = new Map<string, Node[]>();
  for (const [id, group] of options.attached ?? []) {
    const node = index.node(id);
    if (node !== undefined && visible.has(id) && visible.has(group)) {
      members.set(group, [...(members.get(group) ?? []), node]);
    }
  }
  const childrenOf = (id: string): Node[] => [
    ...index.children(id).filter((child) => visible.has(child.id)),
    ...(members.get(id) ?? []),
  ];
  const extraOf = (id: string): number => options.extraRows?.get(id) ?? 0;
  const groups = index.nodes.filter(
    (node) => visible.has(node.id) && (childrenOf(node.id).length > 0 || extraOf(node.id) > 0),
  );
  const collapsed = new Set(
    groups.filter((group) => choiceOf(options.choices, group.id) === true).map((group) => group.id),
  );
  const isHidden = (id: string): boolean =>
    hidingGroups(index, id, options.attached).some((group) => collapsed.has(group));
  /**
   * Visible descendants of a group and the extra rows of the group and of them; with `shownOnly`,
   * none below or of a collapsed group.
   */
  const countBelow = (id: string, shownOnly: boolean): number => {
    let count = extraOf(id);
    const pending = [...childrenOf(id)];
    for (let node = pending.pop(); node !== undefined; node = pending.pop()) {
      count += 1;
      if (!shownOnly || !collapsed.has(node.id)) {
        count += extraOf(node.id);
        pending.push(...childrenOf(node.id));
      }
    }
    return count;
  };

  let total = 0;
  let shown = 0;
  for (const id of visible) {
    total += 1 + extraOf(id);
    if (!isHidden(id)) {
      shown += 1 + (collapsed.has(id) ? 0 : extraOf(id));
    }
  }

  const automatic = new Set<string>();
  if (shown > options.maxNodes) {
    const candidates = groups
      .filter(
        (group) =>
          choiceOf(options.choices, group.id) === undefined && !options.keepOpen.has(group.id),
      )
      .map((group) => ({
        id: group.id,
        depth: index.depth(group.id),
        size: countBelow(group.id, false),
        order: index.orderOf(group.id),
      }))
      .sort((a, b) => b.depth - a.depth || b.size - a.size || a.order - b.order);
    for (const candidate of candidates) {
      if (shown <= options.maxNodes) {
        break;
      }
      if (isHidden(candidate.id)) {
        continue;
      }
      shown -= countBelow(candidate.id, true);
      collapsed.add(candidate.id);
      automatic.add(candidate.id);
    }
  }

  const result = new Map<string, number>();
  for (const id of collapsed) {
    if (!isHidden(id)) {
      result.set(id, countBelow(id, false));
    }
  }
  return { collapsed: result, automatic, total, shown };
}
