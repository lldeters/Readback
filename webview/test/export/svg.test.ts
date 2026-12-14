// SVG export (P1-100, P1-111): the document parses as XML, labels are text, hostile labels are
// escaped, and nothing in it runs or loads anything; two layouts of a document give the same SVG,
// Mermaid and JSON.
import { describe, expect, it } from 'vitest';
import type { GraphDocument } from '../../../src/shared/generated/graph';
import { buildDisplayList, type DisplayList } from '../../src/export/displayList';
import { ICONS } from '../../src/export/icons';
import { toJson } from '../../src/export/json';
import { toMermaid } from '../../src/export/mermaid';
import { SVG_NS, escapeXml, formatNumber, renderSvg } from '../../src/export/svg';
import { estimateFontWidth } from '../../src/export/textFit';
import { laidOut, type AnatomyState } from '../anatomy';
import {
  anatomyDocument,
  callGraphSnapshot,
  controlFlowSnapshot,
  documentOf,
  edge,
  id,
  moduleGraphSnapshot,
  node,
} from '../graph/fixtures';
import { comparedAnatomy } from './compared';
import { fakeStyleSource } from './fakeStyles';

const HOSTILE = [
  '<img src=x onerror=alert(1)>',
  '</text><script>alert(1)</script>',
  'a & b &amp; &lt;c&gt; "quoted" \'single\'',
  ']]><!ENTITY x SYSTEM "file:///etc/passwd">',
  '<foreignObject><a href="javascript:alert(1)">x</a></foreignObject>',
];

function parse(svg: string): Document {
  return new DOMParser().parseFromString(svg, 'image/svg+xml');
}

/** Asserts a well-formed, inert SVG document and returns it. */
function checked(svg: string): Document {
  const document = parse(svg);
  expect(document.getElementsByTagName('parsererror')).toHaveLength(0);
  const root = document.documentElement;
  expect(root.localName).toBe('svg');
  expect(root.namespaceURI).toBe(SVG_NS);
  for (const tag of ['script', 'foreignObject', 'image', 'a', 'style', 'use', 'iframe']) {
    expect(document.getElementsByTagNameNS(SVG_NS, tag), tag).toHaveLength(0);
    expect(document.getElementsByTagName(tag), tag).toHaveLength(0);
  }
  for (const element of Array.from(document.getElementsByTagName('*'))) {
    for (const attribute of Array.from(element.attributes)) {
      expect(attribute.name.toLowerCase().startsWith('on'), attribute.name).toBe(false);
      expect(attribute.name.toLowerCase().endsWith('href'), attribute.name).toBe(false);
      expect(attribute.value, attribute.name).not.toMatch(/url\(|javascript:/i);
    }
  }
  expect(svg).not.toMatch(/<!DOCTYPE|<!ENTITY/i);
  return document;
}

async function hostileList(): Promise<DisplayList> {
  const nodes = HOSTILE.map((label, position) =>
    node(`py:m.f${String(position)}`, 'function', { label }),
  );
  const edges = nodes.slice(1).map((target) => edge('calls', 'py:m.f0', target.id));
  const snapshot = await laidOut(documentOf(nodes, edges), { anchor: 'py:m.f0' });
  return buildDisplayList(snapshot, {
    styles: fakeStyleSource(),
    measure: estimateFontWidth,
    title: 'Call graph: <script>alert(1)</script>',
  });
}

describe('renderSvg', () => {
  it('writes a well-formed SVG of the class anatomy with one element per primitive', async () => {
    const snapshot = await laidOut(anatomyDocument(), { anchor: id('RetryingClient') });
    const list = buildDisplayList(snapshot, {
      styles: fakeStyleSource(),
      measure: estimateFontWidth,
      title: 'Class anatomy: RetryingClient',
    });
    const svg = renderSvg(list);
    expect(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<svg ')).toBe(true);
    const document = checked(svg);
    const root = document.documentElement;
    expect(root.getAttribute('width')).toBe(String(list.width));
    expect(root.getAttribute('viewBox')).toBe(
      `${String(list.x)} ${String(list.y)} ${String(list.width)} ${String(list.height)}`,
    );
    expect(root.getElementsByTagName('title')[0]?.textContent).toBe(
      'Class anatomy: RetryingClient',
    );
    const textCount = list.items.filter((item) => item.kind === 'text').length;
    expect(root.getElementsByTagName('text')).toHaveLength(textCount);
    // The background and every rect of the list.
    const rects = list.items.filter((item) => item.kind === 'rect').length;
    expect(root.getElementsByTagName('rect')).toHaveLength(rects + 1);
    // Colors are #rrggbb with an opacity, never color(srgb …).
    expect(svg).not.toMatch(/color\(|rgba?\(/);
  });

  it('keeps hostile labels as text and escapes them', async () => {
    const svg = renderSvg(await hostileList());
    const document = checked(svg);
    const shown = Array.from(document.getElementsByTagName('text')).map((text) =>
      // A cut text carries the full one in its title, before the shown text.
      Array.from(text.childNodes)
        .filter((child) => child.nodeType === child.TEXT_NODE)
        .map((child) => child.textContent)
        .join(''),
    );
    const titles = Array.from(document.getElementsByTagName('title')).map(
      (title) => title.textContent,
    );
    for (const label of HOSTILE) {
      const drawn =
        shown.includes(label) ||
        (titles.includes(label) && shown.some((text) => text.endsWith('…')));
      expect(drawn, label).toBe(true);
    }
    expect(titles[0]).toBe('Call graph: <script>alert(1)</script>');
    expect(svg).not.toContain('<script');
    expect(svg).not.toContain('<img');
  });

  it('replaces characters that XML 1.0 forbids', async () => {
    const label = 'a\u0001b￾c\uD800d\u0009e';
    const snapshot = await laidOut(documentOf([node('py:m.x', 'function', { label })]), {
      anchor: 'py:m.x',
    });
    const svg = renderSvg(
      buildDisplayList(snapshot, {
        styles: fakeStyleSource(),
        measure: estimateFontWidth,
        title: label,
      }),
    );
    const document = checked(svg);
    const texts = Array.from(document.getElementsByTagName('text')).map((text) => text.textContent);
    expect(texts).toContain('a�b�c�d\u0009e');
  });

  it('draws the decision hexagons and the icons as paths', async () => {
    const snapshot = await laidOut(controlFlowSnapshot('classify'));
    const list = buildDisplayList(snapshot, {
      styles: fakeStyleSource(),
      measure: estimateFontWidth,
      title: 'Control flow',
    });
    const document = checked(renderSvg(list));
    expect(document.getElementsByTagName('polygon').length).toBeGreaterThan(0);
    expect(document.getElementsByTagName('g').length).toBe(
      list.items.filter((item) => item.kind === 'icon').length,
    );
  });

  it('is the same for the same list', async () => {
    const snapshot = await laidOut(moduleGraphSnapshot('workspace'), { anchor: 'py:app' });
    const make = () =>
      renderSvg(
        buildDisplayList(snapshot, {
          styles: fakeStyleSource(),
          measure: estimateFontWidth,
          title: 'Module graph: app',
        }),
      );
    const svg = make();
    expect(make()).toBe(svg);
    checked(svg);
    // The cycle icon's paths are in the document.
    expect(svg).toContain(ICONS.cycle[0].d);
  });
});

describe('determinism', () => {
  /** The SVG, Mermaid and JSON of a document laid out from scratch. */
  async function exportsOf(
    document: GraphDocument,
    state: AnatomyState,
  ): Promise<readonly string[]> {
    const snapshot = await laidOut(structuredClone(document), state);
    const svg = renderSvg(
      buildDisplayList(snapshot, {
        styles: fakeStyleSource(),
        measure: estimateFontWidth,
        title: 'Title',
      }),
    );
    return [svg, toMermaid(snapshot.input, document.view)?.text ?? '', toJson(snapshot.document)];
  }

  const cases: readonly [string, () => GraphDocument, AnatomyState][] = [
    ['a compared class anatomy', comparedAnatomy, { anchor: id('RetryingClient') }],
    ['a call graph', () => callGraphSnapshot('placeOrder'), { hops: 2 }],
    ['a control flow', () => controlFlowSnapshot('release'), {}],
    [
      'a compared, nested module graph',
      () => moduleGraphSnapshot('shopDeleted'),
      { anchor: 'py:app', layout: { nested: true } },
    ],
  ];

  it.each(cases)('gives the same files for two layouts of %s', async (_name, make, state) => {
    const document = make();
    const first = await exportsOf(document, { anchor: document.focus, ...state });
    const second = await exportsOf(document, { anchor: document.focus, ...state });
    expect(first[0]?.length).toBeGreaterThan(1000);
    expect(second).toEqual(first);
  });
});

describe('escapeXml and formatNumber', () => {
  it('escapes markup and replaces lone surrogates', () => {
    expect(escapeXml(`<a href="x">'&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;',
    );
    expect(escapeXml('\uDC00x😀')).toBe('�x😀');
  });

  it('rounds to two decimals and never writes NaN', () => {
    expect(formatNumber(1.23456)).toBe('1.23');
    expect(formatNumber(-0.001)).toBe('0');
    expect(formatNumber(Number.NaN)).toBe('0');
    expect(formatNumber(Infinity)).toBe('0');
  });
});
