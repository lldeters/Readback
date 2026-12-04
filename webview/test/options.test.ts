import ELK from 'elkjs/lib/elk.bundled.js';
import type { ElkExtendedEdge, ElkNode, LayoutOptions } from 'elkjs/lib/elk-api';
import { describe, expect, it } from 'vitest';
import type { ViewKind } from '../../src/shared/generated/graph';
import {
  BASE_LAYOUT_OPTIONS,
  FAST_VARIANT_LIMITS,
  FAST_VARIANT_OPTIONS,
  MAX_NESTED_BOXES,
  NESTED_LAYOUT_OPTIONS,
  VIEW_LAYOUT_OPTIONS,
  estimateLayoutCost,
  layoutOptionsFor,
  layoutVariantFor,
  withLayoutOptions,
} from '../src/graph/elk/options';
import { stripLayout } from '../worker/layout.worker';

const VIEWS = Object.keys(VIEW_LAYOUT_OPTIONS) as ViewKind[];
const CHEAP = { boxes: 1, ports: 0, edges: 0 };
const EXPENSIVE = { boxes: 101, ports: 0, edges: 0 };

/** Every option set the webview can send to ELK. */
function allOptionSets(): LayoutOptions[] {
  return [
    ...VIEWS.flatMap((view) => [layoutOptionsFor(view, CHEAP), layoutOptionsFor(view, EXPENSIVE)]),
    { ...BASE_LAYOUT_OPTIONS, ...NESTED_LAYOUT_OPTIONS },
  ];
}

function nodes(count: number): ElkNode[] {
  return Array.from({ length: count }, (_, index) => ({ id: `n${index}`, width: 10, height: 10 }));
}

describe('layout options', () => {
  it('lays out layered with orthogonal edges, 24 px between nodes and 48 between layers', () => {
    expect(BASE_LAYOUT_OPTIONS).toEqual({
      'elk.algorithm': 'layered',
      'elk.edgeRouting': 'ORTHOGONAL',
      'elk.spacing.nodeNode': '24',
      'elk.layered.spacing.nodeNodeBetweenLayers': '48',
      'elk.layered.nodePlacement.strategy': 'BRANDES_KOEPF',
    });
  });

  it('never uses NETWORK_SIMPLEX node placement', () => {
    for (const options of allOptionSets()) {
      expect(Object.values(options)).not.toContain('NETWORK_SIMPLEX');
      expect(options['elk.layered.nodePlacement.strategy']).toBe('BRANDES_KOEPF');
    }
  });

  it('adds the direction of each Python view', () => {
    expect(layoutOptionsFor('classAnatomy', CHEAP)).toMatchObject({
      'elk.direction': 'UP',
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    });
    expect(layoutOptionsFor('callGraph', CHEAP)).toMatchObject({ 'elk.direction': 'RIGHT' });
    expect(layoutOptionsFor('controlFlow', CHEAP)).toMatchObject({
      'elk.direction': 'DOWN',
      'elk.layered.cycleBreaking.strategy': 'DEPTH_FIRST',
    });
    expect(layoutOptionsFor('moduleGraph', CHEAP)).toMatchObject({ 'elk.direction': 'RIGHT' });
  });

  it('switches to the fast variant above 100 boxes, 150 ports or 300 edges', () => {
    expect(FAST_VARIANT_LIMITS).toEqual({ boxes: 100, ports: 150, edges: 300 });
    expect(layoutVariantFor({ boxes: 100, ports: 150, edges: 300 })).toBe('default');
    expect(layoutVariantFor({ boxes: 101, ports: 0, edges: 0 })).toBe('fast');
    expect(layoutVariantFor({ boxes: 30, ports: 151, edges: 0 })).toBe('fast');
    expect(layoutVariantFor({ boxes: 30, ports: 0, edges: 301 })).toBe('fast');
    expect(FAST_VARIANT_OPTIONS).toEqual({
      'elk.layered.thoroughness': '1',
      'elk.layered.crossingMinimization.greedySwitch.type': 'OFF',
    });
    expect(layoutOptionsFor('callGraph', EXPENSIVE)).toMatchObject(FAST_VARIANT_OPTIONS);
    expect(layoutOptionsFor('callGraph', CHEAP)).not.toHaveProperty('elk.layered.thoroughness');
  });

  it('keeps the model order of a call graph in the default variant only', () => {
    // A wide layer in the model order took seconds in the fast variant (callerStar600, perf).
    expect(layoutOptionsFor('callGraph', CHEAP)).toMatchObject({
      'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
    });
    expect(layoutOptionsFor('callGraph', EXPENSIVE)).not.toHaveProperty(
      'elk.layered.considerModelOrder.strategy',
    );
    for (const view of ['classAnatomy', 'stateMatrix', 'controlFlow'] as const) {
      expect(layoutOptionsFor(view, EXPENSIVE)).toMatchObject({
        'elk.layered.considerModelOrder.strategy': 'NODES_AND_EDGES',
      });
    }
  });

  it('nests package boxes with ELK routing between them, up to 100 boxes', () => {
    expect(MAX_NESTED_BOXES).toBe(100);
    expect(NESTED_LAYOUT_OPTIONS).toEqual({
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.json.shapeCoords': 'ROOT',
      'elk.json.edgeCoords': 'ROOT',
    });
  });

  it('uses only option ids that ELK knows and reads from the root of a graph', async () => {
    // ELK ignores unknown ids silently, so a typo would go unnoticed. It also reads a node option
    // only from the node itself: on the root, such an option changes nothing (selfLoopDistribution
    // did not, and acts on free ports only, while class cards fix theirs).
    const targets = new Map(
      (await new ELK().knownLayoutOptions()).map((option) => [option.id, option.targets ?? []]),
    );
    for (const options of allOptionSets()) {
      for (const key of Object.keys(options)) {
        const id = key.replace(/^elk\./, 'org.eclipse.elk.');
        expect([...targets.keys()], key).toContain(id);
        expect(targets.get(id), key).toContain('PARENTS');
      }
    }
  });

  it('uses only enum values that change a layout, unless they are ELK’s default', async () => {
    // A misspelled value, or one set on the wrong option, falls back to ELK's default without a
    // warning, so the layout stays as it is. Each enum option gets a small graph on which its
    // values matter; test/repo/workerBundle.test.ts also checks the spelling of every value,
    // which is all a layout cannot tell for the defaults.
    const elk = new ELK({ algorithms: ['layered'] });
    const layout = async (option: string, value: string, probe: () => ElkNode) =>
      JSON.stringify(
        stripLayout(
          await elk.layout({
            ...probe(),
            id: 'root',
            layoutOptions: { ...BASE_LAYOUT_OPTIONS, [option]: value },
          }),
        ),
      );
    const pairs = new Set(
      allOptionSets().flatMap((options) =>
        Object.entries(options)
          .filter(([, value]) => /^[A-Z][A-Z_]+$/.test(value))
          .map(([option, value]) => `${option}=${value}`),
      ),
    );
    expect(pairs.size).toBeGreaterThan(8);
    for (const pair of pairs) {
      const [option = '', value = ''] = pair.split('=');
      const probe = ENUM_PROBES[option];
      expect(probe, `${option} needs a graph in ENUM_PROBES`).toBeDefined();
      if (probe === undefined) {
        continue;
      }
      const chosen = await layout(option, value, probe);
      const fallback = await layout(option, 'NOT_AN_ELK_VALUE', probe);
      if (ELK_DEFAULT_VALUES.has(pair)) {
        expect(chosen, pair).toBe(fallback);
      } else {
        expect(chosen, pair).not.toBe(fallback);
      }
    }
  });
});

/** Enum values Hearback sets although they are ELK's defaults, to pin them. */
const ELK_DEFAULT_VALUES: ReadonlySet<string> = new Set([
  'elk.edgeRouting=ORTHOGONAL',
  'elk.layered.nodePlacement.strategy=BRANDES_KOEPF',
  'elk.direction=RIGHT',
]);

function box(id: string): ElkNode {
  return { id, width: 40, height: 20 };
}

function edge(source: string, target: string): ElkExtendedEdge {
  return { id: `${source}-${target}`, sources: [source], targets: [target] };
}

/** Two layers of six nodes with crossing edges. */
function crossingProbe(): ElkNode {
  const pairs = [
    [0, 5],
    [1, 3],
    [2, 0],
    [3, 4],
    [4, 1],
    [5, 2],
    [0, 2],
    [3, 0],
    [5, 5],
  ] as const;
  const layer = (prefix: string) => [0, 1, 2, 3, 4, 5].map((index) => box(`${prefix}${index}`));
  return {
    id: 'probe',
    children: [...layer('a'), ...layer('b')],
    edges: pairs.map(([from, to]) => edge(`a${from}`, `b${to}`)),
  };
}

/** One node calling six, with the edges in another order than the nodes. */
function fanProbe(): ElkNode {
  return {
    id: 'probe',
    children: ['r', 'c0', 'c1', 'c2', 'c3', 'c4', 'c5'].map((id) => box(id)),
    edges: ['c5', 'c2', 'c0', 'c4', 'c1', 'c3'].map((target) => edge('r', target)),
  };
}

/** A control flow with a loop, a back edge into its body and an exit. */
function loopProbe(): ElkNode {
  return {
    id: 'probe',
    children: ['s', 'h', 'b1', 'b2', 'b3', 'x', 'e'].map((id) => box(id)),
    edges: [
      edge('s', 'h'),
      edge('h', 'b1'),
      edge('b1', 'b2'),
      edge('b2', 'b3'),
      edge('b3', 'h'),
      edge('b2', 'h'),
      edge('h', 'x'),
      edge('x', 'e'),
      edge('b1', 'x'),
      edge('e', 'b2'),
    ],
  };
}

/** Two packages with an edge between their modules. */
function nestedProbe(): ElkNode {
  return {
    id: 'probe',
    children: [
      { id: 'p', children: [box('p.a'), box('p.b')], edges: [edge('p.a', 'p.b')] },
      { id: 'q', children: [box('q.a'), box('q.b')], edges: [edge('q.a', 'q.b')] },
    ],
    edges: [edge('p.b', 'q.a'), edge('p', 'q')],
  };
}

/** For every enum option that the webview sets, a graph on which its values change the layout. */
const ENUM_PROBES: Readonly<Partial<Record<string, () => ElkNode>>> = {
  'elk.edgeRouting': crossingProbe,
  'elk.layered.nodePlacement.strategy': crossingProbe,
  'elk.direction': crossingProbe,
  'elk.layered.crossingMinimization.greedySwitch.type': crossingProbe,
  'elk.layered.considerModelOrder.strategy': fanProbe,
  'elk.layered.cycleBreaking.strategy': loopProbe,
  'elk.hierarchyHandling': nestedProbe,
  'elk.json.shapeCoords': nestedProbe,
  'elk.json.edgeCoords': nestedProbe,
};

describe('estimateLayoutCost', () => {
  it('counts boxes, ports and edges at every level, but not the root', () => {
    const graph: ElkNode = {
      id: 'root',
      ports: [{ id: 'rp' }],
      children: [
        {
          id: 'package',
          children: [
            { id: 'a', ports: [{ id: 'a.w' }, { id: 'a.e' }] },
            { id: 'b', ports: [{ id: 'b.w' }] },
          ],
          edges: [{ id: 'inner', sources: ['a.e'], targets: ['b.w'] }],
        },
        { id: 'c' },
      ],
      edges: [{ id: 'outer', sources: ['a'], targets: ['c'] }],
    };
    expect(estimateLayoutCost(graph)).toEqual({ boxes: 4, ports: 4, edges: 2 });
    expect(estimateLayoutCost({ id: 'empty' })).toEqual({ boxes: 0, ports: 0, edges: 0 });
  });

  it('copes with deep nesting', () => {
    let graph: ElkNode = { id: 'leaf' };
    for (let depth = 0; depth < 20_000; depth++) {
      graph = { id: `n${depth}`, children: [graph] };
    }
    expect(estimateLayoutCost(graph).boxes).toBe(20_000);
  });
});

describe('withLayoutOptions', () => {
  it('puts the options for the view and the cost on the root and keeps the builder’s own', () => {
    const graph: ElkNode = {
      id: 'root',
      layoutOptions: { 'elk.hierarchyHandling': 'INCLUDE_CHILDREN' },
      children: nodes(101),
    };
    const laid = withLayoutOptions(graph, 'moduleGraph');
    expect(laid.layoutOptions).toEqual({
      ...layoutOptionsFor('moduleGraph', EXPENSIVE),
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
    });
    expect(laid.children).toBe(graph.children);
    expect(graph.layoutOptions).toEqual({ 'elk.hierarchyHandling': 'INCLUDE_CHILDREN' });
  });

  it('gives ELK the directions it is asked for', async () => {
    const elk = new ELK({ algorithms: ['layered'] });
    const chain = (view: ViewKind): ElkNode =>
      withLayoutOptions(
        {
          id: 'root',
          children: nodes(2),
          edges: [{ id: 'e', sources: ['n0'], targets: ['n1'] }],
        },
        view,
      );
    const position = async (view: ViewKind) => {
      const result = await elk.layout(chain(view));
      const [first, second] = result.children ?? [];
      return { dx: (second?.x ?? 0) - (first?.x ?? 0), dy: (second?.y ?? 0) - (first?.y ?? 0) };
    };
    const right = await position('callGraph');
    expect(right.dx).toBeGreaterThan(0);
    expect(right.dy).toBe(0);
    const down = await position('controlFlow');
    expect(down.dy).toBeGreaterThan(0);
    // Inherits edges point from the subclass to its base, which ends up on top.
    const up = await position('classAnatomy');
    expect(up.dy).toBeLessThan(0);
  });
});
