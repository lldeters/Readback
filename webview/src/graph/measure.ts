// Text widths for the box sizes of the layout input (WP20: "sizes come from an injected measure
// function"). In the page they come from a canvas with the fonts theme.css gives the graph; tests
// and pages without one use a deterministic estimate.

/** code: identifiers and source text; codeStrong: names in card headers; ui: other labels. */
export type TextStyle = 'code' | 'codeStrong' | 'ui';

/** Width in CSS pixels of a single-line text in a style. */
export type MeasureText = (text: string, style: TextStyle) => number;

const CHARACTER_WIDTH: Readonly<Record<TextStyle, number>> = {
  code: 7.8,
  codeStrong: 8.2,
  ui: 7,
};

/** A deterministic estimate per UTF-16 code unit, close to a 13 px editor font. */
export const estimateTextWidth: MeasureText = (text, style) =>
  Math.ceil(text.length * CHARACTER_WIDTH[style]);

/** At most this many measured texts are remembered; the cache starts over when it is full. */
export const MEASURE_CACHE_SIZE = 20_000;

type MeasureContext = Pick<OffscreenCanvasRenderingContext2D, 'font' | 'measureText'>;

/** A canvas measure that can read the fonts again after VS Code changed them. */
export type CanvasMeasure = MeasureText & {
  /**
   * Reads the fonts again, for example after VS Code updated the editor font variables. When they
   * changed, the measured widths are forgotten and the result is true: the graph needs a layout.
   */
  readonly updateFonts: () => boolean;
};

/**
 * Measures with an OffscreenCanvas in the fonts of theme.css (--hearback-code-font-family and
 * --hearback-code-font-size for code, the body's font for the rest). The canvas is created on the
 * first measurement; without OffscreenCanvas (jsdom, which also has no 2D canvas) the estimate
 * applies. Widths are rounded up, so that a box never cuts its text by a fraction of a pixel.
 * VS Code changes the font variables in place when editor.fontFamily or editor.fontSize change,
 * so the page calls updateFonts() then (bootstrap.tsx).
 */
export function createCanvasMeasure(
  view: Window & { readonly OffscreenCanvas?: typeof OffscreenCanvas },
): CanvasMeasure {
  let context: MeasureContext | null | undefined;
  let fonts: Readonly<Record<TextStyle, string>> | undefined;
  const cache = new Map<string, number>();
  const readFonts = (): Readonly<Record<TextStyle, string>> => {
    const root = view.getComputedStyle(view.document.documentElement);
    const body = view.getComputedStyle(view.document.body);
    const codeFamily = root.getPropertyValue('--hearback-code-font-family').trim() || 'monospace';
    const codeSize = root.getPropertyValue('--hearback-code-font-size').trim() || '13px';
    const uiFamily = body.fontFamily || 'sans-serif';
    const uiSize = body.fontSize || '13px';
    return {
      code: `${codeSize} ${codeFamily}`,
      codeStrong: `600 ${codeSize} ${codeFamily}`,
      ui: `${uiSize} ${uiFamily}`,
    };
  };
  const contextFor = (): MeasureContext | null => {
    if (context === undefined) {
      try {
        const Canvas = view.OffscreenCanvas;
        context = typeof Canvas === 'function' ? new Canvas(1, 1).getContext('2d') : null;
      } catch {
        context = null;
      }
      fonts = readFonts();
    }
    return context;
  };
  const measure: MeasureText = (text, style) => {
    const key = `${style}\u0000${text}`;
    const cached = cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const canvas = contextFor();
    let width: number;
    if (canvas === null || fonts === undefined) {
      width = estimateTextWidth(text, style);
    } else {
      canvas.font = fonts[style];
      width = Math.ceil(canvas.measureText(text).width);
    }
    if (cache.size >= MEASURE_CACHE_SIZE) {
      cache.clear();
    }
    cache.set(key, width);
    return width;
  };
  const updateFonts = (): boolean => {
    // Nothing measured with a canvas yet: the first measurement reads the fonts anyway.
    if (context === undefined || context === null || fonts === undefined) {
      return false;
    }
    const next = readFonts();
    if (next.code === fonts.code && next.codeStrong === fonts.codeStrong && next.ui === fonts.ui) {
      return false;
    }
    fonts = next;
    cache.clear();
    return true;
  };
  return Object.assign(measure, { updateFonts });
}

/**
 * Calls `onChange` once the fonts of a canvas measure changed. VS Code sets its theme and font
 * variables on the root element's style attribute, also when editor.fontFamily or editor.fontSize
 * change; the page then lays the shown graph out again with the new widths. Returns the disposer.
 */
export function watchFonts(view: Window, measure: CanvasMeasure, onChange: () => void): () => void {
  const Observer = (view as Window & Partial<Pick<typeof globalThis, 'MutationObserver'>>)
    .MutationObserver;
  if (typeof Observer !== 'function') {
    return () => undefined;
  }
  const observer = new Observer(() => {
    if (measure.updateFonts()) {
      onChange();
    }
  });
  observer.observe(view.document.documentElement, { attributes: true, attributeFilter: ['style'] });
  return () => {
    observer.disconnect();
  };
}
