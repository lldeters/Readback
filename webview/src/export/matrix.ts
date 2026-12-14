// The state matrix in an export (WP25, ADR 019): the page shows it as an HTML table in the details
// pane, beside the class cards, so the export draws the table itself, for the class the details
// pane shows: a heading, the independent parts, the table of methods and properties × attributes
// with R, W or RW and the change marks, and the line that explains the letters. The geometry
// follows theme.css (.state-matrix__*): cells padded 2 px × 6 px, 1 px borders that the cells
// share, W and RW bold, changed headers and cells framed 3 px inside their border.
import * as l10n from '@vscode/l10n';
import { changeClass, changeSymbol, classNames } from '../components/ChangeMark';
import {
  BADGE_PADDING,
  CHANGE_MARK_WIDTH,
  NOTE_GAP,
  badgeText,
  type RowBadge,
} from '../graph/cardContent';
import {
  classOf,
  detailClasses,
  independentParts,
  stateMatrixOf,
  type MatrixLine,
} from '../graph/classDetails';
import { hasKind, type DocumentIndex, type NodeOfKind } from '../graph/documentIndex';
import { isInvisible } from './color';
import {
  Painter,
  backgroundOf,
  framed,
  type DisplayList,
  type DisplayListOptions,
} from './displayList';
import { probe, type ProbeNode } from './styles';

/** A line of the table's text (the details pane's line height, rounded). */
const LINE_HEIGHT = 20;
/** The padding of a cell (theme.css .state-matrix__cell). */
const CELL_PADDING_X = 6;
const CELL_PADDING_Y = 2;
const ROW_HEIGHT = LINE_HEIGHT + 2 * CELL_PADDING_Y;
/** The narrowest cell: 2.5 em of the table's font. */
const CELL_MIN_EM = 2.5;
/** The gap between the heading, the parts, the table and the legend. */
const BLOCK_GAP = 8;
const BADGE_HEIGHT = 16;
const BADGE_MARGIN = 4;

/**
 * The class whose state matrix the details pane shows: the class of the selection, else that of
 * the view's anchor, else the first class of the analyzed file (DetailsPanel, ClassDetails).
 */
export function matrixClassOf(
  index: DocumentIndex,
  selected: string | undefined,
  anchor: string | undefined,
): NodeOfKind<'class'> | undefined {
  const id = classOf(selected, index) ?? classOf(anchor, index);
  const classes = detailClasses(index);
  const found =
    classes.find((node) => node.id === id) ?? (id === undefined ? undefined : index.node(id));
  const current = found ?? classes[0];
  return current !== undefined && hasKind(current, 'class') ? current : undefined;
}

interface HeaderCell {
  readonly line: MatrixLine;
  readonly width: number;
}

/** The state matrix of a class as a display list. */
export function buildMatrixDisplayList(
  index: DocumentIndex,
  classNode: NodeOfKind<'class'> | undefined,
  options: DisplayListOptions,
): DisplayList {
  const { styles, measure, title } = options;
  const background = backgroundOf(styles);
  const fallback = styles.look([probe('div', 'class-card')]).color;
  const painter = new Painter(styles, measure, fallback ?? background);
  const heading = painter.look(probe('h3', 'details__heading'));
  const muted = painter.look(probe('p', 'details__empty'));
  let y = 0;
  const line = (text: string, look = heading, room = Infinity): void => {
    painter.text(text, 0, y, LINE_HEIGHT, room, look);
    y += LINE_HEIGHT;
  };
  if (classNode === undefined) {
    line(l10n.t('No state matrix is available for this class.'), muted);
    return framed(title, background, painter.items);
  }
  line(l10n.t('Attribute accesses of {name}', { name: classNode.label }));
  y += BLOCK_GAP / 2;
  const parts = independentParts(classNode, index);
  if (parts.length > 0) {
    const partsBox = probe('div', 'state-matrix__parts');
    line(
      l10n.t('This class consists of {count} independent parts.', { count: String(parts.length) }),
      painter.look(partsBox, probe('p')),
    );
    const listLook = painter.look(partsBox, probe('ul'));
    for (const [position, part] of parts.entries()) {
      line(`${String(position + 1)}. ${part.join(', ')}`, listLook);
    }
    y += BLOCK_GAP;
  }
  const matrix = stateMatrixOf(classNode, index);
  if (matrix === undefined) {
    line(l10n.t('No state matrix is available for this class.'), muted);
    return framed(title, background, painter.items);
  }
  if (matrix.columns.length === 0) {
    line(l10n.t('This class has no attributes.'), muted);
    return framed(title, background, painter.items);
  }
  if (matrix.rows.length === 0) {
    line(l10n.t('This class has no methods or properties.'), muted);
    return framed(title, background, painter.items);
  }
  const table = probe('table', 'state-matrix__table');
  const row = probe('tr');
  const headerProbe = (target: MatrixLine): ProbeNode =>
    probe('th', classNames('state-matrix__header', changeClass(target.change)));
  const selfBadge: RowBadge = { kind: 'selfUnused' };
  const headerWidth = (target: MatrixLine): number => {
    const element = headerProbe(target);
    const nameLook = painter.look(table, row, element, probe('span', 'state-matrix__name'));
    const ownerLook = painter.look(table, row, element, probe('span', 'state-matrix__owner'));
    const badgeLook = painter.look(table, row, element, probe('span', 'badge badge--selfUnused'));
    return (
      (changeSymbol(target.change) === undefined ? 0 : CHANGE_MARK_WIDTH) +
      measure(target.label, nameLook.font) +
      (target.owner === undefined
        ? 0
        : NOTE_GAP + measure(l10n.t('from {name}', { name: target.owner }), ownerLook.font)) +
      (target.selfUnused
        ? BADGE_MARGIN + 2 * BADGE_PADDING + measure(badgeText(selfBadge), badgeLook.font)
        : 0)
    );
  };
  const tableLook = painter.look(table);
  const cellMin = CELL_MIN_EM * tableLook.font.size;
  const cellLook = (access: string | undefined, change: string | undefined) =>
    painter.look(
      table,
      row,
      probe(
        'td',
        classNames(
          'state-matrix__cell',
          access !== undefined && `state-matrix__cell--${access}`,
          changeClass(change),
        ),
      ),
    );
  const cellWidth = (access: string, change: string | undefined): number =>
    (changeSymbol(change) === undefined ? 0 : CHANGE_MARK_WIDTH) +
    measure(access, cellLook(access, change).font);
  const rowHeaders: HeaderCell[] = matrix.rows.map((target) => ({
    line: target,
    width: headerWidth(target),
  }));
  const firstWidth = Math.max(0, ...rowHeaders.map((cell) => cell.width)) + 2 * CELL_PADDING_X;
  const columnWidths = matrix.columns.map((column) => {
    let widest = headerWidth(column);
    for (const target of matrix.rows) {
      const cell = matrix.cells.get(target.id)?.get(column.id);
      if (cell !== undefined) {
        widest = Math.max(widest, cellWidth(cell.access, cell.change));
      }
    }
    return Math.max(cellMin, widest + 2 * CELL_PADDING_X);
  });
  const left = 0;
  const top = y;
  const widths = [firstWidth, ...columnWidths];
  const tableWidth = widths.reduce((sum, width) => sum + width, 0);
  const tableHeight = (matrix.rows.length + 1) * ROW_HEIGHT;
  // The cell backgrounds stay the pane's; the borders are one grid.
  const border = painter.look(table, row, probe('td', 'state-matrix__cell')).borderLeft;
  const drawHeader = (target: MatrixLine, x: number, cellTop: number, width: number): void => {
    const element = headerProbe(target);
    painter.outline(
      { x, y: cellTop, width, height: ROW_HEIGHT },
      painter.look(table, row, element),
    );
    let inner = x + CELL_PADDING_X;
    const textTop = cellTop + CELL_PADDING_Y;
    if (changeSymbol(target.change) !== undefined) {
      painter.changeMark(
        [table, row, element],
        target.change,
        undefined,
        inner,
        textTop,
        LINE_HEIGHT,
      );
      inner += CHANGE_MARK_WIDTH;
    }
    const nameLook = painter.look(table, row, element, probe('span', 'state-matrix__name'));
    inner += painter.text(target.label, inner, textTop, LINE_HEIGHT, Infinity, nameLook);
    if (target.owner !== undefined) {
      const ownerLook = painter.look(table, row, element, probe('span', 'state-matrix__owner'));
      inner += NOTE_GAP;
      inner += painter.text(
        l10n.t('from {name}', { name: target.owner }),
        inner,
        textTop,
        LINE_HEIGHT,
        Infinity,
        ownerLook,
      );
    }
    if (target.selfUnused) {
      const badgeLook = painter.look(table, row, element, probe('span', 'badge badge--selfUnused'));
      const text = badgeText(selfBadge);
      const width = 2 * BADGE_PADDING + measure(text, badgeLook.font);
      inner += BADGE_MARGIN;
      const badgeTop = textTop + (LINE_HEIGHT - BADGE_HEIGHT) / 2;
      painter.frame({ x: inner, y: badgeTop, width, height: BADGE_HEIGHT }, badgeLook);
      painter.text(text, inner + BADGE_PADDING, badgeTop, BADGE_HEIGHT, Infinity, badgeLook);
    }
  };
  let x = left + firstWidth;
  for (const [position, column] of matrix.columns.entries()) {
    const width = columnWidths[position] ?? cellMin;
    drawHeader(column, x, top, width);
    x += width;
  }
  for (const [rowPosition, target] of matrix.rows.entries()) {
    const cellTop = top + (rowPosition + 1) * ROW_HEIGHT;
    drawHeader(target, left, cellTop, firstWidth);
    let cellX = left + firstWidth;
    for (const [position, column] of matrix.columns.entries()) {
      const width = columnWidths[position] ?? cellMin;
      const cell = matrix.cells.get(target.id)?.get(column.id);
      if (cell !== undefined) {
        const look = cellLook(cell.access, cell.change);
        painter.outline({ x: cellX, y: cellTop, width, height: ROW_HEIGHT }, look);
        const marked = changeSymbol(cell.change) !== undefined;
        const textWidth = cellWidth(cell.access, cell.change);
        let inner = cellX + (width - textWidth) / 2;
        const element = probe(
          'td',
          classNames(
            'state-matrix__cell',
            `state-matrix__cell--${cell.access}`,
            changeClass(cell.change),
          ),
        );
        if (marked) {
          painter.changeMark(
            [table, row, element],
            cell.change,
            undefined,
            inner,
            cellTop + CELL_PADDING_Y,
            LINE_HEIGHT,
          );
          inner += CHANGE_MARK_WIDTH;
        }
        painter.text(cell.access, inner, cellTop + CELL_PADDING_Y, LINE_HEIGHT, Infinity, look);
      }
      cellX += width;
    }
  }
  if (border !== undefined && !isInvisible(border.color)) {
    const stroke = { color: border.color, width: border.width };
    const half = border.width / 2;
    for (let position = 0; position <= matrix.rows.length + 1; position++) {
      const lineY = top + position * ROW_HEIGHT;
      // The corner cell has a border too (an empty td).
      painter.items.push({
        kind: 'path',
        start: { x: left - half, y: lineY },
        segments: [{ to: { x: left + tableWidth + half, y: lineY } }],
        stroke,
      });
    }
    let lineX = left;
    for (const width of [0, ...widths]) {
      lineX += width;
      painter.items.push({
        kind: 'path',
        start: { x: lineX, y: top - half },
        segments: [{ to: { x: lineX, y: top + tableHeight + half } }],
        stroke,
      });
    }
  }
  y = top + tableHeight + BLOCK_GAP;
  painter.text(
    l10n.t('R reads, W writes (changing an attribute in place counts as writing), RW both.'),
    left,
    y,
    LINE_HEIGHT,
    Infinity,
    painter.look(probe('p', 'state-matrix__legend')),
  );
  return framed(title, background, painter.items);
}
