// Colors of the export (WP25, ADR 019). The page resolves its theme colors with getComputedStyle,
// which Chromium serializes as rgb(), rgba() or, for color-mix(), color(srgb r g b / a); SVG viewers
// do not all read the last form, so every color becomes RGBA here and is written as #rrggbb plus an
// opacity.

/** A color: red, green and blue from 0 to 255, alpha from 0 to 1. */
export interface Rgba {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

export const BLACK: Rgba = Object.freeze({ r: 0, g: 0, b: 0, a: 1 });
export const WHITE: Rgba = Object.freeze({ r: 255, g: 255, b: 255, a: 1 });

function channel(value: number): number {
  return Math.min(255, Math.max(0, Math.round(value)));
}

function alpha(value: number): number {
  return Math.min(1, Math.max(0, Math.round(value * 1000) / 1000));
}

function rgba(r: number, g: number, b: number, a: number): Rgba | undefined {
  return [r, g, b, a].every((part) => Number.isFinite(part))
    ? { r: channel(r), g: channel(g), b: channel(b), a: alpha(a) }
    : undefined;
}

/** A number or percentage of rgb(): 0 to 255, or 0% to 100%. */
function rgbPart(text: string): number {
  return text.endsWith('%') ? (Number.parseFloat(text) * 255) / 100 : Number.parseFloat(text);
}

/** An alpha value: 0 to 1, or 0% to 100%. */
function alphaPart(text: string | undefined): number {
  if (text === undefined || text === '') {
    return 1;
  }
  return text.endsWith('%') ? Number.parseFloat(text) / 100 : Number.parseFloat(text);
}

/** The parts of a function's arguments, split at commas, spaces and the slash before alpha. */
function partsOf(text: string): string[] {
  return text
    .replace('/', ' ')
    .split(/[\s,]+/)
    .filter((part) => part !== '');
}

/**
 * Parses a computed color: #rgb, #rgba, #rrggbb, #rrggbbaa, rgb(), rgba(), color(srgb …) and
 * transparent. Anything else (none, url(), other color spaces) gives undefined.
 */
export function parseColor(value: string | undefined): Rgba | undefined {
  const text = value?.trim().toLowerCase() ?? '';
  if (text === 'transparent') {
    return { r: 0, g: 0, b: 0, a: 0 };
  }
  const hex = /^#([\da-f]{3,8})$/.exec(text)?.[1];
  if (hex !== undefined) {
    return parseHex(hex);
  }
  const rgb = /^rgba?\((.*)\)$/.exec(text)?.[1];
  if (rgb !== undefined) {
    const parts = partsOf(rgb);
    const [r, g, b, a] = parts;
    if (
      parts.length < 3 ||
      parts.length > 4 ||
      r === undefined ||
      g === undefined ||
      b === undefined
    ) {
      return undefined;
    }
    return rgba(rgbPart(r), rgbPart(g), rgbPart(b), alphaPart(a));
  }
  const srgb = /^color\(\s*srgb\s+(.*)\)$/.exec(text)?.[1];
  if (srgb !== undefined) {
    const parts = partsOf(srgb);
    const [r, g, b, a] = parts;
    if (
      parts.length < 3 ||
      parts.length > 4 ||
      r === undefined ||
      g === undefined ||
      b === undefined
    ) {
      return undefined;
    }
    const unit = (part: string): number =>
      part.endsWith('%') ? (Number.parseFloat(part) * 255) / 100 : Number.parseFloat(part) * 255;
    return rgba(unit(r), unit(g), unit(b), alphaPart(a));
  }
  return undefined;
}

function parseHex(hex: string): Rgba | undefined {
  const digits =
    hex.length === 3 || hex.length === 4
      ? (hex.match(/./g) ?? []).map((digit) => digit + digit)
      : hex.length === 6 || hex.length === 8
        ? (hex.match(/../g) ?? [])
        : [];
  if (digits.length === 0) {
    return undefined;
  }
  const [r, g, b, a] = digits.map((pair) => Number.parseInt(pair, 16));
  return rgba(r ?? Number.NaN, g ?? Number.NaN, b ?? Number.NaN, a === undefined ? 1 : a / 255);
}

/** The opaque part of a color as #rrggbb. */
export function hexOf(color: Rgba): string {
  return `#${[color.r, color.g, color.b]
    .map((part) => channel(part).toString(16).padStart(2, '0'))
    .join('')}`;
}

/** Whether a color draws nothing. */
export function isInvisible(color: Rgba | undefined): boolean {
  return color === undefined || color.a <= 0;
}

/** The color laid over an opaque one, as the canvas shows it. */
export function over(color: Rgba, below: Rgba): Rgba {
  const a = color.a;
  return {
    r: channel(color.r * a + below.r * (1 - a)),
    g: channel(color.g * a + below.g * (1 - a)),
    b: channel(color.b * a + below.b * (1 - a)),
    a: 1,
  };
}

/** The color with its alpha multiplied by an opacity. */
export function withOpacity(color: Rgba, opacity: number): Rgba {
  return { ...color, a: alpha(color.a * opacity) };
}

/** A CSS color for the canvas: rgb() or rgba() with the parsed values. */
export function cssColor(color: Rgba): string {
  return color.a >= 1
    ? `rgb(${String(color.r)}, ${String(color.g)}, ${String(color.b)})`
    : `rgba(${String(color.r)}, ${String(color.g)}, ${String(color.b)}, ${String(color.a)})`;
}
