// Documents for the graph model tests. The class anatomy comes from the engine's own snapshot of
// retrying_client.py (engine/tests/snapshots/test_class_anatomy), so the tests read what the
// engine really returns; the other views are small hand-written documents of the schema.
import type { Edge, GraphDocument, Node, ViewKind } from '../../../src/shared/generated/graph';
import anatomy from '../../../engine/tests/snapshots/test_class_anatomy/retrying_client.json';

/** A fresh copy of python/classAnatomy for retrying_client.py, focused on RetryingClient.get. */
export function anatomyDocument(): GraphDocument {
  return structuredClone(anatomy) as unknown as GraphDocument;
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
