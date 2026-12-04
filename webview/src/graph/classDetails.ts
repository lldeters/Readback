// The facts of one class that the details pane shows (WP21): its state matrix (P1-064), its
// independent parts (P1-065) and its method resolution order (P1-062). The engine's output arrives
// unchecked, so every list is checked here and entries that do not fit are left out.
import type { ChangeStatus, StateAccess } from '../../../src/shared/generated/graph';
import { escapeBidi } from '../text';
import {
  changeOf,
  hasKind,
  isOneOf,
  propsOf,
  type DocumentIndex,
  type NodeOfKind,
} from './documentIndex';

const ACCESSES: Readonly<Record<StateAccess, true>> = { R: true, W: true, RW: true };

type UnknownRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function idList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return [...new Set(value.filter((item): item is string => typeof item === 'string'))];
}

/** The name of an id that may lie outside the document, e.g. py:builtins.object → object. */
export function nameOfId(id: string, index: DocumentIndex): string {
  const node = index.node(id);
  if (node !== undefined) {
    return node.label;
  }
  const symbol = id.startsWith('py:') ? id.slice(3) : id;
  return escapeBidi(symbol.startsWith('builtins.') ? symbol.slice('builtins.'.length) : symbol);
}

/** A row (method or property) or column (attribute) of the state matrix. */
export interface MatrixLine {
  readonly id: string;
  readonly label: string;
  readonly change: ChangeStatus | undefined;
  /** Rows: the method does not use self (self-unused). */
  readonly selfUnused: boolean;
  /** Columns: the class that defines an inherited attribute (AttributeProps.owner). */
  readonly owner?: string;
}

export interface MatrixCell {
  readonly access: StateAccess;
  readonly change: ChangeStatus | undefined;
}

export interface MatrixModel {
  readonly rows: readonly MatrixLine[];
  readonly columns: readonly MatrixLine[];
  /** The non-empty cells by row id and column id. */
  readonly cells: ReadonlyMap<string, ReadonlyMap<string, MatrixCell>>;
}

function lineOf(id: string, index: DocumentIndex, classId: string): MatrixLine {
  const node = index.node(id);
  let selfUnused = false;
  let owner: string | undefined;
  if (node !== undefined && hasKind(node, 'function', 'method')) {
    selfUnused = propsOf(node)?.selfUnused === true;
  }
  if (node !== undefined && hasKind(node, 'attribute')) {
    const defined = propsOf(node)?.owner;
    if (typeof defined === 'string' && defined !== classId) {
      owner = nameOfId(defined, index);
    }
  }
  return {
    id,
    label: nameOfId(id, index),
    change: node === undefined ? undefined : changeOf(node),
    selfUnused,
    ...(owner === undefined ? {} : { owner }),
  };
}

/** The state matrix of a class (ClassProps.matrix), or undefined when it has none. */
export function stateMatrixOf(
  classNode: NodeOfKind<'class'>,
  index: DocumentIndex,
): MatrixModel | undefined {
  const matrix: unknown = propsOf(classNode)?.matrix;
  if (!isRecord(matrix)) {
    return undefined;
  }
  const rowIds = idList(matrix.rows);
  const columnIds = idList(matrix.columns);
  const rowSet = new Set(rowIds);
  const columnSet = new Set(columnIds);
  const cells = new Map<string, Map<string, MatrixCell>>();
  for (const cell of Array.isArray(matrix.cells) ? (matrix.cells as unknown[]) : []) {
    if (
      !isRecord(cell) ||
      typeof cell.row !== 'string' ||
      typeof cell.column !== 'string' ||
      !rowSet.has(cell.row) ||
      !columnSet.has(cell.column) ||
      !isOneOf(ACCESSES, cell.access)
    ) {
      continue;
    }
    const row = cells.get(cell.row) ?? new Map<string, MatrixCell>();
    row.set(cell.column, {
      access: cell.access,
      change: changeOf(cell),
    });
    cells.set(cell.row, row);
  }
  return {
    rows: rowIds.map((id) => lineOf(id, index, classNode.id)),
    columns: columnIds.map((id) => lineOf(id, index, classNode.id)),
    cells,
  };
}

/**
 * The independent parts of a class (ClassProps.components) as the names of their members, when
 * there is more than one; otherwise empty.
 */
export function independentParts(classNode: NodeOfKind<'class'>, index: DocumentIndex): string[][] {
  const components: unknown = propsOf(classNode)?.components;
  if (!Array.isArray(components)) {
    return [];
  }
  const parts = components
    .map((component) => idList(component).map((id) => nameOfId(id, index)))
    .filter((part) => part.length > 0);
  return parts.length > 1 ? parts : [];
}

/**
 * self: the class itself; class: a class of the document; context: a class of another workspace
 * file; external: a class outside the workspace; unresolved: a base that cannot be resolved; cut: a
 * class without a node in a document the engine cut at its cap (meta.truncated), which may be a
 * workspace class the cut left out as well as one outside the workspace.
 */
export type MroEntryKind = 'self' | 'class' | 'context' | 'external' | 'unresolved' | 'cut';

export interface MroEntry {
  readonly id: string;
  readonly label: string;
  readonly kind: MroEntryKind;
  /** The unresolved node of an unresolved base. */
  readonly node?: NodeOfKind<'unresolved'>;
}

export interface MroModel {
  readonly entries: readonly MroEntry[];
  /** No consistent order exists (ClassProps.mroError); the list ends where C3 stopped. */
  readonly conflict: boolean;
}

/** The method resolution order of a class (ClassProps.mro), checked. */
export function mroOf(classNode: NodeOfKind<'class'>, index: DocumentIndex): MroModel {
  const props = propsOf(classNode);
  const entries = idList(props?.mro).map((id): MroEntry => {
    const label = nameOfId(id, index);
    if (id === classNode.id) {
      return { id, label, kind: 'self' };
    }
    const node = index.node(id);
    if (node !== undefined && hasKind(node, 'unresolved')) {
      return { id, label, kind: 'unresolved', node };
    }
    if (node !== undefined && hasKind(node, 'class')) {
      return { id, label, kind: propsOf(node)?.context === true ? 'context' : 'class' };
    }
    if (id.startsWith('unresolved:')) {
      return { id, label, kind: 'unresolved' };
    }
    const cut = index.document.meta.truncated === true && !id.startsWith('py:builtins.');
    return { id, label, kind: cut ? 'cut' : 'external' };
  });
  return { entries, conflict: typeof props?.mroError === 'string' };
}

/**
 * The classes the details pane offers: those of the analyzed file in document order, or every
 * class when the document has only context cards.
 */
export function detailClasses(index: DocumentIndex): NodeOfKind<'class'>[] {
  const classes = index.nodes.filter((node): node is NodeOfKind<'class'> => hasKind(node, 'class'));
  const own = classes.filter((node) => propsOf(node)?.context !== true);
  return own.length > 0 ? own : classes;
}

/** The class a node belongs to: itself, or its nearest class ancestor. */
export function classOf(nodeId: string | undefined, index: DocumentIndex): string | undefined {
  if (nodeId === undefined || !index.has(nodeId)) {
    return undefined;
  }
  for (const id of [nodeId, ...index.ancestors(nodeId)]) {
    const node = index.node(id);
    if (node !== undefined && hasKind(node, 'class')) {
      return id;
    }
  }
  return undefined;
}
