// Compared documents for the export tests: the fixtures with change statuses set, as the engine
// returns them when it compares with a base (ADR 016).
import type { Edge, GraphDocument, Node } from '../../../src/shared/generated/graph';
import classAnatomy from '../../../engine/tests/snapshots/test_fixture_retrying_client/class_anatomy.json';
import { edge, id } from '../graph/fixtures';

/** Sets the change status of the document's nodes and edges with the given ids. */
export function changed(
  document: GraphDocument,
  changes: Readonly<Record<string, NonNullable<Node['change']>>>,
): GraphDocument {
  const of = (item: Node | Edge): Node['change'] => changes[item.id] ?? item.change;
  return {
    ...document,
    nodes: document.nodes.map((item) => ({ ...item, change: of(item) })),
    edges: document.edges.map((item) => ({ ...item, change: of(item) })),
  };
}

/** A fresh copy of the engine's class anatomy of retrying_client.py (the golden files' fixture). */
export function fixtureAnatomy(): GraphDocument {
  return structuredClone(classAnatomy) as GraphDocument;
}

/**
 * The class anatomy of the fixture compared with a base: an added, a modified and a deleted
 * method, a base class modified in its formatting only, an added inheritance, a deleted read beside
 * an unchanged one and an inferred call beside a certain one.
 */
export function comparedAnatomy(): GraphDocument {
  const document = fixtureAnatomy();
  const deletedRead = edge('reads', id('RetryingClient.get'), id('BaseClient.session'), {
    change: 'deleted',
  });
  const inferredCall = edge('calls', id('RetryingClient.get'), id('BaseClient.__init__'), {
    confidence: 'inferred',
  });
  const nodes = document.nodes.map((item) =>
    item.id === id('BaseClient') ? { ...item, changeDetail: { formattingOnly: true } } : item,
  );
  return changed(
    { ...document, nodes, edges: [...document.edges, deletedRead, inferredCall] },
    {
      [id('RetryingClient.get')]: 'added',
      [id('RetryingClient._send')]: 'modified',
      [id('RetryingClient._log_retry')]: 'deleted',
      [id('BaseClient')]: 'modified',
      [`e:inherits:${id('RetryingClient')}->${id('BaseClient')}`]: 'added',
    },
  );
}
