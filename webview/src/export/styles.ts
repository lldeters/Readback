// The theme of an export (WP25, ADR 019): the colors, line styles and fonts the page draws with,
// resolved when the user exports. theme.css styles the graph through classes and VS Code's theme
// variables, and High Contrast and forced colors change them by body class and media query, so the
// export asks the page: it builds hidden probe elements with the same classes, inside an element
// with the canvas's classes, reads getComputedStyle() and removes them again. The display list
// only sees the resolved values (Look), so tests can stand in a table of their own.
import { parseColor, type Rgba } from './color';

/** An element of a probe chain: the tag and the classes the page gives the real element. */
export interface ProbeNode {
  readonly tag: ProbeTag;
  readonly className: string;
}

export type ProbeTag =
  | 'div'
  | 'span'
  | 'button'
  | 'svg'
  | 'path'
  | 'polygon'
  | 'table'
  | 'tr'
  | 'th'
  | 'td'
  | 'ul'
  | 'li'
  | 'p'
  | 'h3';

const SVG_TAGS: ReadonlySet<ProbeTag> = new Set<ProbeTag>(['svg', 'path', 'polygon']);

export type LineStyle = 'solid' | 'dotted' | 'dashed';

/** An outline or border: its color, width and style. */
export interface Line {
  readonly color: Rgba;
  readonly width: number;
  readonly style: LineStyle;
}

export interface Font {
  /** The resolved font-family list, e.g. 'Menlo, Monaco, "Courier New", monospace'. */
  readonly family: string;
  /** In CSS px. */
  readonly size: number;
  readonly weight: number;
  readonly style: 'normal' | 'italic';
}

/** What the export needs to know of an element's computed style. */
export interface Look {
  /** color: the text color. */
  readonly color: Rgba | undefined;
  /** background-color; undefined or transparent draws nothing. */
  readonly background: Rgba | undefined;
  /** The outline; undefined when its style is none or its width 0. */
  readonly outline: Line | undefined;
  /** outline-offset in px (negative: inside the element). */
  readonly outlineOffset: number;
  /** border-top-left-radius in px. */
  readonly radius: number;
  readonly font: Font;
  /** SVG stroke; undefined for none. */
  readonly stroke: Rgba | undefined;
  readonly strokeWidth: number;
  /** stroke-dasharray in px; undefined for a solid line. */
  readonly dash: readonly number[] | undefined;
  readonly strokeOpacity: number;
  readonly linecap: 'butt' | 'round' | 'square';
  /** SVG fill; undefined for none. */
  readonly fill: Rgba | undefined;
  readonly opacity: number;
  /** The left border, e.g. a changed row's stripe (its ::before). */
  readonly borderLeft: Line | undefined;
  /** The color of the first box-shadow, e.g. the line above a section title. */
  readonly shadowColor: Rgba | undefined;
}

/** Resolves the computed look of the innermost element of a probe chain. */
export interface StyleSource {
  look(chain: readonly ProbeNode[], pseudo?: '::before'): Look;
}

/** The fallback font when the page reports none. */
export const DEFAULT_FONT: Font = Object.freeze({
  family: 'sans-serif',
  size: 13,
  weight: 400,
  style: 'normal',
});

/** Shorthand for a probe chain element. */
export function probe(tag: ProbeTag, className = ''): ProbeNode {
  return { tag, className };
}

function pixels(value: string | undefined, fallback = 0): number {
  const number = Number.parseFloat(value ?? '');
  return Number.isFinite(number) ? number : fallback;
}

function lineStyle(value: string | undefined): LineStyle | undefined {
  switch (value?.trim()) {
    case 'solid':
    case 'double':
    case 'groove':
    case 'ridge':
    case 'inset':
    case 'outset':
      return 'solid';
    case 'dotted':
      return 'dotted';
    case 'dashed':
      return 'dashed';
    default:
      return undefined;
  }
}

/** An outline or border from its computed color, width and style; undefined when it draws nothing. */
export function lineOf(
  color: string | undefined,
  width: string | undefined,
  style: string | undefined,
): Line | undefined {
  const parsedStyle = lineStyle(style);
  const parsedColor = parseColor(color);
  const parsedWidth = pixels(width);
  if (parsedStyle === undefined || parsedColor === undefined || parsedWidth <= 0) {
    return undefined;
  }
  return { color: parsedColor, width: parsedWidth, style: parsedStyle };
}

/** A computed stroke-dasharray ('6px, 4px'); undefined for none or a pattern without length. */
export function parseDash(value: string | undefined): number[] | undefined {
  const text = value?.trim() ?? '';
  if (text === '' || text === 'none') {
    return undefined;
  }
  const parts = text.split(/[\s,]+/).map((part) => Number.parseFloat(part));
  if (
    parts.some((part) => !Number.isFinite(part) || part < 0) ||
    parts.every((part) => part === 0)
  ) {
    return undefined;
  }
  return parts;
}

/** A computed font-weight: a number, or normal and bold. */
export function parseWeight(value: string | undefined): number {
  const text = value?.trim() ?? '';
  if (text === 'bold' || text === 'bolder') {
    return 700;
  }
  const weight = Number.parseFloat(text);
  return Number.isFinite(weight) ? weight : 400;
}

/** The color of the first shadow of a computed box-shadow ('rgb(1, 2, 3) 0px 1px 0px 0px inset'). */
export function shadowColorOf(value: string | undefined): Rgba | undefined {
  const text = value?.trim() ?? '';
  if (text === '' || text === 'none') {
    return undefined;
  }
  const color = /(rgba?\([^)]*\)|color\([^)]*\)|#[\da-f]{3,8}\b)/i.exec(text)?.[1];
  return parseColor(color);
}

/** The look of a computed style declaration. */
export function lookOf(style: CSSStyleDeclaration): Look {
  const linecap = style.strokeLinecap;
  return {
    color: parseColor(style.color),
    background: parseColor(style.backgroundColor),
    outline: lineOf(style.outlineColor, style.outlineWidth, style.outlineStyle),
    outlineOffset: pixels(style.outlineOffset),
    radius: pixels(style.borderTopLeftRadius),
    font: {
      family: style.fontFamily.trim() === '' ? DEFAULT_FONT.family : style.fontFamily.trim(),
      size: pixels(style.fontSize, DEFAULT_FONT.size),
      weight: parseWeight(style.fontWeight),
      style: style.fontStyle === 'italic' || style.fontStyle === 'oblique' ? 'italic' : 'normal',
    },
    stroke: parseColor(style.stroke),
    strokeWidth: pixels(style.strokeWidth, 1),
    dash: parseDash(style.strokeDasharray),
    strokeOpacity: pixels(style.strokeOpacity, 1),
    linecap: linecap === 'round' || linecap === 'square' ? linecap : 'butt',
    fill: parseColor(style.fill),
    opacity: pixels(style.opacity, 1),
    borderLeft: lineOf(style.borderLeftColor, style.borderLeftWidth, style.borderLeftStyle),
    shadowColor: shadowColorOf(style.boxShadow),
  };
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Reads the looks from probe elements in the page. The probes sit in a hidden element with the
 * classes of the shown canvas (.react-flow and its color mode), below the body, so that the
 * theme's variables, the High Contrast body classes and the forced-colors rules apply as they do
 * to the canvas. Each look is read once per export; the probes are removed right away, in the
 * same task, so React never sees them.
 */
export function domStyleSource(view: Window): StyleSource {
  const document = view.document;
  const canvasClasses =
    document.querySelector('.react-flow')?.getAttribute('class') ?? 'react-flow';
  const cache = new Map<string, Look>();
  return {
    look(chain, pseudo) {
      const key = JSON.stringify([chain, pseudo ?? null]);
      const cached = cache.get(key);
      if (cached !== undefined) {
        return cached;
      }
      const host = document.createElement('div');
      host.className = 'visually-hidden';
      host.setAttribute('aria-hidden', 'true');
      const canvas = document.createElement('div');
      canvas.setAttribute('class', canvasClasses);
      host.append(canvas);
      let parent: Element = canvas;
      for (const node of chain) {
        const element = SVG_TAGS.has(node.tag)
          ? document.createElementNS(SVG_NS, node.tag)
          : document.createElement(node.tag);
        if (node.className !== '') {
          element.setAttribute('class', node.className);
        }
        parent.append(element);
        parent = element;
      }
      document.body.append(host);
      try {
        const look = lookOf(view.getComputedStyle(parent, pseudo ?? null));
        cache.set(key, look);
        return look;
      } finally {
        host.remove();
      }
    },
  };
}
