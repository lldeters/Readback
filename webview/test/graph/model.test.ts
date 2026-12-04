// The graph model on the engine's real class anatomy of retrying_client.py: filters (P1-105,
// P1-106, P1-109), focus mode (P1-107), search (P1-104) and the derived edges.
import { describe, expect, it } from 'vitest';
import type { GraphDocument } from '../../../src/shared/generated/graph';
import { deriveGraph, type DeriveInput } from '../../src/graph/derive';
import { DocumentIndex, edgePropsOf, propsOf } from '../../src/graph/documentIndex';
import { nameVisibility, visibilityOf } from '../../src/graph/filters';
import { withinHops } from '../../src/graph/focus';
import { searchNodes } from '../../src/graph/search';
import { DEFAULT_FILTERS, type ViewFilters } from '../../src/state/viewState';
import { anatomyDocument, documentOf, edge, id, node } from './fixtures';

const UNRESOLVED =
  'unresolved:py:retrying_client.RetryingClient.call_by_name/getattr(self, name)()';

function derive(
  overrides: Partial<Omit<DeriveInput, 'filters'>> & { filters?: Partial<ViewFilters> } = {},
) {
  const { filters, ...rest } = overrides;
  return deriveGraph({
    document: anatomyDocument(),
    hops: 1,
    collapsed: {},
    maxNodes: 300,
    ...rest,
    filters: { ...DEFAULT_FILTERS, ...filters },
  });
}

/** The labels of the drawn nodes. */
function labels(graph: ReturnType<typeof deriveGraph>): string[] {
  return graph.nodes.map((shown) => shown.label);
}

const ALL = [
  'BaseClient',
  'session',
  '__init__',
  'RetryingClient',
  'max_retries',
  '_timeout',
  '_cache',
  '__init__',
  'timeout',
  'get',
  '_request_with_retry',
  '_send',
  '_log_retry',
  'call_by_name',
  'getattr(self, name)()',
];

describe('visibility', () => {
  it('follows the schema: dunder, private (name-mangled included) and public', () => {
    expect(nameVisibility('__init__')).toBe('dunder');
    expect(nameVisibility('__mangled')).toBe('private');
    expect(nameVisibility('_cache')).toBe('private');
    expect(nameVisibility('get')).toBe('public');
    expect(nameVisibility('____')).toBe('private');
  });

  it('reads FunctionProps.visibility and the names of other members', () => {
    const index = new DocumentIndex(anatomyDocument());
    const visibility = (name: string) => {
      const member = index.node(id(name));
      return member === undefined ? 'missing' : visibilityOf(member);
    };
    expect(visibility('RetryingClient.__init__')).toBe('dunder');
    expect(visibility('RetryingClient._send')).toBe('private');
    expect(visibility('RetryingClient._timeout')).toBe('private');
    expect(visibility('RetryingClient.timeout')).toBe('public');
    expect(visibility('RetryingClient')).toBeUndefined();
  });
});

describe('filters', () => {
  it('shows everything by default', () => {
    const graph = derive();
    expect(labels(graph)).toEqual(ALL);
    expect(graph.edges.map((shown) => shown.id)).toEqual(
      new DocumentIndex(anatomyDocument()).edges.map((shown) => shown.id),
    );
    // 15 nodes and RetryingClient's inherited row of session.
    expect(graph.size).toEqual({ total: 16, shown: 16, maxNodes: 300, warning: false });
  });

  it('hides and restores _-prefixed members and their edges (P1-105)', () => {
    const hidden = derive({ filters: { showPrivate: false } });
    expect(labels(hidden)).toEqual([
      'BaseClient',
      'session',
      '__init__',
      'RetryingClient',
      'max_retries',
      '__init__',
      'timeout',
      // get stays: it is the symbol the view was opened for.
      'get',
      'call_by_name',
      'getattr(self, name)()',
    ]);
    expect(hidden.edges.some((shown) => shown.target === id('RetryingClient._cache'))).toBe(false);
    expect(labels(derive({ filters: { showPrivate: true } }))).toEqual(ALL);
  });

  it('hides and restores __dunder__ members (P1-105)', () => {
    const hidden = derive({ filters: { showDunder: false } });
    expect(labels(hidden)).not.toContain('__init__');
    expect(labels(hidden)).toContain('_send');
    expect(hidden.edges.some((shown) => shown.kind === 'overrides')).toBe(false);
    expect(labels(derive({ filters: { showDunder: true } }))).toEqual(ALL);
  });

  it('never hides the symbol the view was opened for, nor its containers', () => {
    const graph = derive({
      filters: { showPrivate: false },
      anchor: id('RetryingClient._send'),
    });
    expect(labels(graph)).toContain('_send');
    expect(labels(graph)).not.toContain('_log_retry');
  });

  it('hides edges of hidden kinds', () => {
    const graph = derive({ filters: { hiddenEdgeKinds: ['reads', 'writes'] } });
    expect(new Set(graph.edges.map((shown) => shown.kind))).toEqual(
      new Set(['inherits', 'overrides', 'calls', 'mutates']),
    );
    expect(labels(graph)).toEqual(ALL);
  });

  it("'certain only' hides the inferred and unresolved edges and the placeholders (P1-109)", () => {
    const document = anatomyDocument();
    document.edges.push(
      edge('calls', id('RetryingClient.get'), id('RetryingClient._send'), {
        confidence: 'inferred',
      }),
    );
    const all = derive({ document });
    expect(all.edges.map((shown) => shown.confidence)).toContain('inferred');
    expect(all.edges.map((shown) => shown.confidence)).toContain('unresolved');
    const certain = derive({ document, filters: { minConfidence: 'certain' } });
    expect(new Set(certain.edges.map((shown) => shown.confidence))).toEqual(new Set(['certain']));
    expect(labels(certain)).not.toContain('getattr(self, name)()');
    const inferred = derive({ document, filters: { minConfidence: 'inferred' } });
    expect(new Set(inferred.edges.map((shown) => shown.confidence))).toEqual(
      new Set(['certain', 'inferred']),
    );
  });

  it('shows the changed nodes plus their neighbors within k hops (P1-106)', () => {
    const document: GraphDocument = {
      ...anatomyDocument(),
      meta: { engineVersion: '0', durationMs: 0, baseRevision: 'abc123' },
    };
    for (const member of document.nodes) {
      member.change = member.id === id('RetryingClient._send') ? 'modified' : 'unchanged';
    }
    const one = derive({ document, hops: 1, filters: { changedOnly: true }, anchor: undefined });
    expect(one.changedOnly).toBe(true);
    // _send, what it reads and who calls it, with their cards; the focus get stays too.
    expect(labels(one)).toEqual([
      'BaseClient',
      'session',
      'RetryingClient',
      '_timeout',
      'get',
      '_request_with_retry',
      '_send',
    ]);
    const two = derive({ document, hops: 2, filters: { changedOnly: true } });
    expect(labels(two)).toEqual(
      expect.arrayContaining(['_log_retry', 'max_retries', '__init__', 'timeout']),
    );
    // Off again: everything.
    expect(labels(derive({ document, filters: { changedOnly: false } }))).toEqual(ALL);
  });

  it('ignores the changed-nodes filter for a document without a base', () => {
    const graph = derive({ filters: { changedOnly: true } });
    expect(graph.changedOnly).toBe(false);
    expect(labels(graph)).toEqual(ALL);
  });
});

describe('focus mode', () => {
  it('k=1 on get shows get, _request_with_retry and _cache in their card (P1-107)', () => {
    const graph = derive({ focus: id('RetryingClient.get'), hops: 1 });
    expect(graph.focus).toBe(id('RetryingClient.get'));
    expect(labels(graph)).toEqual(['RetryingClient', '_cache', 'get', '_request_with_retry']);
    expect(graph.edges.map((shown) => shown.kind)).toEqual(['reads', 'calls', 'mutates']);
  });

  it('k=2 reaches the callees of _request_with_retry', () => {
    const graph = derive({ focus: id('RetryingClient.get'), hops: 2 });
    expect(labels(graph)).toEqual([
      'RetryingClient',
      'max_retries',
      '_cache',
      // It writes _cache.
      '__init__',
      'get',
      '_request_with_retry',
      '_send',
      '_log_retry',
    ]);
  });

  it('a focused class keeps its members', () => {
    const graph = derive({ focus: id('BaseClient'), hops: 1, anchor: id('BaseClient') });
    expect(labels(graph)).toEqual(
      expect.arrayContaining(['BaseClient', 'session', '__init__', 'RetryingClient', '_send']),
    );
    expect(labels(graph)).not.toContain('get');
  });

  it('is off for an unknown node', () => {
    const graph = derive({ focus: 'py:nowhere.f' });
    expect(graph.focus).toBeUndefined();
    expect(labels(graph)).toEqual(ALL);
  });

  it('walks edges in both directions, one hop per round', () => {
    const edges = [edge('calls', 'a', 'b'), edge('calls', 'c', 'b'), edge('calls', 'c', 'd')];
    expect([...withinHops(['a'], 0, edges)]).toEqual(['a']);
    expect([...withinHops(['a'], 1, edges)]).toEqual(['a', 'b']);
    expect([...withinHops(['a'], 2, edges)]).toEqual(['a', 'b', 'c']);
    expect([...withinHops(['a'], 10, edges)]).toEqual(['a', 'b', 'c', 'd']);
  });
});

describe('derived edges', () => {
  it('end at a collapsed group and merge, keeping the surest confidence', () => {
    const graph = derive({ collapsed: { [id('RetryingClient')]: true } });
    // The dynamic call's placeholder, which only call_by_name reaches, hides with the card.
    expect(labels(graph)).toEqual(['BaseClient', 'session', '__init__', 'RetryingClient']);
    expect(graph.collapsed.get(id('RetryingClient'))).toBe(12);
    expect(graph.shownAs.get(id('RetryingClient._send'))).toBe(id('RetryingClient'));
    expect(
      graph.edges.map((shown) => [
        shown.id,
        shown.kind,
        shown.source,
        shown.target,
        shown.edges.length,
      ]),
    ).toEqual([
      [
        'e:writes:py:retrying_client.BaseClient.__init__->py:retrying_client.BaseClient.session',
        'writes',
        id('BaseClient.__init__'),
        id('BaseClient.session'),
        1,
      ],
      [
        'e:inherits:py:retrying_client.RetryingClient->py:retrying_client.BaseClient',
        'inherits',
        id('RetryingClient'),
        id('BaseClient'),
        1,
      ],
      [
        `#overrides:${id('RetryingClient')}->${id('BaseClient.__init__')}`,
        'overrides',
        id('RetryingClient'),
        id('BaseClient.__init__'),
        1,
      ],
      [
        `#calls:${id('RetryingClient')}->${id('BaseClient.__init__')}`,
        'calls',
        id('RetryingClient'),
        id('BaseClient.__init__'),
        1,
      ],
      [
        `#reads:${id('RetryingClient')}->${id('BaseClient.session')}`,
        'reads',
        id('RetryingClient'),
        id('BaseClient.session'),
        1,
      ],
    ]);
    // A rerouted edge keeps its confidence.
    const reads = graph.edges.at(-1);
    expect(reads?.confidence).toBe(reads?.edges[0]?.confidence);
  });

  it('let the size policy collapse cards with placeholders of their own (tkinter)', () => {
    // 40 mixin classes whose 5 methods each read self.tk, which none assigns: one placeholder per
    // method and expression, all without a parent, as the class anatomy draws them.
    const nodes = [];
    const edges = [];
    for (let card = 0; card < 40; card++) {
      const cls = `py:tk.Mixin${String(card)}`;
      nodes.push(node(cls, 'class'));
      for (let method = 0; method < 5; method++) {
        const member = `${cls}.m${String(method)}`;
        const placeholder = `unresolved:${member}/self.tk`;
        nodes.push(node(member, 'method', { parent: cls }));
        nodes.push(
          node(placeholder, 'unresolved', {
            label: 'self.tk',
            reason: 'self.tk is never assigned.',
            props: { reasonCode: 'never-assigned', args: { attribute: 'tk' } },
          }),
        );
        edges.push(edge('reads', member, placeholder, { confidence: 'unresolved' }));
      }
    }
    const graph = deriveGraph({
      document: documentOf(nodes, edges, 'classAnatomy'),
      hops: 1,
      collapsed: {},
      maxNodes: 100,
      filters: DEFAULT_FILTERS,
    });
    expect(graph.size.total).toBe(440);
    expect(graph.size.shown).toBeLessThanOrEqual(100);
    expect(graph.nodes.length).toBeLessThanOrEqual(100);
  });

  it('hide a placeholder that only the members of a collapsed card reach', () => {
    const graph = derive({ collapsed: { [id('RetryingClient')]: true } });
    expect(graph.shownAs.get(UNRESOLVED)).toBe(id('RetryingClient'));
    const open = derive({});
    expect(open.shownAs.get(UNRESOLVED)).toBe(UNRESOLVED);
  });

  it('merge parallel edges into one with the surest confidence and a common change', () => {
    const document = documentOf(
      [
        node('c', 'class'),
        node('c.a', 'method', { parent: 'c' }),
        node('c.b', 'method', { parent: 'c' }),
        node('f', 'function'),
      ],
      [
        edge('calls', 'f', 'c.a', { confidence: 'inferred', change: 'added' }),
        edge('calls', 'f', 'c.b', { confidence: 'certain', change: 'unchanged' }),
        edge('calls', 'c.a', 'c.b'),
        edge('calls', 'f', 'f'),
      ],
    );
    const graph = deriveGraph({
      document,
      filters: DEFAULT_FILTERS,
      hops: 1,
      collapsed: { c: true },
      maxNodes: 300,
    });
    expect(graph.edges).toEqual([
      {
        id: '#calls:f->c',
        kind: 'calls',
        source: 'f',
        target: 'c',
        confidence: 'certain',
        change: 'modified',
        edges: [document.edges[0], document.edges[1]],
      },
      // A recursive call stays a self-loop; the call inside the collapsed class disappears.
      {
        id: 'e:calls:f->f',
        kind: 'calls',
        source: 'f',
        target: 'f',
        confidence: 'certain',
        edges: [document.edges[3]],
      },
    ]);
  });
});

describe('display-safe texts', () => {
  it('escapes bidirectional controls in labels and texts, never in ids (Trojan Source)', () => {
    const trojan = 'if access_level != "user\u202E \u2066# Check if admin\u2069 \u2066"';
    const placeholder = 'unresolved:py:m.f/handlers["\u202E"]';
    const index = new DocumentIndex(
      documentOf(
        [
          node('py:m.f@body/0', 'condition', { label: trojan }),
          node('py:m.f@body/1', 'block', { label: 'x' }),
          node(placeholder, 'unresolved', {
            label: 'handlers["\u202E"]',
            reason: 'handlers["\u202E"] is looked up',
            props: { reasonCode: 'subscript-call', expression: 'handlers["\u202E"]' },
          }),
        ],
        [
          edge('flow', 'py:m.f@body/0', 'py:m.f@body/1', {
            props: { branch: 'true', text: 'case "\u2067x"' },
          }),
        ],
        'controlFlow',
      ),
    );
    expect(index.node('py:m.f@body/0')?.label).toBe(
      'if access_level != "user⟨U+202E⟩ ⟨U+2066⟩# Check if admin⟨U+2069⟩ ⟨U+2066⟩"',
    );
    const unresolved = index.node(placeholder);
    expect(unresolved?.id).toBe(placeholder);
    expect([unresolved?.label, unresolved?.reason]).toEqual([
      'handlers["⟨U+202E⟩"]',
      'handlers["⟨U+202E⟩"] is looked up',
    ]);
    expect(unresolved === undefined ? undefined : propsOf(unresolved)).toMatchObject({
      expression: 'handlers["⟨U+202E⟩"]',
    });
    const [flow] = index.edges;
    expect(flow === undefined ? undefined : edgePropsOf(flow)).toMatchObject({
      text: 'case "⟨U+2067⟩x"',
    });
    // Untouched nodes stay the engine's objects.
    expect(index.node('py:m.f@body/1')).toBe(index.document.nodes[1]);
  });
});

describe('search', () => {
  const index = new DocumentIndex(anatomyDocument());

  it('typing _send matches exactly one node (P1-104)', () => {
    expect(searchNodes(index, '_send').map((match) => match.nodeId)).toEqual([
      id('RetryingClient._send'),
    ]);
  });

  it('orders exact, case-insensitive, prefix, word-start and substring matches', () => {
    const document = documentOf(
      ['xget', 'get_all', 'Get', 'fetch_get', 'get', 'target', 'getAll', 'widgetGet'].map((label) =>
        node(`py:m.${label}`, 'function', { label }),
      ),
    );
    const matches = searchNodes(new DocumentIndex(document), 'get');
    expect(matches.map((match) => [match.text, match.rank, match.start])).toEqual([
      ['get', 'exact', 0],
      ['Get', 'exactIgnoringCase', 0],
      ['getAll', 'prefix', 0],
      ['get_all', 'prefix', 0],
      ['fetch_get', 'wordStart', 6],
      ['widgetGet', 'wordStart', 6],
      ['xget', 'substring', 1],
      ['target', 'substring', 3],
    ]);
  });

  it('ranks the retry members by how the query meets their names', () => {
    expect(searchNodes(index, 'retry').map((match) => match.text)).toEqual([
      'RetryingClient',
      '_log_retry',
      '_request_with_retry',
    ]);
  });

  it('matches qualified names for a query with a dot', () => {
    expect(searchNodes(index, 'RetryingClient.__init__').map((match) => match.nodeId)).toEqual([
      id('RetryingClient.__init__'),
    ]);
    expect(searchNodes(index, 'client.__').map((match) => match.text)).toEqual([
      'BaseClient.__init__',
      'RetryingClient.__init__',
    ]);
  });

  it('does not repeat a qualified label of the call graph', () => {
    const document = documentOf([
      node('py:m.Service', 'class', { label: 'Service' }),
      node('py:m.Service.nested', 'method', { label: 'Service.nested', parent: 'py:m.Service' }),
      node('py:m.Service.nested.inner', 'function', {
        label: 'Service.nested.inner',
        parent: 'py:m.Service.nested',
      }),
    ]);
    const [match] = searchNodes(new DocumentIndex(document), 'Service.nested.inner');
    expect(match).toMatchObject({
      nodeId: 'py:m.Service.nested.inner',
      text: 'Service.nested.inner',
      rank: 'exact',
      start: 0,
    });
  });

  it('reports offsets in the label when lowercasing changes its length', () => {
    // İ (U+0130), valid in Python identifiers, lowercases to i and a combining dot.
    const document = documentOf(
      ['İstanbul_stan', 'İx', '𝐀get', 'İSTANBUL'].map((label, position) =>
        node(`py:m.f${String(position)}`, 'function', { label }),
      ),
    );
    const search = (query: string) =>
      searchNodes(new DocumentIndex(document), query).map((match) => [
        match.text,
        match.rank,
        match.start,
        match.length,
      ]);
    expect(search('stan')).toEqual([
      ['İstanbul_stan', 'wordStart', 9, 4],
      ['İSTANBUL', 'substring', 1, 4],
    ]);
    expect(search('x')).toEqual([['İx', 'substring', 1, 1]]);
    // The whole İ is highlighted when the query covers its lowercase form.
    expect(search('İs')).toEqual([
      ['İSTANBUL', 'prefix', 0, 2],
      ['İstanbul_stan', 'prefix', 0, 2],
    ]);
    // A letter outside the Basic Multilingual Plane before 'get' is no word boundary.
    expect(search('get')).toEqual([['𝐀get', 'substring', 2, 3]]);
  });

  it('ignores blank queries and honors the limit', () => {
    expect(searchNodes(index, '  ')).toEqual([]);
    expect(searchNodes(index, 'e', 2)).toHaveLength(2);
  });
});
