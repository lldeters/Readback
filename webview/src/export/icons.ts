// The icons of the graph as path data for the export (WP25): the same 16 × 16 outline icons that
// components/icons draw with React (KindIcon.tsx, BadgeIcons.tsx), stroked with their color at a
// width of 1.3 icon units, with round caps and joins. webview/test/export/icons.test.ts renders the
// React icons and checks that these copies match them path for path.
import type { Node, SideEffectCategory } from '../../../src/shared/generated/graph';
import { hasKind, propsOf } from '../graph/documentIndex';

/** One path of an icon. */
export interface IconPath {
  readonly d: string;
  /** Filled with the icon's color (the class-level attribute's diamond, the property's dot). */
  readonly fill?: boolean;
  /** A dash pattern in icon units (the unresolved circle, the namespace folder). */
  readonly dash?: readonly number[];
}

export type IconShape = readonly IconPath[];

/** The stroke width of every icon, in units of its 16 × 16 view box (Icon.tsx). */
export const ICON_STROKE_WIDTH = 1.3;
/** The size of the view box. */
export const ICON_VIEW_BOX = 16;

const DASHED: readonly number[] = [2, 1.6];

export const ICONS = {
  class: [{ d: 'M2.5 3.5h11v9h-11z' }, { d: 'M2.5 6.5h11' }],
  method: [{ d: 'M8 1.8 13.5 5v6L8 14.2 2.5 11V5z' }, { d: 'M2.5 5 8 8.2 13.5 5M8 8.2v6' }],
  function: [
    { d: 'M11 2.5c-1.6-.6-3 .1-3.3 1.8L6.3 11.8c-.3 1.6-1.6 2.3-3.1 1.7' },
    { d: 'M4.5 6.5h6' },
  ],
  attribute: [{ d: 'M8 2.5 13 8l-5 5.5L3 8z' }],
  classAttribute: [{ d: 'M8 2.5 13 8l-5 5.5L3 8z', fill: true }],
  property: [
    { d: 'M8 2.8a5.2 5.2 0 1 0 0 10.4A5.2 5.2 0 1 0 8 2.8z' },
    { d: 'M8 6.3a1.7 1.7 0 1 0 0 3.4 1.7 1.7 0 1 0 0-3.4z', fill: true },
  ],
  unresolved: [
    { d: 'M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 1 0 8 2.2z', dash: DASHED },
    { d: 'M6.3 6.4c0-1 .8-1.7 1.8-1.7s1.7.7 1.7 1.6c0 1.2-1.7 1.4-1.7 2.6M8.1 11h0' },
  ],
  package: [{ d: 'M2 2.8h12v3H2z' }, { d: 'M3 5.8v7.4h10V5.8M6.5 8.6h3' }],
  loop: [{ d: 'M12.6 6.2A5 5 0 1 0 13 9.6' }, { d: 'M13 2.8v3.6H9.4' }],
  handler: [{ d: 'M8 1.8 13 3.8v4c0 3-2.2 5.2-5 6.4-2.8-1.2-5-3.4-5-6.4v-4z' }],
  module: [{ d: 'M3.5 1.8h6l3 3v9.4h-9z' }, { d: 'M9.5 1.8v3h3' }],
  folder: [{ d: 'M1.8 3.5h4.4l1.5 1.7h6.5v7.8H1.8z' }],
  namespace: [{ d: 'M1.8 3.5h4.4l1.5 1.7h6.5v7.8H1.8z', dash: DASHED }],
  cycle: [
    { d: 'M2.9 7A5.2 5.2 0 0 1 12.3 4.6' },
    { d: 'M12.6 1.9v2.9H9.7' },
    { d: 'M13.1 9A5.2 5.2 0 0 1 3.7 11.4' },
    { d: 'M3.4 14.1v-2.9h2.9' },
  ],
  chevronRight: [{ d: 'M6 3.5 10.5 8 6 12.5' }],
  chevronDown: [{ d: 'M3.5 6 8 10.5 12.5 6' }],
  complexity: [{ d: 'M8 14V8.5M8 8.5 3.5 3M8 8.5 12.5 3' }],
  outsideInit: [
    { d: 'M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 1 0 8 2.2z' },
    { d: 'M8 4.8V8l2.4 1.5' },
  ],
  context: [{ d: 'M4 1.8h5.3l2.9 2.9v9.5H4z' }, { d: 'M6 9.5h4M8.6 8l1.5 1.5L8.6 11' }],
} as const satisfies Readonly<Record<string, IconShape>>;

export type IconName = keyof typeof ICONS;

/** The side-effect icons by category (BadgeIcons.tsx EFFECT_PATHS). */
export const EFFECT_ICONS: Readonly<Record<SideEffectCategory, IconShape>> = {
  output: [{ d: 'M2.5 3h11v10h-11z' }, { d: 'M5 6.5 7 8.3 5 10M8.5 10.5H11' }],
  logging: [{ d: 'M3 4h10M3 8h10M3 12h6' }],
  file: [{ d: 'M4 1.8h5.3l2.9 2.9v9.5H4z' }, { d: 'M9.3 1.8v2.9h2.9' }],
  network: [
    { d: 'M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 1 0 8 2.2z' },
    { d: 'M2.2 8h11.6' },
    { d: 'M8 2.2c2 1.9 2 9.7 0 11.6M8 2.2c-2 1.9-2 9.7 0 11.6' },
  ],
  subprocess: [{ d: 'M2.5 2.5h11v11h-11z' }, { d: 'M6.5 5.5v5l4-2.5z' }],
  database: [
    { d: 'M3 4c0-1.6 10-1.6 10 0v8c0 1.6-10 1.6-10 0z' },
    { d: 'M3 4c0 1.6 10 1.6 10 0M3 8c0 1.6 10 1.6 10 0' },
  ],
  write: [{ d: 'M10.5 2.5 13.5 5.5 5.5 13.5h-3v-3z' }, { d: 'M9 4l3 3' }],
  environment: [
    { d: 'M5.5 2.5C4 2.5 4 3.5 4 5s-.5 3-1.5 3C3.5 8 4 9.5 4 11s0 2.5 1.5 2.5' },
    { d: 'M10.5 2.5C12 2.5 12 3.5 12 5s.5 3 1.5 3c-1 0-1.5 1.5-1.5 3s0 2.5-1.5 2.5' },
  ],
  'global-state': [
    { d: 'M8 2.2a5.8 5.8 0 1 0 0 11.6A5.8 5.8 0 1 0 8 2.2z' },
    { d: 'M8 6a2 2 0 1 0 0 4 2 2 0 1 0 0-4z' },
  ],
  'argument-mutation': [
    { d: 'M5 2.5c-2 1.5-2 9.5 0 11M11 2.5c2 1.5 2 9.5 0 11' },
    { d: 'M5.8 8h4.4M8.7 6.4 10.3 8 8.7 9.6' },
  ],
};

/** The icon EffectIcon draws for a category this page does not know. */
export const UNKNOWN_EFFECT_ICON: IconShape = [{ d: 'M8 5a3 3 0 1 0 0 6 3 3 0 1 0 0-6z' }];

/** The icon of a side-effect category. */
export function effectIcon(category: string): IconShape {
  return Object.hasOwn(EFFECT_ICONS, category)
    ? EFFECT_ICONS[category as SideEffectCategory]
    : UNKNOWN_EFFECT_ICON;
}

/** The icon of a node's kind, as KindIcon chooses it. */
export function kindIcon(node: Node): IconShape {
  if (hasKind(node, 'class')) {
    return ICONS.class;
  }
  if (hasKind(node, 'method')) {
    return ICONS.method;
  }
  if (hasKind(node, 'function')) {
    return ICONS.function;
  }
  if (hasKind(node, 'attribute')) {
    return propsOf(node)?.scope === 'class' ? ICONS.classAttribute : ICONS.attribute;
  }
  if (hasKind(node, 'property')) {
    return ICONS.property;
  }
  if (hasKind(node, 'unresolved')) {
    return ICONS.unresolved;
  }
  if (hasKind(node, 'external')) {
    return propsOf(node)?.symbol === undefined ? ICONS.package : ICONS.class;
  }
  if (hasKind(node, 'module')) {
    return propsOf(node)?.packageInit === true ? ICONS.folder : ICONS.module;
  }
  if (hasKind(node, 'package')) {
    return propsOf(node)?.namespace === true ? ICONS.namespace : ICONS.folder;
  }
  return ICONS.function;
}
