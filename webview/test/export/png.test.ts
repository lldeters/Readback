// PNG export (P1-112, D13): the display list drawn on a 2D context, recorded on a fake; the scale
// clamp of 16,384 px per side and 64 M px in area; the error for a canvas that cannot be encoded;
// bytes in a Uint8Array of their own.
import { describe, expect, it } from 'vitest';
import { WHITE } from '../../src/export/color';
import { framed, type DisplayList } from '../../src/export/displayList';
import { ICONS } from '../../src/export/icons';
import {
  MAX_PNG_PIXELS,
  MAX_PNG_SIDE,
  PNG_SCALE,
  PngError,
  drawDisplayList,
  pngSize,
  renderPng,
  type DrawingContext,
  type PngCanvas,
  type PngOptions,
} from '../../src/export/png';
import { CODE_FONT } from './fakeStyles';

interface Call {
  readonly name: string;
  readonly args: readonly unknown[];
}

/** A 2D context that records every call and every property it is given. */
function recordingContext(calls: Call[]): DrawingContext {
  const record =
    (name: string) =>
    (...args: unknown[]): void => {
      calls.push({ name, args });
    };
  const target: Record<string, unknown> = {};
  const methods = [
    'beginPath',
    'bezierCurveTo',
    'closePath',
    'fill',
    'fillRect',
    'fillText',
    'lineTo',
    'moveTo',
    'restore',
    'roundRect',
    'rect',
    'save',
    'scale',
    'setLineDash',
    'setTransform',
    'stroke',
    'translate',
  ];
  for (const name of methods) {
    target[name] = record(name);
  }
  return new Proxy(target, {
    set(object, property, value) {
      calls.push({ name: `set ${String(property)}`, args: [value] });
      object[String(property)] = value;
      return true;
    },
  }) as unknown as DrawingContext;
}

function fakeOptions(
  calls: Call[],
  blob: Blob | null = new Blob([new Uint8Array([0x89, 0x50, 0x4e, 0x47])]),
  context: 'ok' | 'none' = 'ok',
): PngOptions & { readonly sizes: [number, number][]; readonly paths: string[] } {
  const sizes: [number, number][] = [];
  const paths: string[] = [];
  return {
    sizes,
    paths,
    createCanvas: (width, height): PngCanvas => {
      sizes.push([width, height]);
      return {
        getContext: () => (context === 'ok' ? recordingContext(calls) : null),
        toBlob: (callback) => {
          callback(blob);
        },
      };
    },
    createPath: (d) => {
      paths.push(d);
      return { d } as unknown as Path2D;
    },
  };
}

const LIST: DisplayList = framed('Test', WHITE, [
  {
    kind: 'rect',
    x: 0,
    y: 0,
    width: 100,
    height: 36,
    radius: 4,
    fill: { r: 10, g: 20, b: 30, a: 1 },
    stroke: { color: { r: 1, g: 2, b: 3, a: 0.5 }, width: 2, dash: [2, 3] },
  },
  {
    kind: 'text',
    x: 10,
    y: 22,
    text: 'RetryingClient',
    font: CODE_FONT,
    color: { r: 200, g: 200, b: 200, a: 1 },
    anchor: 'start',
    width: 80,
  },
  {
    kind: 'path',
    start: { x: 100, y: 18 },
    segments: [
      { to: { x: 140, y: 18 } },
      {
        to: { x: 100, y: 21 },
        controls: [
          { x: 132, y: 3 },
          { x: 132, y: 36 },
        ],
      },
    ],
    stroke: { color: { r: 9, g: 9, b: 9, a: 1 }, width: 1 },
  },
  {
    kind: 'polygon',
    points: [
      { x: 0, y: 0 },
      { x: 5, y: 5 },
      { x: 0, y: 10 },
    ],
    fill: { r: 9, g: 9, b: 9, a: 1 },
  },
  {
    kind: 'icon',
    x: 2,
    y: 3,
    size: 14,
    shape: ICONS.unresolved,
    color: { r: 5, g: 6, b: 7, a: 1 },
  },
]);

describe('pngSize', () => {
  it('draws at twice the size', () => {
    expect(pngSize(300, 200)).toEqual({ width: 600, height: 400, scale: PNG_SCALE });
  });

  it('keeps each side within 16,384 px', () => {
    const size = pngSize(20_000, 100);
    expect(size.width).toBeLessThanOrEqual(MAX_PNG_SIDE);
    expect(size.width).toBe(16_384);
    expect(size.scale).toBeCloseTo(16_384 / 20_000);
  });

  it('keeps the area within 64 M px', () => {
    const size = pngSize(8000, 8000);
    expect(size.width * size.height).toBeLessThanOrEqual(MAX_PNG_PIXELS);
    expect(size.width).toBe(size.height);
    expect(size.width).toBeGreaterThan(8000);
  });

  it('never makes an empty canvas', () => {
    expect(pngSize(0, 0)).toEqual({ width: 2, height: 2, scale: 2 });
    const thin = pngSize(1_000_000, 0.01);
    expect(thin.width).toBe(MAX_PNG_SIDE);
    expect(thin.height).toBe(1);
  });
});

describe('renderPng', () => {
  it('draws the background, then every primitive, at the clamped scale', async () => {
    const calls: Call[] = [];
    const options = fakeOptions(calls);
    const bytes = await renderPng(LIST, options);
    expect(options.sizes).toEqual([[LIST.width * 2, LIST.height * 2]]);
    const names = calls.map((call) => call.name);
    expect(names[0]).toBe('setTransform');
    expect(calls[0]?.args).toEqual([2, 0, 0, 2, -LIST.x * 2, -LIST.y * 2]);
    expect(names).toContain('fillRect');
    expect(names).toContain('roundRect');
    expect(names).toContain('bezierCurveTo');
    expect(names).toContain('closePath');
    const text = calls.find((call) => call.name === 'fillText');
    expect(text?.args).toEqual(['RetryingClient', 10, 22]);
    expect(calls).toContainEqual({ name: 'set font', args: ['normal 400 13px Menlo, monospace'] });
    expect(calls).toContainEqual({ name: 'set strokeStyle', args: ['rgba(1, 2, 3, 0.5)'] });
    expect(calls).toContainEqual({ name: 'setLineDash', args: [[2, 3]] });
    // Icons: one path per icon path, the dashed one with its dash.
    expect(options.paths).toEqual(ICONS.unresolved.map((path) => path.d));
    expect(calls).toContainEqual({ name: 'setLineDash', args: [[2, 1.6]] });
    expect(bytes).toBeInstanceOf(Uint8Array);
    expect([...bytes]).toEqual([0x89, 0x50, 0x4e, 0x47]);
    // The bytes are the whole buffer: VS Code sends the buffer, not the view.
    expect(bytes.byteOffset).toBe(0);
    expect(bytes.buffer.byteLength).toBe(bytes.byteLength);
  });

  it('fails with PngError when the canvas cannot be encoded', async () => {
    await expect(renderPng(LIST, fakeOptions([], null))).rejects.toEqual(
      new PngError('encodingFailed'),
    );
  });

  it('fails with PngError when the canvas has no 2D context', async () => {
    await expect(renderPng(LIST, fakeOptions([], null, 'none'))).rejects.toBeInstanceOf(PngError);
  });

  it('draws a picture larger than the clamp scaled down', () => {
    const calls: Call[] = [];
    const huge = { ...LIST, width: 40_000, height: 30_000 };
    const size = pngSize(huge.width, huge.height);
    drawDisplayList(recordingContext(calls), huge, size, (d) => ({ d }) as unknown as Path2D);
    const [transform] = calls;
    expect(transform?.name).toBe('setTransform');
    expect(transform?.args[0]).toBeCloseTo(size.scale);
    expect(size.scale).toBeLessThan(1);
    expect(size.width * size.height).toBeLessThanOrEqual(MAX_PNG_PIXELS);
  });
});
