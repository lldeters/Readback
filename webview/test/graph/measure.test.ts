import { describe, expect, it, vi } from 'vitest';
import {
  createCanvasMeasure,
  estimateTextWidth,
  watchFonts,
  type CanvasMeasure,
} from '../../src/graph/measure';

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
  return { view: view as unknown as Window, fonts, measureText, styles };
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

  it('measures again in the new font once VS Code changed the editor font', () => {
    const { view, fonts, measureText, styles } = fakeWindow();
    const measure = createCanvasMeasure(view);
    // Before the first measurement there is nothing to update.
    expect(measure.updateFonts()).toBe(false);
    expect(measure('abc', 'code')).toBe(17);
    expect(measure.updateFonts()).toBe(false);

    styles.set('--hearback-code-font-size', '16px');
    expect(measure.updateFonts()).toBe(true);
    expect(measure('abc', 'code')).toBe(17);
    expect(fonts.at(-1)).toBe('16px "Fira Code", monospace');
    // The cached width was forgotten, so the text was measured again.
    expect(measureText).toHaveBeenCalledTimes(2);
    expect(measure.updateFonts()).toBe(false);
  });

  it('ignores font changes while it estimates', () => {
    const { view, styles } = fakeWindow({ canvas: false });
    const measure = createCanvasMeasure(view);
    measure('abc', 'code');
    styles.set('--hearback-code-font-size', '16px');
    expect(measure.updateFonts()).toBe(false);
  });

  it('reports font changes from the root element style', async () => {
    let changed = true;
    const measure: CanvasMeasure = Object.assign(() => 0, {
      updateFonts: vi.fn(() => changed),
    });
    const onChange = vi.fn();
    const stop = watchFonts(window, measure, onChange);
    const root = document.documentElement;
    root.style.setProperty('--vscode-editor-font-size', '16px');
    await vi.waitFor(() => {
      expect(onChange).toHaveBeenCalledTimes(1);
    });
    // A style change without a font change (a color theme) lays nothing out again.
    changed = false;
    root.style.setProperty('--vscode-editor-background', '#000');
    await vi.waitFor(() => {
      expect(measure.updateFonts).toHaveBeenCalledTimes(2);
    });
    expect(onChange).toHaveBeenCalledTimes(1);
    stop();
    root.style.setProperty('--vscode-editor-font-size', '17px');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(measure.updateFonts).toHaveBeenCalledTimes(2);
    root.removeAttribute('style');
  });
});
