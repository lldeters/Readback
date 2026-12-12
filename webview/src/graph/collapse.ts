// The graph size policy of the webview (D12, P1-110, ADR 018): hearback.graph.maxNodes counts the
// visible GraphDocument nodes, member rows included, and the inherited rows of class cards, which
// are member rows without a node of their own. Above it, groups (nodes with visible children or
// inherited rows, such as classes, methods with nested functions, packages and with blocks)
// collapse, the deepest and then the largest first, until at most maxNodes remain or nothing is
// left to collapse. The focused symbol's group stays open, and the user's own choices win.
// Parentless nodes can be attached to a group (the placeholders that only one class card's
// members reach): they count like its children, and collapsing the group hides them.
// The module graph has a line budget as well (owner decision of 2026-12-06): while more edges are
// drawn than the budget allows, the innermost packages that the policy may collapse go one at a
// time, the one that brings the most drawn lines first, until the budget holds or nothing is left
// to collapse.
import type { Edge, Node } from '../../../src/shared/generated/graph';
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
  /**
   * The module graph's line budget: the edges between visible nodes and the most lines to draw
   * (MODULE_GRAPH_LINE_BUDGET). Absent in the other views.
   */
  readonly lines?: LineBudget;
}

export interface LineBudget {
  /** The edges between visible nodes, as the filters leave them. */
  readonly edges: readonly Edge[];
  /** The most lines to draw once edges into collapsed groups end at the group and merge. */
  readonly limit: number;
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
  /** With a line budget: the lines drawn after collapsing and the groups the budget collapsed. */
  readonly lines?: { readonly drawn: number; readonly collapsed: ReadonlySet<string> };
}

/**
 * Where an edge is drawn once its ends inside collapsed groups move to the group (`shownAs`), or
 * undefined: an end that is not drawn, or a self-loop that collapsing made (a genuine one, a
 * recursive call, stays). derive.ts merges the edges of one kind between the same two ends.
 */
export function drawnEnds(
  edge: Pick<Edge, 'source' | 'target'>,
  shownAs: ReadonlyMap<string, string>,
): readonly [source: string, target: string] | undefined {
  const source = shownAs.get(edge.source);
  const target = shownAs.get(edge.target);
  if (source === undefined || target === undefined) {
    return undefined;
  }
  if (source === target && (edge.source !== source || edge.target !== target)) {
    return undefined;
  }
  return [source, target];
}

function choiceOf(choices: Readonly<Record<string, boolean>>, id: string): boolean | undefined {
  return Object.hasOwn(choices, id) ? choices[id] : undefined;
}

/**
 * Collapses groups of `visible` (a set that holds the containers of its members) until at most
 * maxNodes nodes remain shown, and then, with a line budget, until at most its limit of lines is
 * drawn.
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

  let lines: CollapseResult['lines'];
  if (options.lines !== undefined) {
    const byLines = new Set<string>();
    const mayCollapse = (id: string): boolean =>
      choiceOf(options.choices, id) === undefined && !options.keepOpen.has(id);
    for (;;) {
      // Every visible node is drawn as itself or as the outermost collapsed group around it.
      const shownAs = new Map<string, string>();
      for (const id of visible) {
        let shownBy = id;
        for (const group of hidingGroups(index, id, options.attached)) {
          if (collapsed.has(group)) {
            shownBy = group;
          }
        }
        shownAs.set(id, shownBy);
      }
      const drawn = drawnLines(index, options.lines.edges, shownAs);
      lines = { drawn: drawn.length, collapsed: byLines };
      if (drawn.length <= options.lines.limit) {
        break;
      }
      // The innermost open groups the policy may collapse: those without such a group inside.
      const open = groups.filter(
        (group) => mayCollapse(group.id) && !collapsed.has(group.id) && !isHidden(group.id),
      );
      const outer = new Set<string>();
      for (const group of open) {
        for (const ancestor of hidingGroups(index, group.id, options.attached)) {
          outer.add(ancestor);
        }
      }
      const candidates = new Set(
        open.filter((group) => !outer.has(group.id)).map((group) => group.id),
      );
      // The lines each candidate brings: those with a drawn end inside it, each line once.
      const candidateOf = new Map<string, string>();
      for (const [id, shownBy] of shownAs) {
        if (shownBy === id) {
          const group = hidingGroups(index, id, options.attached).find((ancestor) =>
            candidates.has(ancestor),
          );
          if (group !== undefined) {
            candidateOf.set(id, group);
          }
        }
      }
      const brought = new Map<string, number>();
      for (const [source, target] of drawn) {
        const from = candidateOf.get(source);
        const to = candidateOf.get(target);
        if (from !== undefined) {
          brought.set(from, (brought.get(from) ?? 0) + 1);
        }
        if (to !== undefined && to !== from) {
          brought.set(to, (brought.get(to) ?? 0) + 1);
        }
      }
      let best: string | undefined;
      let most = 0;
      for (const [id, count] of brought) {
        if (
          count > most ||
          (count === most && best !== undefined && index.orderOf(id) < index.orderOf(best))
        ) {
          best = id;
          most = count;
        }
      }
      if (best === undefined) {
        break;
      }
      shown -= countBelow(best, true);
      collapsed.add(best);
      automatic.add(best);
      byLines.add(best);
    }
  }

  const result = new Map<string, number>();
  for (const id of collapsed) {
    if (!isHidden(id)) {
      result.set(id, countBelow(id, false));
    }
  }
  return { collapsed: result, automatic, total, shown, ...(lines === undefined ? {} : { lines }) };
}

/** The lines drawn for the edges: one per kind and pair of drawn ends (derive.ts merges them). */
function drawnLines(
  index: DocumentIndex,
  edges: readonly Edge[],
  shownAs: ReadonlyMap<string, string>,
): (readonly [string, string])[] {
  const nodes = index.nodes.length + 1;
  const kinds = new Map<string, number>();
  const seen = new Set<number>();
  const result: (readonly [string, string])[] = [];
  for (const edge of edges) {
    const ends = drawnEnds(edge, shownAs);
    if (ends === undefined) {
      continue;
    }
    let kind = kinds.get(edge.kind);
    if (kind === undefined) {
      kind = kinds.size;
      kinds.set(edge.kind, kind);
    }
    // Document positions make a numeric key, exact far beyond the engine's 10,000 nodes.
    const key = (kind * nodes + index.orderOf(ends[0])) * nodes + index.orderOf(ends[1]);
    if (!seen.has(key)) {
      seen.add(key);
      result.push(ends);
    }
  }
  return result;
}
