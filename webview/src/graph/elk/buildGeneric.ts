// Lays out any GraphDocument flat: one box per node and one edge per edge, without nesting or
// ports. It stands in until the view builders exist (class cards with ports, control-flow shapes,
// nested packages) and stays the fallback for views without a builder.
import type { ElkExtendedEdge, ElkNode } from 'elkjs/lib/elk-api';
import type { GraphDocument } from '../../../../src/shared/generated/graph';
import { withLayoutOptions } from './options';

/** Id of the root of the ELK graph; document ids never start with '#'. */
export const GENERIC_ROOT_ID = '#root';

export const GENERIC_NODE_HEIGHT = 32;
export const GENERIC_MIN_WIDTH = 80;
export const GENERIC_MAX_WIDTH = 480;

/** Width in pixels of a node label; the view builders measure text with the page's canvas. */
export type MeasureLabel = (label: string) => number;

/** A deterministic estimate: 7 px per UTF-16 code unit plus 24 px of padding. */
export const estimateLabelWidth: MeasureLabel = (label) => label.length * 7 + 24;

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isId(value: unknown): value is string {
  return typeof value === 'string' && value !== '';
}

/**
 * The flat ELK graph of a document, in document order, with the layout options of its view.
 * Engine output arrives unchecked, so entries without a valid id, duplicate ids, edges to unknown
 * nodes and edge ids that clash with node ids are left out instead of failing the whole layout.
 */
export function buildGeneric(
  document: GraphDocument,
  measure: MeasureLabel = estimateLabelWidth,
): ElkNode {
  const ids = new Set<string>([GENERIC_ROOT_ID]);
  const children: ElkNode[] = [];
  for (const node of document.nodes as readonly unknown[]) {
    if (!isRecord(node) || !isId(node.id) || ids.has(node.id)) {
      continue;
    }
    ids.add(node.id);
    const label = typeof node.label === 'string' ? node.label : node.id;
    const width = Math.min(GENERIC_MAX_WIDTH, Math.max(GENERIC_MIN_WIDTH, measure(label)));
    children.push({ id: node.id, width, height: GENERIC_NODE_HEIGHT });
  }
  const nodeIds = new Set(children.map((child) => child.id));
  const edges: ElkExtendedEdge[] = [];
  for (const edge of document.edges as readonly unknown[]) {
    if (
      !isRecord(edge) ||
      !isId(edge.id) ||
      ids.has(edge.id) ||
      !isId(edge.source) ||
      !isId(edge.target) ||
      !nodeIds.has(edge.source) ||
      !nodeIds.has(edge.target)
    ) {
      continue;
    }
    ids.add(edge.id);
    edges.push({ id: edge.id, sources: [edge.source], targets: [edge.target] });
  }
  return withLayoutOptions({ id: GENERIC_ROOT_ID, children, edges }, document.view);
}
