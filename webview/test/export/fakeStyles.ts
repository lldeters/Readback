// A stand-in for the page's computed styles in the export tests: a small table that answers by
// class name the way theme.css does in a dark theme (jsdom loads no theme.css and resolves no
// var()).
import type { Rgba } from '../../src/export/color';
import type { Font, Line, Look, ProbeNode, StyleSource } from '../../src/export/styles';

const rgb = (r: number, g: number, b: number, a = 1): Rgba => ({ r, g, b, a });

export const COLORS = {
  background: rgb(30, 30, 30),
  foreground: rgb(204, 204, 204),
  node: rgb(37, 37, 38),
  muted: rgb(157, 157, 157),
  border: rgb(69, 69, 69),
  edge: rgb(150, 150, 150),
  icon: rgb(197, 197, 197),
  link: rgb(55, 148, 255),
  badge: rgb(128, 128, 128, 0.17),
  added: rgb(129, 184, 139),
  modified: rgb(224, 175, 86),
  deleted: rgb(199, 78, 57),
  hard: rgb(204, 167, 0),
  soft: rgb(55, 148, 255),
} as const;

export const CODE_FONT: Font = {
  family: 'Menlo, monospace',
  size: 13,
  weight: 400,
  style: 'normal',
};
export const UI_FONT: Font = {
  family: 'system-ui, sans-serif',
  size: 13,
  weight: 400,
  style: 'normal',
};

const CHANGE_COLORS: Readonly<Record<string, Rgba>> = {
  added: COLORS.added,
  modified: COLORS.modified,
  deleted: COLORS.deleted,
};
const CHANGE_STYLES: Readonly<Record<string, Line['style']>> = {
  added: 'solid',
  modified: 'dotted',
  deleted: 'dashed',
};

/** Classes whose text is in the UI font. */
const UI_CLASSES = [
  'class-card__note',
  'class-card__summary',
  'class-card__section-title',
  'badge',
  'graph-box__reason',
  'graph-box__count',
  'flow-box__removed',
  'module-box__more',
  'elk-edge__label',
  'elk-edge__cycle-mark',
  'state-matrix__owner',
  'state-matrix__legend',
  'details__heading',
  'details__empty',
  'state-matrix__parts',
];
const SMALL_CLASSES = ['class-card__section-title', 'elk-edge__label', 'elk-edge__cycle-mark'];
const STRONG_CLASSES = [
  'class-card__title',
  'class-card__section-title',
  'elk-edge__cycle-mark',
  'state-matrix__cell--W',
  'state-matrix__cell--RW',
  'details__heading',
];
const MUTED_CLASSES = [
  'class-card__line',
  'class-card__detail',
  'class-card__note',
  'class-card__section-title',
  'is-unresolved',
  'flow-box__removed',
  'is-unreachable',
  'module-box__more',
  'state-matrix__owner',
  'state-matrix__legend',
  'details__empty',
];

function classesOf(node: ProbeNode | undefined): string[] {
  return node === undefined ? [] : node.className.split(' ').filter((name) => name !== '');
}

/** The change status the nearest element of the chain has. */
function changeIn(chain: readonly ProbeNode[]): string | undefined {
  for (const node of [...chain].reverse()) {
    const found = classesOf(node).find((name) => name.startsWith('change--'));
    if (found !== undefined) {
      return found.slice('change--'.length);
    }
  }
  return undefined;
}

const NO_LOOK: Look = {
  color: undefined,
  background: undefined,
  outline: undefined,
  outlineOffset: 0,
  radius: 0,
  font: CODE_FONT,
  stroke: undefined,
  strokeWidth: 1,
  dash: undefined,
  strokeOpacity: 1,
  linecap: 'butt',
  fill: undefined,
  opacity: 1,
  borderLeft: undefined,
  shadowColor: undefined,
};

function fontOf(all: ReadonlySet<string>, leaf: ReadonlySet<string>): Font {
  const ui = UI_CLASSES.some((name) => all.has(name)) || all.has('flow-box--exit');
  const base = ui ? UI_FONT : CODE_FONT;
  const small = SMALL_CLASSES.some((name) => all.has(name));
  const strong =
    STRONG_CLASSES.some((name) => all.has(name)) ||
    (all.has('module-box--container') && all.has('module-box__title'));
  const italic =
    (all.has('is-inherited') && leaf.has('class-card__member')) || leaf.has('badge--changeNote');
  return {
    ...base,
    size: small ? 11.05 : base.size,
    weight: strong ? 600 : 400,
    style: italic ? 'italic' : 'normal',
  };
}

function colorOf(all: ReadonlySet<string>, leaf: ReadonlySet<string>, change?: string): Rgba {
  if (leaf.has('change-mark') && change !== undefined) {
    return CHANGE_COLORS[change] ?? COLORS.foreground;
  }
  if (leaf.has('class-card__expand') || leaf.has('graph-box__count')) {
    return COLORS.link;
  }
  if (leaf.has('icon--kind') || leaf.has('icon--toggle')) {
    return COLORS.icon;
  }
  if (leaf.has('icon--cycle')) {
    return all.has('elk-edge__cycle-mark--soft') ? COLORS.soft : COLORS.hard;
  }
  if (MUTED_CLASSES.some((name) => all.has(name))) {
    return COLORS.muted;
  }
  if (all.has('class-card__row') && change === 'deleted' && all.has('class-card__text')) {
    return COLORS.muted;
  }
  return COLORS.foreground;
}

function boxLook(all: ReadonlySet<string>, leaf: ReadonlySet<string>, change: string | undefined) {
  const changed = change === undefined ? undefined : CHANGE_COLORS[change];
  const frame: Line | undefined =
    changed === undefined
      ? { color: COLORS.border, width: 1, style: all.has('is-unresolved') ? 'dotted' : 'solid' }
      : { color: changed, width: 2, style: CHANGE_STYLES[change ?? ''] ?? 'solid' };
  const decision = leaf.has('flow-box--decision');
  const container = leaf.has('module-box--container');
  const radius = leaf.has('flow-box--terminal') ? 16 : leaf.has('flow-box--loop') ? 10 : 4;
  const background =
    decision || container
      ? rgb(0, 0, 0, 0)
      : change === 'deleted'
        ? { ...COLORS.node, a: 0.55 }
        : COLORS.node;
  return {
    background,
    outline: decision ? undefined : frame,
    outlineOffset: decision ? 0 : -frame.width,
    radius,
  };
}

/** The fake theme: answers like theme.css would for the classes of a probe chain. */
export function fakeStyleSource(): StyleSource & { readonly asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    look(chain, pseudo) {
      asked.push(chain.map((node) => `${node.tag}.${node.className}`).join(' > '));
      const leafNode = chain.at(-1);
      const leaf = new Set(classesOf(leafNode));
      const all = new Set(chain.flatMap(classesOf));
      const change = changeIn(chain);
      const look: Look = {
        ...NO_LOOK,
        font: fontOf(all, leaf),
        color: colorOf(all, leaf, change),
      };
      if (pseudo === '::before') {
        const color = change === undefined ? undefined : CHANGE_COLORS[change];
        return {
          ...look,
          borderLeft:
            color === undefined
              ? undefined
              : { color, width: 2, style: CHANGE_STYLES[change ?? ''] ?? 'solid' },
        };
      }
      if (leaf.has('react-flow__background')) {
        return { ...look, background: COLORS.background };
      }
      if (
        leaf.has('class-card') ||
        leaf.has('graph-box') ||
        leaf.has('flow-box') ||
        leaf.has('module-box--container')
      ) {
        return { ...look, ...boxLook(all, leaf, change) };
      }
      if (leaf.has('class-card__section-title')) {
        return { ...look, shadowColor: COLORS.border };
      }
      if (leaf.has('badge')) {
        const note = leaf.has('badge--changeNote');
        return {
          ...look,
          color: COLORS.foreground,
          background: note ? rgb(0, 0, 0, 0) : COLORS.badge,
          outline: note
            ? undefined
            : {
                color: COLORS.border,
                width: 1,
                style: leaf.has('badge--inferred') ? 'dashed' : 'solid',
              },
          outlineOffset: -1,
          radius: 3,
        };
      }
      if (leaf.has('elk-edge__label')) {
        return { ...look, color: COLORS.muted, background: COLORS.background, radius: 3 };
      }
      if (leaf.has('elk-edge__cycle-mark')) {
        const soft = leaf.has('elk-edge__cycle-mark--soft');
        return {
          ...look,
          background: COLORS.background,
          outline: { color: soft ? COLORS.soft : COLORS.hard, width: 1, style: 'solid' },
          outlineOffset: -1,
          radius: 8,
        };
      }
      if (leaf.has('elk-edge')) {
        const changed = change === undefined ? undefined : CHANGE_COLORS[change];
        const dash =
          leaf.has('elk-edge--inferred') || leaf.has('elk-edge--exceptional')
            ? [6, 4]
            : leaf.has('elk-edge--unresolved')
              ? [2, 4]
              : undefined;
        return {
          ...look,
          stroke: changed ?? COLORS.edge,
          strokeWidth: changed === undefined ? 1 : 2,
          dash,
          opacity: change === 'deleted' ? 0.7 : 1,
        };
      }
      if (leaf.has('edge-marker__head')) {
        return { ...look, fill: change === undefined ? COLORS.edge : CHANGE_COLORS[change] };
      }
      if (leaf.has('elk-edge__change')) {
        return {
          ...look,
          stroke: change === undefined ? undefined : CHANGE_COLORS[change],
          strokeWidth: 6,
          strokeOpacity: 0.35,
          dash: change === 'modified' ? [0, 9] : change === 'deleted' ? [10, 6] : undefined,
          linecap: change === 'modified' ? 'round' : 'butt',
        };
      }
      if (leaf.has('elk-edge__cycle')) {
        const soft = leaf.has('elk-edge__cycle--soft');
        return {
          ...look,
          stroke: soft ? COLORS.soft : COLORS.hard,
          strokeWidth: 7,
          dash: soft ? [6, 3] : undefined,
        };
      }
      if (leaf.has('elk-edge__cycle-gap')) {
        return { ...look, stroke: COLORS.background, strokeWidth: 4 };
      }
      if (leafNode?.tag === 'polygon') {
        const changed = change === undefined ? undefined : CHANGE_COLORS[change];
        return {
          ...look,
          fill: change === 'deleted' ? { ...COLORS.node, a: 0.55 } : COLORS.node,
          stroke: changed ?? COLORS.border,
          strokeWidth: changed === undefined ? 1 : 2,
          dash: change === 'modified' ? [2, 3] : change === 'deleted' ? [6, 4] : undefined,
        };
      }
      if (leaf.has('state-matrix__cell') || leaf.has('state-matrix__header')) {
        const changed = change === undefined ? undefined : CHANGE_COLORS[change];
        return {
          ...look,
          borderLeft: { color: COLORS.border, width: 1, style: 'solid' },
          outline:
            changed === undefined
              ? undefined
              : { color: changed, width: 1, style: CHANGE_STYLES[change ?? ''] ?? 'solid' },
          outlineOffset: -3,
        };
      }
      return look;
    },
  };
}
