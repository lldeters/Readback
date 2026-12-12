// The export's copies of the icons are the icons the page draws: each table entry is checked
// against the React icon, path for path, with its fill and dash pattern.
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import { describe, expect, it } from 'vitest';
import type { Node, SideEffectCategory } from '../../../src/shared/generated/graph';
import {
  EFFECT_ICONS,
  ICONS,
  ICON_STROKE_WIDTH,
  UNKNOWN_EFFECT_ICON,
  effectIcon,
  kindIcon,
  type IconShape,
} from '../../src/export/icons';
import {
  ComplexityIcon,
  ContextIcon,
  EffectIcon,
  OutsideInitIcon,
} from '../../src/components/icons/BadgeIcons';
import {
  AttributeIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClassIcon,
  CycleIcon,
  FolderIcon,
  FunctionIcon,
  HandlerIcon,
  KindIcon,
  LoopIcon,
  MethodIcon,
  ModuleIcon,
  NamespaceIcon,
  PackageIcon,
  PropertyIcon,
  UnresolvedIcon,
} from '../../src/components/icons/KindIcon';

/** The paths of a rendered icon in the shape of the export's tables. */
function rendered(element: ReactElement): IconShape {
  const { container, unmount } = render(element);
  const svg = container.querySelector('svg');
  expect(svg?.getAttribute('stroke-width')).toBe(String(ICON_STROKE_WIDTH));
  const shape = Array.from(container.querySelectorAll('path')).map((path) => {
    const d = path.getAttribute('d') ?? '';
    const fill = path.getAttribute('fill') === 'currentColor';
    const dash = path.getAttribute('stroke-dasharray');
    return {
      d,
      ...(fill ? { fill: true } : {}),
      ...(dash === null ? {} : { dash: dash.split(' ').map(Number) }),
    };
  });
  unmount();
  return shape;
}

/** The table entry without readonly markers, for toEqual. */
function plain(shape: IconShape): IconShape {
  return shape.map((path) => ({
    d: path.d,
    ...(path.fill === true ? { fill: true } : {}),
    ...(path.dash === undefined ? {} : { dash: [...path.dash] }),
  }));
}

const KIND_ICONS: readonly [keyof typeof ICONS, ReactElement][] = [
  ['class', <ClassIcon key="class" />],
  ['method', <MethodIcon key="method" />],
  ['function', <FunctionIcon key="function" />],
  ['attribute', <AttributeIcon key="attribute" classLevel={false} />],
  ['classAttribute', <AttributeIcon key="classAttribute" classLevel />],
  ['property', <PropertyIcon key="property" />],
  ['unresolved', <UnresolvedIcon key="unresolved" />],
  ['package', <PackageIcon key="package" />],
  ['loop', <LoopIcon key="loop" />],
  ['handler', <HandlerIcon key="handler" />],
  ['module', <ModuleIcon key="module" />],
  ['folder', <FolderIcon key="folder" />],
  ['namespace', <NamespaceIcon key="namespace" />],
  ['cycle', <CycleIcon key="cycle" />],
  ['chevronRight', <ChevronRightIcon key="chevronRight" />],
  ['chevronDown', <ChevronDownIcon key="chevronDown" />],
  ['complexity', <ComplexityIcon key="complexity" />],
  ['outsideInit', <OutsideInitIcon key="outsideInit" />],
  ['context', <ContextIcon key="context" />],
];

describe('the icons of the export', () => {
  it.each(KIND_ICONS)('%s matches the React icon', (name, element) => {
    expect(plain(ICONS[name])).toEqual(rendered(element));
  });

  it.each(Object.keys(EFFECT_ICONS) as SideEffectCategory[])(
    'the %s effect matches the React icon',
    (category) => {
      expect(plain(EFFECT_ICONS[category])).toEqual(rendered(<EffectIcon category={category} />));
    },
  );

  it('has the generic icon for an unknown effect', () => {
    expect(effectIcon('telepathy')).toBe(UNKNOWN_EFFECT_ICON);
    expect(plain(UNKNOWN_EFFECT_ICON)).toEqual(rendered(<EffectIcon category="telepathy" />));
  });

  const nodes: readonly Node[] = [
    { id: 'a', kind: 'class', label: 'A' },
    { id: 'b', kind: 'method', label: 'b' },
    { id: 'c', kind: 'attribute', label: 'c', props: { scope: 'class' } },
    { id: 'd', kind: 'attribute', label: 'd', props: { scope: 'instance' } },
    { id: 'e', kind: 'external', label: 'json' },
    {
      id: 'f',
      kind: 'external',
      label: 'ValueError',
      props: { group: 'stdlib', symbol: 'ValueError' },
    },
    { id: 'g', kind: 'module', label: 'pkg', props: { packageInit: true } },
    { id: 'h', kind: 'package', label: 'ns', props: { namespace: true } },
    { id: 'i', kind: 'unresolved', label: 'x.y' },
    { id: 'j', kind: 'condition', label: 'if x' },
  ] as unknown as readonly Node[];

  it.each(nodes.map((node) => [node.kind, node] as const))(
    'chooses the icon KindIcon draws for a %s',
    (_kind, node) => {
      expect(plain(kindIcon(node))).toEqual(rendered(<KindIcon node={node} />));
    },
  );
});
