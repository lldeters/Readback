// The size policy (P1-110, D12): above maxNodes, groups collapse deepest and largest first; the
// focused symbol's group stays open, and the user's choices win.
import { describe, expect, it } from 'vitest';
import type { Node } from '../../../src/shared/generated/graph';
import { collapseGroups } from '../../src/graph/collapse';
import { deriveGraph } from '../../src/graph/derive';
import { DocumentIndex } from '../../src/graph/documentIndex';
import { DEFAULT_FILTERS } from '../../src/state/viewState';
import { documentOf, edge, node } from './fixtures';

/**
 * 1,000 nodes: 40 classes in 4 modules, each class with 24 members, one of which has a nested
 * function; the modules contain the classes (4 + 40 + 40 × 24 = 1,004 nodes).
 */
function generated(): ReturnType<typeof documentOf> {
  const nodes: Node[] = [];
  const edges = [];
  for (let module = 0; module < 4; module++) {
    const moduleId = `py:m${String(module)}`;
    nodes.push(node(moduleId, 'module'));
    for (let klass = 0; klass < 10; klass++) {
      const classId = `${moduleId}.C${String(klass)}`;
      nodes.push(node(classId, 'class', { parent: moduleId }));
      for (let member = 0; member < 23; member++) {
        const memberId = `${classId}.m${String(member)}`;
        nodes.push(node(memberId, 'method', { parent: classId }));
        if (member > 0) {
          edges.push(edge('calls', `${classId}.m${String(member - 1)}`, memberId));
        }
      }
      nodes.push(node(`${classId}.m0.inner`, 'function', { parent: `${classId}.m0` }));
    }
  }
  return documentOf(nodes, edges, 'classAnatomy');
}

function derive(collapsed: Record<string, boolean> = {}, anchor?: string, maxNodes = 300) {
  return deriveGraph({
    document: generated(),
    filters: DEFAULT_FILTERS,
    hops: 1,
    collapsed,
    maxNodes,
    anchor,
  });
}

describe('collapsing large graphs', () => {
  it('starts 1,000 nodes collapsed, with at most maxNodes shown and the warning (P1-110)', () => {
    const graph = derive();
    expect(graph.size.total).toBe(1004);
    expect(graph.size.warning).toBe(true);
    expect(graph.size.shown).toBeLessThanOrEqual(300);
    // Member rows count: the shown size is the number of drawn nodes.
    expect(graph.nodes).toHaveLength(graph.size.shown);
    // The methods with nested functions (depth 2) go first, then the largest classes.
    for (let klass = 0; klass < 10; klass++) {
      expect(graph.autoCollapsed.has(`py:m0.C${String(klass)}.m0`)).toBe(true);
    }
    expect(graph.collapsed.get('py:m0.C0')).toBe(24);
    // Edges into collapsed classes end at the class; edges inside one disappear.
    expect(
      graph.edges.every((shown) => graph.nodes.some((drawn) => drawn.id === shown.source)),
    ).toBe(true);
  });

  it('collapses no more than needed', () => {
    const graph = derive();
    // Each collapsed class saves its 24 members (counted with the collapsed m0).
    expect(graph.size.shown).toBeGreaterThan(300 - 24);
  });

  it('shows the children of a group the user expands', () => {
    const before = derive();
    const group = [...before.collapsed.keys()].find((key) => /^py:m\d\.C\d$/.test(key));
    expect(group).toBeDefined();
    const after = derive({ [group ?? '']: false });
    expect(after.collapsed.has(group ?? '')).toBe(false);
    const members = after.nodes.filter((shown) => shown.parent === group);
    expect(members).toHaveLength(23);
    // Other groups collapse instead, so the limit still holds.
    expect(after.size.shown).toBeLessThanOrEqual(300);
  });

  it('keeps the focused symbol and its containers open', () => {
    const graph = derive({}, 'py:m3.C9.m0.inner');
    expect(graph.nodes.map((shown) => shown.id)).toContain('py:m3.C9.m0.inner');
    expect(graph.collapsed.has('py:m3.C9')).toBe(false);
    expect(graph.collapsed.has('py:m3.C9.m0')).toBe(false);
  });

  it('applies the user collapsing a group even below the limit', () => {
    const graph = derive({ 'py:m1': true }, undefined, 5000);
    expect(graph.size.warning).toBe(false);
    expect(graph.collapsed.get('py:m1')).toBe(250);
    expect(graph.autoCollapsed.size).toBe(0);
    expect(graph.nodes.some((shown) => shown.id.startsWith('py:m1.'))).toBe(false);
  });

  it('stops when nothing is left to collapse', () => {
    const nodes = Array.from({ length: 400 }, (_, index) =>
      node(`py:m.f${String(index)}`, 'function'),
    );
    const graph = deriveGraph({
      document: documentOf(nodes),
      filters: DEFAULT_FILTERS,
      hops: 1,
      collapsed: {},
      maxNodes: 300,
    });
    expect(graph.size).toEqual({ total: 400, shown: 400, maxNodes: 300, warning: true });
    expect(graph.collapsed.size).toBe(0);
  });

  it('orders groups by depth, then size, then document order', () => {
    const index = new DocumentIndex(
      documentOf([
        node('a', 'class'),
        node('a.x', 'method', { parent: 'a' }),
        node('b', 'class'),
        node('b.x', 'method', { parent: 'b' }),
        node('b.y', 'method', { parent: 'b' }),
        node('b.y.f', 'function', { parent: 'b.y' }),
      ]),
    );
    const visible = new Set(index.nodes.map((shown) => shown.id));
    const options = { choices: {}, keepOpen: new Set<string>() };
    // b.y is deepest; then b (larger) before a.
    expect([...collapseGroups(index, visible, { ...options, maxNodes: 5 }).automatic]).toEqual([
      'b.y',
    ]);
    expect([...collapseGroups(index, visible, { ...options, maxNodes: 3 }).automatic]).toEqual([
      'b.y',
      'b',
    ]);
    expect([...collapseGroups(index, visible, { ...options, maxNodes: 1 }).automatic]).toEqual([
      'b.y',
      'b',
      'a',
    ]);
    expect(collapseGroups(index, visible, { ...options, maxNodes: 1 }).shown).toBe(2);
  });
});
