// The size policy (P1-110, D12): above maxNodes, groups collapse deepest and largest first; the
// focused symbol's group stays open, and the user's choices win. The module graph also has a line
// budget (owner decision of 2026-12-06): above it, the innermost packages that bring the most drawn
// lines collapse first.
import { describe, expect, it } from 'vitest';
import type { Edge, GraphDocument, Node } from '../../../src/shared/generated/graph';
import { nodeAriaLabel } from '../../src/graph/aria';
import { collapseGroups } from '../../src/graph/collapse';
import { deriveGraph } from '../../src/graph/derive';
import { DocumentIndex } from '../../src/graph/documentIndex';
import { buildLayoutInput } from '../../src/graph/elk/buildLayoutInput';
import { MODULE_GRAPH_LINE_BUDGET } from '../../src/graph/elk/options';
import { estimateTextWidth } from '../../src/graph/measure';
import { DEFAULT_FILTERS } from '../../src/state/viewState';
import { documentOf, edge, node } from './fixtures';
import { denseModuleGraph } from './moduleGraphs';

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

/**
 * A base class with `members` methods and `subclasses` subclasses of `own` methods each: every
 * subclass card lists the base's methods as inherited rows.
 */
function hierarchy(
  members: number,
  subclasses: number,
  own: number,
): ReturnType<typeof documentOf> {
  const base = 'py:m.Base';
  const nodes: Node[] = [node(base, 'class', { props: { mro: [base, 'py:builtins.object'] } })];
  const edges = [];
  for (let member = 0; member < members; member++) {
    nodes.push(node(`${base}.m${String(member)}`, 'method', { parent: base }));
  }
  for (let subclass = 0; subclass < subclasses; subclass++) {
    const classId = `py:m.Sub${String(subclass)}`;
    nodes.push(node(classId, 'class', { props: { mro: [classId, base, 'py:builtins.object'] } }));
    for (let member = 0; member < own; member++) {
      nodes.push(node(`${classId}.own${String(member)}`, 'method', { parent: classId }));
    }
    edges.push(edge('inherits', classId, base));
  }
  return documentOf(nodes, edges, 'classAnatomy');
}

/** What the class anatomy builder draws: every box and every row of a card counts once. */
function drawnRows(graph: ReturnType<typeof deriveGraph>): number {
  let count = 0;
  for (const box of buildLayoutInput(graph, estimateTextWidth).boxes) {
    count += 1;
    if (box.type === 'classCard') {
      count += box.sections.reduce((sum, section) => sum + section.rows.length, 0);
    }
  }
  return count;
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

  // P1-046: a group's own status counts only its own statements (D06), so collapsing must not hide
  // the changes of its members.
  it('counts the changes that each collapsed group hides, and its box and label show them', () => {
    const document = generated();
    const changes: Readonly<Record<string, 'added' | 'modified' | 'deleted'>> = {
      'py:m0.C0.m0.inner': 'modified',
      'py:m1.C3.m5': 'added',
      'py:m1.C3.m6': 'deleted',
    };
    for (const shown of document.nodes) {
      shown.change = changes[shown.id] ?? 'unchanged';
    }
    const graph = deriveGraph({
      document,
      filters: DEFAULT_FILTERS,
      hops: 1,
      collapsed: {},
      maxNodes: 300,
    });
    const groupOf = (id: string): string => graph.shownAs.get(id) ?? id;
    expect(groupOf('py:m1.C3.m5')).toBe('py:m1.C3');
    expect(graph.changedInside.get('py:m1.C3')).toBe(2);
    expect(graph.changedInside.get(groupOf('py:m0.C0.m0.inner'))).toBe(1);
    // Groups that hide no change are left out.
    expect(graph.changedInside.size).toBe(2);
    const input = buildLayoutInput(graph, estimateTextWidth);
    const box = input.boxes.find((candidate) => candidate.id === 'py:m1.C3');
    if (box?.type !== 'classCard') {
      throw new Error('py:m1.C3 is no collapsed card');
    }
    expect(box.changedInside).toBe(2);
    expect(nodeAriaLabel(box.node, { hidden: 24, changedInside: 2 })).toBe(
      'Class C3, 24 hidden nodes, 2 hidden changes',
    );
    // A plain document has no changes to hide.
    expect(derive().changedInside.size).toBe(0);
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

  it('counts the inherited rows of class cards (P1-110)', () => {
    const graph = deriveGraph({
      document: hierarchy(30, 20, 5),
      filters: DEFAULT_FILTERS,
      hops: 1,
      collapsed: {},
      maxNodes: 300,
    });
    // 1 + 30 for the base, 1 + 5 + 30 inherited rows for each subclass.
    expect(graph.size.total).toBe(31 + 20 * 36);
    expect(graph.size.warning).toBe(true);
    expect(graph.size.shown).toBeLessThanOrEqual(300);
    expect(drawnRows(graph)).toBe(graph.size.shown);
    // The subclasses are the largest groups; a collapsed one hides its inherited rows too.
    expect(graph.collapsed.get('py:m.Sub0')).toBe(35);
    expect(graph.inherited.get('py:m.Sub19')).toHaveLength(30);
    expect(graph.collapsed.has('py:m.Base')).toBe(false);
    // Only the open cards list their rows; the collapsed ones are counted only.
    expect(graph.inherited.has('py:m.Sub0')).toBe(false);
    expect([...graph.inherited.keys()].every((id) => !graph.collapsed.has(id))).toBe(true);
  });

  it('lists inherited rows only for the drawn cards of a deep hierarchy', () => {
    // A chain of 400 classes with 5 methods each: every class inherits from all classes above it
    // (at most the 100 of its MRO, the engine's cap), 2,000 nodes and 173,250 rows.
    const nodes: Node[] = [];
    const ids: string[] = [];
    for (let level = 0; level < 400; level++) {
      const classId = `py:m.C${String(level)}`;
      ids.unshift(classId);
      nodes.push(node(classId, 'class', { props: { mro: ids.slice(0, 100) } }));
      for (let member = 0; member < 5; member++) {
        nodes.push(
          node(`${classId}.m${String(level)}_${String(member)}`, 'method', { parent: classId }),
        );
      }
    }
    const graph = deriveGraph({
      document: documentOf(nodes, [], 'classAnatomy'),
      filters: DEFAULT_FILTERS,
      hops: 1,
      collapsed: {},
      maxNodes: 300,
      anchor: 'py:m.C399',
    });
    // Class k inherits the 5 methods of each of its min(k, 99) bases.
    expect(graph.size.total).toBe(2400 + 5 * ((99 * 100) / 2 + 300 * 99));
    // 399 collapsed cards and the anchor's open card: itself, its 5 methods and 495 inherited rows.
    expect(graph.size.shown).toBe(399 + 1 + 5 + 495);
    expect(graph.size.warning).toBe(true);
    expect(drawnRows(graph)).toBe(graph.size.shown);
    // The anchor's card stays open and lists the 99 bases' methods; no collapsed card lists any.
    expect(graph.inherited.get('py:m.C399')).toHaveLength(495);
    expect(graph.inherited.size).toBe(
      graph.nodes.filter((shown) => shown.kind === 'class' && !graph.collapsed.has(shown.id))
        .length,
    );
  });

  it('keeps many subclasses of a large base at maxNodes drawn rows', () => {
    const graph = deriveGraph({
      document: hierarchy(250, 50, 1),
      filters: DEFAULT_FILTERS,
      hops: 1,
      collapsed: {},
      maxNodes: 300,
    });
    expect(graph.size.total).toBe(251 + 50 * 252);
    expect(graph.size.shown).toBeLessThanOrEqual(300);
    expect(drawnRows(graph)).toBe(graph.size.shown);
  });

  it('lists inherited rows only for visible members', () => {
    const filtered = hierarchy(3, 1, 1);
    filtered.nodes.push(node('py:m.Base._hidden', 'method', { parent: 'py:m.Base' }));
    const graph = deriveGraph({
      document: filtered,
      filters: { ...DEFAULT_FILTERS, showPrivate: false },
      hops: 1,
      collapsed: {},
      maxNodes: 300,
    });
    expect(graph.inherited.get('py:m.Sub0')?.map((row) => row.node.label)).toEqual([
      'm0',
      'm1',
      'm2',
    ]);
    // The base with its 3 public methods, the subclass with its own and 3 inherited rows.
    expect(graph.size.total).toBe(4 + 2 + 3);
    // A member the subclass defines itself shadows the base's.
    const document = hierarchy(3, 1, 0);
    document.nodes.push(node('py:m.Sub0.m1', 'method', { parent: 'py:m.Sub0' }));
    const shadowed = deriveGraph({
      document,
      filters: DEFAULT_FILTERS,
      hops: 1,
      collapsed: {},
      maxNodes: 300,
    });
    expect(shadowed.inherited.get('py:m.Sub0')?.map((row) => row.node.label)).toEqual(['m0', 'm2']);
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

/** The module graph a view derives with the defaults, maxNodes 300 unless given. */
function moduleView(
  document: GraphDocument,
  collapsed: Record<string, boolean> = {},
  extra: { anchor?: string; maxNodes?: number } = {},
) {
  return deriveGraph({
    document,
    filters: DEFAULT_FILTERS,
    hops: 1,
    collapsed,
    maxNodes: extra.maxNodes ?? 300,
    anchor: extra.anchor,
  });
}

/** The lines the node policy alone leaves: the same collapse without a line budget. */
function linesWithoutBudget(document: GraphDocument, maxNodes = 300): number {
  const index = new DocumentIndex(document);
  const visible = new Set(index.nodes.map((shown) => shown.id));
  const result = collapseGroups(index, visible, {
    maxNodes,
    choices: {},
    keepOpen: new Set(),
    lines: { edges: index.edges, limit: Number.MAX_SAFE_INTEGER },
  });
  return result.lines?.drawn ?? 0;
}

/**
 * Packages `a` and `b` of `modules` modules each and a module `top` that every module imports;
 * the modules of `a` also import each other in a ring, so `a` brings more lines.
 */
function twoPackages(modules: number): GraphDocument {
  const nodes: Node[] = [node('py:top', 'module')];
  const edges: Edge[] = [];
  for (const pkg of ['a', 'b']) {
    nodes.push(node(`py:${pkg}`, 'module', { props: { packageInit: true } }));
    for (let module = 0; module < modules; module++) {
      const id = `py:${pkg}.m${String(module)}`;
      nodes.push(node(id, 'module', { parent: `py:${pkg}` }));
      edges.push(edge('imports', id, 'py:top'));
      if (pkg === 'a') {
        edges.push(edge('imports', id, `py:a.m${String((module + 1) % modules)}`));
      }
    }
  }
  return documentOf(nodes, edges, 'moduleGraph');
}

describe("the module graph's line budget (D12, owner decision of 2026-12-06)", () => {
  it('draws at most the budget for 500 interconnected modules', () => {
    const document = denseModuleGraph({ packages: 5, modules: 100, imports: 8 });
    expect(document.edges.length).toBeGreaterThan(5000);
    // maxNodes alone collapses three of the five packages and leaves far too many lines.
    expect(linesWithoutBudget(document)).toBeGreaterThan(2000);
    const graph = moduleView(document);
    expect(graph.edges.length).toBeLessThanOrEqual(MODULE_GRAPH_LINE_BUDGET);
    expect(graph.size.lines).toEqual({
      drawn: graph.edges.length,
      limit: MODULE_GRAPH_LINE_BUDGET,
      collapsed: 2,
    });
    expect(graph.size.warning).toBe(true);
    expect(graph.size.shown).toBe(graph.nodes.length);
    // Every package is a box that hides its 100 modules; edges into them end at the package.
    for (let pkg = 0; pkg < 5; pkg++) {
      expect(graph.collapsed.get(`py:pkg${String(pkg)}`)).toBe(100);
    }
    expect(graph.nodes.map((shown) => shown.id)).toEqual([
      'py:pkg0',
      'py:pkg1',
      'py:pkg2',
      'py:pkg3',
      'py:pkg4',
      'py:os',
      'py:json',
      'py:typing',
    ]);
  });

  it('draws at most the budget for 1,000 modules in packages of 50', () => {
    const document = denseModuleGraph({ packages: 20, modules: 50, imports: 8 });
    expect(linesWithoutBudget(document)).toBeGreaterThan(2000);
    const graph = moduleView(document);
    expect(graph.edges.length).toBeLessThanOrEqual(MODULE_GRAPH_LINE_BUDGET);
    expect(graph.size.lines?.drawn).toBe(graph.edges.length);
    // maxNodes collapsed 15 packages, the budget the other five.
    expect(graph.size.lines?.collapsed).toBe(5);
    expect(graph.autoCollapsed.size).toBe(20);
    const { boxes, edges } = buildLayoutInput(graph, estimateTextWidth);
    expect(boxes).toHaveLength(23);
    expect(edges.length).toBe(graph.edges.length);
  });

  it('collapses the package that brings the most lines first, and no more than needed', () => {
    const document = twoPackages(10);
    // 10 lines from each package to top, 10 within a: 30 lines; a brings 20, b 10.
    expect(moduleView(document).edges).toHaveLength(30);
    const index = new DocumentIndex(document);
    const visible = new Set(index.nodes.map((shown) => shown.id));
    const collapse = (limit: number) =>
      collapseGroups(index, visible, {
        maxNodes: 300,
        choices: {},
        keepOpen: new Set(),
        lines: { edges: index.edges, limit },
      });
    expect(collapse(30).automatic.size).toBe(0);
    expect(collapse(30).lines?.drawn).toBe(30);
    // Collapsing a leaves 10 lines from b and one from a.
    expect([...collapse(29).automatic]).toEqual(['py:a']);
    expect(collapse(29).lines?.drawn).toBe(11);
    expect([...collapse(10).automatic]).toEqual(['py:a', 'py:b']);
    expect(collapse(10).lines?.drawn).toBe(2);
    expect([...(collapse(10).lines?.collapsed ?? [])]).toEqual(['py:a', 'py:b']);
    // Nothing is left to collapse: the budget cannot hold.
    expect(collapse(1).lines?.drawn).toBe(2);
  });

  it("keeps the user's choices and the focused symbol's package open", () => {
    const document = denseModuleGraph({ packages: 5, modules: 100, imports: 8 });
    const expanded = moduleView(document, { 'py:pkg3': false });
    expect(expanded.collapsed.has('py:pkg3')).toBe(false);
    // The budget collapses every other package, and the lines of pkg3 stay above it.
    for (const other of ['py:pkg0', 'py:pkg1', 'py:pkg2', 'py:pkg4']) {
      expect(expanded.collapsed.has(other)).toBe(true);
    }
    expect(expanded.edges.length).toBeGreaterThan(MODULE_GRAPH_LINE_BUDGET);
    expect(expanded.size.lines?.drawn).toBe(expanded.edges.length);
    const focused = moduleView(document, {}, { anchor: 'py:pkg2.mod7' });
    expect(focused.collapsed.has('py:pkg2')).toBe(false);
    expect(focused.nodes.some((shown) => shown.id === 'py:pkg2.mod7')).toBe(true);
    // A package the user collapses counts as collapsed and is no package the budget collapsed.
    const chosen = moduleView(document, { 'py:pkg0': true });
    expect(chosen.collapsed.has('py:pkg0')).toBe(true);
    expect(chosen.autoCollapsed.has('py:pkg0')).toBe(false);
    expect(chosen.edges.length).toBeLessThanOrEqual(MODULE_GRAPH_LINE_BUDGET);
  });

  it('collapses inner packages before the package around them', () => {
    const nodes: Node[] = [node('py:p', 'module', { props: { packageInit: true } })];
    const edges: Edge[] = [];
    for (const inner of ['x', 'y']) {
      nodes.push(node(`py:p.${inner}`, 'module', { parent: 'py:p', props: { packageInit: true } }));
      for (let module = 0; module < 4; module++) {
        const id = `py:p.${inner}.m${String(module)}`;
        nodes.push(node(id, 'module', { parent: `py:p.${inner}` }));
        edges.push(edge('imports', id, 'py:other'));
      }
    }
    nodes.push(node('py:other', 'module'));
    const index = new DocumentIndex(documentOf(nodes, edges, 'moduleGraph'));
    const visible = new Set(index.nodes.map((shown) => shown.id));
    const collapse = (limit: number) =>
      collapseGroups(index, visible, {
        maxNodes: 300,
        choices: {},
        keepOpen: new Set(),
        lines: { edges: index.edges, limit },
      });
    // p brings all 8 lines, but p.x and p.y go first (x before y in document order).
    expect([...collapse(7).automatic]).toEqual(['py:p.x']);
    expect([...collapse(2).automatic]).toEqual(['py:p.x', 'py:p.y']);
    expect([...collapse(1).automatic]).toEqual(['py:p.x', 'py:p.y', 'py:p']);
    expect(collapse(1).lines?.drawn).toBe(1);
  });

  it('cannot collapse modules without packages and leaves the other views alone', () => {
    const flat = denseModuleGraph({ packages: 0, modules: 300, imports: 2 });
    const graph = moduleView(flat, {}, { maxNodes: 500 });
    expect(graph.collapsed.size).toBe(0);
    expect(graph.size.lines?.drawn).toBeGreaterThan(MODULE_GRAPH_LINE_BUDGET);
    expect(graph.size.lines?.collapsed).toBe(0);
    expect(graph.size.warning).toBe(false);
    // A call graph with as many edges has no line budget.
    const calls = moduleView({ ...flat, view: 'callGraph' }, {}, { maxNodes: 500 });
    expect(calls.size.lines).toBeUndefined();
    expect(calls.edges.length).toBe(graph.edges.length);
  });
});
