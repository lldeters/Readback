import { describe, expect, it, vi } from 'vitest';
import { createCanvasMeasure, estimateTextWidth } from '../../src/graph/measure';

/** A window with an OffscreenCanvas whose context measures 5.5 px per character. */
function fakeWindow(options: { canvas?: boolean; throws?: boolean } = {}) {
  const fonts: string[] = [];
  const measureText = vi.fn((text: string) => ({ width: text.length * 5.5 }));
  const context = {
    set font(value: string) {
      fonts.push(value);
    },
    get font(): string {
      return fonts.at(-1) ?? '';
    },
    measureText,
  };
  class FakeCanvas {
    getContext(): typeof context {
      if (options.throws === true) {
        throw new Error('no 2d');
      }
      return context;
    }
  }
  const styles = new Map<string, string>([
    ['--hearback-code-font-family', ' "Fira Code", monospace'],
    ['--hearback-code-font-size', '14px'],
  ]);
  const view = {
    document: { documentElement: {}, body: {} },
    getComputedStyle: (element: object) =>
      element === view.document.documentElement
        ? { getPropertyValue: (name: string) => styles.get(name) ?? '' }
        : { fontFamily: 'Segoe UI', fontSize: '13px' },
    ...(options.canvas === false ? {} : { OffscreenCanvas: FakeCanvas }),
  };
  return { view: view as unknown as Window, fonts, measureText };
}

describe('measuring text', () => {
  it('estimates widths deterministically', () => {
    expect(estimateTextWidth('abcdefghij', 'code')).toBe(78);
    expect(estimateTextWidth('abcdefghij', 'codeStrong')).toBe(82);
    expect(estimateTextWidth('abcdefghij', 'ui')).toBe(70);
    expect(estimateTextWidth('a', 'code')).toBe(8);
  });

  it('measures with a canvas in the fonts of the theme, rounded up and cached', () => {
    const { view, fonts, measureText } = fakeWindow();
    const measure = createCanvasMeasure(view);
    expect(measure('abc', 'code')).toBe(17);
    expect(measure('abc', 'codeStrong')).toBe(17);
    expect(measure('abc', 'ui')).toBe(17);
    expect(fonts).toEqual([
      '14px "Fira Code", monospace',
      '600 14px "Fira Code", monospace',
      '13px Segoe UI',
    ]);
    expect(measure('abc', 'code')).toBe(17);
    expect(measureText).toHaveBeenCalledTimes(3);
  });

  it('estimates without OffscreenCanvas or a 2D context', () => {
    expect(createCanvasMeasure(fakeWindow({ canvas: false }).view)('abc', 'code')).toBe(
      estimateTextWidth('abc', 'code'),
    );
    expect(createCanvasMeasure(fakeWindow({ throws: true }).view)('abc', 'ui')).toBe(
      estimateTextWidth('abc', 'ui'),
    );
  });

  it('estimates in jsdom', () => {
    expect(createCanvasMeasure(window)('abc', 'code')).toBe(estimateTextWidth('abc', 'code'));
  });
});
