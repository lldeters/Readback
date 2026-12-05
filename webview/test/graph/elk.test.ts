// The view builders (WP20, D12) on the engine's real class anatomy and on documents in the shape of
// the other views: cards with one fixed port per side and row whose ids are the handle ids
// (P1-059), the docking of each edge kind, control flow with one terminal per return and raise,
// the flat and nested module graph, and ELK layout snapshots ($H stripped) of each view.
import ELK from 'elkjs/lib/elk.bundled.js';
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import { describe, expect, it } from 'vitest';
import type { GraphDocument, Node } from '../../../src/shared/generated/graph';
import { deriveGraph, type DeriveInput } from '../../src/graph/derive';
import { ROW_HEIGHT } from '../../src/graph/elk/buildClassAnatomy';
import { buildLayoutInput, type LayoutInputOptions } from '../../src/graph/elk/buildLayoutInput';
import {
  MAX_EXTERNAL_NAMES,
  NAME_CHROME_WIDTH,
  TOGGLE_WIDTH,
  moreNamesText,
} from '../../src/graph/elk/buildModuleGraph';
import { CHANGE_MARK_WIDTH, NOTE_GAP } from '../../src/graph/cardContent';
import {
  BOX_CHROME_WIDTH,
  BOX_HEIGHT,
  BOX_MAX_WIDTH,
  BOX_PADDING,
  REASON_LINE_HEIGHT,
  ROOT_ID,
  wrapText,
} from '../../src/graph/elk/boxes';
import { FLOW_SHAPE_SIZES, flowBox } from '../../src/graph/elk/buildControlFlow';
import type {
  BoxModel,
  CardSection,
  ClassCardModel,
  EdgeModel,
  LayoutInput,
} from '../../src/graph/elk/layoutModel';
import {
  FAST_VARIANT_OPTIONS,
  MAX_NESTED_BOXES,
  NESTED_LAYOUT_OPTIONS,
} from '../../src/graph/elk/options';
import { estimateTextWidth } from '../../src/graph/measure';
import { toReactFlow, type GraphNode } from '../../src/graph/toReactFlow';
import { DEFAULT_FILTERS, layoutCacheKey } from '../../src/state/viewState';
import { stripLayout } from '../../worker/layout.worker';
import {
  anatomyCasesDocument,
  anatomyDocument,
  controlFlowDocument,
  documentOf,
  edge,
  id,
  moduleGraphSnapshot,
  node,
} from './fixtures';

const elk = new ELK();

function build(
  document: GraphDocument,
  overrides: Partial<Omit<DeriveInput, 'document'>> = {},
  options: LayoutInputOptions = {},
): LayoutInput {
  const derived = deriveGraph({
    document,
    filters: DEFAULT_FILTERS,
    hops: 1,
    collapsed: {},
    maxNodes: 300,
    ...overrides,
  });
  return buildLayoutInput(derived, estimateTextWidth, options);
}

/** ELK's layout of the input as the worker returns it: without $H and layout options. */
async function layOut(input: LayoutInput): Promise<ElkNode> {
  return stripLayout(await elk.layout(structuredClone(input.graph)));
}

function card(input: LayoutInput, cardId: string): ClassCardModel {
  const box = input.boxes.find((candidate) => candidate.id === cardId);
  if (box?.type !== 'classCard') {
    throw new Error(`${cardId} is not a card`);
  }
  return box;
}

/** Each section as its kind (and group) with the labels of its rows. */
function sectionsOf(model: ClassCardModel): [string, string[]][] {
  return model.sections.map((section: CardSection) => [
    section.group === undefined ? section.kind : `${section.kind}:${section.group}`,
    section.rows.map((row) => `${'  '.repeat(row.depth)}${row.node.label}`),
  ]);
}

function elkEdge(input: LayoutInput, edgeId: string): ElkExtendedEdge | undefined {
  return input.graph.edges?.find((candidate) => candidate.id === edgeId);
}

/** Every id of an ELK graph: nodes, ports and edges at every level. */
function elkIds(graph: ElkNode): string[] {
  const ids: string[] = [];
  const visit = (current: ElkNode): void => {
    ids.push(current.id);
    ids.push(...(current.ports ?? []).map((port) => port.id));
    ids.push(...(current.edges ?? []).map((candidate) => candidate.id));
    for (const child of current.children ?? []) {
      visit(child);
    }
  };
  visit(graph);
  return ids;
}

const UNRESOLVED =
  'unresolved:py:retrying_client.RetryingClient.call_by_name/getattr(self, name)()';

describe('class anatomy', () => {
  it('builds a card per class with its members in sections', () => {
    const input = build(anatomyDocument());
    expect(input.boxes.map((box) => [box.type, box.id])).toEqual([
      ['classCard', id('BaseClient')],
      ['classCard', id('RetryingClient')],
      ['function', UNRESOLVED],
    ]);
    const retrying = card(input, id('RetryingClient'));
    expect(retrying.bases).toEqual(['BaseClient']);
    expect(retrying.decorators).toEqual([]);
    expect(sectionsOf(retrying)).toEqual([
      ['classAttributes', ['max_retries']],
      ['instanceAttributes', ['_timeout', '_cache']],
      ['inherited', ['session']],
      ['properties', ['timeout']],
      ['methods:public', ['get', 'call_by_name']],
      ['methods:private', ['_request_with_retry', '_send', '_log_retry']],
      ['methods:dunder', ['__init__']],
    ]);
    const inherited = retrying.sections[2]?.rows[0];
    expect(inherited?.node.id).toBe(id('BaseClient.session'));
    expect(inherited?.inheritedFrom).toBe(id('BaseClient'));
    // Title 28 and bases 20, seven section titles, eleven rows and the bottom padding.
    expect(retrying.height).toBe(28 + 20 + 7 * 20 + 11 * ROW_HEIGHT + 8);
    expect(sectionsOf(card(input, id('BaseClient')))).toEqual([
      ['instanceAttributes', ['session']],
      ['methods:dunder', ['__init__']],
    ]);
  });

  it('draws the deleted method of a class replaced by a function on that class card', () => {
    // The engine's compared class anatomy of a.py after `class Helper` with its method `run`
    // became `def Helper()`: the class anatomy draws no function, so the class joins as the
    // card of its ghost member, with the status the symbol has (ADR 016). Without its card the
    // deleted method was a box of its own.
    const revision = '1'.repeat(40);
    const pos = (line: number, character: number) => ({ line, character });
    const document = documentOf(
      [
        node('py:a.A', 'class', { change: 'unchanged' }),
        node('py:a.A.use', 'method', { parent: 'py:a.A', change: 'unchanged' }),
        node('py:a.Helper.run', 'method', {
          parent: 'py:a.Helper',
          change: 'deleted',
          range: { file: '/w/a.py', start: pos(9, 4), end: pos(10, 16), revision },
        }),
        node('py:a.Helper', 'class', {
          change: 'modified',
          changeDetail: { changedDescendants: 1 },
          range: { file: '/w/a.py', start: pos(8, 0), end: pos(9, 12) },
        }),
      ],
      [],
      'classAnatomy',
    );
    const input = build(document);
    expect(input.boxes.map((box) => [box.type, box.id])).toEqual([
      ['classCard', 'py:a.A'],
      ['classCard', 'py:a.Helper'],
    ]);
    expect(sectionsOf(card(input, 'py:a.Helper'))).toEqual([['methods:public', ['run']]]);
    const orphan = { ...document, nodes: document.nodes.slice(0, 3).map((each) => ({ ...each })) };
    delete orphan.nodes[2]?.parent;
    expect(build(orphan).boxes.map((box) => [box.type, box.id])).toEqual([
      ['classCard', 'py:a.A'],
      ['function', 'py:a.Helper.run'],
    ]);
  });

  it('gives every row one fixed port per side, and the handles the same ids (P1-059)', async () => {
    const input = build(anatomyDocument());
    const ids = elkIds(input.graph);
    expect(new Set(ids).size).toBe(ids.length);
    const flow = toReactFlow(input, await layOut(input));
    for (const model of input.boxes.filter((box) => box.type === 'classCard')) {
      const elkCard = input.graph.children?.find((child) => child.id === model.id);
      expect(elkCard?.layoutOptions).toEqual({ 'elk.portConstraints': 'FIXED_POS' });
      const rows = model.sections.flatMap((section) => section.rows);
      const ports = elkCard?.ports ?? [];
      expect(ports).toHaveLength(2 * rows.length);
      for (const row of rows) {
        const west = ports.find((port) => port.id === row.ports.west);
        const east = ports.find((port) => port.id === row.ports.east);
        expect(west).toMatchObject({ x: -1, y: row.y + ROW_HEIGHT / 2, width: 1, height: 1 });
        expect(west?.layoutOptions?.['elk.port.side']).toBe('WEST');
        expect(east).toMatchObject({ x: model.width, y: row.y + ROW_HEIGHT / 2 });
        expect(east?.layoutOptions?.['elk.port.side']).toBe('EAST');
      }
      const shown = flow.nodes.find((candidate) => candidate.id === model.id);
      expect(shown?.type).toBe('classCard');
      const portIds = ports.map((port) => port.id).sort();
      for (const type of ['source', 'target'] as const) {
        const handles = (shown?.handles ?? []).filter((handle) => handle.type === type);
        // The card's own handle (no id) comes first: edges that name no handle end there.
        expect(handles[0]?.id).toBeNull();
        expect(
          handles
            .slice(1)
            .map((handle) => handle.id)
            .sort(),
        ).toEqual(portIds);
      }
    }
    // Every edge that docks at a row names that row's port as its handle.
    for (const shown of flow.edges) {
      const ports = elkEdge(input, shown.id);
      if (ports !== undefined) {
        expect([shown.sourceHandle ?? shown.source, shown.targetHandle ?? shown.target]).toEqual([
          ports.sources[0],
          ports.targets[0],
        ]);
      }
    }
  });

  it('docks attribute accesses west, calls and overrides east and inheritance at the card', () => {
    const input = build(anatomyDocument());
    const port = (side: 'w' | 'e', name: string): string => `#${side}:${id(name)}`;
    const ends = (edgeId: string) => {
      const found = elkEdge(input, edgeId);
      return [found?.sources, found?.targets];
    };
    const get = id('RetryingClient.get');
    expect(ends(`e:reads:${get}->${id('RetryingClient._cache')}`)).toEqual([
      [port('w', 'RetryingClient.get')],
      [port('w', 'RetryingClient._cache')],
    ]);
    expect(ends(`e:mutates:${get}->${id('RetryingClient._cache')}`)).toEqual([
      [port('w', 'RetryingClient.get')],
      [port('w', 'RetryingClient._cache')],
    ]);
    expect(ends(`e:calls:${get}->${id('RetryingClient._request_with_retry')}`)).toEqual([
      [port('e', 'RetryingClient.get')],
      [port('e', 'RetryingClient._request_with_retry')],
    ]);
    const init = id('RetryingClient.__init__');
    expect(ends(`e:overrides:${init}->${id('BaseClient.__init__')}`)).toEqual([
      [port('e', 'RetryingClient.__init__')],
      [port('e', 'BaseClient.__init__')],
    ]);
    // The base's own row of session takes the access, not the inherited row.
    expect(ends(`e:reads:${id('RetryingClient._send')}->${id('BaseClient.session')}`)).toEqual([
      [port('w', 'RetryingClient._send')],
      [port('w', 'BaseClient.session')],
    ]);
    expect(ends(`e:inherits:${id('RetryingClient')}->${id('BaseClient')}`)).toEqual([
      [id('RetryingClient')],
      [id('BaseClient')],
    ]);
    expect(ends(`e:calls:${id('RetryingClient.call_by_name')}->${UNRESOLVED}`)).toEqual([
      [port('e', 'RetryingClient.call_by_name')],
      [UNRESOLVED],
    ]);
    const model = input.edges.find(
      (candidate) => candidate.id.startsWith('e:reads:') && candidate.edge.source === get,
    );
    expect(model).toMatchObject({ source: id('RetryingClient'), target: id('RetryingClient') });
  });

  it('collapses a card into its header and a summary row', () => {
    const input = build(anatomyDocument(), {
      collapsed: { [id('RetryingClient')]: true },
      anchor: id('BaseClient'),
    });
    const retrying = card(input, id('RetryingClient'));
    // Its 10 members, the inherited session and the placeholder only its members reach.
    expect(retrying.collapsed).toBe(12);
    expect(retrying.sections).toEqual([]);
    expect(retrying.height).toBe(28 + 20 + ROW_HEIGHT + 8);
    const elkCard = input.graph.children?.find((child) => child.id === id('RetryingClient'));
    expect(elkCard?.ports).toBeUndefined();
    // Edges of hidden members end at the card, merged per kind.
    const overrides = input.graph.edges?.find((candidate) =>
      candidate.id.startsWith('#overrides:'),
    );
    expect([overrides?.sources, overrides?.targets]).toEqual([
      [id('RetryingClient')],
      [`#e:${id('BaseClient.__init__')}`],
    ]);
    expect(input.edges.some((candidate) => candidate.rowLoop)).toBe(false);
  });

  it('nests functions under their method and gives nested classes a card', () => {
    const input = build(anatomyCasesDocument());
    const cases = (name: string): string => `py:anatomy_cases.${name}`;
    expect(sectionsOf(card(input, cases('Outer')))).toEqual([
      ['instanceAttributes', ['count']],
      ['methods:public', ['run', '  helper']],
      ['methods:dunder', ['__init__']],
    ]);
    expect(sectionsOf(card(input, cases('Outer.Inner')))).toEqual([['methods:public', ['ping']]]);
    // Inherited along the MRO: the first class that defines a name wins, own names shadow.
    expect(sectionsOf(card(input, cases('Fetcher')))[0]).toEqual(['inherited', ['name', 'ready']]);
    expect(card(input, cases('Fetcher')).sections[0]?.rows[0]?.inheritedFrom).toBe(
      'py:anatomy_bases.Plugin',
    );
    expect(card(input, 'py:anatomy_bases.Plugin').context).toBe(true);
    expect(sectionsOf(card(input, cases('Diamond')))).toEqual([['inherited', ['hello']]]);
    expect(card(input, cases('Diamond')).sections[0]?.rows[0]?.inheritedFrom).toBe(cases('Left'));
    expect(sectionsOf(card(input, cases('Square')))[1]).toEqual([
      'inherited',
      ['sides', 'unit', 'create', 'build', 'describe'],
    ]);
    expect(sectionsOf(card(input, cases('Shape')))).toEqual([
      ['classAttributes', ['sides']],
      ['methods:public', ['describe']],
      ['methods:static', ['unit']],
      ['methods:class', ['create', 'build']],
      ['methods:abstract', ['area']],
    ]);
    const ids = elkIds(input.graph);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('nests functions under a property too, as rows of its card', () => {
    const document = documentOf(
      [
        node('py:m.C', 'class', { label: 'C' }),
        node('py:m.C.expensive', 'property', { label: 'expensive', parent: 'py:m.C' }),
        node('py:m.C.expensive.compute', 'function', {
          label: 'compute',
          parent: 'py:m.C.expensive',
        }),
      ],
      [edge('calls', 'py:m.C.expensive', 'py:m.C.expensive.compute')],
      'classAnatomy',
    );
    const input = build(document);
    expect(sectionsOf(card(input, 'py:m.C'))).toEqual([['properties', ['expensive', '  compute']]]);
    expect(input.boxes.map((box) => box.id)).toEqual(['py:m.C']);
    const [call] = input.edges;
    expect([call?.source, call?.target]).toEqual(['py:m.C', 'py:m.C']);
  });

  it('leaves out hidden members, also from the inherited rows', () => {
    const input = build(anatomyDocument(), { filters: { ...DEFAULT_FILTERS, showPrivate: false } });
    expect(sectionsOf(card(input, id('RetryingClient')))).toEqual([
      ['classAttributes', ['max_retries']],
      ['inherited', ['session']],
      ['properties', ['timeout']],
      ['methods:public', ['get', 'call_by_name']],
      ['methods:dunder', ['__init__']],
    ]);
  });

  it('keeps the loop of a recursive method out of ELK', async () => {
    const document = anatomyDocument();
    const get = id('RetryingClient.get');
    document.edges.push(edge('calls', get, get));
    const input = build(document);
    const loop = input.edges.find((candidate) => candidate.id === `e:calls:${get}->${get}`);
    expect(loop).toMatchObject({
      rowLoop: true,
      sourceHandle: `#e:${get}`,
      targetHandle: `#e:${get}`,
    });
    expect(elkEdge(input, loop?.id ?? '')).toBeUndefined();
    const flow = toReactFlow(input, await layOut(input));
    expect(flow.edges.find((candidate) => candidate.id === loop?.id)?.data?.points).toEqual([]);
  });

  it('gives React Flow the size of every box, so that it fits a new layout to all of them', async () => {
    // React Flow takes a controlled node's size from `measured` only, and after a new layout its
    // ResizeObserver reports just the boxes whose size changed: without it, fitView would zoom in
    // on those.
    const input = build(anatomyDocument());
    const laidOut = await layOut(input);
    const flow = toReactFlow(input, laidOut);
    expect(flow.nodes.length).toBe(input.boxes.length);
    for (const shown of flow.nodes) {
      expect(shown.width).toBeGreaterThan(0);
      expect(shown.measured).toEqual({ width: shown.width, height: shown.height });
    }
  });

  it('builds the same input for the same document and state', () => {
    const first = build(anatomyDocument());
    const second = build(anatomyDocument());
    expect(JSON.stringify(second.graph)).toBe(JSON.stringify(first.graph));
    expect(layoutCacheKey(second.graph)).toBe(layoutCacheKey(first.graph));
    expect(first.graph.id).toBe(ROOT_ID);
  });

  it('lays out the fixture (ELK snapshot)', async () => {
    expect(await layOut(build(anatomyDocument()))).toMatchSnapshot();
  });
});

describe('call graph', () => {
  function callDocument(): GraphDocument {
    return documentOf(
      [
        node('py:m.C', 'class'),
        node('py:m.C.get', 'method', { parent: 'py:m.C' }),
        node('py:m.C.send', 'method', { parent: 'py:m.C' }),
        node('py:m.main', 'function'),
        node('py:json', 'external', { label: 'json', props: { group: 'stdlib', package: 'json' } }),
      ],
      [
        edge('calls', 'py:m.main', 'py:m.C.get'),
        edge('calls', 'py:m.C.get', 'py:m.C.send'),
        edge('calls', 'py:m.C.send', 'py:json'),
        edge('calls', 'py:m.main', 'py:m.main'),
      ],
    );
  }

  it('draws every node as a box and every edge at node level', () => {
    const input = build(callDocument());
    expect(input.boxes.map((box) => [box.type, box.id, box.height])).toEqual([
      ['function', 'py:m.C', BOX_HEIGHT],
      ['function', 'py:m.C.get', BOX_HEIGHT],
      ['function', 'py:m.C.send', BOX_HEIGHT],
      ['function', 'py:m.main', BOX_HEIGHT],
      ['function', 'py:json', BOX_HEIGHT],
    ]);
    expect(input.graph.layoutOptions?.['elk.direction']).toBe('RIGHT');
    // A recursive call is a node-level loop, which ELK routes around the box.
    expect(elkEdge(input, 'e:calls:py:m.main->py:m.main')).toEqual({
      id: 'e:calls:py:m.main->py:m.main',
      sources: ['py:m.main'],
      targets: ['py:m.main'],
    });
    expect(input.edges.every((candidate) => !candidate.rowLoop)).toBe(true);
  });

  it('draws a collapsed group as a summary box', () => {
    const input = build(callDocument(), { collapsed: { 'py:m.C': true }, anchor: 'py:m.main' });
    expect(input.boxes[0]).toMatchObject({ type: 'summary', id: 'py:m.C', hidden: 2 });
    expect(input.graph.edges?.map((candidate) => [candidate.sources, candidate.targets])).toEqual([
      [['py:m.main'], ['py:m.C']],
      [['py:m.C'], ['py:json']],
      [['py:m.main'], ['py:m.main']],
    ]);
  });

  it('switches to the fast variant above 100 boxes', () => {
    const many = Array.from({ length: 101 }, (_, index) =>
      node(`py:m.f${String(index)}`, 'function'),
    );
    expect(build(documentOf(many), { maxNodes: 1000 }).graph.layoutOptions).toMatchObject(
      FAST_VARIANT_OPTIONS,
    );
  });

  it('lays out a call graph (ELK snapshot)', async () => {
    expect(await layOut(build(callDocument()))).toMatchSnapshot();
  });

  // P1-073: an unresolved target shows its localized reason, in lines the box makes room for.
  it('gives an unresolved target its reason in lines below its label', () => {
    const target = 'unresolved:py:m.main/client.post';
    const document = documentOf(
      [
        node('py:m.main', 'function'),
        node(target, 'unresolved', {
          label: 'client.post',
          props: {
            expression: 'client.post',
            reasonCode: 'type-resolution-off',
            args: { receiver: 'client', method: 'post' },
          },
        }),
      ],
      [edge('calls', 'py:m.main', target, { confidence: 'unresolved' })],
    );
    const input = build(document);
    const box = input.boxes.find((candidate) => candidate.id === target);
    expect(box?.type).toBe('function');
    const reason = box?.type === 'function' ? (box.reason ?? []) : [];
    expect(reason.join(' ')).toBe(
      'client.post() needs type-aware resolution, which is turned off (hearback.engine.useJedi).',
    );
    expect(reason.length).toBe(2);
    expect(box?.height).toBe(BOX_HEIGHT + reason.length * REASON_LINE_HEIGHT);
    expect(box?.width).toBeLessThanOrEqual(BOX_MAX_WIDTH);
    for (const line of reason) {
      expect(estimateTextWidth(line, 'ui')).toBeLessThanOrEqual(BOX_MAX_WIDTH - 2 * BOX_PADDING);
    }
    // ELK lays out the box at that size; the other boxes keep one line.
    expect(input.graph.children?.find((child) => child.id === target)).toMatchObject({
      width: box?.width,
      height: box?.height,
    });
    expect(input.boxes.find((candidate) => candidate.id === 'py:m.main')).not.toHaveProperty(
      'reason',
    );
  });

  it('wraps a text at spaces into at most the given number of lines', () => {
    const measure = (text: string) => text.length * 10;
    expect(wrapText('aa bb cc dd', 50, 3, measure, 'ui')).toEqual(['aa bb', 'cc dd']);
    expect(wrapText('aa bb cc dd ee ff gg', 50, 2, measure, 'ui')).toEqual([
      'aa bb',
      'cc dd ee ff gg',
    ]);
    // A word wider than a line gets a line of its own.
    expect(wrapText('a verylongword b', 50, 3, measure, 'ui')).toEqual(['a', 'verylongword', 'b']);
    expect(wrapText('  spaced   out  ', 200, 3, measure, 'ui')).toEqual(['spaced out']);
    expect(wrapText('', 50, 3, measure, 'ui')).toEqual([]);
  });
});

describe('control flow', () => {
  const at = (path: string): string => `${id('RetryingClient._request_with_retry')}@${path}`;

  it('gives each kind its shape and makes every return and raise a terminal', () => {
    const input = build(controlFlowDocument());
    expect(
      input.boxes.map((box) => (box.type === 'flow' ? [box.node.label, box.shape] : [])),
    ).toEqual([
      ['def _request_with_retry(self, url)', 'terminal'],
      ['for attempt in range(self.max_retries)', 'loop'],
      ['try', 'block'],
      ['return self._send(url)', 'terminal'],
      ['except TimeoutError', 'handler'],
      ['self._log_retry(attempt)', 'block'],
      ['raise RuntimeError("retries exhausted")', 'terminal'],
    ]);
    // Neither the shared exit nor the exceptional one is drawn: only returns and raises reach them.
    const targets = (input.graph.edges ?? []).flatMap((candidate) => candidate.targets);
    expect(targets).not.toContain(at('exit'));
    expect(targets).not.toContain(at('exception'));
    expect(input.graph.layoutOptions).toMatchObject({
      'elk.direction': 'DOWN',
      'elk.layered.cycleBreaking.strategy': 'DEPTH_FIRST',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    });
  });

  it('keeps an exit that a block falls through to', () => {
    const document = controlFlowDocument();
    document.edges.push(edge('flow', at('body/0/body/0/handler0/0'), at('exit')));
    const input = build(document);
    expect(input.boxes.map((box) => box.id)).toContain(at('exit'));
    expect(input.boxes.map((box) => box.id)).not.toContain(at('exception'));
  });

  it('draws the implicit exceptions of a try body as one edge from the try node', () => {
    const document = controlFlowDocument();
    const block = node(at('body/0/body/0/body/0b'), 'block', { label: 'prepare()' });
    document.nodes.push(block);
    const implicit = {
      ...edge('flow', block.id, at('body/0/body/0/handler0'), {
        props: { branch: 'exception', exceptional: true, text: 'TimeoutError' },
      }),
      confidence: 'inferred' as const,
    };
    document.edges.push(implicit);
    const input = build(document);
    const merged = `#exception:${at('body/0/body/0')}->${at('body/0/body/0/handler0')}`;
    expect(elkEdge(input, merged)).toMatchObject({
      sources: [at('body/0/body/0')],
      targets: [at('body/0/body/0/handler0')],
    });
    const intoHandler = (input.graph.edges ?? []).filter((candidate) =>
      candidate.targets.includes(at('body/0/body/0/handler0')),
    );
    expect(intoHandler).toHaveLength(1);
    // The model keeps every document edge it stands for, for the details and the label.
    const model = input.edges.find((candidate) => candidate.id === merged);
    expect(model?.edge.edges.map((original) => original.source)).toEqual([
      at('body/0/body/0/body/0'),
      block.id,
    ]);
    expect(model).toMatchObject({ branch: 'exception', text: 'TimeoutError', exceptional: true });
    // A raise statement keeps its own edge.
    expect(elkEdge(input, `e:flow:${at('body/1')}->${at('exception')}`)).toBeUndefined();
  });

  it('gives every edge into an exit that several edges reach a terminal of its own', () => {
    const document = controlFlowDocument();
    const finallies = ['f0', 'f1', 'f2'].map((name) =>
      node(at(`body/2/${name}/finalbody`), 'finally', { label: 'finally' }),
    );
    document.nodes.push(...finallies);
    for (const finallyNode of finallies) {
      document.edges.push(
        edge('flow', finallyNode.id, at('exception'), {
          props: { branch: 'finallyThen', text: 'raise', exceptional: true },
        }),
      );
    }
    const input = build(document);
    const exits = input.boxes.filter((box) => box.node.id === at('exception'));
    expect(exits.map((box) => box.id)).toEqual([
      at('exception'),
      `${at('exception')}#2`,
      `${at('exception')}#3`,
    ]);
    const targets = (input.graph.edges ?? []).flatMap((candidate) => candidate.targets);
    for (const box of exits) {
      expect(targets.filter((target) => target === box.id)).toHaveLength(1);
    }
  });

  it('labels branches and reverses back edges for ELK and back again for the view', async () => {
    const input = build(controlFlowDocument());
    const handler = input.edges.find(
      (candidate) => candidate.edge.target === at('body/0/body/0/handler0'),
    );
    expect(handler).toMatchObject({ branch: 'exception', text: 'TimeoutError', exceptional: true });
    const back = input.edges.find(
      (candidate) => candidate.edge.source === at('body/0/body/0/handler0/0'),
    );
    expect(back).toMatchObject({ branch: 'back', reversed: true });
    expect([
      elkEdge(input, back?.id ?? '')?.sources,
      elkEdge(input, back?.id ?? '')?.targets,
    ]).toEqual([[at('body/0')], [at('body/0/body/0/handler0/0')]]);
    const laidOut = await layOut(input);
    const flow = toReactFlow(input, laidOut);
    const shown = flow.edges.find((candidate) => candidate.id === back?.id);
    const box = (nodeId: string) => flow.nodes.find((candidate) => candidate.id === nodeId);
    const onBorder = (point: { x: number; y: number } | undefined, shownNode?: GraphNode) =>
      point !== undefined &&
      shownNode !== undefined &&
      point.x >= shownNode.position.x &&
      point.x <= shownNode.position.x + (shownNode.width ?? 0) &&
      point.y >= shownNode.position.y - 1 &&
      point.y <= shownNode.position.y + (shownNode.height ?? 0) + 1;
    // The route starts at the block that loops back and ends at the loop header.
    expect(onBorder(shown?.data?.points[0], box(at('body/0/body/0/handler0/0')))).toBe(true);
    expect(onBorder(shown?.data?.points.at(-1), box(at('body/0')))).toBe(true);
    expect(shown?.data?.label).toBe('back to the loop');
  });

  it('sizes a box by what it shows: label, change symbol and removed lines', () => {
    const measure = estimateTextWidth;
    const block = node(at('body/9'), 'block', { label: 'total += item' });
    const plain = flowBox(block, measure);
    const { chrome, minWidth } = FLOW_SHAPE_SIZES.block;
    expect(plain).toMatchObject({ shape: 'block', text: 'total += item' });
    expect(plain.width).toBe(Math.max(minWidth, measure('total += item', 'code') + chrome));
    // A compared node makes room for its change symbol and the note on deleted base lines.
    const changed = flowBox({ ...block, change: 'modified', props: { removedLines: 3 } }, measure);
    expect(changed.removed).toBe('3 lines removed');
    expect(changed.width).toBe(
      plain.width + CHANGE_MARK_WIDTH + NOTE_GAP + measure('3 lines removed', 'ui'),
    );
    expect(flowBox({ ...block, props: { removedLines: 1 } }, measure).removed).toBe(
      '1 line removed',
    );
    // An exit shows its localized name, measured in the UI font.
    const exit = flowBox(
      node(at('exception'), 'exit', { label: 'exceptional exit', props: { exceptional: true } }),
      measure,
    );
    expect(exit).toMatchObject({ shape: 'terminal', text: 'Exceptional exit' });
    expect(exit.width).toBe(
      Math.max(
        FLOW_SHAPE_SIZES.terminal.minWidth,
        measure('Exceptional exit', 'ui') + FLOW_SHAPE_SIZES.terminal.chrome,
      ),
    );
    expect(flowBox(node(at('exit'), 'exit', { label: 'exit' }), measure).text).toBe('Exit');
  });

  it('lays out the control flow (ELK snapshot)', async () => {
    expect(await layOut(build(controlFlowDocument()))).toMatchSnapshot();
  });
});

describe('module graph', () => {
  function moduleDocument(extra: Node[] = []): GraphDocument {
    return documentOf(
      [
        node('py:shop', 'package'),
        node('py:shop.orders', 'module', { parent: 'py:shop' }),
        node('py:shop.billing', 'module', { parent: 'py:shop' }),
        node('py:app', 'module'),
        node('py:json', 'external', {
          label: 'json',
          props: { group: 'stdlib', package: 'json', names: ['json', 'json.dumps'] },
        }),
        ...extra,
      ],
      [
        edge('imports', 'py:app', 'py:shop.orders'),
        edge('imports', 'py:shop.orders', 'py:shop.billing'),
        edge('imports', 'py:shop.billing', 'py:json'),
      ],
      'moduleGraph',
    );
  }

  it('is flat by default', () => {
    const input = build(moduleDocument());
    expect(input.graph.children?.map((child) => child.id)).toEqual([
      'py:shop',
      'py:shop.orders',
      'py:shop.billing',
      'py:app',
      'py:json',
    ]);
    expect(input.graph.layoutOptions?.['elk.hierarchyHandling']).toBeUndefined();
    expect(input.boxes.every((box) => box.parent === undefined)).toBe(true);
  });

  it('lists the names of an external package the user expands', () => {
    const collapsed = build(moduleDocument()).boxes.find((box) => box.id === 'py:json');
    expect(collapsed).toMatchObject({ type: 'module', height: BOX_HEIGHT });
    expect(collapsed).not.toHaveProperty('names');
    const expanded = build(moduleDocument(), { collapsed: { 'py:json': false } }).boxes.find(
      (box) => box.id === 'py:json',
    );
    expect(expanded).toMatchObject({ names: ['json', 'json.dumps'], height: BOX_HEIGHT + 2 * 20 });
    const names = Array.from(
      { length: MAX_EXTERNAL_NAMES + 5 },
      (_, index) => `os.n${String(index)}`,
    );
    const many = build(
      moduleDocument([
        node('py:os', 'external', {
          label: 'os',
          props: { group: 'stdlib', package: 'os', names },
        }),
      ]),
      { collapsed: { 'py:os': false } },
    ).boxes.find((box) => box.id === 'py:os');
    expect(many).toMatchObject({
      moreNames: 5,
      height: BOX_HEIGHT + (MAX_EXTERNAL_NAMES + 1) * 20,
    });
  });

  it('leaves room for the toggle of an external package that has names', () => {
    const measure = estimateTextWidth;
    const boxes = build(
      moduleDocument([
        node('py:requests_long_name_package', 'external', {
          label: 'requests_long_name_package',
          props: { group: 'thirdParty', package: 'requests_long_name_package' },
        }),
        node('py:a_very_long_external_package', 'external', {
          label: 'a_very_long_external_package',
          props: { group: 'thirdParty', package: 'a_very_long_external_package', names: ['x'] },
        }),
      ]),
    ).boxes;
    const box = (boxId: string) => boxes.find((candidate) => candidate.id === boxId);
    // Without names there is nothing to list, so no toggle.
    expect(box('py:requests_long_name_package')).toMatchObject({
      expandable: false,
      width: Math.ceil(measure('requests_long_name_package', 'code') + BOX_CHROME_WIDTH),
    });
    expect(box('py:a_very_long_external_package')).toMatchObject({
      expandable: true,
      width: Math.ceil(
        measure('a_very_long_external_package', 'code') + BOX_CHROME_WIDTH + TOGGLE_WIDTH,
      ),
    });
    expect(box('py:app')).toMatchObject({ type: 'module', expandable: false });
  });

  it('measures the note on the names an expanded package leaves out', () => {
    const names = Array.from(
      { length: MAX_EXTERNAL_NAMES + 1200 },
      (_, index) => `j${String(index)}`,
    );
    const expanded = build(
      moduleDocument([
        node('py:j', 'external', {
          label: 'j',
          props: { group: 'thirdParty', package: 'j', names },
        }),
      ]),
      { collapsed: { 'py:j': false } },
    ).boxes.find((candidate) => candidate.id === 'py:j');
    expect(expanded).toMatchObject({ moreNames: 1200 });
    expect(expanded?.width).toBeGreaterThanOrEqual(
      estimateTextWidth(moreNamesText(1200), 'ui') + NAME_CHROME_WIDTH,
    );
  });

  it("shows an unresolved import's reason below its label, as the call graph does", () => {
    const input = build(moduleGraphSnapshot('workspace'));
    const missing = input.boxes.find(
      (box) => box.id === 'unresolved:py:plugins.loader/plugins.legacy',
    );
    expect(missing).toMatchObject({ type: 'function' });
    expect(missing?.type === 'function' ? missing.reason?.join(' ') : undefined).toBe(
      'No workspace file provides the module plugins.legacy.',
    );
    expect(missing?.height).toBeGreaterThan(BOX_HEIGHT);
  });

  it('carries the import cycle and the flags of every edge (ImportEdgeProps)', () => {
    const input = build(moduleGraphSnapshot('workspace'));
    const model = (source: string, target: string): EdgeModel | undefined =>
      input.edges.find((candidate) => candidate.id === `e:imports:py:${source}->py:${target}`);
    for (const [source, target] of [
      ['ring.a', 'ring.b'],
      ['ring.b', 'ring.c'],
      ['ring.c', 'ring.a'],
    ] as const) {
      expect(model(source, target)?.cycle).toEqual({ index: 0, kind: 'hard' });
    }
    expect(model('shop.orders', 'shop.audit')).toMatchObject({
      cycle: { index: 1, kind: 'soft' },
      importFlags: ['deferred'],
    });
    expect(model('shop.orders', 'shop.models')).toMatchObject({ importFlags: ['typeOnly'] });
    expect(model('shop.orders', 'shop.models')).not.toHaveProperty('cycle');
    expect(model('app', 'json')).not.toHaveProperty('importFlags');
  });

  it('merges the cycle and the flags of edges into a collapsed package, ignoring bad props', () => {
    const document = documentOf(
      [
        node('py:a', 'module'),
        node('py:p', 'package'),
        node('py:p.x', 'module', { parent: 'py:p' }),
        node('py:p.y', 'module', { parent: 'py:p' }),
        node('py:p.z', 'module', { parent: 'py:p' }),
      ],
      [
        edge('imports', 'py:a', 'py:p.x', {
          props: { flags: ['dynamic', 'deferred', 'bogus'], cycle: { index: 3, kind: 'soft' } },
        }),
        edge('imports', 'py:a', 'py:p.y', {
          props: { flags: ['deferred', 'dynamic'], cycle: { index: 2, kind: 'hard' } },
        }),
        edge('imports', 'py:a', 'py:p.z', {
          props: { flags: ['deferred', 'conditional'], cycle: { index: -1, kind: 'hard' } },
        }),
        edge('imports', 'py:p.x', 'py:a', { props: { cycle: { index: 0, kind: 'unknown' } } }),
      ],
      'moduleGraph',
    );
    const merged = build(document, { collapsed: { 'py:p': true } }).edges;
    // The flags all three imports share, and the hard cycle before the soft one.
    expect(merged.find((model) => model.source === 'py:a')).toMatchObject({
      target: 'py:p',
      importFlags: ['deferred'],
      cycle: { index: 2, kind: 'hard' },
    });
    // A cycle of an unknown kind is no cycle.
    expect(merged.find((model) => model.target === 'py:a')).not.toHaveProperty('cycle');
    // Unknown flags never show; known ones come in the schema's order.
    const open = build(document).edges;
    expect(open.find((model) => model.target === 'py:p.x')).toMatchObject({
      importFlags: ['deferred', 'dynamic'],
      cycle: { index: 3, kind: 'soft' },
    });
    expect(open.find((model) => model.target === 'py:p.z')).not.toHaveProperty('cycle');
  });

  it('nests package boxes on request up to MAX_NESTED_BOXES boxes', async () => {
    const input = build(moduleDocument(), {}, { nested: true });
    expect(input.graph.layoutOptions).toMatchObject(NESTED_LAYOUT_OPTIONS);
    const shop = input.graph.children?.find((child) => child.id === 'py:shop');
    expect(shop?.children?.map((child) => child.id)).toEqual(['py:shop.orders', 'py:shop.billing']);
    expect(input.boxes.find((box) => box.id === 'py:shop')).toMatchObject({ container: true });
    expect(input.boxes.find((box) => box.id === 'py:shop.orders')).toMatchObject({
      parent: 'py:shop',
    });

    const laidOut = await layOut(input);
    expect(laidOut).toMatchSnapshot();
    const flow = toReactFlow(input, laidOut);
    // Parents come first, and children sit inside them at relative positions.
    const order = flow.nodes.map((shown) => shown.id);
    expect(order.indexOf('py:shop')).toBeLessThan(order.indexOf('py:shop.orders'));
    const orders = flow.nodes.find((shown) => shown.id === 'py:shop.orders');
    const parent = flow.nodes.find((shown) => shown.id === 'py:shop');
    expect(orders?.parentId).toBe('py:shop');
    const absolute = laidOut.children
      ?.find((child) => child.id === 'py:shop')
      ?.children?.find((child) => child.id === 'py:shop.orders');
    expect({
      x: (orders?.position.x ?? 0) + (parent?.position.x ?? 0),
      y: (orders?.position.y ?? 0) + (parent?.position.y ?? 0),
    }).toEqual({ x: absolute?.x, y: absolute?.y });
    expect(orders?.position.x).toBeGreaterThan(0);
    expect((orders?.position.x ?? 0) + (orders?.width ?? 0)).toBeLessThan(parent?.width ?? 0);
  });

  it('stays flat above MAX_NESTED_BOXES boxes', () => {
    const modules = Array.from({ length: MAX_NESTED_BOXES }, (_, index) =>
      node(`py:shop.m${String(index)}`, 'module', { parent: 'py:shop' }),
    );
    const input = build(moduleDocument(modules), { maxNodes: 1000 }, { nested: true });
    expect(input.graph.layoutOptions?.['elk.hierarchyHandling']).toBeUndefined();
    expect(input.boxes.every((box: BoxModel) => box.parent === undefined)).toBe(true);
  });
});
