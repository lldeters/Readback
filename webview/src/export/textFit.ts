// Text in an export (WP25, ADR 019). The page cuts text that does not fit with CSS
// (text-overflow: ellipsis); an image has to cut it itself, at whole grapheme clusters, so that a
// cut never splits a surrogate pair or a combining sequence. Widths come from a canvas in the
// page's fonts, the same way the layout measured the boxes.
import type { Font } from './styles';

/** The width in CSS px of a single-line text in a font. */
export type TextMeasure = (text: string, font: Font) => number;

export const ELLIPSIS = '…';

/** The CSS font shorthand of a font, for the canvas. */
export function cssFont(font: Font): string {
  return `${font.style} ${String(font.weight)} ${String(font.size)}px ${font.family}`;
}

/**
 * A deterministic estimate for tests and pages without a canvas: 0.6 em per UTF-16 code unit, a
 * little more for bold text.
 */
export const estimateFontWidth: TextMeasure = (text, font) =>
  Math.ceil(text.length * font.size * (font.weight >= 600 ? 0.63 : 0.6));

/** At most this many measured texts are remembered per export. */
const MEASURE_CACHE_SIZE = 20_000;

/**
 * Measures with a 2D canvas of the page; without one (jsdom) the estimate applies. Widths are not
 * rounded, so that cuts are as exact as the canvas.
 */
export function canvasTextMeasure(view: Window): TextMeasure {
  let context: CanvasRenderingContext2D | null | undefined;
  const cache = new Map<string, number>();
  return (text, font) => {
    const shorthand = cssFont(font);
    const key = `${shorthand}\u0000${text}`;
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    if (context === undefined) {
      try {
        context = view.document.createElement('canvas').getContext('2d');
      } catch {
        context = null;
      }
    }
    let width: number;
    if (context === null) {
      width = estimateFontWidth(text, font);
    } else {
      context.font = shorthand;
      width = context.measureText(text).width;
    }
    if (cache.size >= MEASURE_CACHE_SIZE) {
      cache.clear();
    }
    cache.set(key, width);
    return width;
  };
}

const graphemes = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

/** The grapheme clusters of a text. */
export function clustersOf(text: string): string[] {
  return Array.from(graphemes.segment(text), (segment) => segment.segment);
}

export interface FittedText {
  readonly text: string;
  readonly width: number;
  /** Whether the text was cut and ends in an ellipsis. */
  readonly cut: boolean;
}

/**
 * The text as it fits into a width: whole, or its longest prefix of whole grapheme clusters
 * followed by an ellipsis; an ellipsis alone, or nothing, when even that does not fit.
 */
export function fitText(
  text: string,
  maxWidth: number,
  font: Font,
  measure: TextMeasure,
): FittedText {
  const full = measure(text, font);
  if (full <= maxWidth) {
    return { text, width: full, cut: false };
  }
  const ellipsis = measure(ELLIPSIS, font);
  if (ellipsis > maxWidth) {
    return { text: '', width: 0, cut: text !== '' };
  }
  const clusters = clustersOf(text);
  // The longest prefix that fits: widths grow with the prefix, so search for the boundary.
  let low = 0;
  let high = clusters.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (measure(clusters.slice(0, middle).join('') + ELLIPSIS, font) <= maxWidth) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  const cut = clusters.slice(0, low).join('').trimEnd() + ELLIPSIS;
  return { text: cut, width: measure(cut, font), cut: true };
}

/** A part of a line of text in its own font and color, e.g. a member's name, detail and note. */
export interface TextRun<C> {
  readonly text: string;
  readonly font: Font;
  /** Room before the run, e.g. a note's margin. */
  readonly gap?: number;
  readonly color: C;
}

export interface PlacedRun<C> {
  readonly text: string;
  readonly font: Font;
  readonly color: C;
  /** Offset from the start of the line. */
  readonly x: number;
  readonly width: number;
}

export interface FittedRuns<C> {
  readonly runs: readonly PlacedRun<C>[];
  readonly width: number;
  readonly cut: boolean;
}

/**
 * Runs laid out one after another, the way one element with text-overflow: ellipsis shows its
 * spans: the run that reaches the end of the room is cut with an ellipsis, the runs after it are
 * left out.
 */
export function fitRuns<C>(
  runs: readonly TextRun<C>[],
  maxWidth: number,
  measure: TextMeasure,
): FittedRuns<C> {
  const placed: PlacedRun<C>[] = [];
  let x = 0;
  for (const run of runs) {
    if (run.text === '') {
      continue;
    }
    const start = x + (placed.length === 0 ? 0 : (run.gap ?? 0));
    const room = maxWidth - start;
    const fitted = fitText(run.text, room, run.font, measure);
    if (fitted.text !== '') {
      placed.push({
        text: fitted.text,
        font: run.font,
        color: run.color,
        x: start,
        width: fitted.width,
      });
    }
    if (fitted.cut) {
      return { runs: placed, width: start + fitted.width, cut: true };
    }
    x = start + fitted.width;
  }
  return { runs: placed, width: x, cut: false };
}

/**
 * Where the baseline of a line of text sits when it is centered vertically in a line box: the
 * middle, moved down by the usual distance from a font's middle to its baseline (0.35 em, which
 * is (ascent − descent) / 2 of common UI and code fonts).
 */
export function baselineIn(top: number, height: number, font: Font): number {
  return top + height / 2 + 0.35 * font.size;
}

/**
 * Widths of the shrinkable items of a flex line (flex-shrink 1, min-width 0) and the fixed ones,
 * as CSS distributes too little room: each shrinkable item gives up room in proportion to its
 * width.
 */
export function shrinkToFit(
  widths: readonly number[],
  shrinkable: readonly boolean[],
  room: number,
): number[] {
  const total = widths.reduce((sum, width) => sum + width, 0);
  const overflow = total - room;
  if (overflow <= 0) {
    return [...widths];
  }
  const shrinkTotal = widths.reduce(
    (sum, width, position) => sum + (shrinkable[position] === true ? width : 0),
    0,
  );
  if (shrinkTotal <= 0) {
    return [...widths];
  }
  return widths.map((width, position) =>
    shrinkable[position] === true ? Math.max(0, width - (overflow * width) / shrinkTotal) : width,
  );
}
