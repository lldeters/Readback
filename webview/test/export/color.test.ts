// Colors of the export: the forms getComputedStyle gives (Chromium writes color-mix() results as
// color(srgb …)), written as #rrggbb plus an opacity.
import { describe, expect, it } from 'vitest';
import {
  cssColor,
  hexOf,
  isInvisible,
  over,
  parseColor,
  withOpacity,
} from '../../src/export/color';

describe('parseColor', () => {
  it('reads rgb(), rgba() and the space syntax', () => {
    expect(parseColor('rgb(30, 30, 30)')).toEqual({ r: 30, g: 30, b: 30, a: 1 });
    expect(parseColor('rgba(0, 65, 198, 0.8)')).toEqual({ r: 0, g: 65, b: 198, a: 0.8 });
    expect(parseColor('rgb(10 20 30 / 50%)')).toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
  });

  it('reads color(srgb …) from color-mix()', () => {
    expect(parseColor('color(srgb 0.117647 0.117647 0.117647 / 0.55)')).toEqual({
      r: 30,
      g: 30,
      b: 30,
      a: 0.55,
    });
    expect(parseColor('color(srgb 1 0 0)')).toEqual({ r: 255, g: 0, b: 0, a: 1 });
  });

  it('reads hex colors and transparent', () => {
    expect(parseColor('#fff')).toEqual({ r: 255, g: 255, b: 255, a: 1 });
    expect(parseColor('#1e1e1e80')).toEqual({ r: 30, g: 30, b: 30, a: 0.502 });
    expect(parseColor('transparent')).toEqual({ r: 0, g: 0, b: 0, a: 0 });
  });

  it('gives undefined for none, url() and other spaces', () => {
    expect(parseColor('none')).toBeUndefined();
    expect(parseColor('url(#a)')).toBeUndefined();
    expect(parseColor('oklch(0.5 0.1 120)')).toBeUndefined();
    expect(parseColor(undefined)).toBeUndefined();
    expect(parseColor('rgb(1, 2)')).toBeUndefined();
  });
});

describe('writing colors', () => {
  it('writes #rrggbb and rgb() for the canvas', () => {
    expect(hexOf({ r: 30, g: 144, b: 255, a: 0.5 })).toBe('#1e90ff');
    expect(cssColor({ r: 1, g: 2, b: 3, a: 1 })).toBe('rgb(1, 2, 3)');
    expect(cssColor({ r: 1, g: 2, b: 3, a: 0.5 })).toBe('rgba(1, 2, 3, 0.5)');
  });

  it('lays a translucent color over an opaque one', () => {
    expect(over({ r: 255, g: 0, b: 0, a: 0.5 }, { r: 0, g: 0, b: 255, a: 1 })).toEqual({
      r: 128,
      g: 0,
      b: 128,
      a: 1,
    });
    expect(withOpacity({ r: 1, g: 1, b: 1, a: 0.5 }, 0.5).a).toBe(0.25);
    expect(isInvisible({ r: 1, g: 1, b: 1, a: 0 })).toBe(true);
    expect(isInvisible(undefined)).toBe(true);
  });
});
