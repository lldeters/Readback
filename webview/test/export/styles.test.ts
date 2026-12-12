// The theme of an export: computed styles read from probe elements with the page's classes, and
// parsed into colors, lines, dash patterns and fonts.
import { afterEach, describe, expect, it } from 'vitest';
import {
  domStyleSource,
  lineOf,
  lookOf,
  parseDash,
  parseWeight,
  probe,
  shadowColorOf,
} from '../../src/export/styles';

describe('parsing computed values', () => {
  it('reads dash patterns', () => {
    expect(parseDash('6px, 4px')).toEqual([6, 4]);
    expect(parseDash('2 3')).toEqual([2, 3]);
    expect(parseDash('none')).toBeUndefined();
    expect(parseDash('0px')).toBeUndefined();
    expect(parseDash('a, b')).toBeUndefined();
  });

  it('reads font weights', () => {
    expect(parseWeight('600')).toBe(600);
    expect(parseWeight('bold')).toBe(700);
    expect(parseWeight('normal')).toBe(400);
    expect(parseWeight('')).toBe(400);
  });

  it('reads outlines and leaves out those that draw nothing', () => {
    expect(lineOf('rgb(1, 2, 3)', '2px', 'dashed')).toEqual({
      color: { r: 1, g: 2, b: 3, a: 1 },
      width: 2,
      style: 'dashed',
    });
    expect(lineOf('rgb(1, 2, 3)', '0px', 'solid')).toBeUndefined();
    expect(lineOf('rgb(1, 2, 3)', '1px', 'none')).toBeUndefined();
    expect(lineOf('none', '1px', 'solid')).toBeUndefined();
  });

  it('reads the color of a box shadow', () => {
    expect(shadowColorOf('rgb(69, 69, 69) 0px 1px 0px 0px inset')).toEqual({
      r: 69,
      g: 69,
      b: 69,
      a: 1,
    });
    expect(shadowColorOf('none')).toBeUndefined();
  });

  it('turns a computed style into a look', () => {
    const style = {
      color: 'rgb(204, 204, 204)',
      backgroundColor: 'color(srgb 0.117647 0.117647 0.117647 / 0.55)',
      outlineColor: 'rgb(137, 85, 3)',
      outlineWidth: '2px',
      outlineStyle: 'dotted',
      outlineOffset: '-2px',
      borderTopLeftRadius: '4px',
      fontFamily: 'Menlo, "Courier New", monospace',
      fontSize: '13px',
      fontWeight: '600',
      fontStyle: 'italic',
      stroke: 'none',
      strokeWidth: '2px',
      strokeDasharray: '6px, 4px',
      strokeOpacity: '0.35',
      strokeLinecap: 'round',
      fill: 'rgb(1, 2, 3)',
      opacity: '0.7',
      borderLeftColor: 'rgb(1, 1, 1)',
      borderLeftWidth: '3px',
      borderLeftStyle: 'dashed',
      boxShadow: 'none',
    } as unknown as CSSStyleDeclaration;
    expect(lookOf(style)).toEqual({
      color: { r: 204, g: 204, b: 204, a: 1 },
      background: { r: 30, g: 30, b: 30, a: 0.55 },
      outline: { color: { r: 137, g: 85, b: 3, a: 1 }, width: 2, style: 'dotted' },
      outlineOffset: -2,
      radius: 4,
      font: { family: 'Menlo, "Courier New", monospace', size: 13, weight: 600, style: 'italic' },
      stroke: undefined,
      strokeWidth: 2,
      dash: [6, 4],
      strokeOpacity: 0.35,
      linecap: 'round',
      fill: { r: 1, g: 2, b: 3, a: 1 },
      opacity: 0.7,
      borderLeft: { color: { r: 1, g: 1, b: 1, a: 1 }, width: 3, style: 'dashed' },
      shadowColor: undefined,
    });
  });
});

describe('domStyleSource', () => {
  const sheet = document.createElement('style');

  afterEach(() => {
    sheet.remove();
    document.body.replaceChildren();
  });

  it('reads the probe chain inside an element with the canvas classes and removes it', () => {
    sheet.textContent = '.react-flow.dark .class-card .class-card__name { color: rgb(1, 2, 3); }';
    document.head.append(sheet);
    const canvas = document.createElement('div');
    canvas.className = 'react-flow dark';
    document.body.append(canvas);
    const styles = domStyleSource(window);
    const chain = [probe('div', 'class-card'), probe('span', 'class-card__name')];
    expect(styles.look(chain).color).toEqual({ r: 1, g: 2, b: 3, a: 1 });
    // The probes are gone; only the page's own canvas is left.
    expect(document.body.children).toHaveLength(1);
    expect(document.querySelectorAll('.class-card')).toHaveLength(0);
  });

  it('creates SVG probes in the SVG namespace and answers each chain once', () => {
    let created = 0;
    const original = document.createElementNS.bind(document);
    document.createElementNS = ((namespace: string, name: string) => {
      created++;
      return original(namespace, name);
    }) as typeof document.createElementNS;
    try {
      const styles = domStyleSource(window);
      const chain = [probe('svg'), probe('path', 'elk-edge')];
      const first = styles.look(chain);
      expect(styles.look(chain)).toBe(first);
      expect(created).toBe(2);
    } finally {
      document.createElementNS = original;
    }
  });
});
