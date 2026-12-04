// Aria labels of nodes and edges in English and German (P1-116), on the React Flow graph that
// toReactFlow() makes of the engine's class anatomy, of a control flow and of a module graph.
import * as l10n from '@vscode/l10n';
import ELK from 'elkjs/lib/elk.bundled.js';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../../l10n/bundle.l10n.de.json';
import type {
  EdgeKind,
  FlowBranch,
  GraphDocument,
  NodeKind,
} from '../../../src/shared/generated/graph';
import {
  IMPORT_FLAG_ORDER,
  changeText,
  confidenceText,
  cycleKindText,
  cycleMembershipText,
  cycleTitleText,
  edgeAriaLabel,
  externalGroupText,
  importFlagText,
  isImportCycle,
  edgeSentence,
  flowBranchText,
  flowEdgeLabel,
  nodeAriaLabel,
  nodeKindText,
  nodeText,
  removedLinesText,
} from '../../src/graph/aria';
import { deriveGraph, type DeriveInput } from '../../src/graph/derive';
import { buildLayoutInput } from '../../src/graph/elk/buildLayoutInput';
import { estimateTextWidth } from '../../src/graph/measure';
import { toReactFlow, type FlowGraph } from '../../src/graph/toReactFlow';
import { DEFAULT_FILTERS } from '../../src/state/viewState';
import { stripLayout } from '../../worker/layout.worker';
import { anatomyDocument, controlFlowDocument, id, node } from './fixtures';

afterEach(() => {
  l10n.config({ contents: {} });
});

const elk = new ELK();

async function flowOf(
  document: GraphDocument,
  overrides: Partial<Omit<DeriveInput, 'document'>> = {},
): Promise<FlowGraph> {
  const derived = deriveGraph({
    document,
    filters: DEFAULT_FILTERS,
    hops: 1,
    collapsed: {},
    maxNodes: 300,
    ...overrides,
  });
  const input = buildLayoutInput(derived, estimateTextWidth);
  return toReactFlow(input, stripLayout(await elk.layout(structuredClone(input.graph))));
}

function ariaOf(flow: FlowGraph, itemId: string): string | undefined {
  return [...flow.nodes, ...flow.edges].find((item) => item.id === itemId)?.ariaLabel;
}

const NODE_KINDS: NodeKind[] = [
  'package',
  'module',
  'class',
  'function',
  'method',
  'attribute',
  'property',
  'parameter',
  'variable',
  'statement',
  'query',
  'subquery',
  'cte',
  'table',
  'view',
  'column',
  'model',
  'source',
  'seed',
  'snapshot',
  'entry',
  'exit',
  'block',
  'condition',
  'loop',
  'try',
  'handler',
  'finally',
  'with',
  'match',
  'case',
  'return',
  'raise',
  'break',
  'continue',
  'external',
  'unresolved',
];
const EDGE_KINDS: EdgeKind[] = [
  'calls',
  'reads',
  'writes',
  'mutates',
  'inherits',
  'overrides',
  'imports',
  'depends_on',
  'lineage',
  'joins',
  'raises',
  'catches',
  'flow',
];
const BRANCHES: FlowBranch[] = [
  'true',
  'false',
  'loopNext',
  'loopDone',
  'loopElse',
  'case',
  'noMatch',
  'exception',
  'finallyThen',
  'back',
];

describe('aria labels', () => {
  it('names nodes and edges in English', async () => {
    const document = anatomyDocument();
    const get = document.nodes.find((candidate) => candidate.id === id('RetryingClient.get'));
    if (get !== undefined) {
      get.change = 'modified';
    }
    const flow = await flowOf(document);
    expect(ariaOf(flow, id('RetryingClient'))).toBe('Class RetryingClient');
    expect(
      ariaOf(
        flow,
        'unresolved:py:retrying_client.RetryingClient.call_by_name/getattr(self, name)()',
      ),
    ).toBe(
      'Unresolved target getattr(self, name)(), The target is looked up at run time with getattr.',
    );
    const get_ = id('RetryingClient.get');
    expect(ariaOf(flow, `e:calls:${get_}->${id('RetryingClient._request_with_retry')}`)).toBe(
      'get calls _request_with_retry',
    );
    expect(ariaOf(flow, `e:mutates:${get_}->${id('RetryingClient._cache')}`)).toBe(
      'get mutates _cache',
    );
    expect(ariaOf(flow, `e:inherits:${id('RetryingClient')}->${id('BaseClient')}`)).toBe(
      'RetryingClient inherits from BaseClient',
    );
    expect(
      ariaOf(
        flow,
        `e:calls:${id('RetryingClient.call_by_name')}->unresolved:py:retrying_client.RetryingClient.call_by_name/getattr(self, name)()`,
      ),
    ).toBe('call_by_name calls getattr(self, name)(), unresolved');
    expect(nodeAriaLabel(get ?? node('x', 'method'))).toBe('Method get, modified');
  });

  it('names collapsed groups, merged edges and control flow in English', async () => {
    const collapsed = await flowOf(anatomyDocument(), {
      collapsed: { [id('RetryingClient')]: true },
      anchor: id('BaseClient'),
    });
    expect(ariaOf(collapsed, id('RetryingClient'))).toBe('Class RetryingClient, 12 hidden nodes');
    const merged = collapsed.edges.find((candidate) => candidate.id.startsWith('#calls:'));
    expect(merged?.ariaLabel).toBe('RetryingClient calls __init__');
    const flow = await flowOf(controlFlowDocument());
    const at = (path: string): string => `${id('RetryingClient._request_with_retry')}@${path}`;
    expect(ariaOf(flow, at('body/0/body/0/body/0'))).toBe(
      'Return return self._send(url), early exit',
    );
    // The implicit exceptions of the try body are one edge from the try node.
    expect(ariaOf(flow, `#exception:${at('body/0/body/0')}->${at('body/0/body/0/handler0')}`)).toBe(
      'From try to except TimeoutError, exception: TimeoutError, inferred',
    );
    expect(edgeAriaLabel('a', 'b', { kind: 'calls', confidence: 'certain', count: 3 })).toBe(
      'a calls b, 3 edges',
    );
    expect(nodeAriaLabel(node('py:m.C', 'class'), { hidden: 1 })).toBe('Class C, 1 hidden node');
    expect(nodeAriaLabel(node('py:m.B.x', 'attribute'), { inheritedFrom: 'B' })).toBe(
      'Attribute x, inherited from B',
    );
  });

  it('names nodes and edges in German', async () => {
    l10n.config({ contents: german });
    const document = anatomyDocument();
    const cache = document.nodes.find((candidate) => candidate.id === id('RetryingClient._cache'));
    if (cache !== undefined) {
      cache.change = 'added';
    }
    const flow = await flowOf(document);
    expect(ariaOf(flow, id('RetryingClient'))).toBe('Klasse RetryingClient');
    expect(nodeAriaLabel(cache ?? node('x', 'attribute'))).toBe('Attribut _cache, hinzugefügt');
    const get = id('RetryingClient.get');
    expect(ariaOf(flow, `e:calls:${get}->${id('RetryingClient._request_with_retry')}`)).toBe(
      'get ruft _request_with_retry auf',
    );
    expect(ariaOf(flow, `e:inherits:${id('RetryingClient')}->${id('BaseClient')}`)).toBe(
      'RetryingClient erbt von BaseClient',
    );
    expect(edgeAriaLabel('a', 'b', { kind: 'reads', confidence: 'inferred', count: 2 })).toBe(
      'a liest b, abgeleitet, 2 Kanten',
    );
    expect(flowEdgeLabel('back', undefined)).toBe('zurück zur Schleife');
    expect(nodeAriaLabel(node('py:m.C', 'class'), { hidden: 4 })).toBe(
      'Klasse C, 4 ausgeblendete Knoten',
    );
  });

  it('has a distinct text for every kind and branch, in English and German', () => {
    // test/repo/l10n.test.ts checks that the German bundle translates every exported string.
    const texts = () => ({
      kinds: new Set(NODE_KINDS.map(nodeKindText)).size,
      edges: new Set(EDGE_KINDS.map((kind) => edgeSentence(kind, 'a', 'b'))).size,
      branches: new Set(BRANCHES.map(flowBranchText)).size,
      changes: new Set(['added', 'modified', 'deleted', 'unchanged'].map(changeText)).size,
      confidences: new Set(['certain', 'inferred', 'unresolved'].map(confidenceText)).size,
    });
    const expected = {
      kinds: NODE_KINDS.length,
      edges: EDGE_KINDS.length,
      branches: BRANCHES.length,
      changes: 4,
      confidences: 3,
    };
    expect(texts()).toEqual(expected);
    const english = NODE_KINDS.map(nodeKindText);
    l10n.config({ contents: german });
    expect(texts()).toEqual(expected);
    expect(NODE_KINDS.map(nodeKindText)).not.toEqual(english);
  });

  it('names the exits of a control flow and the base lines deleted at a place (WP22)', () => {
    const exit = node('py:m.f@exit', 'exit', { label: 'exit' });
    const exceptional = node('py:m.f@exception', 'exit', {
      label: 'exceptional exit',
      props: { exceptional: true },
    });
    expect([nodeText(exit), nodeText(exceptional)]).toEqual(['Exit', 'Exceptional exit']);
    // The localized name is the whole label, not "Exit exit".
    expect(nodeAriaLabel(exceptional)).toBe('Exceptional exit');
    const block = node('py:m.f@body/0', 'block', {
      label: 'x = 1',
      change: 'modified',
      props: { removedLines: 4 },
    });
    expect(removedLinesText(block)).toBe('4 lines removed');
    expect(nodeAriaLabel(block)).toBe('Block x = 1, modified, 4 lines removed');
    expect(removedLinesText({ ...block, props: { removedLines: 1 } })).toBe('1 line removed');
    for (const removedLines of [0, -1, 1.5, '3']) {
      expect(removedLinesText({ ...block, props: { removedLines } })).toBeUndefined();
    }
    expect(removedLinesText(node('py:m.f', 'function', { props: {} }))).toBeUndefined();
    expect(nodeText(node('py:m.f', 'function'))).toBe('f');

    l10n.config({ contents: german });
    expect([nodeText(exit), nodeText(exceptional)]).toEqual([
      german.Exit,
      german['Exceptional exit'],
    ]);
    expect(removedLinesText(block)).toBe(german['{count} lines removed'].replace('{count}', '4'));
    expect(removedLinesText({ ...block, props: { removedLines: 1 } })).toBe(
      german['1 line removed'],
    );
  });

  it('names import flags, external groups and import cycles of the module graph (WP22)', () => {
    const texts = () => ({
      flags: new Set(IMPORT_FLAG_ORDER.map(importFlagText)).size,
      groups: new Set(['stdlib', 'thirdParty'].map(externalGroupText)).size,
      cycles: new Set(['hard', 'soft'].map(cycleKindText)).size,
    });
    expect(IMPORT_FLAG_ORDER).toEqual([
      'typeOnly',
      'deferred',
      'conditional',
      'lazy',
      'star',
      'dynamic',
    ]);
    expect(texts()).toEqual({ flags: 6, groups: 2, cycles: 2 });
    const hard = { index: 0, kind: 'hard' } as const;
    const soft = { index: 4, kind: 'soft' } as const;
    expect(cycleMembershipText(hard)).toBe('part of import cycle 1');
    expect(cycleTitleText(soft)).toBe('Import cycle 5 through deferred or type-only imports');
    expect(
      edgeAriaLabel('a', 'b', {
        kind: 'imports',
        confidence: 'inferred',
        change: 'added',
        importFlags: ['deferred', 'dynamic'],
        cycle: soft,
        count: 1,
      }),
    ).toBe(
      'a imports b, inside a function, dynamic, inferred, added, part of import cycle 5 through deferred or type-only imports',
    );
    expect(nodeAriaLabel(node('py:p', 'package', { label: 'p', props: { namespace: true } }))).toBe(
      'Package p, namespace package',
    );
    for (const value of [
      { index: -1, kind: 'hard' },
      { index: 1.5, kind: 'hard' },
      { index: 1, kind: 'other' },
      { index: '1', kind: 'soft' },
      null,
      'hard',
    ]) {
      expect(isImportCycle(value)).toBe(false);
    }
    expect(isImportCycle(hard)).toBe(true);

    l10n.config({ contents: german });
    expect(texts()).toEqual({ flags: 6, groups: 2, cycles: 2 });
    expect(cycleMembershipText(hard)).toBe(
      german['part of import cycle {number}'].replace('{number}', '1'),
    );
    expect(cycleTitleText(hard)).toBe(german['Import cycle {number}'].replace('{number}', '1'));
    expect(externalGroupText('thirdParty')).toBe(german['third party']);
    expect(
      nodeAriaLabel(node('py:shop', 'module', { label: 'shop', props: { packageInit: true } })),
    ).toBe(`${german.Module} shop, ${german["the package's __init__.py"]}`);
  });

  it('falls back to the code for kinds this page does not know', () => {
    expect(nodeKindText('newKind')).toBe('newKind');
    expect(edgeSentence('newKind', 'a', 'b')).toBe('From a to b');
    expect(flowBranchText('newBranch')).toBe('newBranch');
    expect(flowEdgeLabel(undefined, 'pattern')).toBe('pattern');
    expect(flowEdgeLabel(undefined, undefined)).toBe('');
    expect(importFlagText('newFlag')).toBe('newFlag');
    expect(externalGroupText('newGroup')).toBe('newGroup');
    expect(cycleKindText('newKind')).toBe('newKind');
  });
});
