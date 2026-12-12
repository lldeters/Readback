// The display list of the export (WP25, D13): every view's laid-out graph as primitives in flow
// coordinates, with the boxes, texts, icons, change marks, edges, arrowheads, labels and cycle
// marks the canvas draws, in a fixed order; the state matrix as a table. Compared documents: the
// change bands and per-status arrowheads of edges, row stripes and the hidden-changes dot; the
// confidence dashes, removed-lines notes, external names and row loops.
import { describe, expect, it } from 'vitest';
import type { GraphDocument } from '../../../src/shared/generated/graph';
import {
  EXPORT_MARGIN,
  boundsOf,
  buildDisplayList,
  dashOf,
  type DisplayList,
  type Primitive,
  type TextPrimitive,
} from '../../src/export/displayList';
import type { Rgba } from '../../src/export/color';
import { HIDDEN_CHANGES_SYMBOL } from '../../src/components/ChangeMark';
import { ICONS } from '../../src/export/icons';
import { ROW_HEIGHT } from '../../src/graph/cardContent';
import { buildMatrixDisplayList, matrixClassOf } from '../../src/export/matrix';
import { estimateFontWidth } from '../../src/export/textFit';
import { hasKind, type NodeOfKind } from '../../src/graph/documentIndex';
import type { ClassCardModel } from '../../src/graph/elk/layoutModel';
import { laidOut, type DoneSnapshot } from '../anatomy';
import {
  anatomyCasesDocument,
  anatomyDocument,
  callGraphSnapshot,
  controlFlowDocument,
  controlFlowSnapshot,
  documentOf,
  edge,
  id,
  moduleGraphSnapshot,
  node,
} from '../graph/fixtures';
import { changed } from './compared';
import { COLORS, fakeStyleSource } from './fakeStyles';

function listOf(snapshot: DoneSnapshot, title = 'Test'): DisplayList {
  return buildDisplayList(snapshot, {
    styles: fakeStyleSource(),
    measure: estimateFontWidth,
    title,
  });
}

function texts(list: DisplayList): TextPrimitive[] {
  return list.items.filter((item): item is TextPrimitive => item.kind === 'text');
}

function ofKind<K extends Primitive['kind']>(
  list: DisplayList,
  kind: K,
): Extract<Primitive, { kind: K }>[] {
  return list.items.filter((item): item is Extract<Primitive, { kind: K }> => item.kind === kind);
}

/** Every number in the list is finite. */
function allFinite(list: DisplayList): boolean {
  const numbers: number[] = [list.x, list.y, list.width, list.height];
  const collect = (value: unknown): void => {
    if (typeof value === 'number') {
      numbers.push(value);
    } else if (Array.isArray(value)) {
      value.forEach(collect);
    } else if (typeof value === 'object' && value !== null) {
      Object.values(value).forEach(collect);
    }
  };
  collect(list.items);
  return numbers.every((value) => Number.isFinite(value));
}

function sameColor(a: Rgba, b: Rgba): boolean {
  return a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a;
}

/** The same color, whatever its opacity (bands and deleted edges are translucent). */
function sameHue(a: Rgba | undefined, b: Rgba): boolean {
  return a?.r === b.r && a.g === b.g && a.b === b.b;
}

/** The arrowheads: triangles. */
function headsOf(list: DisplayList): Extract<Primitive, { kind: 'polygon' }>[] {
  return ofKind(list, 'polygon').filter((polygon) => polygon.points.length === 3);
}

/** The text drawn at the start of a box, cut or not. */
function drawsText(list: DisplayList, text: string): boolean {
  return texts(list).some(
    (item) => item.text === text || (item.title === text && item.text.endsWith('…')),
  );
}

describe('the display list of the class anatomy', () => {
  it('draws every card with its frame, title, icon and member rows', async () => {
    const snapshot = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const list = listOf(snapshot);
    expect(allFinite(list)).toBe(true);
    const cards = snapshot.input.boxes.filter(
      (box): box is ClassCardModel => box.type === 'classCard',
    );
    expect(cards.length).toBeGreaterThan(1);
    for (const card of cards) {
      expect(drawsText(list, card.node.label), card.node.label).toBe(true);
      for (const row of card.sections.flatMap((section) => section.rows)) {
        // A row's name may be cut where its detail and note do not fit.
        expect(
          texts(list).some(
            (item) =>
              item.text === row.content.name ||
              row.content.name.startsWith(item.text.replace('…', '')),
          ),
          row.content.name,
        ).toBe(true);
      }
    }
    // A frame per card: a filled rect and an inset outline.
    const frames = ofKind(list, 'rect').filter((rect) => rect.stroke !== undefined);
    expect(frames.length).toBeGreaterThanOrEqual(cards.length);
    // The class icon is drawn once per card title.
    const classIcons = ofKind(list, 'icon').filter((icon) => icon.shape === ICONS.class);
    expect(classIcons.length).toBeGreaterThanOrEqual(cards.length);
  });

  it('frames the whole drawing with a margin, in the canvas color', async () => {
    const snapshot = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const list = listOf(snapshot);
    const bounds = boundsOf(list.items);
    expect(bounds).toBeDefined();
    if (bounds === undefined) {
      return;
    }
    expect(list.x).toBeLessThanOrEqual(bounds.x - EXPORT_MARGIN + 1);
    expect(list.y).toBeLessThanOrEqual(bounds.y - EXPORT_MARGIN + 1);
    expect(list.x + list.width).toBeGreaterThanOrEqual(bounds.x + bounds.width + EXPORT_MARGIN - 1);
    expect(list.y + list.height).toBeGreaterThanOrEqual(
      bounds.y + bounds.height + EXPORT_MARGIN - 1,
    );
    expect(list.background).toEqual(COLORS.background);
  });

  it('is the same for two layouts of the same document', async () => {
    const first = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const second = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    expect(listOf(second)).toEqual(listOf(first));
  });

  it('draws a stripe beside each changed row, in its status’s color and line style', async () => {
    const document = changed(anatomyDocument(), {
      [id('RetryingClient.get')]: 'added',
      [id('RetryingClient._send')]: 'modified',
      [id('RetryingClient._log_retry')]: 'deleted',
    });
    const list = listOf(await laidOut(document, { anchor: id('RetryingClient') }));
    const stripes = ofKind(list, 'path').filter((path) => {
      const [segment] = path.segments;
      return (
        path.segments.length === 1 &&
        segment?.controls === undefined &&
        segment?.to.x === path.start.x &&
        segment.to.y - path.start.y === ROW_HEIGHT &&
        path.stroke.width === 2
      );
    });
    expect(stripes.map((path) => [path.stroke.color, path.stroke.dash])).toEqual(
      expect.arrayContaining([
        [COLORS.added, undefined],
        [COLORS.modified, [2, 3]],
        [COLORS.deleted, [6, 4]],
      ]),
    );
    expect(stripes).toHaveLength(3);
    // And the change symbols in the rows.
    for (const symbol of ['+', '~', '−']) {
      expect(
        texts(list).some((item) => item.text === symbol),
        symbol,
      ).toBe(true);
    }
  });

  it('marks a collapsed card or method that hides changes with the dot', async () => {
    const card = listOf(
      await laidOut(
        changed(anatomyDocument(), {
          [id('BaseClient.session')]: 'added',
          [id('BaseClient.__init__')]: 'added',
        }),
        { anchor: id('RetryingClient'), collapsed: { [id('BaseClient')]: true } },
      ),
    );
    const dots = texts(card).filter((item) => item.text === HIDDEN_CHANGES_SYMBOL);
    expect(dots).toHaveLength(1);
    expect(dots[0]?.color).toEqual(COLORS.modified);
    // Without hidden changes, no dot.
    const plain = listOf(
      await laidOut(anatomyDocument(), {
        anchor: id('RetryingClient'),
        collapsed: { [id('BaseClient')]: true },
      }),
    );
    expect(texts(plain).some((item) => item.text === HIDDEN_CHANGES_SYMBOL)).toBe(false);
    const outer = 'py:anatomy_cases.Outer';
    const method = listOf(
      await laidOut(changed(anatomyCasesDocument(), { [`${outer}.run.helper`]: 'modified' }), {
        anchor: outer,
        collapsed: { [`${outer}.run`]: true },
      }),
    );
    expect(texts(method).filter((item) => item.text === HIDDEN_CHANGES_SYMBOL)).toHaveLength(1);
  });

  it('draws a recursive method’s call as a loop of cubic segments at its row', async () => {
    const document: GraphDocument = {
      ...documentOf(
        [node('py:m.C', 'class'), node('py:m.C.walk', 'method', { parent: 'py:m.C' })],
        [edge('calls', 'py:m.C.walk', 'py:m.C.walk')],
        'classAnatomy',
      ),
      focus: 'py:m.C',
    };
    const snapshot = await laidOut(document, { anchor: 'py:m.C' });
    expect(snapshot.input.edges.map((model) => model.rowLoop)).toEqual([true]);
    const list = listOf(snapshot);
    const loops = ofKind(list, 'path').filter((path) =>
      path.segments.some((segment) => segment.controls !== undefined),
    );
    expect(loops).toHaveLength(1);
    expect(headsOf(list)).toHaveLength(1);
  });

  it('draws a collapsed card as its summary row with the hidden count', async () => {
    const document = anatomyDocument();
    const snapshot = await laidOut(document, {
      anchor: id('RetryingClient'),
      collapsed: { [id('BaseClient')]: true },
    });
    const list = listOf(snapshot);
    const collapsed = snapshot.input.boxes.find(
      (box) => box.type === 'classCard' && box.collapsed !== undefined,
    );
    expect(collapsed).toBeDefined();
    expect(texts(list).some((item) => item.text.includes('hidden member'))).toBe(true);
  });

  it('puts the edges below the boxes and every arrowhead after its line', async () => {
    const snapshot = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const list = listOf(snapshot);
    const firstBoxFill = list.items.findIndex(
      (item) => item.kind === 'rect' && item.fill !== undefined && item.width > 100,
    );
    const lastPath = list.items.findLastIndex(
      (item) => item.kind === 'path' && item.stroke.width <= 2,
    );
    expect(firstBoxFill).toBeGreaterThan(-1);
    expect(lastPath).toBeGreaterThan(-1);
    // Stripes of changed rows are paths too, but this document is not compared.
    expect(lastPath).toBeLessThan(firstBoxFill);
    const heads = ofKind(list, 'polygon').filter((polygon) => polygon.points.length === 3);
    expect(heads.length).toBe(snapshot.input.edges.length);
  });
});

describe('the display list of the call graph', () => {
  it('draws the boxes, the unresolved reasons and a head per edge', async () => {
    const snapshot = await laidOut(callGraphSnapshot('placeOrder'), {
      anchor: 'py:shop.orders.place_order',
    });
    const list = listOf(snapshot);
    expect(allFinite(list)).toBe(true);
    for (const box of snapshot.input.boxes) {
      expect(drawsText(list, box.node.label), box.node.label).toBe(true);
      if (box.type === 'function' && box.reason !== undefined) {
        for (const line of box.reason) {
          expect(drawsText(list, line), line).toBe(true);
        }
      }
    }
    const heads = ofKind(list, 'polygon').filter((polygon) => polygon.points.length === 3);
    expect(heads.length).toBe(snapshot.input.edges.length);
    // Unresolved boxes have a dotted frame.
    const unresolved = snapshot.input.boxes.some((box) => hasKind(box.node, 'unresolved'));
    expect(unresolved).toBe(true);
    expect(ofKind(list, 'rect').some((rect) => rect.stroke?.dash !== undefined)).toBe(true);
  });

  it('keeps hostile labels as plain text', async () => {
    const hostile = '<img src=x onerror=alert(1)>';
    const script = '</text><script>alert(1)</script>';
    const document = documentOf(
      [
        node('py:m.a', 'function', { label: hostile }),
        node('py:m.b', 'function', { label: script }),
      ],
      [edge('calls', 'py:m.a', 'py:m.b')],
    );
    const snapshot = await laidOut(document, { anchor: 'py:m.a' });
    const list = listOf(snapshot);
    expect(drawsText(list, hostile)).toBe(true);
    expect(drawsText(list, script)).toBe(true);
  });

  it('dashes inferred and unresolved edges and leaves certain ones solid', async () => {
    const document = documentOf(
      ['a', 'b', 'c', 'd'].map((name) => node(`py:m.${name}`, 'function')),
      [
        edge('calls', 'py:m.a', 'py:m.b'),
        edge('calls', 'py:m.a', 'py:m.c', { confidence: 'inferred' }),
        edge('calls', 'py:m.a', 'py:m.d', { confidence: 'unresolved' }),
      ],
    );
    const list = listOf(await laidOut(document, { anchor: 'py:m.a' }));
    const lines = ofKind(list, 'path').filter((path) => sameColor(path.stroke.color, COLORS.edge));
    expect(lines.map((path) => path.stroke.dash)).toEqual(
      expect.arrayContaining([undefined, [6, 4], [2, 4]]),
    );
    expect(lines).toHaveLength(3);
  });

  it('marks a summary box that hides changes with the dot, unless it changed itself', async () => {
    const hiding = listOf(
      await laidOut(changed(moduleGraphSnapshot('workspace'), { 'py:ring.a': 'modified' }), {
        anchor: 'py:app',
        collapsed: { 'py:ring': true },
      }),
    );
    expect(texts(hiding).filter((item) => item.text === HIDDEN_CHANGES_SYMBOL)).toHaveLength(1);
    const own = listOf(
      await laidOut(moduleGraphSnapshot('shopDeleted'), {
        anchor: 'py:app',
        collapsed: { 'py:shop~module': true },
      }),
    );
    expect(texts(own).some((item) => item.text === HIDDEN_CHANGES_SYMBOL)).toBe(false);
  });

  it('shows the hidden count of a collapsed group', async () => {
    const snapshot = await laidOut(moduleGraphSnapshot('workspace'), {
      anchor: 'py:app',
      collapsed: { 'py:shop': true },
    });
    const summary = snapshot.input.boxes.find((box) => box.type === 'summary');
    expect(summary?.type).toBe('summary');
    if (summary?.type === 'summary') {
      expect(
        texts(listOf(snapshot)).some((item) => item.text === `+${String(summary.hidden)}`),
      ).toBe(true);
    }
  });
});

describe('the display list of the control flow', () => {
  it('draws decisions as hexagons, terminals round, and the branch labels on a plate', async () => {
    const snapshot = await laidOut(controlFlowSnapshot('classify'));
    const list = listOf(snapshot);
    expect(allFinite(list)).toBe(true);
    const decisions = snapshot.input.boxes.filter(
      (box) => box.type === 'flow' && box.shape === 'decision',
    );
    expect(decisions.length).toBeGreaterThan(0);
    expect(ofKind(list, 'polygon').filter((polygon) => polygon.points.length === 6).length).toBe(
      decisions.length,
    );
    expect(ofKind(list, 'rect').some((rect) => rect.radius === 16)).toBe(true);
    const labels = snapshot.input.edges.filter(
      (model) => model.branch !== undefined || model.text !== undefined,
    );
    expect(labels.length).toBeGreaterThan(0);
    // Each label has a plate with the label's radius and its text.
    expect(
      ofKind(list, 'rect').filter((rect) => rect.radius === 3 && rect.height === 16).length,
    ).toBe(labels.length);
  });

  it('notes the lines removed at a node of a compared control flow', async () => {
    const flow = controlFlowDocument();
    const document: GraphDocument = {
      ...flow,
      nodes: flow.nodes.map((item) =>
        item.label.startsWith('self._log_retry')
          ? { ...item, change: 'modified', props: { statements: 1, removedLines: 3 } }
          : item,
      ),
    };
    const list = listOf(await laidOut(document));
    expect(drawsText(list, '3 lines removed')).toBe(true);
    expect(drawsText(list, '~')).toBe(true);
  });

  it('leaves out the exits the view does not draw', async () => {
    const snapshot = await laidOut(controlFlowSnapshot('retry'));
    const list = listOf(snapshot);
    for (const omitted of snapshot.input.omitted ?? []) {
      expect(snapshot.input.boxes.some((box) => box.id === omitted)).toBe(false);
    }
    expect(allFinite(list)).toBe(true);
  });
});

describe('the display list of the module graph', () => {
  it('draws the cycle rails and the cycle marks', async () => {
    const snapshot = await laidOut(moduleGraphSnapshot('workspace'), { anchor: 'py:app' });
    const list = listOf(snapshot);
    expect(allFinite(list)).toBe(true);
    const cycles = snapshot.input.edges.filter((model) => model.cycle !== undefined);
    expect(cycles.length).toBeGreaterThan(0);
    // Rails: a 7 px line in the cycle's color and a 4 px gap in the canvas color.
    expect(ofKind(list, 'path').some((path) => path.stroke.width === 7)).toBe(true);
    expect(
      ofKind(list, 'path').some(
        (path) => path.stroke.width === 4 && sameColor(path.stroke.color, COLORS.background),
      ),
    ).toBe(true);
    expect(ofKind(list, 'icon').some((icon) => icon.shape === ICONS.cycle)).toBe(true);
  });

  it('draws package frames first and without fill in the nested graph', async () => {
    const snapshot = await laidOut(moduleGraphSnapshot('workspace'), {
      anchor: 'py:app',
      layout: { nested: true },
    });
    const containers = snapshot.input.boxes.filter((box) => box.type === 'module' && box.container);
    expect(containers.length).toBeGreaterThan(0);
    const list = listOf(snapshot);
    const first = list.items[0];
    expect(first?.kind).toBe('rect');
    if (first?.kind === 'rect') {
      expect(first.fill).toBeUndefined();
      expect(first.stroke).toBeDefined();
    }
  });

  it('lists an expanded external package’s names below its toggle', async () => {
    const snapshot = await laidOut(moduleGraphSnapshot('workspace'), {
      anchor: 'py:app',
      collapsed: { 'py:os': false },
    });
    const list = listOf(snapshot);
    expect(drawsText(list, 'os.path')).toBe(true);
    // The expanded package's toggle points down, the others' to the right.
    const toggles = ofKind(list, 'icon').filter(
      (icon) => icon.shape === ICONS.chevronDown || icon.shape === ICONS.chevronRight,
    );
    const expandable = snapshot.input.boxes.filter(
      (box) => box.type === 'module' && box.expandable,
    );
    expect(toggles).toHaveLength(expandable.length);
    expect(toggles.filter((icon) => icon.shape === ICONS.chevronDown)).toHaveLength(1);
  });

  it('draws a changed edge with a band and an arrowhead in its status’s color', async () => {
    const snapshot = await laidOut(moduleGraphSnapshot('shopDeleted'), { anchor: 'py:app' });
    const list = listOf(snapshot);
    const count = (change: string): number =>
      snapshot.input.edges.filter((model) => model.edge.change === change).length;
    expect(count('deleted')).toBeGreaterThan(0);
    expect(count('added')).toBeGreaterThan(0);
    const bands = ofKind(list, 'path').filter((path) => path.stroke.width === 6);
    expect(bands).toHaveLength(count('deleted') + count('added'));
    expect(
      bands.filter(
        (band) => sameHue(band.stroke.color, COLORS.deleted) && band.stroke.dash?.join() === '10,6',
      ),
    ).toHaveLength(count('deleted'));
    expect(
      bands.filter(
        (band) => sameHue(band.stroke.color, COLORS.added) && band.stroke.dash === undefined,
      ),
    ).toHaveLength(count('added'));
    const heads = headsOf(list);
    expect(heads.filter((head) => sameHue(head.fill, COLORS.deleted))).toHaveLength(
      count('deleted'),
    );
    expect(heads.filter((head) => sameHue(head.fill, COLORS.added))).toHaveLength(count('added'));
    expect(heads).toHaveLength(snapshot.input.edges.length);
  });

  it('marks a deleted package with the minus sign and a dashed frame', async () => {
    const snapshot = await laidOut(moduleGraphSnapshot('shopDeleted'), { anchor: 'py:app' });
    const list = listOf(snapshot);
    expect(texts(list).some((item) => item.text === '−')).toBe(true);
    expect(texts(list).some((item) => item.text === '+')).toBe(true);
    expect(
      ofKind(list, 'rect').some(
        (rect) =>
          rect.stroke !== undefined &&
          sameColor(rect.stroke.color, COLORS.deleted) &&
          rect.stroke.dash !== undefined,
      ),
    ).toBe(true);
  });
});

describe('dashOf', () => {
  it('matches the decision shapes at 2 px and scales with the width', () => {
    expect(dashOf('dotted', 2)).toEqual([2, 3]);
    expect(dashOf('dashed', 2)).toEqual([6, 4]);
    expect(dashOf('solid', 2)).toBeUndefined();
    expect(dashOf('dotted', 1)).toEqual([1, 1.5]);
  });
});

describe('the state matrix as a table', () => {
  function classNode(document: GraphDocument, classId: string): NodeOfKind<'class'> {
    const found = document.nodes.find((candidate) => candidate.id === classId);
    if (found === undefined || !hasKind(found, 'class')) {
      throw new Error(`no class ${classId}`);
    }
    return found;
  }

  it('draws the heading, the headers, the cells and the legend', async () => {
    const document = { ...anatomyDocument(), view: 'stateMatrix' as const };
    const snapshot = await laidOut(document, { anchor: id('RetryingClient') });
    const current = matrixClassOf(snapshot.derived.index, undefined, snapshot.derived.anchor);
    expect(current?.id).toBe(id('RetryingClient'));
    const list = buildMatrixDisplayList(snapshot.derived.index, current, {
      styles: fakeStyleSource(),
      measure: estimateFontWidth,
      title: 'State matrix',
    });
    expect(allFinite(list)).toBe(true);
    const shown = texts(list).map((item) => item.text);
    expect(shown).toContain('Attribute accesses of RetryingClient');
    expect(shown).toContain('_timeout');
    expect(shown).toContain('W');
    expect(shown).toContain('R');
    expect(shown.some((text) => text.startsWith('R reads'))).toBe(true);
    // The grid: one line per row boundary and one per column boundary.
    const matrix = classNode(document, id('RetryingClient'));
    expect(matrix.label).toBe('RetryingClient');
    expect(ofKind(list, 'path').length).toBeGreaterThan(4);
  });

  it('follows the selected class', async () => {
    const snapshot = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const base = matrixClassOf(snapshot.derived.index, id('BaseClient.__init__'), undefined);
    expect(base?.id).toBe(id('BaseClient'));
  });

  it('says so when there is no class', () => {
    const list = buildMatrixDisplayList(
      // An index without classes: a call graph's.
      { nodes: [] } as never,
      undefined,
      { styles: fakeStyleSource(), measure: estimateFontWidth, title: 'State matrix' },
    );
    expect(texts(list).map((item) => item.text)).toEqual([
      'No state matrix is available for this class.',
    ]);
  });
});
