// Documents for the graph model tests. The class anatomy comes from the engine's own snapshot of
// retrying_client.py (engine/tests/snapshots/test_class_anatomy), so the tests read what the
// engine really returns; the other views are small hand-written documents of the schema.
import type { Edge, GraphDocument, Node, ViewKind } from '../../../src/shared/generated/graph';
import placeOrder from '../../../engine/tests/snapshots/test_call_graph/place_order_both_2.json';
import retryingGet from '../../../engine/tests/snapshots/test_call_graph/retrying_client_get_both_2.json';
import cases from '../../../engine/tests/snapshots/test_class_anatomy/anatomy_cases.json';
import anatomy from '../../../engine/tests/snapshots/test_class_anatomy/retrying_client.json';
import classify from '../../../engine/tests/snapshots/test_control_flow/classify.json';
import dispatch from '../../../engine/tests/snapshots/test_control_flow/dispatch.json';
import retry from '../../../engine/tests/snapshots/test_control_flow/gateway-_request_with_retry.json';
import guarded from '../../../engine/tests/snapshots/test_control_flow/guarded.json';
import locked from '../../../engine/tests/snapshots/test_control_flow/locked.json';
import release from '../../../engine/tests/snapshots/test_control_flow/release.json';
import retryingModules from '../../../engine/tests/snapshots/test_module_graph/retrying_client.json';
import modules from '../../../engine/tests/snapshots/test_module_graph/ws_modgraph.json';
import shopDeleted from '../../../engine/tests/snapshots/test_module_graph/ws_modgraph_shop_deleted.json';

/** A fresh copy of python/classAnatomy for retrying_client.py, focused on RetryingClient.get. */
export function anatomyDocument(): GraphDocument {
  return structuredClone(anatomy) as unknown as GraphDocument;
}

/**
 * python/callGraph in both directions with k = 2 (engine/tests/snapshots/test_call_graph):
 * placeOrder for shop/orders.py's place_order (an unresolved client.post with type-aware
 * resolution off, the external package json, raises edges to ValueError), retryingGet for
 * RetryingClient.get of retrying_client.py.
 */
export function callGraphSnapshot(name: 'placeOrder' | 'retryingGet'): GraphDocument {
  const snapshots = { placeOrder, retryingGet };
  return structuredClone(snapshots[name]) as unknown as GraphDocument;
}

/** The node the language server adds for client.post in languageServerDocument(). */
export const LANGUAGE_SERVER_POST = 'ls:<fixtures>/python/ws_calls/shop/client.py:15:8';

/**
 * The place_order call graph after the host merged a comparison with the language server into it
 * (WP24, src/views/callHierarchyMerge.ts): validate confirmed, total not reported, client.post
 * resolved to a method the language server names, with its own inferred edge, and json found by
 * Jedi.
 */
export function languageServerDocument(): GraphDocument {
  const document = callGraphSnapshot('placeOrder');
  const marks: Readonly<Record<string, Edge['props']>> = {
    'e:calls:py:shop.orders.place_order->py:shop.pricing.validate': { languageServer: 'confirmed' },
    'e:calls:py:shop.orders.place_order->py:shop.pricing.total': { languageServer: 'notReported' },
    'e:calls:py:shop.orders.place_order->unresolved:py:shop.orders.place_order/client.post': {
      languageServer: 'resolved',
    },
    'e:calls:py:shop.orders.place_order->py:json': { resolvedBy: 'jedi' },
  };
  document.edges = document.edges.map((entry) => {
    const props = marks[entry.id];
    return props === undefined ? entry : { ...entry, props };
  });
  const file = '<fixtures>/python/ws_calls/shop/client.py';
  document.nodes.push({
    id: LANGUAGE_SERVER_POST,
    kind: 'method',
    label: 'post',
    range: { file, start: { line: 15, character: 4 }, end: { line: 16, character: 76 } },
    selectionRange: { file, start: { line: 15, character: 8 }, end: { line: 15, character: 12 } },
  });
  document.edges.push({
    id: `ls:calls:py:shop.orders.place_order->${LANGUAGE_SERVER_POST}`,
    kind: 'calls',
    source: 'py:shop.orders.place_order',
    target: LANGUAGE_SERVER_POST,
    confidence: 'inferred',
    props: { resolvedBy: 'languageServer' },
  });
  return document;
}

/**
 * python/controlFlow of the cfg_cases.py fixture (engine/tests/snapshots/test_control_flow):
 * classify (if, elif, else), dispatch (match), retry (Gateway._request_with_retry: a loop around
 * a try with a handler and a raise), guarded (try, except, finally), locked (with), release (a
 * loop with continue, break and finally).
 */
export function controlFlowSnapshot(
  name: 'classify' | 'dispatch' | 'retry' | 'guarded' | 'locked' | 'release',
): GraphDocument {
  const snapshots = { classify, dispatch, retry, guarded, locked, release };
  return structuredClone(snapshots[name]) as unknown as GraphDocument;
}

/**
 * python/moduleGraph (engine/tests/snapshots/test_module_graph): workspace for the ws_modgraph
 * fixture, focused on app.py (the shop package with a type-only import and a soft cycle through a
 * deferred import, the namespace package ring with the hard cycle ring.a → ring.b → ring.c →
 * ring.a, plugins with a dynamic, a computed and a missing import, and the external packages
 * json, os, requests, typing, ujson and importlib), retryingClient for retrying_client.py alone,
 * shopDeleted for the fixture compared with a base that still has the shop package, which app.py
 * still imports (the external py:shop added, the ghost py:shop~module around the deleted modules).
 */
export function moduleGraphSnapshot(
  name: 'workspace' | 'retryingClient' | 'shopDeleted',
): GraphDocument {
  const snapshots = { workspace: modules, retryingClient: retryingModules, shopDeleted };
  return structuredClone(snapshots[name]) as unknown as GraphDocument;
}

/** python/classAnatomy for anatomy_cases.py: nested functions and classes, MROs, context cards. */
export function anatomyCasesDocument(): GraphDocument {
  return structuredClone(cases) as unknown as GraphDocument;
}

/**
 * The control flow of RetryingClient._request_with_retry in the shape python/controlFlow returns
 * (WP08): a loop around a try whose return leaves the function, a handler that loops back, and a
 * raise after the loop. Every return and raise has an edge to an exit.
 */
export function controlFlowDocument(): GraphDocument {
  const at = (path: string): string => `${id('RetryingClient._request_with_retry')}@${path}`;
  const flow = (source: string, target: string, props?: Record<string, unknown>): Edge => ({
    ...edge('flow', at(source), at(target)),
    ...(props === undefined ? {} : { props }),
  });
  return documentOf(
    [
      node(at('entry'), 'entry', { label: 'def _request_with_retry(self, url)' }),
      node(at('body/0'), 'loop', { label: 'for attempt in range(self.max_retries)' }),
      node(at('body/0/body/0'), 'try', { label: 'try' }),
      node(at('body/0/body/0/body/0'), 'return', {
        label: 'return self._send(url)',
        props: { earlyExit: true },
      }),
      node(at('body/0/body/0/handler0'), 'handler', { label: 'except TimeoutError' }),
      node(at('body/0/body/0/handler0/0'), 'block', {
        label: 'self._log_retry(attempt)',
        props: { statements: 1 },
      }),
      node(at('body/1'), 'raise', { label: 'raise RuntimeError("retries exhausted")' }),
      node(at('exit'), 'exit', { label: 'exit' }),
      node(at('exception'), 'exit', { label: 'exceptional exit', props: { exceptional: true } }),
    ],
    [
      flow('entry', 'body/0'),
      flow('body/0', 'body/0/body/0', { branch: 'loopNext' }),
      flow('body/0/body/0', 'body/0/body/0/body/0'),
      {
        ...flow('body/0/body/0/body/0', 'body/0/body/0/handler0', {
          branch: 'exception',
          exceptional: true,
          text: 'TimeoutError',
        }),
        confidence: 'inferred',
      },
      flow('body/0/body/0/body/0', 'exit'),
      flow('body/0/body/0/handler0', 'body/0/body/0/handler0/0'),
      flow('body/0/body/0/handler0/0', 'body/0', { branch: 'back', back: true }),
      flow('body/0', 'body/1', { branch: 'loopDone' }),
      {
        ...flow('body/1', 'exception', {
          branch: 'exception',
          exceptional: true,
          text: 'RuntimeError',
        }),
        confidence: 'inferred',
      },
    ],
    'controlFlow',
  );
}

/** The id of a member of the fixture, e.g. id('RetryingClient.get'). */
export function id(name: string): string {
  return `py:retrying_client.${name}`;
}

/** A document of the view with nodes and edges that may break the schema (engine output is unchecked). */
export function documentOf(
  nodes: readonly unknown[],
  edges: readonly unknown[] = [],
  view: ViewKind = 'callGraph',
): GraphDocument {
  return {
    schemaVersion: 2,
    view,
    nodes: nodes as Node[],
    edges: edges as Edge[],
    diagnostics: [],
    meta: { engineVersion: '0.0.1', durationMs: 0 },
  };
}

export function node(
  nodeId: string,
  kind: Node['kind'],
  extra: Partial<Omit<Node, 'id' | 'kind'>> = {},
): Node {
  return { id: nodeId, kind, label: nodeId.split('.').at(-1) ?? nodeId, ...extra };
}

export function edge(
  kind: Edge['kind'],
  source: string,
  target: string,
  extra: Partial<Omit<Edge, 'kind' | 'source' | 'target'>> = {},
): Edge {
  return {
    id: `e:${kind}:${source}->${target}`,
    kind,
    source,
    target,
    confidence: 'certain',
    ...extra,
  };
}
