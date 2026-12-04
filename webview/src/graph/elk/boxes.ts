// Boxes that the view builders share: a node drawn as one box, and a collapsed group drawn as a
// summary box with the number of nodes it hides.
import type { Node } from '../../../../src/shared/generated/graph';
import type { MeasureText } from '../measure';
import {
  clampWidth,
  type FunctionBoxModel,
  type IdAllocator,
  type SummaryBoxModel,
} from './layoutModel';

/** The id the root of every ELK graph asks for; the allocator adds a suffix on a clash. */
export const ROOT_ID = '#root';

export function rootId(ids: IdAllocator): string {
  return ids.take(ROOT_ID);
}

export const BOX_HEIGHT = 36;
export const BOX_MIN_WIDTH = 80;
export const BOX_MAX_WIDTH = 360;
/** Room beside a box's label: padding and the kind icon. */
export const BOX_CHROME_WIDTH = 44;
/** Room for the hidden count of a summary box, beside its measured text. */
export const SUMMARY_CHROME_WIDTH = 24;

/** A node as one box, or as a summary box when it is a collapsed group. */
export function plainBox(
  node: Node,
  collapsed: number | undefined,
  measure: MeasureText,
  parent?: string,
): FunctionBoxModel | SummaryBoxModel {
  const label = measure(node.label, 'code') + BOX_CHROME_WIDTH;
  const common = {
    id: node.id,
    node,
    height: BOX_HEIGHT,
    ...(parent === undefined ? {} : { parent }),
  };
  if (collapsed === undefined) {
    return {
      type: 'function',
      ...common,
      width: clampWidth(label, BOX_MIN_WIDTH, BOX_MAX_WIDTH),
    };
  }
  const count = measure(`+${String(collapsed)}`, 'ui') + SUMMARY_CHROME_WIDTH;
  return {
    type: 'summary',
    ...common,
    width: clampWidth(label + count, BOX_MIN_WIDTH, BOX_MAX_WIDTH),
    hidden: collapsed,
  };
}
