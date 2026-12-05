// Picks the view builder for a derived graph (WP20). The state matrix shares the class anatomy's
// cards; the SQL and dbt views have no builder of their own until Phase 2 and are laid out flat.
import type { DerivedGraph } from '../derive';
import type { MeasureText } from '../measure';
import { buildCallGraph, buildFlat } from './buildCallGraph';
import { buildClassAnatomy } from './buildClassAnatomy';
import { buildControlFlow } from './buildControlFlow';
import { buildModuleGraph, type ModuleGraphOptions } from './buildModuleGraph';
import type { BoxModel, LayoutInput } from './layoutModel';

export type LayoutInputOptions = ModuleGraphOptions;

/** The ELK input and the render models of a derived graph. */
export function buildLayoutInput(
  derived: DerivedGraph,
  measure: MeasureText,
  options: LayoutInputOptions = {},
): LayoutInput {
  const input = buildForView(derived, measure, options);
  if (derived.changedInside.size === 0) {
    return input;
  }
  return { ...input, boxes: input.boxes.map((box) => withChangedInside(box, derived)) };
}

/**
 * A collapsed group's box with the number of changes it hides (P1-046), which its mark and aria
 * label show; the mark takes the change symbol's slot, so the box keeps its size.
 */
function withChangedInside(box: BoxModel, derived: DerivedGraph): BoxModel {
  const changed = derived.changedInside.get(box.id);
  const collapsed =
    box.type === 'summary' || (box.type === 'classCard' && box.collapsed !== undefined);
  return changed === undefined || !collapsed ? box : { ...box, changedInside: changed };
}

function buildForView(
  derived: DerivedGraph,
  measure: MeasureText,
  options: LayoutInputOptions,
): LayoutInput {
  switch (derived.view) {
    case 'classAnatomy':
    case 'stateMatrix':
      return buildClassAnatomy(derived, measure);
    case 'callGraph':
      return buildCallGraph(derived, measure);
    case 'controlFlow':
      return buildControlFlow(derived, measure);
    case 'moduleGraph':
      return buildModuleGraph(derived, measure, options);
    default:
      return buildFlat(derived, measure);
  }
}
