// Picks the view builder for a derived graph (WP20). The state matrix shares the class anatomy's
// cards; the SQL and dbt views have no builder of their own until Phase 2 and are laid out flat.
import type { DerivedGraph } from '../derive';
import type { MeasureText } from '../measure';
import { buildCallGraph, buildFlat } from './buildCallGraph';
import { buildClassAnatomy } from './buildClassAnatomy';
import { buildControlFlow } from './buildControlFlow';
import { buildModuleGraph, type ModuleGraphOptions } from './buildModuleGraph';
import type { LayoutInput } from './layoutModel';

export type LayoutInputOptions = ModuleGraphOptions;

/** The ELK input and the render models of a derived graph. */
export function buildLayoutInput(
  derived: DerivedGraph,
  measure: MeasureText,
  options: LayoutInputOptions = {},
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
