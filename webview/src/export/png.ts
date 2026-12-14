// PNG export (WP25, P1-112, D13, ADR 019): the display list drawn by a Canvas 2D backend, so that
// no img element and no img-src is needed and the Content Security Policy stays as ADR 008 has it.
// The picture is drawn at twice its size, scaled down where it would exceed 16,384 px per side or
// 64 M px in area; a canvas the browser cannot encode (toBlob gives null) is an error the page
// shows in words.
import { cssColor, isInvisible } from './color';
import type { DisplayList, PathPrimitive, Point, Primitive, StrokeStyle } from './displayList';
import { ICON_STROKE_WIDTH, ICON_VIEW_BOX } from './icons';
import { cssFont } from './textFit';

/** The scale a picture is drawn at, unless it is too large for it. */
export const PNG_SCALE = 2;
/** At most this many pixels per side of the canvas. */
export const MAX_PNG_SIDE = 16_384;
/** At most this many pixels of the canvas in all (a 256 MiB bitmap). */
export const MAX_PNG_PIXELS = 64 * 1024 * 1024;

/** The parts of a 2D context the backend draws with; tests record the calls on a fake. */
export type DrawingContext = Pick<
  CanvasRenderingContext2D,
  | 'beginPath'
  | 'bezierCurveTo'
  | 'closePath'
  | 'fill'
  | 'fillRect'
  | 'fillText'
  | 'lineTo'
  | 'moveTo'
  | 'restore'
  | 'roundRect'
  | 'rect'
  | 'save'
  | 'scale'
  | 'setLineDash'
  | 'setTransform'
  | 'stroke'
  | 'translate'
> & {
  fillStyle: CanvasRenderingContext2D['fillStyle'];
  strokeStyle: CanvasRenderingContext2D['strokeStyle'];
  lineWidth: number;
  lineCap: CanvasLineCap;
  lineJoin: CanvasLineJoin;
  font: string;
  textAlign: CanvasTextAlign;
  textBaseline: CanvasTextBaseline;
  direction: CanvasDirection;
};

/** The canvas the picture is drawn on. */
export interface PngCanvas {
  getContext(type: '2d'): DrawingContext | null;
  toBlob(callback: (blob: Blob | null) => void, type: 'image/png'): void;
}

export interface PngOptions {
  /** Creates a canvas of the given size (document.createElement('canvas') in the page). */
  readonly createCanvas: (width: number, height: number) => PngCanvas;
  /** Creates a path from SVG path data (new Path2D(d) in the page; jsdom has none). */
  readonly createPath: (d: string) => Path2D;
}

export interface PngSize {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
}

/**
 * The size of the canvas for a picture: PNG_SCALE times its size, scaled down so that neither side
 * exceeds MAX_PNG_SIDE and the area stays within MAX_PNG_PIXELS.
 */
export function pngSize(width: number, height: number): PngSize {
  const w = Math.max(1, width);
  const h = Math.max(1, height);
  const scale = Math.min(
    PNG_SCALE,
    MAX_PNG_SIDE / w,
    MAX_PNG_SIDE / h,
    Math.sqrt(MAX_PNG_PIXELS / (w * h)),
  );
  return {
    width: Math.max(1, Math.min(MAX_PNG_SIDE, Math.floor(w * scale))),
    height: Math.max(1, Math.min(MAX_PNG_SIDE, Math.floor(h * scale))),
    scale,
  };
}

/** Why a PNG could not be made: the canvas gave no context, or could not be encoded. */
export class PngError extends Error {
  constructor(readonly reason: 'noContext' | 'encodingFailed') {
    super(
      reason === 'noContext'
        ? 'The canvas has no 2D context.'
        : 'The canvas could not be encoded as PNG.',
    );
    this.name = 'PngError';
  }
}

function applyStroke(context: DrawingContext, stroke: StrokeStyle): void {
  context.strokeStyle = cssColor(stroke.color);
  context.lineWidth = stroke.width;
  context.lineCap = stroke.cap ?? 'butt';
  context.lineJoin = 'miter';
  context.setLineDash(stroke.dash === undefined ? [] : [...stroke.dash]);
}

function tracePath(context: DrawingContext, path: Pick<PathPrimitive, 'start' | 'segments'>): void {
  context.beginPath();
  context.moveTo(path.start.x, path.start.y);
  for (const segment of path.segments) {
    if (segment.controls === undefined) {
      context.lineTo(segment.to.x, segment.to.y);
    } else {
      const [first, second] = segment.controls;
      context.bezierCurveTo(first.x, first.y, second.x, second.y, segment.to.x, segment.to.y);
    }
  }
}

function tracePolygon(context: DrawingContext, points: readonly Point[]): void {
  context.beginPath();
  for (const [position, point] of points.entries()) {
    if (position === 0) {
      context.moveTo(point.x, point.y);
    } else {
      context.lineTo(point.x, point.y);
    }
  }
  context.closePath();
}

function draw(
  context: DrawingContext,
  item: Primitive,
  createPath: PngOptions['createPath'],
): void {
  switch (item.kind) {
    case 'rect':
      context.beginPath();
      if (item.radius > 0) {
        context.roundRect(item.x, item.y, item.width, item.height, item.radius);
      } else {
        context.rect(item.x, item.y, item.width, item.height);
      }
      if (item.fill !== undefined && !isInvisible(item.fill)) {
        context.fillStyle = cssColor(item.fill);
        context.fill();
      }
      if (item.stroke !== undefined) {
        applyStroke(context, item.stroke);
        context.stroke();
      }
      return;
    case 'polygon':
      tracePolygon(context, item.points);
      if (item.fill !== undefined && !isInvisible(item.fill)) {
        context.fillStyle = cssColor(item.fill);
        context.fill();
      }
      if (item.stroke !== undefined) {
        applyStroke(context, item.stroke);
        context.stroke();
      }
      return;
    case 'path':
      tracePath(context, item);
      applyStroke(context, item.stroke);
      context.stroke();
      return;
    case 'text':
      context.font = cssFont(item.font);
      context.fillStyle = cssColor(item.color);
      context.textAlign = item.anchor === 'middle' ? 'center' : 'left';
      context.fillText(item.text, item.x, item.y);
      return;
    case 'icon': {
      context.save();
      context.translate(item.x, item.y);
      const scale = item.size / ICON_VIEW_BOX;
      context.scale(scale, scale);
      context.strokeStyle = cssColor(item.color);
      context.fillStyle = cssColor(item.color);
      context.lineWidth = ICON_STROKE_WIDTH;
      context.lineCap = 'round';
      context.lineJoin = 'round';
      for (const path of item.shape) {
        const shape = createPath(path.d);
        context.setLineDash(path.dash === undefined ? [] : [...path.dash]);
        if (path.fill === true) {
          context.fill(shape);
        }
        context.stroke(shape);
      }
      context.restore();
      return;
    }
  }
}

/** Draws the display list on a context whose canvas has the size pngSize() gave. */
export function drawDisplayList(
  context: DrawingContext,
  list: DisplayList,
  size: PngSize,
  createPath: PngOptions['createPath'],
): void {
  context.setTransform(size.scale, 0, 0, size.scale, -list.x * size.scale, -list.y * size.scale);
  context.direction = 'ltr';
  context.textBaseline = 'alphabetic';
  context.fillStyle = cssColor(list.background);
  context.fillRect(list.x, list.y, list.width, list.height);
  for (const item of list.items) {
    draw(context, item, createPath);
  }
}

/**
 * The PNG bytes of a display list, in a Uint8Array of their own: VS Code copies typed arrays into
 * the message to the host, together with their whole buffer.
 */
export async function renderPng(list: DisplayList, options: PngOptions): Promise<Uint8Array> {
  const size = pngSize(list.width, list.height);
  const canvas = options.createCanvas(size.width, size.height);
  const context = canvas.getContext('2d');
  if (context === null) {
    throw new PngError('noContext');
  }
  drawDisplayList(context, list, size, options.createPath);
  const blob = await new Promise<Blob | null>((resolve) => {
    canvas.toBlob(resolve, 'image/png');
  });
  if (blob === null) {
    throw new PngError('encodingFailed');
  }
  return new Uint8Array(await blob.arrayBuffer());
}

/** The page's canvas and Path2D. */
export function domPngOptions(view: Window & { readonly Path2D?: typeof Path2D }): PngOptions {
  return {
    createCanvas: (width, height) => {
      const canvas = view.document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      return canvas;
    },
    createPath: (d) => {
      const Path = view.Path2D;
      if (Path === undefined) {
        throw new PngError('noContext');
      }
      return new Path(d);
    },
  };
}
