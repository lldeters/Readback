// Helpers for the class anatomy tests (WP21), also used by the other views' tests (WP22): a document
// laid out the way the layout controller does it (deriveGraph, the view's builder, ELK, as the
// worker returns it), and the page rendered from it.
import { render, type RenderResult } from '@testing-library/react';
import ELK from 'elkjs/lib/elk.bundled.js';
import type { GraphDocument, Node } from '../../src/shared/generated/graph';
import { deriveGraph } from '../src/graph/derive';
import { DocumentIndex, hasKind, propsOf, type NodeOfKind } from '../src/graph/documentIndex';
import { buildLayoutInput, type LayoutInputOptions } from '../src/graph/elk/buildLayoutInput';
import { estimateTextWidth } from '../src/graph/measure';
import { DEFAULT_FILTERS, type ViewFilters, type ViewState } from '../src/state/viewState';
import { ClassAnatomyView } from '../src/views/ClassAnatomyView';
import type { ShownSnapshot } from '../src/views/graphView';
import { stripLayout } from '../worker/layout.worker';

const elk = new ELK();

export type DoneSnapshot = Extract<ShownSnapshot, { status: 'done' }>;

export interface AnatomyState {
  readonly filters?: Partial<ViewFilters>;
  readonly collapsed?: Readonly<Record<string, boolean>>;
  /** k of the view (hopsOf()); 1 unless given. */
  readonly hops?: number;
  /** The panel target's node. */
  readonly anchor?: string;
  readonly maxNodes?: number;
  /** Options of the view builder, e.g. nested package boxes in the module graph. */
  readonly layout?: LayoutInputOptions;
}

/** The snapshot the layout controller reports for a document once ELK has laid it out. */
export async function laidOut(
  document: GraphDocument,
  state: AnatomyState = {},
): Promise<DoneSnapshot> {
  const derived = deriveGraph({
    document,
    filters: { ...DEFAULT_FILTERS, ...state.filters },
    hops: state.hops ?? 1,
    collapsed: state.collapsed ?? {},
    maxNodes: state.maxNodes ?? 300,
    anchor: state.anchor,
  });
  const input = buildLayoutInput(derived, estimateTextWidth, state.layout);
  const graph = stripLayout(await elk.layout(structuredClone(input.graph)));
  return { status: 'done', document, derived, input, graph, cached: false };
}

export interface RenderedAnatomy extends RenderResult {
  /** Every view state change the page asked for. */
  readonly changes: Partial<ViewState>[];
  /** React Flow's error reports. */
  readonly flowErrors: string[];
  /** Renders the page again with another snapshot, as the controller does after a change. */
  readonly show: (snapshot: ShownSnapshot) => void;
}

/** Renders the class anatomy page for a snapshot. */
export function renderAnatomy(snapshot: ShownSnapshot): RenderedAnatomy {
  const changes: Partial<ViewState>[] = [];
  const flowErrors: string[] = [];
  const element = (shown: ShownSnapshot) => (
    <ClassAnatomyView
      snapshot={shown}
      colorMode="dark"
      onFlowError={(message) => {
        flowErrors.push(message);
      }}
      onViewStateChange={(change) => {
        changes.push(change);
      }}
    />
  );
  const result = render(element(snapshot));
  return {
    ...result,
    changes,
    flowErrors,
    show: (shown) => {
      result.rerender(element(shown));
    },
  };
}

/** The rendered React Flow node of a document node. */
export function flowNode(container: HTMLElement, nodeId: string): HTMLElement {
  const element = container.querySelector<HTMLElement>(
    `.react-flow__node[data-id="${nodeId.replaceAll('"', '\\"')}"]`,
  );
  if (element === null) {
    throw new Error(`${nodeId} is not rendered`);
  }
  return element;
}

/** The row of a member in a rendered card, found by the member's name. */
export function cardRow(card: HTMLElement, name: string): HTMLElement {
  const rows = [...card.querySelectorAll<HTMLElement>('.class-card__row')].filter(
    (row) => row.querySelector('.class-card__member')?.textContent === name,
  );
  const [row] = rows;
  if (row === undefined || rows.length !== 1) {
    throw new Error(`${String(rows.length)} rows named ${name}`);
  }
  return row;
}

/** A class node of a document with its index, for the details pane's parts. */
export function classAt(
  document: GraphDocument,
  classId: string,
): { readonly classNode: NodeOfKind<'class'>; readonly index: DocumentIndex } {
  const index = new DocumentIndex(document);
  const node = index.node(classId);
  if (node === undefined || !hasKind(node, 'class')) {
    throw new Error(`${classId} is not a class`);
  }
  return { classNode: node, index };
}

/** A copy of a document with one node changed. */
export function withNode(
  document: GraphDocument,
  nodeId: string,
  change: (node: Node) => Node,
): GraphDocument {
  const copy = structuredClone(document);
  const position = copy.nodes.findIndex((node) => node.id === nodeId);
  const node = copy.nodes[position];
  if (node === undefined) {
    throw new Error(`${nodeId} is not in the document`);
  }
  copy.nodes[position] = change(node);
  return copy;
}

/** A copy of a document with the props of one node changed in place (on a copy of them). */
export function withProps(
  document: GraphDocument,
  nodeId: string,
  change: (props: Record<string, unknown>) => void,
): GraphDocument {
  return withNode(document, nodeId, (node) => {
    const props = structuredClone({ ...propsOf(node) }) as Record<string, unknown>;
    change(props);
    return { ...node, props };
  });
}
