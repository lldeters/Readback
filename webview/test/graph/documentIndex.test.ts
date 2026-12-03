import { describe, expect, it } from 'vitest';
import type { GraphDocument } from '../../../src/shared/generated/graph';
import {
  DocumentIndex,
  changeOf,
  edgeHasKind,
  edgePropsOf,
  hasKind,
  isChanged,
  propsOf,
} from '../../src/graph/documentIndex';
import { anatomyDocument, documentOf } from './fixtures';

describe('propsOf', () => {
  it('reads the props of a node typed by its kind', () => {
    const index = new DocumentIndex(anatomyDocument());
    const node = index.node('py:retrying_client.RetryingClient');
    expect(node && hasKind(node, 'class') ? propsOf(node)?.bases : undefined).toEqual([
      'BaseClient',
    ]);
    const attribute = index.node('py:retrying_client.RetryingClient.max_retries');
    expect(attribute && hasKind(attribute, 'attribute') ? propsOf(attribute) : undefined).toEqual(
      expect.objectContaining({ scope: 'class', default: '3', annotation: 'int' }),
    );
  });

  it('gives undefined for props that are absent or not an object', () => {
    const index = new DocumentIndex(
      documentOf([
        { id: 'a', kind: 'function', label: 'a' },
        { id: 'b', kind: 'function', label: 'b', props: ['x'] },
        { id: 'c', kind: 'function', label: 'c', props: null },
      ]),
    );
    for (const node of index.nodes) {
      expect(hasKind(node, 'function') ? propsOf(node) : 'other kind').toBeUndefined();
    }
  });

  it('reads the props of an edge typed by its kind', () => {
    const index = new DocumentIndex(anatomyDocument());
    const mutates = index.edges.find((edge) => edge.kind === 'mutates');
    expect(mutates && edgeHasKind(mutates, 'mutates') ? edgePropsOf(mutates) : undefined).toEqual({
      mutation: 'subscript',
    });
    const calls = index.edges.find((edge) => edge.kind === 'calls');
    expect(calls && edgeHasKind(calls, 'calls') ? edgePropsOf(calls) : 'missing').toBeUndefined();
  });
});

describe('DocumentIndex', () => {
  it('indexes the nodes of the class anatomy fixture with their parents and edges', () => {
    const index = new DocumentIndex(anatomyDocument());
    expect(index.focus).toBe('py:retrying_client.RetryingClient.get');
    expect(index.roots.map((node) => node.id)).toEqual([
      'py:retrying_client.BaseClient',
      'py:retrying_client.RetryingClient',
      'unresolved:py:retrying_client.RetryingClient.call_by_name/getattr(self, name)()',
    ]);
    expect(index.children('py:retrying_client.BaseClient').map((node) => node.label)).toEqual([
      'session',
      '__init__',
    ]);
    expect(index.parentOf('py:retrying_client.RetryingClient.get')).toBe(
      'py:retrying_client.RetryingClient',
    );
    expect(index.depth('py:retrying_client.RetryingClient.get')).toBe(1);
    expect(
      index.outgoing('py:retrying_client.RetryingClient.get').map((edge) => edge.kind),
    ).toEqual(['reads', 'calls', 'mutates']);
    expect(index.incoming('py:retrying_client.BaseClient.session')).toHaveLength(2);
    expect(index.compared).toBe(false);
  });

  it('lists descendants in document order, nested ones after their parent', () => {
    const index = new DocumentIndex(
      documentOf([
        { id: 'c', kind: 'class', label: 'C' },
        { id: 'c.m', kind: 'method', label: 'm', parent: 'c' },
        { id: 'c.n', kind: 'method', label: 'n', parent: 'c' },
        { id: 'c.m.f', kind: 'function', label: 'f', parent: 'c.m' },
      ]),
    );
    expect(index.descendants('c').map((node) => node.id)).toEqual(['c.m', 'c.m.f', 'c.n']);
    expect(index.ancestors('c.m.f')).toEqual(['c.m', 'c']);
  });

  it('leaves out what the engine should not have sent', () => {
    const index = new DocumentIndex(
      documentOf(
        [
          { id: 'a', kind: 'function', label: 'a' },
          { id: 'a', kind: 'function', label: 'duplicate' },
          { id: 'b', kind: 'no-such-kind', label: 'b' },
          { id: '', kind: 'function', label: 'empty' },
          { kind: 'function', label: 'no id' },
          { id: 'c', kind: 'function', label: 7 },
          null,
          'text',
        ],
        [
          { id: 'e1', kind: 'calls', source: 'a', target: 'c', confidence: 'certain' },
          { id: 'e1', kind: 'calls', source: 'c', target: 'a', confidence: 'certain' },
          { id: 'a', kind: 'calls', source: 'a', target: 'c', confidence: 'certain' },
          { id: 'e2', kind: 'calls', source: 'a', target: 'missing', confidence: 'certain' },
          { id: 'e3', kind: 'teleports', source: 'a', target: 'c', confidence: 'certain' },
          { id: 'e4', kind: 'calls', source: 'a', target: 'c', confidence: 'maybe' },
          [],
        ],
      ),
    );
    expect(index.nodes.map((node) => [node.id, node.label])).toEqual([
      ['a', 'a'],
      ['c', 'c'],
    ]);
    expect(index.edges.map((edge) => edge.id)).toEqual(['e1']);
  });

  it('ignores parents that are unknown, the node itself or close a cycle', () => {
    const index = new DocumentIndex(
      documentOf([
        { id: 'a', kind: 'class', label: 'a', parent: 'c' },
        { id: 'b', kind: 'class', label: 'b', parent: 'a' },
        { id: 'c', kind: 'class', label: 'c', parent: 'b' },
        { id: 'd', kind: 'class', label: 'd', parent: 'd' },
        { id: 'e', kind: 'class', label: 'e', parent: 'missing' },
      ]),
    );
    // The walk from a goes up through c and b, whose parent a closes the cycle: b loses it.
    expect(index.parentOf('a')).toBe('c');
    expect(index.parentOf('c')).toBe('b');
    expect(index.parentOf('b')).toBeUndefined();
    expect(index.roots.map((node) => node.id)).toEqual(['b', 'd', 'e']);
    expect(index.descendants('b').map((node) => node.id)).toEqual(['c', 'a']);
  });

  it('knows whether the document was compared', () => {
    const compared: GraphDocument = {
      ...documentOf([{ id: 'a', kind: 'function', label: 'a' }]),
      meta: { engineVersion: '0', durationMs: 0, baseRevision: 'abc' },
    };
    expect(new DocumentIndex(compared).compared).toBe(true);
    expect(
      new DocumentIndex(documentOf([{ id: 'a', kind: 'function', label: 'a', change: 'added' }]))
        .compared,
    ).toBe(true);
  });

  it('reads change statuses defensively', () => {
    expect(changeOf({ change: 'added' })).toBe('added');
    expect(changeOf({ change: 'renamed' as never })).toBeUndefined();
    expect(isChanged({ change: 'deleted' })).toBe(true);
    expect(isChanged({ change: 'unchanged' })).toBe(false);
    expect(isChanged({})).toBe(false);
  });
});
