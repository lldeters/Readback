// Static checks of theme.css: rules that are easy to break and invisible in jsdom.
import { beforeAll, describe, expect, it } from 'vitest';
import {
  BADGE_GAP,
  BADGE_ICON_GAP,
  BADGE_ICON_WIDTH,
  BADGE_PADDING,
  CARD_LINE_HEIGHT,
  CARD_PADDING_BOTTOM,
  CARD_TITLE_HEIGHT,
  CHANGE_MARK_WIDTH,
  CONTEXT_MARK_WIDTH,
  HEADER_CHROME_WIDTH,
  ICON_GAP,
  ICON_WIDTH,
  NOTE_GAP,
  ROW_HEIGHT,
  ROW_INDENT,
  ROW_PADDING,
  SECTION_TITLE_HEIGHT,
} from '../src/graph/cardContent';
import { CYCLE_MARK_CHROME, LABEL_HEIGHT, LABEL_MAX_WIDTH } from '../src/graph/edgeLabels';
import {
  BOX_CHROME_WIDTH,
  BOX_HEIGHT,
  BOX_PADDING,
  REASON_LINE_HEIGHT,
} from '../src/graph/elk/boxes';
import { FLOW_SHAPE_SIZES } from '../src/graph/elk/buildControlFlow';
import {
  NAME_CHROME_WIDTH,
  NAME_ROW_HEIGHT,
  PACKAGE_PADDING,
  TOGGLE_WIDTH,
} from '../src/graph/elk/buildModuleGraph';
import type { FlowShape } from '../src/graph/elk/layoutModel';
import { MAX_INDENT_DEPTH } from '../src/components/nodes/ClassCard';

/**
 * Reads the stylesheet from disk. Vitest blanks every .css import (including ?raw) while CSS
 * processing is off, and webview/ is compiled without Node types, hence the untyped import.
 */
async function readStylesheet(): Promise<string> {
  const specifier = 'node:fs/promises';
  const fs = (await import(/* @vite-ignore */ specifier)) as {
    readFile(path: URL, encoding: 'utf8'): Promise<string>;
  };
  // Through a variable: Vite rewrites `new URL(…, import.meta.url)` into a dev-server URL.
  const base = import.meta.url;
  return fs.readFile(new URL('../src/theme.css', base), 'utf8');
}

let css = '';
/** The rules for forced colors, kept apart: they replace the theme's colors in that mode only. */
let forcedColorsCss = '';

/** A source without the @media block of the query, and that block's content. */
function splitMedia(source: string, query: string): { rest: string; block: string } {
  const start = source.indexOf(`@media ${query}`);
  if (start === -1) {
    return { rest: source, block: '' };
  }
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let index = open; index < source.length; index++) {
    if (source[index] === '{') {
      depth++;
    } else if (source[index] === '}' && --depth === 0) {
      return {
        rest: source.slice(0, start) + source.slice(index + 1),
        block: source.slice(open + 1, index),
      };
    }
  }
  return { rest: source, block: '' };
}

beforeAll(async () => {
  const all = (await readStylesheet()).replace(/\/\*[\s\S]*?\*\//g, '');
  const { rest, block } = splitMedia(all, '(forced-colors: active)');
  css = rest;
  forcedColorsCss = block;
});

/** Every var(--vscode-…) expression with its full argument list. */
function vscodeVariableUses(source: string): string[] {
  const uses: string[] = [];
  for (const match of source.matchAll(/var\(\s*--vscode-/g)) {
    let depth = 0;
    for (let index = match.index; index < source.length; index++) {
      const character = source[index];
      if (character === '(') {
        depth++;
      } else if (character === ')') {
        depth--;
        if (depth === 0) {
          uses.push(source.slice(match.index, index + 1));
          break;
        }
      }
    }
  }
  return uses;
}

interface Rule {
  readonly selector: string;
  readonly body: string;
}

/** The innermost rules (those inside @media included) with their selectors and declarations. */
function rules(source: string): Rule[] {
  return [...source.matchAll(/([^{}]+)\{([^{}]*)\}/g)].map((match) => ({
    selector: (match[1] ?? '').trim().replace(/\s+/g, ' '),
    body: match[2] ?? '',
  }));
}

/** The selectors of a rule, one by one. */
function selectorsOf(rule: Rule): string[] {
  return rule.selector.split(',').map((selector) => selector.trim());
}

/** Whether a selector names a class (as a whole class name, not a prefix of a longer one). */
function namesClass(selector: string, name: string): boolean {
  return new RegExp(`\\.${name.replace(/[$()*+.?[\\\]^{|}-]/g, '\\$&')}(?![\\w-])`).test(selector);
}

/** The value of a declaration in the rules whose selector list contains exactly `selector`. */
function declaration(selector: string, property: string, source = css): string | undefined {
  let value: string | undefined;
  for (const rule of rules(source)) {
    if (!selectorsOf(rule).includes(selector)) {
      continue;
    }
    for (const match of rule.body.matchAll(/([\w-]+)\s*:\s*([^;]+);/g)) {
      if (match[1] === property) {
        value = match[2]?.trim().replace(/\s+/g, ' ');
      }
    }
  }
  return value;
}

const HIGH_CONTRAST = ['body.vscode-high-contrast', 'body.vscode-high-contrast-light'];

function hasTopLevelComma(expression: string): boolean {
  let depth = 0;
  for (const character of expression) {
    if (character === '(') {
      depth++;
    } else if (character === ')') {
      depth--;
    } else if (character === ',' && depth === 1) {
      return true;
    }
  }
  return false;
}

describe('theme.css', () => {
  it('gives every VS Code variable a fallback (themes may not define it)', () => {
    const uses = vscodeVariableUses(css);
    expect(uses.length).toBeGreaterThan(30);
    expect(uses.filter((use) => !hasTopLevelComma(use))).toEqual([]);
  });

  it('loads nothing else and needs no inline styles', () => {
    expect(css).not.toMatch(/@import|url\(|@font-face/);
  });

  it('defines the marker diagnostics.ts checks', () => {
    expect(css).toMatch(/:root\s*\{[^}]*--hearback-stylesheet:\s*loaded/);
  });

  it('maps the React Flow variables to VS Code colors', () => {
    for (const variable of [
      '--xy-background-color',
      '--xy-node-color',
      '--xy-node-background-color',
      '--xy-node-border',
      '--xy-edge-stroke',
      '--xy-edge-stroke-selected',
      '--xy-controls-button-background-color',
      '--xy-controls-button-color',
      '--xy-minimap-background-color',
      '--xy-minimap-node-background-color',
    ]) {
      // Directly, or through --hearback-focus-color (which is --vscode-focusBorder).
      expect(css).toMatch(
        new RegExp(`${variable}:\\s*[^;]*var\\(\\s*(--vscode-|--hearback-focus-color\\))`),
      );
    }
  });

  // React Flow 13's stylesheet gives the pane's cursor to a pseudo-element, keeps the attribution
  // out of text selections and sets a color-scheme on the canvas, which the browser would also use
  // to draw the opened Call levels list. theme.css undoes the three changes, so that the canvas
  // behaves as with React Flow 12.
  it("keeps React Flow 12's pane cursor, selectable attribution and color-scheme of the hop list", () => {
    expect(declaration('.react-flow__pane.draggable', 'cursor')).toBe('grab');
    expect(declaration('.react-flow__pane.dragging', 'cursor')).toBe('grabbing');
    expect(declaration('.react-flow__attribution', 'user-select')).toBe('auto');
    expect(declaration('.hop-control select', 'color-scheme')).toBe('normal');
  });

  it('has high contrast rules for dark and light high contrast themes', () => {
    expect(css).toContain('body.vscode-high-contrast .react-flow');
    expect(css).toContain('body.vscode-high-contrast-light .react-flow');
    expect(css).toContain('--vscode-contrastBorder');
    expect(css).toContain('--vscode-contrastActiveBorder');
  });

  it('shows keyboard focus with the focus border color', () => {
    expect(css).toMatch(/:focus-visible\s*\{[^}]*outline:[^;]*var\(--hearback-focus-color\)/);
    expect(css).toMatch(/--hearback-focus-color:\s*var\(--vscode-focusBorder,/);
  });

  it('turns off motion when VS Code asks for reduced motion', () => {
    expect(css).toMatch(/body\.vscode-reduce-motion \*[^{]*\{[^}]*transition: none !important/);
    expect(css).toMatch(/body\.vscode-reduce-motion \*[^{]*\{[^}]*animation: none !important/);
  });

  it('prepares change symbols so status never relies on color alone', () => {
    expect(css).toContain("--hearback-change-added-symbol: '+'");
    expect(css).toContain("--hearback-change-modified-symbol: '~'");
    expect(css).toContain("--hearback-change-deleted-symbol: '\\2212'");
  });

  // P1-098: the classes WP21's class cards, badges, edges, details pane and state matrix render.
  it.each([
    'visually-hidden',
    'icon',
    'icon--kind',
    'icon--badge',
    'change-mark',
    'change--added',
    'change--modified',
    'change--deleted',
    'class-card',
    'class-card__title',
    'class-card__name',
    'class-card__context',
    'class-card__note',
    'class-card__line',
    'class-card__section-title',
    'class-card__row',
    'class-card__text',
    'class-card__detail',
    'class-card__member',
    'is-inherited',
    'class-card__summary',
    'class-card__expand',
    'row-handle',
    'row-handle--west',
    'row-handle--east',
    'node-handle',
    'node-handle--top',
    'node-handle--bottom',
    'node-handle--left',
    'node-handle--right',
    'badge',
    'badge--inferred',
    'badge--changeNote',
    'graph-box',
    'is-unresolved',
    'graph-box__label',
    'graph-box__count',
    'elk-edge',
    'elk-edge--certain',
    'elk-edge--inferred',
    'elk-edge--unresolved',
    'edge-markers',
    'edge-marker__head',
    'graph-panel',
    'graph-panel__button',
    'edge-toggles',
    'edge-toggle',
    'class-details',
    'class-details__picker',
    'details__section',
    'details__heading',
    'details__empty',
    'state-matrix__scroll',
    'state-matrix__table',
    'state-matrix__corner',
    'state-matrix__header',
    'state-matrix__cell',
    'state-matrix__cell--W',
    'state-matrix__cell--RW',
    'state-matrix__owner',
    'state-matrix__parts',
    'state-matrix__legend',
    'mro-panel__list',
    'mro-panel__entry',
    'mro-panel__note',
    'mro-panel__conflict',
    // WP22: the call graph and the control flow.
    'graph-box__line',
    'graph-box--reason',
    'graph-box__reason',
    'flow-box',
    'flow-box--decision',
    'flow-box--loop',
    'flow-box--terminal',
    'flow-box--handler',
    'flow-box--block',
    'flow-box--exit',
    'flow-box__frame',
    'flow-box__label',
    'flow-box__removed',
    'is-unreachable',
    'elk-edge--exceptional',
    'elk-edge__change',
    'elk-edge__label',
    'hop-control',
    // WP23: the page, the toolbar, the search, the filters, the banners and the details pane.
    'graph-view__body',
    'graph-view__canvas',
    'toolbar',
    'toolbar__group',
    'toolbar__button',
    'toolbar__select',
    'toolbar__hops',
    'toolbar__busy',
    'search',
    'search__field',
    'search__list',
    'search__option',
    'search__text',
    'search__mark',
    'search__kind',
    'filter-menu',
    'filter-menu__panel',
    'filter-menu__set',
    'filter-menu__option',
    'filter-menu__note',
    'banners',
    'banner',
    'banner--error',
    'banner--warning',
    'banner--info',
    'banner__text',
    'banner__actions',
    'banner__button',
    'banner__more',
    'details-pane',
    'details__title',
    'details__name',
    'details__kind',
    'details__code',
    'details__actions',
    'details__subheading',
    'details__list',
    'details__link',
    'details__note',
    'details__diagnostics',
    'legend',
    'legend__list',
    'legend__entry',
    'legend__sample',
    'legend__line',
    'legend__line--certain',
    'legend__line--inferred',
    'legend__line--unresolved',
    'legend__change',
    'is-selected',
    'is-highlighted',
    'is-search-match',
  ])('styles .%s', (name) => {
    expect(rules(css).some((rule) => selectorsOf(rule).some((s) => namesClass(s, name)))).toBe(
      true,
    );
  });

  // P1-044, P1-098 (WP23): Chromium forces the colors of HTML under forced colors (Windows High
  // Contrast), but not the strokes and fills of SVG.
  it('draws the canvas, edges, arrowheads and shapes in system colors under forced colors', () => {
    const forced = (selector: string, property: string) =>
      declaration(selector, property, forcedColorsCss);
    for (const selector of [
      '.elk-edge',
      '.elk-edge__change',
      '.elk-edge__cycle',
      '.legend__line',
    ]) {
      expect(forced(selector, 'stroke')).toBe('CanvasText');
    }
    expect(forced('.elk-edge__cycle-gap', 'stroke')).toBe('Canvas');
    for (const status of ['', '.change--added', '.change--modified', '.change--deleted']) {
      expect(forced(`.edge-marker__head${status}`, 'fill')).toBe('CanvasText');
    }
    expect(forced('.flow-box__frame polygon', 'stroke')).toBe('CanvasText');
    expect(forced('.flow-box__frame polygon', 'fill')).toBe('Canvas');
    expect(forced('.react-flow', '--xy-background-color')).toBe('Canvas');
    expect(forced('.react-flow', '--xy-edge-stroke')).toBe('CanvasText');
    expect(forced('.react-flow__edge.selected .react-flow__edge-path.elk-edge', 'stroke')).toBe(
      'Highlight',
    );
    // The line styles that tell confidences, changes and cycles apart stay.
    expect(forcedColorsCss).not.toMatch(/stroke-dasharray/);
    // Pressed toggles and the active match keep the system's highlight.
    for (const selector of [
      ".toolbar__button[aria-pressed='true']",
      ".search__option[aria-selected='true']",
    ]) {
      expect(forced(selector, 'forced-color-adjust')).toBe('none');
      expect(forced(selector, 'background-color')).toBe('Highlight');
    }
    // A changed edge's color rule outranks the plain .elk-edge rule, so it has its own.
    for (const status of ['added', 'modified', 'deleted']) {
      expect(forced(`.react-flow__edge-path.elk-edge.change--${status}`, 'stroke')).toBe(
        'CanvasText',
      );
    }
    // Forced colors drop box-shadow, which draws the selection: an outline takes its place.
    for (const box of ['.class-card', '.graph-box', '.flow-box', '.module-box--container']) {
      expect(forced(`.react-flow__node.selected > ${box}`, 'outline')).toBe('2px solid Highlight');
    }
    expect(forced('.react-flow__node.selectable:focus-visible', 'outline')).toBe(
      '2px solid Highlight',
    );
  });

  it('keeps the focus ring of a node and a deleted edge visible in high contrast themes', () => {
    for (const body of HIGH_CONTRAST) {
      // `.react-flow__node.selectable:focus-visible` outranks `${body} :focus-visible`.
      expect(declaration(`${body} .react-flow__node.selectable:focus-visible`, 'outline')).toMatch(
        /^2px solid var\(--vscode-contrastActiveBorder/,
      );
      expect(
        declaration(`${body} .react-flow__edge-path.elk-edge.change--deleted`, 'opacity'),
      ).toBe('1');
    }
  });

  // Measured in Chromium with the Light Modern and Dark Modern colors: the muted color on the
  // find match and active option backgrounds, and the warning and information colors as 11 px
  // text on a light canvas, fell below 4.5:1 (3.1:1 to 4.4:1).
  it('keeps small text at 4.5:1 on the backgrounds of matches, the active option and cycle marks', () => {
    for (const text of ['.class-card__detail', '.class-card__note']) {
      expect(declaration(`.class-card__row.is-search-match ${text}`, 'color')).toBe(
        'var(--vscode-editor-foreground, inherit)',
      );
    }
    expect(declaration(".search__option[aria-selected='true'] .search__kind", 'color')).toBe(
      'inherit',
    );
    expect(declaration('.elk-edge__cycle-mark', 'color')).toBe(
      'var(--vscode-editor-foreground, CanvasText)',
    );
    // The mark keeps the cycle's color in its outline and its icon.
    expect(declaration('.elk-edge__cycle-mark', 'outline')).toBe(
      '1px solid var(--hearback-cycle-color)',
    );
    expect(declaration('.elk-edge__cycle-mark .icon--cycle', 'color')).toBe(
      'var(--hearback-cycle-color)',
    );
    expect(declaration(':root', '--hearback-badge-foreground')).toBe(
      'var(--vscode-foreground, currentColor)',
    );
  });

  it('tells the node at the cursor, the search matches and the selection apart by line style', () => {
    expect(declaration('.react-flow__node.is-highlighted', 'outline')).toMatch(/^2px solid /);
    expect(declaration('.react-flow__node.is-search-match', 'outline')).toMatch(/^2px dashed/);
    expect(declaration('.class-card__row.is-selected', 'outline')).toMatch(/^1px solid /);
    expect(declaration('.class-card__row.is-search-match', 'outline')).toMatch(/^1px dashed/);
    for (const body of HIGH_CONTRAST) {
      expect(declaration(`${body} .react-flow__node.is-highlighted`, 'outline')).toMatch(
        /^2px solid var\(--vscode-contrastActiveBorder/,
      );
      expect(declaration(`${body} .react-flow__node.is-search-match`, 'outline')).toMatch(
        /^2px dashed var\(--vscode-contrastActiveBorder/,
      );
    }
  });

  it('gives the toolbar, the search, the menus and the banners high contrast rules', () => {
    for (const body of HIGH_CONTRAST) {
      expect(declaration(`${body} .toolbar__button:hover`, 'outline')).toMatch(/dashed/);
      expect(declaration(`${body} .search__option[aria-selected='true']`, 'outline')).toMatch(
        /solid var\(--vscode-contrastActiveBorder/,
      );
      for (const part of ['.search__list', '.filter-menu__panel', '.banner']) {
        expect(declaration(`${body} ${part}`, 'border-color')).toBe(
          'var(--vscode-contrastBorder, CanvasText)',
        );
      }
    }
    // A pressed toggle has a thicker border, not only another color; banners differ by style.
    expect(declaration(".toolbar__button[aria-pressed='true']", 'border-width')).toBe('2px');
    expect(declaration('.banner--warning', 'border-left-style')).toBe('dashed');
    expect(declaration('.banner--info', 'border-left-style')).toBe('dotted');
  });

  it('draws cards with the sizes the layout measures them with', () => {
    const px = (value: number) => `${String(value)}px`;
    expect(declaration('.class-card__title', 'height')).toBe(px(CARD_TITLE_HEIGHT));
    expect(declaration('.class-card__line', 'height')).toBe(px(CARD_LINE_HEIGHT));
    expect(declaration('.class-card__section-title', 'height')).toBe(px(SECTION_TITLE_HEIGHT));
    expect(declaration('.class-card__row', 'height')).toBe(px(ROW_HEIGHT));
    expect(declaration('.class-card', 'padding-bottom')).toBe(px(CARD_PADDING_BOTTOM));
    expect(declaration('.class-card__row', 'padding')).toBe(`0 ${px(ROW_PADDING)}`);
    expect(declaration('.class-card__title', 'padding')).toBe(`0 ${px(ROW_PADDING)}`);
    // The header lines start where the class name starts, after the change slot and the icon.
    expect(declaration('.class-card__line', 'padding')).toBe(
      `0 ${px(ROW_PADDING)} 0 ${px(HEADER_CHROME_WIDTH - ROW_PADDING)}`,
    );
    for (let depth = 1; depth <= MAX_INDENT_DEPTH; depth++) {
      expect(declaration(`.class-card__row[data-depth='${String(depth)}']`, 'padding-left')).toBe(
        px(ROW_PADDING + depth * ROW_INDENT),
      );
    }
    expect(declaration('.change-mark', 'width')).toBe(px(CHANGE_MARK_WIDTH));
    expect(declaration('.icon', 'width')).toBe(px(ICON_WIDTH));
    expect(declaration('.icon--kind', 'margin-right')).toBe(px(ICON_GAP));
    expect(declaration('.class-card__context', 'width')).toBe(px(CONTEXT_MARK_WIDTH));
    expect(declaration('.class-card__note', 'margin-left')).toBe(px(NOTE_GAP));
    expect(declaration('.badge', 'margin-left')).toBe(px(BADGE_GAP));
    expect(declaration('.badge', 'padding')).toBe(`0 ${px(BADGE_PADDING)}`);
    expect(declaration('.badge', 'gap')).toBe(px(BADGE_ICON_GAP));
    expect(declaration('.icon--badge', 'width')).toBe(px(BADGE_ICON_WIDTH));
    // Graph boxes: the padding on both sides, the change slot and the icon with its gap.
    expect(2 * Number.parseInt(declaration('.graph-box', 'padding')?.split(' ')[1] ?? '', 10)).toBe(
      BOX_CHROME_WIDTH - CHANGE_MARK_WIDTH - ICON_WIDTH - ICON_GAP,
    );
    // Frames are outlines: a border would move the content and the handles off ELK's ports.
    for (const selector of ['.class-card', '.badge']) {
      expect(declaration(selector, 'border')).toBeUndefined();
      expect(declaration(selector, 'outline-offset')).toBe('-1px');
    }
  });

  it('draws control-flow boxes and reasons with the room the layout gives them (WP22)', () => {
    const px = (value: number) => `${String(value)}px`;
    const padding = (shape: FlowShape) =>
      Number.parseInt(declaration(`.flow-box--${shape}`, 'padding')?.split(' ')[1] ?? '', 10);
    const icon = ICON_WIDTH + ICON_GAP;
    const shapes: readonly [FlowShape, number][] = [
      ['block', 0],
      ['terminal', 0],
      ['decision', 0],
      ['loop', icon],
      ['handler', icon],
    ];
    for (const [shape, extra] of shapes) {
      expect(2 * padding(shape) + extra).toBe(FLOW_SHAPE_SIZES[shape].chrome);
    }
    // Terminals have round ends; a decision's pointed ends are as wide as its padding.
    expect(declaration('.flow-box--terminal', 'border-radius')).toBe(
      px(FLOW_SHAPE_SIZES.terminal.height / 2),
    );
    expect(padding('decision')).toBe(FLOW_SHAPE_SIZES.decision.height / 2);
    expect(declaration('.flow-box__removed', 'margin-left')).toBe(px(NOTE_GAP));
    // The reason lines of an unresolved target and the padding they are wrapped in.
    expect(declaration('.graph-box__reason', 'height')).toBe(px(REASON_LINE_HEIGHT));
    expect(declaration('.graph-box__reason', 'line-height')).toBe(px(REASON_LINE_HEIGHT));
    expect(declaration('.graph-box', 'padding')).toBe(`0 ${px(BOX_PADDING)}`);
    // Branch labels: the size placeLabels() keeps apart.
    expect(declaration('.elk-edge__label', 'line-height')).toBe(px(LABEL_HEIGHT));
    expect(declaration('.elk-edge__label', 'max-width')).toBe(px(LABEL_MAX_WIDTH));
    // Frames are outlines, as for the cards.
    expect(declaration('.flow-box', 'border')).toBeUndefined();
    expect(declaration('.flow-box', 'outline-offset')).toBe('-1px');
  });

  it('draws module graph boxes with the room the layout gives them (WP22)', () => {
    const px = (value: number) => `${String(value)}px`;
    const pixels = (value: string | undefined) => Number.parseInt(value ?? '', 10);
    // An external package's toggle: the button and its gap.
    expect(
      pixels(declaration('.module-box__toggle', 'width')) +
        pixels(declaration('.module-box__toggle', 'margin-left')),
    ).toBe(TOGGLE_WIDTH);
    // An expanded one: its title line as tall as a box, then the names in their rows, indented
    // within the box's padding.
    expect(declaration('.module-box--expanded .module-box__title', 'height')).toBe(px(BOX_HEIGHT));
    expect(declaration('.module-box__name', 'height')).toBe(px(NAME_ROW_HEIGHT));
    expect(
      2 * BOX_PADDING + pixels(declaration('.module-box__names', 'padding')?.split(' ')[3]),
    ).toBe(NAME_CHROME_WIDTH);
    // A package frame's title fits into the room the layout leaves above its members.
    const top = Number(/top=(\d+)/.exec(PACKAGE_PADDING)?.[1]);
    expect(
      pixels(declaration('.module-box--container .module-box__title', 'height')),
    ).toBeLessThanOrEqual(top);
    expect(declaration('.module-box--container', 'border')).toBeUndefined();
    expect(declaration('.module-box--container', 'outline-offset')).toBe('-1px');
    // A cycle mark: its icon and gap beside the number, in a label's height.
    expect(
      pixels(declaration('.icon--cycle', 'width')) +
        pixels(declaration('.elk-edge__cycle-mark', 'gap')),
    ).toBe(CYCLE_MARK_CHROME);
    expect(declaration('.elk-edge__cycle-mark', 'height')).toBe(px(LABEL_HEIGHT));
    expect(declaration('.elk-edge__cycle-mark', 'padding')).toBe(
      declaration('.elk-edge__label', 'padding'),
    );
  });

  // P1-082: an import cycle is a symbol and a line style, not only a color.
  it('draws the edges of an import cycle as a double line, dashed for a soft cycle', () => {
    const width = (selector: string) => Number(declaration(selector, 'stroke-width'));
    // Two rails: a wide stroke whose middle the canvas color covers, wider than the line.
    expect(declaration('.elk-edge__cycle', 'stroke')).toBe('var(--hearback-cycle-color)');
    expect(declaration('.elk-edge__cycle-gap', 'stroke')).toMatch(/^var\(--xy-background-color/);
    expect(width('.elk-edge__cycle') - width('.elk-edge__cycle-gap')).toBeGreaterThanOrEqual(2);
    expect(width('.elk-edge__cycle-gap')).toBeGreaterThan(2);
    expect(declaration('.elk-edge__cycle', 'stroke-dasharray')).toBeUndefined();
    expect(declaration('.elk-edge__cycle--soft', 'stroke-dasharray')).toBe('6 3');
    for (const kind of ['hard', 'soft']) {
      expect(declaration(`.elk-edge__cycle--${kind}`, '--hearback-cycle-color')).toBe(
        `var(--hearback-cycle-${kind}-color)`,
      );
      expect(declaration(`.elk-edge__cycle-mark--${kind}`, '--hearback-cycle-color')).toBe(
        `var(--hearback-cycle-${kind}-color)`,
      );
    }
    for (const body of HIGH_CONTRAST) {
      expect(
        Number(declaration(`${body} .elk-edge__cycle`, 'stroke-width')) -
          Number(declaration(`${body} .elk-edge__cycle-gap`, 'stroke-width')),
      ).toBeGreaterThanOrEqual(4);
    }
  });

  // P1-043 for edges and control-flow boxes (WP22): the status is a line style, not only a color.
  it('draws the change status of edges and flow boxes as a line style', () => {
    expect(declaration('.elk-edge__change', 'stroke')).toBe('var(--hearback-change-color)');
    expect(declaration('.elk-edge__change.change--added', 'stroke-dasharray')).toBe('none');
    expect(declaration('.elk-edge__change.change--modified', 'stroke-dasharray')).toBe('0 9');
    expect(declaration('.elk-edge__change.change--modified', 'stroke-linecap')).toBe('round');
    expect(declaration('.elk-edge__change.change--deleted', 'stroke-dasharray')).toBe('10 6');
    for (const status of ['added', 'modified', 'deleted']) {
      expect(declaration(`.flow-box.change--${status}`, 'outline')).toBe(
        '2px var(--hearback-change-border-style) var(--hearback-change-color)',
      );
      expect(declaration(`.edge-marker__head.change--${status}`, 'fill')).toBe(
        'var(--hearback-change-color)',
      );
      expect(
        declaration(`.flow-box--decision.change--${status} .flow-box__frame polygon`, 'stroke'),
      ).toBe('var(--hearback-change-color)');
    }
    expect(
      declaration(
        '.flow-box--decision.change--modified .flow-box__frame polygon',
        'stroke-dasharray',
      ),
    ).toBe('2 3');
    expect(
      declaration(
        '.flow-box--decision.change--deleted .flow-box__frame polygon',
        'stroke-dasharray',
      ),
    ).toBe('6 4');
    // Exception edges of the control flow are dashed.
    expect(declaration('.react-flow__edge-path.elk-edge--exceptional', 'stroke-dasharray')).toBe(
      'var(--hearback-edge-dasharray-inferred)',
    );
  });

  it('puts the row handles where ELK puts the ports', () => {
    expect(declaration('.react-flow__handle.row-handle--west', 'left')).toBe('-1px');
    expect(declaration('.react-flow__handle.row-handle--east', 'right')).toBe('-1px');
    for (const side of ['west', 'east']) {
      expect(declaration(`.react-flow__handle.row-handle--${side}`, 'top')).toBe(
        `${String(ROW_HEIGHT / 2)}px`,
      );
    }
    expect(declaration('.react-flow__handle.row-handle', 'transform')).toBe('none');
  });

  // P1-088: complexity and side effects describe the code; they are never shown as a problem.
  it('gives badges no warning or error colors', () => {
    const badgeRules = rules(css).filter((rule) =>
      selectorsOf(rule).some(
        (selector) => namesClass(selector, 'badge') || selector.includes('.badge--'),
      ),
    );
    expect(badgeRules.length).toBeGreaterThanOrEqual(3);
    const badgeVariables = rules(css).flatMap((rule) =>
      [...rule.body.matchAll(/--hearback-badge-[\w-]+\s*:\s*([^;]+);/g)].map(
        (match) => match[1] ?? '',
      ),
    );
    expect(badgeVariables.length).toBeGreaterThanOrEqual(6);
    const forbidden = /warning|error|--hearback-change-|deleted|red\b|#f00|#ff0000/i;
    for (const text of [...badgeRules.map((rule) => rule.body), ...badgeVariables]) {
      expect(text).not.toMatch(forbidden);
    }
    // No badge kind gets a color of its own: complexity and side effects look alike.
    for (const rule of rules(css)) {
      if (/badge--(complexity|effect|async|selfUnused|outsideInit|accessor)/.test(rule.selector)) {
        expect(rule.body).not.toMatch(/(^|[;\s])(color|background(-color)?)\s*:/);
      }
    }
  });

  // P1-043: ghosts are dashed and keep the '−' symbol; the status is never color alone.
  it('draws the change status as a line style as well as a color', () => {
    expect(css).toMatch(/--hearback-change-deleted-border-style:\s*dashed/);
    expect(css).toMatch(/--hearback-change-modified-border-style:\s*dotted/);
    expect(css).toMatch(/--hearback-change-added-border-style:\s*solid/);
    for (const status of ['added', 'modified', 'deleted']) {
      expect(declaration(`.change--${status}`, '--hearback-change-border-style')).toBe(
        `var(--hearback-change-${status}-border-style)`,
      );
      expect(declaration(`.class-card.change--${status}`, 'outline')).toBe(
        '2px var(--hearback-change-border-style) var(--hearback-change-color)',
      );
      expect(declaration(`.class-card__row.change--${status}::before`, 'border-left')).toBe(
        '2px var(--hearback-change-border-style) var(--hearback-change-color)',
      );
    }
  });

  it('draws inferred and unresolved edges dashed and dotted', () => {
    expect(declaration('.react-flow__edge-path.elk-edge--inferred', 'stroke-dasharray')).toBe(
      'var(--hearback-edge-dasharray-inferred)',
    );
    expect(declaration('.react-flow__edge-path.elk-edge--unresolved', 'stroke-dasharray')).toBe(
      'var(--hearback-edge-dasharray-unresolved)',
    );
    expect(declaration('.badge--inferred', 'outline-style')).toBe('dashed');
  });

  // P1-044: change and confidence styles under both high contrast themes.
  it.each(HIGH_CONTRAST)('keeps change and confidence styles under %s', (body) => {
    expect(declaration(body, '--hearback-card-border-color')).toBe(
      'var(--vscode-contrastBorder, CanvasText)',
    );
    expect(declaration(body, '--hearback-badge-border-color')).toBe(
      'var(--vscode-contrastBorder, CanvasText)',
    );
    expect(declaration(body, '--hearback-badge-background')).toBe('transparent');
    for (const status of ['added', 'modified', 'deleted']) {
      expect(
        declaration(`${body} .class-card__row.change--${status}::before`, 'border-left-width'),
      ).toBe('3px');
    }
    expect(declaration(`${body} .react-flow`, '--xy-edge-stroke-width')).toBe('2');
    // Nothing in a high contrast rule takes the line styles or dash patterns away.
    for (const rule of rules(css)) {
      if (
        selectorsOf(rule).some((selector) => selector.startsWith(`${body} `) || selector === body)
      ) {
        expect(rule.body).not.toMatch(/stroke-dasharray|border-style|outline-style/);
        expect(rule.body).not.toMatch(/--hearback-(change|edge)-/);
      }
    }
  });
});
