// SVG export (WP25, P1-111, ADR 019): a string builder over the display list. The document is
// self-contained and inert: no script, no style element, no foreignObject, no image, no link, no
// href and no event attribute, only presentation attributes; text and attribute values are escaped
// for XML, and characters XML 1.0 forbids are replaced, so a hostile identifier stays text.
import { hexOf, isInvisible, type Rgba } from './color';
import { ICON_STROKE_WIDTH, ICON_VIEW_BOX } from './icons';
import type {
  DisplayList,
  PathPrimitive,
  Point,
  Primitive,
  StrokeStyle,
  TextPrimitive,
} from './displayList';
import type { Font } from './styles';

export const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Characters XML 1.0 does not allow: C0 controls other than tab, line feed and carriage return,
 * U+FFFE, U+FFFF and, in a Unicode regular expression, unpaired surrogates.
 */
const NOT_XML = /(?![\t\n\r\u007F-\u009F])\p{Cc}|[\uFFFE\uFFFF\uD800-\uDFFF]/gu;

/** Replaces what XML 1.0 forbids with U+FFFD, then escapes markup characters. */
export function escapeXml(text: string): string {
  return text
    .replace(NOT_XML, '�')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** A number for an attribute: at most two decimals, never NaN or Infinity. */
export function formatNumber(value: number): string {
  if (!Number.isFinite(value)) {
    return '0';
  }
  const rounded = Math.round(value * 100) / 100;
  return String(Object.is(rounded, -0) ? 0 : rounded);
}

function attributes(pairs: readonly (readonly [string, string | number | undefined])[]): string {
  return pairs
    .filter((pair): pair is readonly [string, string | number] => pair[1] !== undefined)
    .map(
      ([name, value]) =>
        ` ${name}="${typeof value === 'number' ? formatNumber(value) : escapeXml(value)}"`,
    )
    .join('');
}

function paint(prefix: 'fill' | 'stroke', color: Rgba | undefined) {
  if (color === undefined || isInvisible(color)) {
    return [[prefix, 'none']] as const;
  }
  return [
    [prefix, hexOf(color)],
    [`${prefix}-opacity`, color.a < 1 ? color.a : undefined],
  ] as const;
}

function strokeAttributes(stroke: StrokeStyle | undefined) {
  if (stroke === undefined) {
    return [['stroke', 'none']] as const;
  }
  return [
    ...paint('stroke', stroke.color),
    ['stroke-width', stroke.width],
    ['stroke-dasharray', stroke.dash?.map(formatNumber).join(' ')],
    ['stroke-linecap', stroke.cap],
  ] as const;
}

function points(list: readonly Point[]): string {
  return list.map((point) => `${formatNumber(point.x)},${formatNumber(point.y)}`).join(' ');
}

/** The path data of a path primitive. */
export function pathData(path: Pick<PathPrimitive, 'start' | 'segments'>): string {
  const parts = [`M${formatNumber(path.start.x)} ${formatNumber(path.start.y)}`];
  for (const segment of path.segments) {
    const to = `${formatNumber(segment.to.x)} ${formatNumber(segment.to.y)}`;
    if (segment.controls === undefined) {
      parts.push(`L${to}`);
    } else {
      const [first, second] = segment.controls;
      parts.push(
        `C${formatNumber(first.x)} ${formatNumber(first.y)} ${formatNumber(second.x)} ${formatNumber(second.y)} ${to}`,
      );
    }
  }
  return parts.join(' ');
}

function fontAttributes(font: Font) {
  return [
    ['font-family', font.family],
    ['font-size', font.size],
    ['font-weight', font.weight === 400 ? undefined : font.weight],
    ['font-style', font.style === 'normal' ? undefined : font.style],
  ] as const;
}

function text(item: TextPrimitive): string {
  const title = item.title === undefined ? '' : `<title>${escapeXml(item.title)}</title>`;
  return `<text${attributes([
    ['x', item.x],
    ['y', item.y],
    ...fontAttributes(item.font),
    ...paint('fill', item.color),
    ['text-anchor', item.anchor === 'middle' ? 'middle' : undefined],
    ['xml:space', 'preserve'],
  ])}>${title}${escapeXml(item.text)}</text>`;
}

function primitive(item: Primitive): string {
  switch (item.kind) {
    case 'rect':
      return `<rect${attributes([
        ['x', item.x],
        ['y', item.y],
        ['width', item.width],
        ['height', item.height],
        ['rx', item.radius > 0 ? item.radius : undefined],
        ...paint('fill', item.fill),
        ...strokeAttributes(item.stroke),
      ])}/>`;
    case 'polygon':
      return `<polygon${attributes([
        ['points', points(item.points)],
        ...paint('fill', item.fill),
        ...strokeAttributes(item.stroke),
      ])}/>`;
    case 'path':
      return `<path${attributes([
        ['d', pathData(item)],
        ['fill', 'none'],
        ...strokeAttributes(item.stroke),
      ])}/>`;
    case 'text':
      return text(item);
    case 'icon': {
      const scale = item.size / ICON_VIEW_BOX;
      const paths = item.shape
        .map(
          (path) =>
            `<path${attributes([
              ['d', path.d],
              ['fill', path.fill === true ? hexOf(item.color) : undefined],
              ['fill-opacity', path.fill === true && item.color.a < 1 ? item.color.a : undefined],
              ['stroke-dasharray', path.dash?.map(formatNumber).join(' ')],
            ])}/>`,
        )
        .join('');
      return `<g${attributes([
        [
          'transform',
          `translate(${formatNumber(item.x)} ${formatNumber(item.y)}) scale(${formatNumber(scale)})`,
        ],
        ['fill', 'none'],
        ...paint('stroke', item.color),
        ['stroke-width', ICON_STROKE_WIDTH],
        ['stroke-linecap', 'round'],
        ['stroke-linejoin', 'round'],
      ])}>${paths}</g>`;
    }
  }
}

/** The SVG document of a display list, UTF-8 XML with a title, one element per primitive. */
export function renderSvg(list: DisplayList): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<svg${attributes([
      ['xmlns', SVG_NS],
      ['width', list.width],
      ['height', list.height],
      [
        'viewBox',
        `${formatNumber(list.x)} ${formatNumber(list.y)} ${formatNumber(list.width)} ${formatNumber(list.height)}`,
      ],
      ['role', 'img'],
    ])}>`,
    `<title>${escapeXml(list.title)}</title>`,
    `<rect${attributes([
      ['x', list.x],
      ['y', list.y],
      ['width', list.width],
      ['height', list.height],
      ...paint('fill', list.background),
    ])}/>`,
    ...list.items.map(primitive),
    '</svg>',
    '',
  ];
  return lines.join('\n');
}
