import ELK from 'elkjs/lib/elk.bundled.js';
import { describe, expect, it } from 'vitest';
import type { GraphDocument } from '../../src/shared/generated/graph';
import example from '../../shared/examples/graph-class-anatomy.json';
import {
  GENERIC_MAX_WIDTH,
  GENERIC_MIN_WIDTH,
  GENERIC_NODE_HEIGHT,
  GENERIC_ROOT_ID,
  buildGeneric,
  estimateLabelWidth,
} from '../src/graph/elk/buildGeneric';
import { FAST_VARIANT_OPTIONS, layoutOptionsFor } from '../src/graph/elk/options';

function document(nodes: unknown[], edges: unknown[] = []): GraphDocument {
  return {
    schemaVersion: 2,
    view: 'callGraph',
    nodes: nodes as GraphDocument['nodes'],
    edges: edges as GraphDocument['edges'],
    diagnostics: [],
    meta: { engineVersion: '0.0.1', durationMs: 0 },
  };
}

const node = (id: string, label = id) => ({ id, kind: 'function', label });
const edge = (id: string, source: string, target: string) => ({
  id,
  kind: 'calls',
  source,
  target,
  confidence: 'certain',
});

describe('buildGeneric', () => {
  it('makes one box per node and one edge per edge, in document order', () => {
    const graph = buildGeneric(
      document(
        [node('py:m.b', 'b'), node('py:m.a', 'a')],
        [edge('e:calls:b->a', 'py:m.b', 'py:m.a'), edge('e:calls:a->a', 'py:m.a', 'py:m.a')],
      ),
    );
    expect(graph.id).toBe(GENERIC_ROOT_ID);
    expect(graph.children).toEqual([
      { id: 'py:m.b', width: GENERIC_MIN_WIDTH, height: GENERIC_NODE_HEIGHT },
      { id: 'py:m.a', width: GENERIC_MIN_WIDTH, height: GENERIC_NODE_HEIGHT },
    ]);
    expect(graph.edges).toEqual([
      { id: 'e:calls:b->a', sources: ['py:m.b'], targets: ['py:m.a'] },
      { id: 'e:calls:a->a', sources: ['py:m.a'], targets: ['py:m.a'] },
    ]);
    expect(graph.layoutOptions).toEqual(
      layoutOptionsFor('callGraph', { boxes: 2, ports: 0, edges: 2 }),
    );
  });

  it('sizes boxes by their label within limits', () => {
    expect(estimateLabelWidth('abcdefghij')).toBe(94);
    const graph = buildGeneric(
      document([node('a', 'x'.repeat(20)), node('b', 'x'.repeat(500)), node('c', '')]),
      (label) => label.length * 10,
    );
    expect(graph.children?.map((child) => child.width)).toEqual([
      200,
      GENERIC_MAX_WIDTH,
      GENERIC_MIN_WIDTH,
    ]);
  });

  it('leaves out what ELK would reject instead of failing the whole layout', () => {
    const graph = buildGeneric(
      document(
        [
          node('a'),
          node('a', 'duplicate'),
          { kind: 'function', label: 'no id' },
          { id: '', kind: 'function', label: 'empty id' },
          { id: 7, label: 'numeric id' },
          null,
          'text',
          { id: GENERIC_ROOT_ID, kind: 'module', label: 'root' },
          { id: 'b', kind: 'function' },
        ],
        [
          edge('e1', 'a', 'b'),
          edge('e1', 'b', 'a'),
          edge('a', 'a', 'b'),
          edge('e2', 'a', 'missing'),
          { id: 'e3', source: 'a' },
          null,
        ],
      ),
    );
    expect(graph.children?.map((child) => child.id)).toEqual(['a', 'b']);
    expect(graph.edges?.map((entry) => entry.id)).toEqual(['e1']);
  });

  it('uses the fast variant for a large document', () => {
    const many = Array.from({ length: 101 }, (_, index) => node(`n${index}`));
    expect(buildGeneric(document(many)).layoutOptions).toMatchObject(FAST_VARIANT_OPTIONS);
  });

  it('lays out the shared class anatomy example with ELK', async () => {
    const shared = example as unknown as GraphDocument;
    const graph = buildGeneric(shared);
    const result = await new ELK({ algorithms: ['layered'] }).layout(graph);
    expect(result.children).toHaveLength(shared.nodes.length);
    for (const child of result.children ?? []) {
      expect(Number.isFinite(child.x)).toBe(true);
      expect(Number.isFinite(child.y)).toBe(true);
    }
    expect(result.edges?.every((entry) => (entry.sections?.length ?? 0) > 0)).toBe(true);
  });
});
