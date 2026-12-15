// The language-server comparison of a call graph (WP24, ADR 017): resolution step 4 of D05, run
// only when the user clicks "Compare with language server". It asks VS Code's call hierarchy
// (callHierarchyCommands.ts adapts vscode.prepareCallHierarchy, vscode.provideOutgoingCalls and
// vscode.provideIncomingCalls) for the calls within the call graph's hops in both directions, as
// the engine's request has them, and merges the answer into the document (callHierarchyMerge.ts).
// vscode-free.
//
// - One prepare at the name of the call graph's function; VS Code returns only the first root of
//   the first provider, and [] when no provider is registered or the provider knows nothing there.
// - Outgoing calls level by level from the root, incoming calls likewise, both at once, each level
//   with at most CONCURRENCY calls in flight and at most MAX_EXPANSIONS items per direction. Only
//   items inside the call graph's scope (its workspace folder, else its file) are expanded, as the
//   engine does not follow calls into external code.
// - Everything within COMPARE_BUDGET_MS (5 s, the plan's budget). VS Code passes no cancellation
//   token to the providers, so late answers are ignored rather than cancelled; an answer that
//   misses the budget leaves the comparison incomplete, and only items whose calls arrived count
//   as asked (callHierarchyMerge.ts flags 'notReported' only for those).
import type { GraphDocument, Node, Position, Range } from '../shared/generated/graph';
import { samePath } from '../shared/pathKey';
import type { LanguageServerComparison } from '../shared/webviewProtocol';
import { errorMessage, type Logger } from '../util/log';
import {
  mergeCallHierarchy,
  type HierarchyCall,
  type HierarchyExploration,
  type HierarchyItem,
  type Span,
} from './callHierarchyMerge';
import { isInside } from './targets';

/** The plan's budget for the whole comparison (WP24). */
export const COMPARE_BUDGET_MS = 5000;
/** At most this many items are asked for their calls, per direction. */
export const MAX_EXPANSIONS = 100;
/** At most this many calls of one level are in flight at once. */
export const CONCURRENCY = 8;
/**
 * The engine's cap on the nodes of a call graph, which the merged document keeps too: the factor
 * on hearback.graph.maxNodes and the ceiling of the views with few groups to collapse (node_cap()
 * in engine/hearback_engine/graph.py, owner decision of 2026-12-04; test/repo/limits.test.ts).
 */
export const ENGINE_NODE_FACTOR = 10;
export const ENGINE_MAX_CALL_GRAPH_NODES = 3_000;

/** The most nodes a call graph may have for hearback.graph.maxNodes. */
export function callGraphNodeCap(maxNodes: number): number {
  return Math.min(ENGINE_NODE_FACTOR * maxNodes, ENGINE_MAX_CALL_GRAPH_NODES);
}

/**
 * An item as the port gives it: what Hearback reads of it, and the language server's own object,
 * which VS Code needs back to answer its calls (it rejects items that it did not give out).
 */
export interface PortItem {
  readonly item: HierarchyItem;
  readonly handle: unknown;
}

/** A call as the port gives it: the other end (the callee, or the caller), and the call sites. */
export interface PortCall {
  readonly other: PortItem;
  /** The call sites, in the caller's file. */
  readonly sites: readonly Span[];
}

/** VS Code's call hierarchy commands (callHierarchyCommands.ts). */
export interface CallHierarchyPort {
  prepare(file: string, position: Position): Promise<readonly PortItem[]>;
  /** The calls the item makes: `other` is the callee. */
  outgoing(item: PortItem): Promise<readonly PortCall[]>;
  /** The calls of the item: `other` is the caller. */
  incoming(item: PortItem): Promise<readonly PortCall[]>;
}

export interface Clock {
  now(): number;
  setTimeout(callback: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const SYSTEM_CLOCK: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => {
    clearTimeout(handle as Parameters<typeof clearTimeout>[0]);
  },
};

/** What a comparison needs to know of the shown call graph. */
export interface CompareRequest {
  readonly document: GraphDocument;
  /** The workspace folder of the call graph; '' for a file outside every folder. */
  readonly root: string;
  /** The hops the call graph was analyzed with. */
  readonly hops: number;
  /** hearback.graph.maxNodes, which caps the merged document (callGraphNodeCap()). */
  readonly maxNodes: number;
  readonly platform: NodeJS.Platform;
}

export interface CompareOptions {
  readonly budgetMs?: number;
  readonly clock?: Clock;
  readonly log?: Logger;
}

export interface CompareResult {
  readonly comparison: LanguageServerComparison;
  /** The merged document, when the comparison ran (outcome 'compared'). */
  readonly document?: GraphDocument;
}

const NOTHING = { complete: true, confirmed: 0, notReported: 0, resolved: 0, added: 0 } as const;

/** A working-tree range, checked: engine output arrives unchecked. */
function rangeOf(range: Range | undefined): Range | undefined {
  return range !== undefined && typeof range.file === 'string' ? range : undefined;
}

/** Compares the call graph with the language server and merges what it reports. */
export async function compareCallGraph(
  port: CallHierarchyPort,
  request: CompareRequest,
  options: CompareOptions = {},
): Promise<CompareResult> {
  const { document, root, platform } = request;
  const focus: Node | undefined = document.nodes.find((node) => node.id === document.focus);
  const range = rangeOf(focus?.range);
  if (focus === undefined || range === undefined) {
    options.log?.debug('Language server comparison: the call graph has no function to compare.');
    return { comparison: { outcome: 'unavailable', ...NOTHING } };
  }
  if (range.revision !== undefined) {
    return { comparison: { outcome: 'baseOnly', ...NOTHING } };
  }
  const name = rangeOf(focus.selectionRange);
  const at = name !== undefined && name.revision === undefined ? name.start : range.start;
  const inScope =
    root === ''
      ? (file: string) => samePath(file, range.file, platform)
      : (file: string) => isInside(root, file, platform);
  let explored: Explored | undefined;
  try {
    explored = await explore(port, range.file, at, {
      hops: request.hops,
      inScope,
      budgetMs: options.budgetMs ?? COMPARE_BUDGET_MS,
      clock: options.clock ?? SYSTEM_CLOCK,
      ...(options.log === undefined ? {} : { log: options.log }),
    });
  } catch (error) {
    options.log?.warn(`Language server comparison failed: ${errorMessage(error)}`);
    return { comparison: { outcome: 'failed', ...NOTHING } };
  }
  if (explored === undefined) {
    return { comparison: { outcome: 'unavailable', ...NOTHING } };
  }
  const merged = mergeCallHierarchy(document, explored.exploration, {
    inScope,
    platform,
    maxNodes: callGraphNodeCap(request.maxNodes),
  });
  options.log?.info(
    `Language server comparison: ${String(
      explored.exploration.outgoing.calls.length + explored.exploration.incoming.calls.length,
    )} calls reported, ` +
      `${String(merged.counts.confirmed)} confirmed, ${String(merged.counts.notReported)} not ` +
      `reported, ${String(merged.counts.resolved)} resolved, ${String(merged.counts.added)} added, ` +
      `${String(merged.notDrawn)} outside the call graph's folder` +
      (merged.silent === 0
        ? '.'
        : `; ${String(merged.silent)} empty answers where the engine has certain calls judged nothing.`),
  );
  return {
    comparison: {
      outcome: 'compared',
      complete: explored.complete && merged.complete,
      ...merged.counts,
    },
    document: merged.document,
  };
}

interface ExploreOptions {
  readonly hops: number;
  readonly inScope: (file: string) => boolean;
  readonly budgetMs: number;
  readonly clock: Clock;
  readonly log?: Logger;
  readonly maxExpansions?: number;
}

export interface Explored {
  readonly exploration: HierarchyExploration;
  /** Whether every item within the hops was asked and answered in time. */
  readonly complete: boolean;
}

/** An answer that missed the budget. */
const LATE = Symbol('late');

/**
 * Asks the language server for the calls within `hops` of the item at `position`, in both
 * directions; undefined when it has no item there. A failing prepare rejects.
 */
export async function explore(
  port: CallHierarchyPort,
  file: string,
  position: Position,
  options: ExploreOptions,
): Promise<Explored | undefined> {
  const { clock } = options;
  const deadline = clock.now() + options.budgetMs;
  const within = <T>(promise: Promise<T>): Promise<T | typeof LATE> =>
    new Promise((resolve, reject) => {
      const remaining = deadline - clock.now();
      if (remaining <= 0) {
        promise.catch(() => undefined);
        resolve(LATE);
        return;
      }
      const timer = clock.setTimeout(() => {
        resolve(LATE);
      }, remaining);
      promise.then(
        (value) => {
          clock.clearTimeout(timer);
          resolve(value);
        },
        (error: unknown) => {
          clock.clearTimeout(timer);
          reject(error instanceof Error ? error : new Error(String(error)));
        },
      );
    });
  const roots = await within(port.prepare(file, position));
  if (roots === LATE) {
    options.log?.info('Language server comparison: no call hierarchy within the budget.');
    return {
      exploration: { outgoing: { asked: [], calls: [] }, incoming: { asked: [], calls: [] } },
      complete: false,
    };
  }
  const [root] = roots;
  if (root === undefined) {
    return undefined;
  }
  const [outgoing, incoming] = await Promise.all([
    walk(root, 'outgoing', port, within, options),
    walk(root, 'incoming', port, within, options),
  ]);
  return {
    exploration: {
      outgoing: { asked: outgoing.asked, calls: outgoing.calls },
      incoming: { asked: incoming.asked, calls: incoming.calls },
    },
    complete: outgoing.complete && incoming.complete,
  };
}

interface Walked {
  readonly calls: HierarchyCall[];
  /** The items whose calls arrived. */
  readonly asked: HierarchyItem[];
  readonly complete: boolean;
}

/** Breadth first through one direction, level by level, up to the hops. */
async function walk(
  root: PortItem,
  direction: 'outgoing' | 'incoming',
  port: CallHierarchyPort,
  within: <T>(promise: Promise<T>) => Promise<T | typeof LATE>,
  options: ExploreOptions,
): Promise<Walked> {
  const limit = options.maxExpansions ?? MAX_EXPANSIONS;
  const calls: HierarchyCall[] = [];
  const asked: HierarchyItem[] = [];
  let complete = true;
  let expansions = 0;
  const key = (item: HierarchyItem) =>
    JSON.stringify([
      item.file,
      item.selectionRange.start.line,
      item.selectionRange.start.character,
    ]);
  const seen = new Set([key(root.item)]);
  let level: PortItem[] = [root];
  for (let hop = 1; hop <= options.hops && level.length > 0; hop++) {
    if (expansions + level.length > limit) {
      level = level.slice(0, Math.max(0, limit - expansions));
      complete = false;
    }
    expansions += level.length;
    const next: PortItem[] = [];
    const answers = await pooled(level, async (item) => {
      try {
        return await within(direction === 'outgoing' ? port.outgoing(item) : port.incoming(item));
      } catch (error) {
        options.log?.debug(
          `Language server comparison: ${direction} calls of an item failed: ${errorMessage(error)}`,
        );
        return LATE;
      }
    });
    for (const [index, answer] of answers.entries()) {
      const item = level[index];
      if (item === undefined) {
        continue;
      }
      if (answer === LATE) {
        complete = false;
        continue;
      }
      asked.push(item.item);
      for (const call of answer) {
        calls.push(
          direction === 'outgoing'
            ? { from: item.item, to: call.other.item, sites: call.sites }
            : { from: call.other.item, to: item.item, sites: call.sites },
        );
        const id = key(call.other.item);
        if (hop < options.hops && !seen.has(id) && options.inScope(call.other.item.file)) {
          seen.add(id);
          next.push(call.other);
        }
      }
    }
    if (answers.some((answer) => answer === LATE) && options.log !== undefined) {
      options.log.debug(`Language server comparison: ${direction} calls missed the budget.`);
    }
    level = next;
  }
  return { calls, asked, complete };
}

/** Runs `work` over the items with at most CONCURRENCY at once; the results keep their order. */
async function pooled<T, R>(items: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      const item = items[index];
      if (item !== undefined) {
        results[index] = await work(item);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, items.length) }, () => worker()));
  return results;
}
