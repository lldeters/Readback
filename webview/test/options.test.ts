import ELK from 'elkjs/lib/elk.bundled.js';
import type { ElkNode, LayoutOptions } from 'elkjs/lib/elk-api';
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
      'elk.layered.edgeRouting.selfLoopDistribution': 'EQUALLY',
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

  it('nests package boxes with ELK routing between them, up to 100 boxes', () => {
    expect(MAX_NESTED_BOXES).toBe(100);
    expect(NESTED_LAYOUT_OPTIONS).toEqual({
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
      'elk.json.shapeCoords': 'ROOT',
      'elk.json.edgeCoords': 'ROOT',
    });
  });

  it('uses only option ids that ELK knows', async () => {
    // ELK ignores unknown ids silently, so a typo would go unnoticed (test/repo/workerBundle.test.ts
    // checks the enum values against the shipped elk.bundled.js).
    const known = new Set((await new ELK().knownLayoutOptions()).map((option) => option.id));
    for (const options of allOptionSets()) {
      for (const key of Object.keys(options)) {
        expect(known, key).toContain(key.replace(/^elk\./, 'org.eclipse.elk.'));
      }
    }
  });
});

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
