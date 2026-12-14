// Cutting text for the export: an ellipsis at whole grapheme clusters, runs cut together like one
// element with text-overflow: ellipsis, flex shrinking.
import { describe, expect, it } from 'vitest';
import {
  ELLIPSIS,
  baselineIn,
  cssFont,
  estimateFontWidth,
  fitRuns,
  fitText,
  shrinkToFit,
  type TextMeasure,
} from '../../src/export/textFit';
import { CODE_FONT, UI_FONT } from './fakeStyles';

/** One px per UTF-16 code unit, so that widths are easy to follow. */
const perUnit: TextMeasure = (text) => text.length;

describe('fitText', () => {
  it('keeps a text that fits', () => {
    expect(fitText('abc', 3, CODE_FONT, perUnit)).toEqual({ text: 'abc', width: 3, cut: false });
  });

  it('cuts the longest prefix that fits with the ellipsis', () => {
    expect(fitText('abcdef', 4, CODE_FONT, perUnit)).toEqual({
      text: `abc${ELLIPSIS}`,
      width: 4,
      cut: true,
    });
  });

  it('never splits a surrogate pair or a combining sequence', () => {
    // '😀' is two code units, 'é' as e + U+0301 is two as well.
    const fitted = fitText('a😀éx', 3, CODE_FONT, perUnit);
    expect(fitted.text).toBe(`a${ELLIPSIS}`);
    const combining = fitText('aééx', 4, CODE_FONT, perUnit);
    expect(combining.text).toBe(`aé${ELLIPSIS}`);
  });

  it('gives nothing when not even the ellipsis fits', () => {
    expect(fitText('abc', 0.5, CODE_FONT, perUnit)).toEqual({ text: '', width: 0, cut: true });
  });

  it('drops spaces before the ellipsis', () => {
    expect(fitText('ab cd', 4, CODE_FONT, perUnit).text).toBe(`ab${ELLIPSIS}`);
  });
});

describe('fitRuns', () => {
  it('lays out runs one after another with their gaps', () => {
    const fitted = fitRuns(
      [
        { text: 'name', font: CODE_FONT, color: 'a' },
        { text: '(x)', font: CODE_FONT, color: 'b' },
        { text: 'note', font: UI_FONT, color: 'c', gap: 6 },
      ],
      100,
      perUnit,
    );
    expect(fitted.cut).toBe(false);
    expect(fitted.runs.map((run) => [run.text, run.x])).toEqual([
      ['name', 0],
      ['(x)', 4],
      ['note', 13],
    ]);
  });

  it('cuts the run that reaches the end and leaves out the rest', () => {
    const fitted = fitRuns(
      [
        { text: 'name', font: CODE_FONT, color: 'a' },
        { text: '(self, url)', font: CODE_FONT, color: 'b' },
        { text: 'note', font: UI_FONT, color: 'c', gap: 6 },
      ],
      8,
      perUnit,
    );
    expect(fitted.cut).toBe(true);
    expect(fitted.runs.map((run) => run.text)).toEqual(['name', `(se${ELLIPSIS}`]);
  });

  it('skips empty runs and their gaps', () => {
    const fitted = fitRuns(
      [
        { text: 'a', font: CODE_FONT, color: 'a' },
        { text: '', font: CODE_FONT, color: 'b', gap: 6 },
      ],
      10,
      perUnit,
    );
    expect(fitted.width).toBe(1);
  });
});

describe('shrinkToFit', () => {
  it('leaves widths that fit alone', () => {
    expect(shrinkToFit([10, 18, 20], [true, false, true], 100)).toEqual([10, 18, 20]);
  });

  it('shrinks the shrinkable items in proportion to their width', () => {
    expect(shrinkToFit([60, 18, 30], [true, false, true], 78)).toEqual([40, 18, 20]);
  });

  it('never makes an item narrower than nothing', () => {
    expect(shrinkToFit([10, 50], [true, false], 20)).toEqual([0, 50]);
  });
});

describe('fonts and baselines', () => {
  it('writes the canvas font shorthand', () => {
    expect(cssFont({ ...CODE_FONT, weight: 600, style: 'italic' })).toBe(
      'italic 600 13px Menlo, monospace',
    );
  });

  it('puts the baseline 0.35 em below the middle of the line', () => {
    expect(baselineIn(10, 20, CODE_FONT)).toBeCloseTo(10 + 10 + 4.55);
  });

  it('estimates bold text wider', () => {
    expect(estimateFontWidth('abc', { ...CODE_FONT, weight: 600 })).toBeGreaterThan(
      estimateFontWidth('abc', CODE_FONT),
    );
  });
});
