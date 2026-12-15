// The merge of the language server's calls into a call graph (WP24, P1-071), on the engine's own
// call graph of place_order (engine/tests/snapshots/test_call_graph, k = 2 in both directions),
// with stubbed answers of the language server.
import { Ajv2020 } from 'ajv/dist/2020';
import { describe, expect, it } from 'vitest';
import placeOrder from '../../engine/tests/snapshots/test_call_graph/place_order_both_2.json';
import graphSchema from '../../shared/graph-schema.json';
import type { Edge, GraphDocument } from '../shared/generated/graph';
import {
  LANGUAGE_SERVER_EDGE_PREFIX,
  LANGUAGE_SERVER_NODE_PREFIX,
  MAX_LANGUAGE_SERVER_LABEL,
  mergeCallHierarchy,
  overlaps,
  withoutComparison,
  type HierarchyCall,
  type HierarchyExploration,
  type HierarchyItem,
  type HierarchyKind,
  type MergeOptions,
  type Span,
} from './callHierarchyMerge';
import { isInside } from './targets';

const ROOT = '<fixtures>/python/ws_calls';
const ORDERS = `${ROOT}/shop/orders.py`;
const PRICING = `${ROOT}/shop/pricing.py`;
const CLIENT = `${ROOT}/shop/client.py`;
const APP = `${ROOT}/app.py`;
const STUBS = '/opt/stubs/stdlib';

const PLACE_ORDER = 'py:shop.orders.place_order';
const VALIDATE = 'py:shop.pricing.validate';
const TOTAL = 'py:shop.pricing.total';
const SUBTOTAL = 'py:shop.pricing.subtotal';
const INIT = 'py:shop.client.Client.__init__';
const POST = 'unresolved:py:shop.orders.place_order/client.post';
const JSON_NODE = 'py:json';

const validate = new Ajv2020({ allErrors: true, allowUnionTypes: true, strict: false }).compile(
  graphSchema,
);

function document(): GraphDocument {
  return structuredClone(placeOrder) as unknown as GraphDocument;
}

function span(line: number, start: number, endLine: number, end: number): Span {
  return { start: { line, character: start }, end: { line: endLine, character: end } };
}

function item(
  file: string,
  name: string,
  range: Span,
  selection: Span,
  kind: HierarchyKind = 'function',
): HierarchyItem {
  return { file, name, kind, range, selectionRange: selection };
}

// The items of the fixture as a language server names them: ranges from 'def' to the end, names
// at their definitions (zero-based lines).
const PLACE_ORDER_ITEM = item(ORDERS, 'place_order', span(9, 0, 14, 41), span(9, 4, 9, 15));
const VALIDATE_ITEM = item(PRICING, 'validate', span(17, 0, 19, 36), span(17, 4, 17, 12));
const TOTAL_ITEM = item(PRICING, 'total', span(5, 0, 6, 53), span(5, 4, 5, 9));
const SUBTOTAL_ITEM = item(PRICING, 'subtotal', span(9, 0, 10, 46), span(9, 4, 9, 12));
const CLIENT_ITEM = item(CLIENT, 'Client', span(5, 0, 16, 76), span(5, 6, 5, 12), 'class');
const POST_ITEM = item(CLIENT, 'post', span(15, 4, 16, 76), span(15, 8, 15, 12), 'method');
const GET_ITEM = item(CLIENT, 'get', span(9, 4, 10, 38), span(9, 8, 9, 11), 'method');
const DUMPS_ITEM = item(
  `${STUBS}/json/__init__.pyi`,
  'dumps',
  span(20, 0, 32, 10),
  span(20, 4, 20, 9),
);
const ROUND_ITEM = item(`${STUBS}/builtins.pyi`, 'round', span(40, 0, 41, 10), span(40, 4, 40, 9));
const HELPER_ITEM = item(APP, 'helper', span(13, 0, 14, 30), span(13, 4, 13, 10));

function call(from: HierarchyItem, to: HierarchyItem, ...sites: Span[]): HierarchyCall {
  return { from, to, sites };
}

/** The calls of place_order as Pylance would report them, at the callee's name. */
const PLACE_ORDER_CALLS: readonly HierarchyCall[] = [
  call(PLACE_ORDER_ITEM, VALIDATE_ITEM, span(10, 12, 10, 20)),
  call(PLACE_ORDER_ITEM, TOTAL_ITEM, span(11, 13, 11, 24)),
  call(PLACE_ORDER_ITEM, CLIENT_ITEM, span(12, 13, 12, 19)),
  call(PLACE_ORDER_ITEM, POST_ITEM, span(13, 11, 13, 15)),
  call(PLACE_ORDER_ITEM, DUMPS_ITEM, span(14, 16, 14, 21)),
];

const OPTIONS: MergeOptions = {
  inScope: (file) => isInside(ROOT, file, 'linux'),
  platform: 'linux',
  maxNodes: 3000,
};

/** The outgoing calls of the asked items, and the incoming calls of those asked for theirs. */
function exploration(
  outgoingCalls: readonly HierarchyCall[],
  outgoing: readonly HierarchyItem[] = [PLACE_ORDER_ITEM],
  incoming: readonly HierarchyItem[] = [],
  incomingCalls: readonly HierarchyCall[] = [],
): HierarchyExploration {
  return {
    outgoing: { asked: outgoing, calls: outgoingCalls },
    incoming: { asked: incoming, calls: incomingCalls },
  };
}

function edge(merged: GraphDocument, source: string, target: string): Edge | undefined {
  return merged.edges.find(
    (candidate) =>
      candidate.kind === 'calls' && candidate.source === source && candidate.target === target,
  );
}

function check(merged: GraphDocument, source: string, target: string): unknown {
  return (edge(merged, source, target)?.props as { languageServer?: unknown } | undefined)
    ?.languageServer;
}

describe('mergeCallHierarchy', () => {
  it('confirms the engine edges the language server reports, the resolved and external ones included', () => {
    const result = mergeCallHierarchy(document(), exploration(PLACE_ORDER_CALLS), OPTIONS);
    const merged = result.document;
    expect(validate(merged), JSON.stringify(validate.errors)).toBe(true);
    expect(check(merged, PLACE_ORDER, VALIDATE)).toBe('confirmed');
    expect(check(merged, PLACE_ORDER, TOTAL)).toBe('confirmed');
    // The class for its __init__, and a stub of the standard library for the external package.
    expect(check(merged, PLACE_ORDER, INIT)).toBe('confirmed');
    expect(check(merged, PLACE_ORDER, JSON_NODE)).toBe('confirmed');
    expect(result.counts).toEqual({ confirmed: 4, notReported: 0, resolved: 1, added: 1 });
    expect(result.complete).toBe(true);
    expect(result.notDrawn).toBe(0);
  });

  it('resolves an unresolved call with an inferred edge of its own to a node it adds', () => {
    const merged = mergeCallHierarchy(document(), exploration(PLACE_ORDER_CALLS), OPTIONS).document;
    expect(check(merged, PLACE_ORDER, POST)).toBe('resolved');
    const added = merged.nodes.filter((node) => node.id.startsWith(LANGUAGE_SERVER_NODE_PREFIX));
    expect(added).toEqual([
      {
        id: `${LANGUAGE_SERVER_NODE_PREFIX}${CLIENT}:15:8`,
        kind: 'method',
        label: 'post',
        range: { file: CLIENT, ...span(15, 4, 16, 76) },
        selectionRange: { file: CLIENT, ...span(15, 8, 15, 12) },
      },
    ]);
    const lsEdge = edge(merged, PLACE_ORDER, added[0]?.id ?? '');
    expect(lsEdge).toEqual({
      id: `${LANGUAGE_SERVER_EDGE_PREFIX}${PLACE_ORDER}->${added[0]?.id ?? ''}`,
      kind: 'calls',
      source: PLACE_ORDER,
      target: added[0]?.id,
      confidence: 'inferred',
      evidence: [{ file: ORDERS, ...span(13, 11, 13, 15) }],
      props: { resolvedBy: 'languageServer' },
    });
  });

  it('flags the engine edges of an asked caller that the language server does not report', () => {
    const calls = PLACE_ORDER_CALLS.filter((entry) => entry.to !== TOTAL_ITEM);
    const result = mergeCallHierarchy(document(), exploration(calls), OPTIONS);
    expect(check(result.document, PLACE_ORDER, TOTAL)).toBe('notReported');
    expect(result.counts.notReported).toBe(1);
    // total's own calls were not asked for (beyond the answered items): no judgement.
    expect(check(result.document, TOTAL, SUBTOTAL)).toBeUndefined();
    // An unresolved call the language server does not resolve either is no disagreement.
    const withoutPost = mergeCallHierarchy(
      document(),
      exploration(PLACE_ORDER_CALLS.filter((entry) => entry.to !== POST_ITEM)),
      OPTIONS,
    );
    expect(check(withoutPost.document, PLACE_ORDER, POST)).toBeUndefined();
  });

  it('flags the engine callers of an item whose incoming calls the language server answered', () => {
    const MAIN_ITEM = item(APP, 'main', span(5, 0, 6, 32), span(5, 4, 5, 8));
    const result = mergeCallHierarchy(
      document(),
      exploration(
        [],
        [],
        [PLACE_ORDER_ITEM, MAIN_ITEM],
        [
          call(HELPER_ITEM, PLACE_ORDER_ITEM, span(14, 4, 14, 15)),
          call(HELPER_ITEM, MAIN_ITEM, span(14, 4, 14, 8)),
        ],
      ),
      OPTIONS,
    );
    expect(check(result.document, 'py:app.main', PLACE_ORDER)).toBe('notReported');
    expect(check(result.document, 'py:app.run', 'py:app.main')).toBe('notReported');
    // A caller the engine does not know: a node of its own and an inferred edge.
    const helper = result.document.nodes.find((node) => node.label === 'helper');
    expect(helper?.id.startsWith(LANGUAGE_SERVER_NODE_PREFIX)).toBe(true);
    expect(edge(result.document, helper?.id ?? '', PLACE_ORDER)?.props).toEqual({
      resolvedBy: 'languageServer',
    });
    expect(result.counts).toEqual({ confirmed: 0, notReported: 2, resolved: 0, added: 2 });
    expect(result.complete).toBe(true);
  });

  it('judges nothing by an empty answer where the engine has a certain call, as of a throwing provider', () => {
    // VS Code answers [] also when the provider throws: place_order's outgoing calls and main's
    // incoming calls came back empty although the engine has certain calls there.
    const MAIN_ITEM = item(APP, 'main', span(5, 0, 6, 32), span(5, 4, 5, 8));
    const result = mergeCallHierarchy(
      document(),
      exploration([], [PLACE_ORDER_ITEM], [PLACE_ORDER_ITEM, MAIN_ITEM]),
      OPTIONS,
    );
    expect(
      result.document.edges.some(
        (entry) => check(result.document, entry.source, entry.target) !== undefined,
      ),
    ).toBe(false);
    expect(result.counts).toEqual({ confirmed: 0, notReported: 0, resolved: 0, added: 0 });
    expect(result.complete).toBe(false);
    expect(result.silent).toBe(3);
    // An empty answer where the engine has no certain call is an answer: total calls subtotal
    // only, and an answer of none flags that call.
    const quiet = mergeCallHierarchy(
      document(),
      exploration(
        [call(PLACE_ORDER_ITEM, VALIDATE_ITEM, span(10, 12, 10, 20))],
        [PLACE_ORDER_ITEM],
      ),
      OPTIONS,
    );
    expect(quiet.silent).toBe(0);
    expect(quiet.complete).toBe(true);
    expect(check(quiet.document, PLACE_ORDER, TOTAL)).toBe('notReported');
  });

  it('judges each direction by its own answers, as for a recursive function', () => {
    // total as a recursive function: the engine has its self-call. Its outgoing answer came back
    // empty (a throwing provider), while its incoming answer reports the self-call and
    // place_order's call. The self-call names total as a caller, but it is no answer of total's
    // outgoing calls, so it judges neither of them.
    const base = document();
    const recursive: GraphDocument = {
      ...base,
      edges: [
        ...base.edges,
        {
          id: `e:calls:${TOTAL}->${TOTAL}`,
          kind: 'calls',
          source: TOTAL,
          target: TOTAL,
          confidence: 'certain',
          evidence: [{ file: PRICING, ...span(6, 11, 6, 52) }],
        },
      ],
    };
    const result = mergeCallHierarchy(
      recursive,
      exploration(
        [],
        [TOTAL_ITEM],
        [TOTAL_ITEM],
        [
          call(TOTAL_ITEM, TOTAL_ITEM, span(6, 11, 6, 16)),
          call(PLACE_ORDER_ITEM, TOTAL_ITEM, span(11, 13, 11, 24)),
        ],
      ),
      OPTIONS,
    );
    expect(result.silent).toBe(1);
    expect(result.complete).toBe(false);
    expect(result.counts).toEqual({ confirmed: 2, notReported: 0, resolved: 0, added: 0 });
    expect(check(result.document, TOTAL, SUBTOTAL)).toBeUndefined();
    expect(check(result.document, TOTAL, TOTAL)).toBe('confirmed');
    expect(check(result.document, PLACE_ORDER, TOTAL)).toBe('confirmed');
  });

  it('draws no callee outside the folder that matches no engine call, such as a builtin', () => {
    const result = mergeCallHierarchy(
      document(),
      exploration(
        [
          call(TOTAL_ITEM, ROUND_ITEM, span(6, 11, 6, 16)),
          call(TOTAL_ITEM, SUBTOTAL_ITEM, span(6, 17, 6, 25)),
        ],
        [TOTAL_ITEM],
      ),
      OPTIONS,
    );
    expect(result.notDrawn).toBe(1);
    expect(result.document.nodes).toHaveLength(document().nodes.length);
    expect(check(result.document, TOTAL, SUBTOTAL)).toBe('confirmed');
  });

  it('draws another target at an engine call site as a disagreement', () => {
    // The language server says validate(items) calls subtotal.
    const result = mergeCallHierarchy(
      document(),
      exploration([call(PLACE_ORDER_ITEM, SUBTOTAL_ITEM, span(10, 12, 10, 20))]),
      OPTIONS,
    );
    expect(edge(result.document, PLACE_ORDER, SUBTOTAL)?.props).toEqual({
      resolvedBy: 'languageServer',
    });
    expect(check(result.document, PLACE_ORDER, VALIDATE)).toBe('notReported');
    // A workspace function the document does not have, at the site of validate: no confirmation.
    const other = mergeCallHierarchy(
      document(),
      exploration([call(PLACE_ORDER_ITEM, GET_ITEM, span(10, 12, 10, 20))]),
      OPTIONS,
    );
    expect(check(other.document, PLACE_ORDER, VALIDATE)).toBe('notReported');
    expect(other.counts.added).toBe(1);
  });

  it('maps an item whose range starts at def, not at the decorator, and never to the function around it', () => {
    const base = document();
    // place_order as the engine has it with a decorator on the line before.
    const decorated: GraphDocument = {
      ...base,
      nodes: base.nodes.map((node) =>
        node.id === PLACE_ORDER && node.range !== undefined
          ? { ...node, range: { ...node.range, start: { line: 8, character: 0 } } }
          : node,
      ),
    };
    // The language server names it by 'def place_order' with a wider name range.
    const defItem = item(ORDERS, 'place_order', span(9, 0, 14, 41), span(9, 0, 9, 15));
    const nested = item(ORDERS, 'inner', span(10, 4, 11, 20), span(10, 8, 10, 13));
    const result = mergeCallHierarchy(
      decorated,
      exploration(
        [call(defItem, VALIDATE_ITEM, span(10, 12, 10, 20)), call(defItem, nested)],
        [defItem],
      ),
      OPTIONS,
    );
    expect(check(result.document, PLACE_ORDER, VALIDATE)).toBe('confirmed');
    const inner = result.document.nodes.find((node) => node.label === 'inner');
    expect(inner?.id.startsWith(LANGUAGE_SERVER_NODE_PREFIX)).toBe(true);
    expect(edge(result.document, PLACE_ORDER, inner?.id ?? '')).toBeDefined();
  });

  it('compares paths as the platform does', () => {
    const upper = (entry: HierarchyItem): HierarchyItem => ({
      ...entry,
      file: entry.file.toUpperCase(),
    });
    const result = mergeCallHierarchy(
      document(),
      exploration(
        [call(upper(PLACE_ORDER_ITEM), upper(VALIDATE_ITEM), span(10, 12, 10, 20))],
        [upper(PLACE_ORDER_ITEM)],
      ),
      { ...OPTIONS, platform: 'win32', inScope: (file) => isInside(ROOT, file, 'win32') },
    );
    expect(check(result.document, PLACE_ORDER, VALIDATE)).toBe('confirmed');
    expect(check(result.document, PLACE_ORDER, TOTAL)).toBe('notReported');
  });

  it('adds no node beyond the cap and says that the comparison is incomplete', () => {
    const nodes = document().nodes.length;
    const result = mergeCallHierarchy(document(), exploration(PLACE_ORDER_CALLS), {
      ...OPTIONS,
      maxNodes: nodes,
    });
    expect(result.complete).toBe(false);
    expect(result.document.nodes).toHaveLength(nodes);
    // Without the node of its target, the unresolved call stays as the engine left it.
    expect(check(result.document, PLACE_ORDER, POST)).toBeUndefined();
    expect(result.counts).toEqual({ confirmed: 4, notReported: 0, resolved: 0, added: 0 });
  });

  it('leaves the ghosts of a compared document out', () => {
    const base = document();
    const compared: GraphDocument = {
      ...base,
      edges: base.edges.map((entry) =>
        entry.source === PLACE_ORDER && entry.target === TOTAL
          ? { ...entry, change: 'deleted' as const }
          : entry,
      ),
    };
    const result = mergeCallHierarchy(
      compared,
      exploration([call(PLACE_ORDER_ITEM, CLIENT_ITEM, span(12, 13, 12, 19))]),
      OPTIONS,
    );
    expect(check(result.document, PLACE_ORDER, TOTAL)).toBeUndefined();
    expect(check(result.document, PLACE_ORDER, VALIDATE)).toBe('notReported');
  });

  it('merges into the engine document again when the comparison runs twice', () => {
    const first = mergeCallHierarchy(document(), exploration(PLACE_ORDER_CALLS), OPTIONS);
    const second = mergeCallHierarchy(first.document, exploration(PLACE_ORDER_CALLS), OPTIONS);
    expect(second.document).toEqual(first.document);
    expect(withoutComparison(first.document)).toEqual(document());
    // A document without a comparison comes back as it is.
    const plain = document();
    expect(withoutComparison(plain)).toBe(plain);
  });

  it('shortens the names of the nodes it adds and shows bidi controls as escapes', () => {
    const long = item(CLIENT, `${'x'.repeat(200)}\u202E`, span(9, 4, 10, 38), span(9, 8, 9, 11));
    const result = mergeCallHierarchy(
      document(),
      exploration([call(PLACE_ORDER_ITEM, long, span(13, 11, 13, 15))]),
      OPTIONS,
    );
    const added = result.document.nodes.find((node) =>
      node.id.startsWith(LANGUAGE_SERVER_NODE_PREFIX),
    );
    expect(added?.label).toHaveLength(MAX_LANGUAGE_SERVER_LABEL);
    expect(added?.label.endsWith('…')).toBe(true);
    const control = mergeCallHierarchy(
      document(),
      exploration([
        call(PLACE_ORDER_ITEM, { ...GET_ITEM, name: 'get\u202E' }, span(13, 11, 13, 15)),
      ]),
      OPTIONS,
    );
    const label = control.document.nodes.find((node) =>
      node.id.startsWith(LANGUAGE_SERVER_NODE_PREFIX),
    )?.label;
    expect(label).not.toContain('\u202E');
  });
});

describe('overlaps', () => {
  it('needs a shared character, and takes an empty span as the point where it lies', () => {
    expect(overlaps(span(1, 0, 1, 5), span(1, 4, 1, 8))).toBe(true);
    expect(overlaps(span(1, 0, 1, 5), span(1, 5, 1, 8))).toBe(false);
    expect(overlaps(span(1, 5, 1, 5), span(1, 0, 1, 5))).toBe(true);
    expect(overlaps(span(1, 0, 3, 0), span(2, 7, 2, 9))).toBe(true);
    expect(overlaps(span(2, 0, 2, 3), span(1, 0, 1, 9))).toBe(false);
  });
});
