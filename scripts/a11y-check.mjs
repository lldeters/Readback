// The automated High Contrast, forced-colors and keyboard check of the built webview (P1-044,
// P1-098, P1-115; owner decision of 2026-12-06, ADR 018). It serves dist/webview with the
// webview's Content Security Policy and a stub host, shows four views (class anatomy, call graph,
// control flow, module graph, each with changes, diagnostics or a banner) in five modes in Chromium
// and checks:
//   - layoutDone, and no CSP violation, page error or console error;
//   - every box has a frame (border, outline or SVG stroke) with at least 3:1 against the canvas;
//   - every edge line, arrowhead, cycle rail and legend sample has at least 3:1 against the canvas,
//     and edges are at least 2 px wide in VS Code's High Contrast themes;
//   - the confidences keep distinct dash patterns (certain solid, inferred and unresolved dashed);
//   - every changed box, row and edge carries a cue besides its color (the + ~ − symbol, the band);
//   - all visible text has at least 4.5:1 against its background (3:1 for the change symbols);
//   - real Tab presses reach a graph node, its focus outline is at least 2 px with 3:1, and an
//     arrow key moves the focus to another node;
//   - the selected node, the search matches and the active search option are outlined with 3:1;
//   - the banners are framed with 3:1;
//   - forced colors: edges and frames take CanvasText, arrowheads CanvasText, shapes Canvas, the
//     pressed toolbar button Highlight;
//   - at a panel width of 320 px, and in panels of 240, 260 and 300 × about 400 px whose canvas is
//     short (the call graph shows three banners, "Show 1 more message" and the details pane), no
//     control on the canvas (the call graph's Call levels and Compare with language server, the
//     zoom controls) covers another or leaves the page or the canvas, and the zoom controls are
//     there wherever a row of them fits below the panels in the top corners, a column wherever
//     one fits;
//   - the zoom buttons name their keys (aria-keyshortcuts), and in a panel of 240 × 420 px real Tab
//     presses reach a graph node, '-' and '+' zoom out and in by the zoom buttons' step and '0'
//     fits the graph into the view, also where the canvas leaves the zoom buttons out (the call
//     graph; owner decision of 2026-12-16).
// The modes are VS Code's Dark and Light High Contrast themes (their body classes and a subset of
// their color variables) and forced colors (Windows High Contrast) over both of them and over a
// normal dark theme. It does not replace the manual check in VS Code's own High Contrast themes.
//
// Usage, after `npm run build`:
//   npm run check:a11y [-- --shots <dir>]
// Screenshots go to <dir>, or to a new folder in the system's temporary folder. The browser is
// HEARBACK_CHROMIUM when set, else /opt/pw-browsers/chromium when it exists, else the Chromium
// that playwright-core finds itself (`npx playwright-core install chromium` downloads one).
// Exit code 0 when every run passes, 1 when a check fails, 2 when the check cannot run.

// The functions passed to page.evaluate() run in the browser.
/* global document, window, getComputedStyle, matchMedia, Element, HTMLElement, SVGElement,
   SVGGeometryElement, NodeFilter, MouseEvent */
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CHROMIUM = '/opt/pw-browsers/chromium';
const NONCE = 'YTExeWNoZWNrbm9uY2UxMjM0';

/** The common variables of the theme files below. */
const FONTS = `
  --vscode-font-family: system-ui, sans-serif;
  --vscode-font-size: 13px;
  --vscode-editor-font-family: 'DejaVu Sans Mono', monospace;
  --vscode-editor-font-size: 13px;`;

/** The color variables the webview reads, as VS Code's themes set them. */
const THEMES = {
  'hc-dark': `:root {${FONTS}
  --vscode-editor-background: #000000;
  --vscode-editor-foreground: #ffffff;
  --vscode-foreground: #ffffff;
  --vscode-descriptionForeground: rgba(255, 255, 255, 0.7);
  --vscode-editorWidget-background: #0c141f;
  --vscode-editorWidget-border: #6fc3df;
  --vscode-contrastBorder: #6fc3df;
  --vscode-contrastActiveBorder: #f38518;
  --vscode-focusBorder: #f38518;
  --vscode-gitDecoration-addedResourceForeground: #a1e3ad;
  --vscode-gitDecoration-modifiedResourceForeground: #e2c08d;
  --vscode-gitDecoration-deletedResourceForeground: #c74e39;
  --vscode-button-background: #000000;
  --vscode-button-foreground: #ffffff;
  --vscode-button-border: #6fc3df;
  --vscode-textLink-foreground: #21a6ff;
  --vscode-editorError-foreground: #f48771;
  --vscode-editorWarning-foreground: #ffd370;
  --vscode-editorInfo-foreground: #6fc3df;
}`,
  'hc-light': `:root {${FONTS}
  --vscode-editor-background: #ffffff;
  --vscode-editor-foreground: #292929;
  --vscode-foreground: #292929;
  --vscode-descriptionForeground: #292929e6;
  --vscode-editorWidget-background: #ffffff;
  --vscode-editorWidget-border: #0f4a85;
  --vscode-contrastBorder: #0f4a85;
  --vscode-contrastActiveBorder: #006bbd;
  --vscode-focusBorder: #006bbd;
  --vscode-gitDecoration-addedResourceForeground: #374e06;
  --vscode-gitDecoration-modifiedResourceForeground: #895503;
  --vscode-gitDecoration-deletedResourceForeground: #ad0707;
  --vscode-button-background: #0f4a85;
  --vscode-button-foreground: #ffffff;
  --vscode-textLink-foreground: #0f4a85;
  --vscode-editorError-foreground: #b5200d;
  --vscode-editorWarning-foreground: #895503;
  --vscode-editorInfo-foreground: #0f4a85;
}`,
  dark: `:root {${FONTS}
  --vscode-editor-background: #1e1e1e;
  --vscode-editor-foreground: #d4d4d4;
  --vscode-foreground: #cccccc;
  --vscode-descriptionForeground: #9d9d9d;
  --vscode-editorWidget-background: #252526;
  --vscode-editorWidget-border: #454545;
  --vscode-widget-border: #303031;
  --vscode-focusBorder: #007fd4;
  --vscode-icon-foreground: #c5c5c5;
  --vscode-gitDecoration-addedResourceForeground: #81b88b;
  --vscode-gitDecoration-modifiedResourceForeground: #e2c08d;
  --vscode-gitDecoration-deletedResourceForeground: #c74e39;
  --vscode-keybindingLabel-background: rgba(128, 128, 128, 0.17);
  --vscode-textBlockQuote-background: #222222;
  --vscode-textBlockQuote-border: #007acc80;
  --vscode-input-background: #3c3c3c;
  --vscode-input-foreground: #cccccc;
  --vscode-input-border: #3c3c3c;
  --vscode-button-background: #0e639c;
  --vscode-button-foreground: #ffffff;
  --vscode-button-secondaryBackground: #3a3d41;
  --vscode-button-secondaryForeground: #cccccc;
  --vscode-dropdown-background: #3c3c3c;
  --vscode-dropdown-foreground: #f0f0f0;
  --vscode-dropdown-border: #3c3c3c;
  --vscode-sideBar-background: #252526;
  --vscode-panel-border: #80808059;
  --vscode-textLink-foreground: #3794ff;
  --vscode-quickInput-background: #252526;
  --vscode-quickInputList-focusBackground: #04395e;
  --vscode-list-highlightForeground: #2aaaff;
  --vscode-editorError-foreground: #f14c4c;
  --vscode-editorWarning-foreground: #cca700;
  --vscode-editorInfo-foreground: #3794ff;
  --vscode-editor-findMatchHighlightBackground: #ea5c0055;
  --vscode-editor-selectionHighlightBackground: #add6ff26;
}`,
};

/**
 * @typedef {{ name: string, theme: keyof typeof THEMES, body: string, hc?: boolean,
 *   forced?: boolean, scheme?: 'dark' | 'light' }} Mode
 */

/** @type {Mode[]} */
const MODES = [
  { name: 'hc-dark', theme: 'hc-dark', body: 'vscode-high-contrast', hc: true },
  {
    name: 'hc-light',
    theme: 'hc-light',
    body: 'vscode-high-contrast vscode-high-contrast-light',
    hc: true,
  },
  {
    name: 'forced-hc-dark',
    theme: 'hc-dark',
    body: 'vscode-high-contrast',
    hc: true,
    forced: true,
    scheme: 'dark',
  },
  {
    name: 'forced-hc-light',
    theme: 'hc-light',
    body: 'vscode-high-contrast vscode-high-contrast-light',
    hc: true,
    forced: true,
    scheme: 'light',
  },
  { name: 'forced-dark', theme: 'dark', body: 'vscode-dark', forced: true, scheme: 'dark' },
];

/**
 * The engine's own snapshots, with changes, diagnostics and a banner added so that every cue
 * shows. `keysWithoutButtons`: the canvas leaves the zoom buttons out in KEY_PANEL, so that
 * checkZoomKeys proves the keys without them.
 * @typedef {{ name: string, document: string, nodes?: Record<string, object>,
 *   edgeChanges?: string[], banner?: object, diagnostics?: object[], search: string,
 *   keysWithoutButtons?: boolean }} Doc
 */

/** @type {Doc[]} */
const DOCS = [
  {
    name: 'anatomy',
    document: 'engine/tests/snapshots/test_class_anatomy/retrying_client.json',
    nodes: {
      'py:retrying_client.RetryingClient._send': { change: 'modified' },
      'py:retrying_client.RetryingClient._log_retry': { change: 'deleted' },
      'py:retrying_client.RetryingClient.call_by_name': { change: 'added' },
      'py:retrying_client.BaseClient': { change: 'modified' },
    },
    search: '_send',
  },
  {
    name: 'callgraph',
    document: 'engine/tests/snapshots/test_call_graph/retrying_client_get_both_2.json',
    nodes: {
      'py:retrying_client.RetryingClient._send': { change: 'modified' },
      'py:retrying_client.RetryingClient._log_retry': { change: 'added' },
      'py:builtins.TimeoutError': { change: 'deleted' },
    },
    edgeChanges: ['added', 'modified', 'deleted'],
    // Three banners and "Show 1 more message" make the canvas short in a small panel.
    diagnostics: [
      { severity: 'warning', code: 'graph-truncated', message: 'cut', args: { limit: 3000 } },
      {
        severity: 'information',
        code: 'git-unavailable',
        message: 'no repository',
        args: { reason: 'notOpened' },
      },
      {
        severity: 'warning',
        code: 'jedi-unavailable',
        message: 'no Jedi',
        args: { detail: 'No module named jedi' },
      },
      { severity: 'warning', code: 'changes-partial', message: 'partial', args: { files: 2 } },
    ],
    search: 'retry',
    keysWithoutButtons: true,
  },
  {
    name: 'flow',
    document: 'engine/tests/snapshots/test_control_flow/gateway-_request_with_retry.json',
    edgeChanges: ['modified', 'deleted'],
    nodes: {
      'py:cfg_cases.Gateway._request_with_retry@body/0': { change: 'added' },
      'py:cfg_cases.Gateway._request_with_retry@body/2': { change: 'deleted' },
    },
    banner: { kind: 'timeout', retry: 'rerun', selectInterpreter: false },
    diagnostics: [
      {
        severity: 'error',
        code: 'syntax-error',
        message: 'invalid syntax',
        range: { start: { line: 3, character: 4 }, end: { line: 3, character: 9 } },
      },
      { severity: 'warning', code: 'graph-truncated', message: 'cut', args: { limit: 3000 } },
    ],
    search: 'send',
  },
  {
    name: 'modules',
    document: 'engine/tests/snapshots/test_module_graph/ws_modgraph.json',
    nodes: {
      'py:shop.orders': { change: 'modified' },
      'py:shop.audit': { change: 'added' },
      'py:shop.pricing': { change: 'deleted' },
    },
    search: 'shop',
  },
];

const TYPES = /** @type {Record<string, string>} */ ({
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
});

/** The stub of the VS Code webview API: it records the page's messages and CSP violations. */
const STUB = `window.__messages = []; window.__state = undefined;
window.acquireVsCodeApi = () => ({
  postMessage: (m) => window.__messages.push(m),
  getState: () => window.__state,
  setState: (s) => { window.__state = JSON.parse(JSON.stringify(s)); },
});
document.addEventListener('securitypolicyviolation', (e) =>
  window.__messages.push({ type: 'csp', directive: e.violatedDirective, uri: e.blockedURI }));`;

/** @param {string} text */
const escapeAttribute = (text) =>
  text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/**
 * The page as src/views/webviewHtml.ts renders it, with the same Content Security Policy, plus a
 * theme stylesheet and the stub script.
 * @param {string} origin
 * @param {Mode} mode
 */
function pageHtml(origin, mode) {
  const boot = {
    view: 'graph',
    locale: 'en',
    workerUri: `${origin}/dist/webview/layout.worker.js`,
    elkUri: `${origin}/dist/webview/elkjs/elk.bundled.js`,
    testMode: false,
  };
  const csp = [
    "default-src 'none'",
    `script-src 'nonce-${NONCE}'`,
    `style-src ${origin}`,
    `connect-src ${origin}`,
    'worker-src blob:',
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${escapeAttribute(`${csp};`)}">
<link rel="stylesheet" href="${origin}/a11y/${mode.theme}.css">
<link rel="stylesheet" href="${origin}/dist/webview/main.css">
<meta id="hearback-boot" data-boot="${escapeAttribute(JSON.stringify(boot))}">
</head>
<body class="${escapeAttribute(mode.body)}">
<div id="root"></div>
<script nonce="${NONCE}" src="${origin}/a11y/stub.js"></script>
<script nonce="${NONCE}" src="${origin}/dist/webview/main.js"></script>
</body>
</html>`;
}

/**
 * Serves the page, the theme stylesheets, the stub and the built files of dist/webview only.
 * @returns {Promise<http.Server>}
 */
function startServer() {
  const dist = path.join(root, 'dist', 'webview');
  const server = http.createServer((request, response) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const address = server.address();
    const origin = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    const send = (/** @type {string} */ type, /** @type {string | Buffer} */ body) => {
      response.writeHead(200, { 'content-type': type });
      response.end(body);
    };
    const mode = MODES.find((candidate) => url.pathname === `/page/${candidate.name}`);
    if (mode !== undefined) {
      send('text/html', pageHtml(origin, mode));
      return;
    }
    if (url.pathname === '/a11y/stub.js') {
      send('text/javascript', STUB);
      return;
    }
    const theme = /^\/a11y\/([a-z-]+)\.css$/.exec(url.pathname)?.[1];
    if (theme !== undefined && Object.hasOwn(THEMES, theme)) {
      send('text/css', THEMES[/** @type {keyof typeof THEMES} */ (theme)]);
      return;
    }
    const file = path.normalize(path.join(root, decodeURIComponent(url.pathname)));
    if (!file.startsWith(dist + path.sep) || !existsSync(file)) {
      response.writeHead(404);
      response.end();
      return;
    }
    send(TYPES[path.extname(file)] ?? 'application/octet-stream', readFileSync(file));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve(server);
    });
  });
}

/** Runs in the page: the color helpers the audits share. */
function installHelpers() {
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  /** Paints layers bottom-up (CSS colors with alpha factors) and returns the composited RGB. */
  const composite = (layers) => {
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, 1, 1);
    for (const [color, alpha] of layers) {
      ctx.globalAlpha = alpha;
      ctx.fillStyle = '#000000';
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 1, 1);
    }
    ctx.globalAlpha = 1;
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return [r, g, b];
  };
  const alphaOf = (color) => {
    ctx.clearRect(0, 0, 1, 1);
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#000000';
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    return ctx.getImageData(0, 0, 1, 1).data[3] / 255;
  };
  const luminance = ([r, g, b]) => {
    const c = [r, g, b].map((v) => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
  };
  const ratio = (a, b) => {
    const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
    return (l1 + 0.05) / (l2 + 0.05);
  };
  /** The background layers under an element, bottom-up, down to the first opaque one. */
  const backgroundLayers = (element) => {
    const layers = [];
    for (let at = element; at instanceof Element; at = at.parentElement) {
      const color = getComputedStyle(at).backgroundColor;
      const alpha = alphaOf(color);
      if (alpha > 0) {
        layers.unshift([color, 1]);
        if (alpha >= 1) {
          return layers;
        }
      }
    }
    layers.unshift([getComputedStyle(document.body).backgroundColor, 1]);
    return layers;
  };
  const opacityOf = (element) => {
    let opacity = 1;
    for (let at = element; at instanceof Element; at = at.parentElement) {
      opacity *= Number(getComputedStyle(at).opacity);
    }
    return opacity;
  };
  const rendered = (element) => {
    if (element.closest('.visually-hidden, [hidden]') !== null) {
      return false;
    }
    const style = getComputedStyle(element);
    if (style.visibility === 'hidden' || style.display === 'none') {
      return false;
    }
    const rect = element.getBoundingClientRect();
    // A straight SVG line has no height (or width).
    return element instanceof SVGGeometryElement
      ? rect.width > 0 || rect.height > 0
      : rect.width > 0 && rect.height > 0;
  };
  /** Contrast of a foreground paint (with its opacity) over the background under `element`. */
  const contrastOver = (element, color, alpha = 1) => {
    const layers = backgroundLayers(element);
    const background = composite(layers);
    const foreground = composite([...layers, [color, alpha]]);
    return ratio(foreground, background);
  };
  const firstColor = (text) => /(rgba?\([^)]*\)|color\([^)]*\))/.exec(text)?.[1];
  /** A system color (CanvasText, Highlight) as composited RGB. */
  const system = (name) => {
    const probe = document.createElement('div');
    probe.style.color = name;
    document.body.append(probe);
    const value = getComputedStyle(probe).color;
    probe.remove();
    return composite([[value, 1]]).join(',');
  };
  window.__hc = { composite, contrastOver, rendered, opacityOf, firstColor, system, alphaOf };
}

/** Runs in the page: the static audits of the laid-out graph. */
function audit({ hc, forced }) {
  const { composite, contrastOver, rendered, opacityOf, system } = window.__hc;
  const failures = [];
  const counts = {};
  const count = (what) => {
    counts[what] = (counts[what] ?? 0) + 1;
  };
  const fail = (what, element, detail) => {
    const id =
      element?.closest?.('.react-flow__node')?.dataset.id ??
      element?.closest?.('.react-flow__edge')?.dataset.id ??
      element?.className?.baseVal ??
      element?.className ??
      '';
    failures.push(`${what}: ${String(id).slice(0, 90)} ${detail}`);
  };
  const flow = document.querySelector('.react-flow');
  const canvasText = forced ? system('CanvasText') : undefined;
  const canvasColor = forced ? system('Canvas') : undefined;
  const highlight = forced ? system('Highlight') : undefined;
  const rgb = (color) => composite([[color, 1]]).join(',');

  // Frames of the boxes.
  for (const node of document.querySelectorAll('.react-flow__node')) {
    const box = [...node.children].find((child) => !child.classList.contains('react-flow__handle'));
    if (box === undefined || !rendered(box)) {
      continue;
    }
    count('box frames');
    const polygon = box.querySelector('.flow-box__frame polygon');
    if (polygon !== null) {
      const style = getComputedStyle(polygon);
      const width = parseFloat(style.strokeWidth);
      const c = contrastOver(node.parentElement, style.stroke, Number(style.strokeOpacity));
      if (!(width >= 1) || c < 3) {
        fail('frame', box, `SVG stroke ${style.stroke} width ${width} contrast ${c.toFixed(2)}`);
      }
      if (forced && (rgb(style.stroke) !== canvasText || rgb(style.fill) !== canvasColor)) {
        fail('forced frame', box, `stroke ${style.stroke} fill ${style.fill}`);
      }
      continue;
    }
    const style = getComputedStyle(box);
    let sides = ['Top', 'Right', 'Bottom', 'Left'].map((side) => ({
      width: parseFloat(style[`border${side}Width`]),
      color: style[`border${side}Color`],
      style: style[`border${side}Style`],
    }));
    // The boxes draw their frame as an inset outline (sizes stay ELK's), or as a border.
    if (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) >= 1) {
      const outline = {
        width: parseFloat(style.outlineWidth),
        color: style.outlineColor,
        style: style.outlineStyle,
      };
      sides = [outline, outline, outline, outline];
    }
    const visible = sides.filter((side) => side.width >= 1 && side.style !== 'none');
    if (visible.length < 4) {
      fail('frame', box, `only ${visible.length} framed sides`);
      continue;
    }
    if (forced && rgb(visible[0].color) !== canvasText && rgb(visible[0].color) !== highlight) {
      fail('forced frame', box, `color ${visible[0].color}`);
    }
    const worst = Math.min(
      ...visible.map((side) => contrastOver(node.parentElement, side.color, opacityOf(box))),
    );
    if (worst < 3) {
      fail('frame', box, `border contrast ${worst.toFixed(2)} (${sides[0].color})`);
    }
    if (hc && Math.min(...visible.map((side) => side.width)) < 1) {
      fail('frame', box, 'border thinner than 1 px');
    }
  }

  // Edge lines, arrowheads, rails.
  const dashes = { certain: new Set(), inferred: new Set(), unresolved: new Set() };
  for (const line of document.querySelectorAll('.react-flow__edge path.elk-edge')) {
    if (!rendered(line)) {
      continue;
    }
    count('edges');
    const style = getComputedStyle(line);
    const width = parseFloat(style.strokeWidth);
    const alpha = Number(style.strokeOpacity) * opacityOf(line);
    const c = contrastOver(flow, style.stroke, alpha);
    if (c < 3) {
      fail('edge', line, `stroke ${style.stroke} contrast ${c.toFixed(2)}`);
    }
    if (hc && width < 2) {
      fail('edge', line, `width ${width}`);
    }
    for (const confidence of Object.keys(dashes)) {
      if (line.classList.contains(`elk-edge--${confidence}`)) {
        dashes[confidence].add(style.strokeDasharray);
      }
    }
    const selected = line.closest('.react-flow__edge.selected') !== null;
    if (forced && rgb(style.stroke) !== (selected ? highlight : canvasText)) {
      fail('forced edge', line, `stroke ${style.stroke}`);
    }
    const changed = [...line.classList].find((name) => name.startsWith('change--'));
    if (changed !== undefined) {
      count('changed edges');
      const band = line.parentElement.querySelector(`.elk-edge__change.${changed}`);
      if (band === null) {
        fail('change cue', line, 'changed edge without its band');
      }
    }
  }
  if (dashes.certain.size > 0 && ![...dashes.certain].every((d) => d === 'none')) {
    failures.push(`confidence: certain edges are dashed (${[...dashes.certain].join(' | ')})`);
  }
  for (const confidence of ['inferred', 'unresolved']) {
    if ([...dashes[confidence]].some((d) => d === 'none')) {
      failures.push(`confidence: ${confidence} edges are solid`);
    }
    if (dashes[confidence].size > 0) {
      count(`${confidence} edges`);
    }
  }
  for (const d of dashes.inferred) {
    if (dashes.unresolved.has(d)) {
      failures.push(`confidence: inferred and unresolved share the dash pattern ${d}`);
    }
  }
  for (const head of document.querySelectorAll('.edge-marker__head')) {
    count('arrowheads');
    const style = getComputedStyle(head);
    const c = contrastOver(flow, style.fill, Number(style.fillOpacity));
    if (c < 3) {
      fail('arrowhead', head, `fill ${style.fill} contrast ${c.toFixed(2)}`);
    }
    if (forced && rgb(style.fill) !== canvasText) {
      fail('forced arrowhead', head, `fill ${style.fill}`);
    }
  }
  for (const rail of document.querySelectorAll('.elk-edge__cycle')) {
    if (!rendered(rail)) {
      continue;
    }
    count('cycle rails');
    const style = getComputedStyle(rail);
    const c = contrastOver(flow, style.stroke, Number(style.strokeOpacity) * opacityOf(rail));
    if (c < 3) {
      fail('cycle rail', rail, `stroke ${style.stroke} contrast ${c.toFixed(2)}`);
    }
  }
  for (const sample of document.querySelectorAll(
    '.legend__line, .legend__sample path, .legend__sample line',
  )) {
    if (!rendered(sample)) {
      continue;
    }
    const style = getComputedStyle(sample);
    if (style.stroke === 'none') {
      continue;
    }
    count('legend samples');
    const c = contrastOver(
      sample.closest('.legend') ?? flow,
      style.stroke,
      Number(style.strokeOpacity) * opacityOf(sample),
    );
    if (c < 3) {
      fail('legend sample', sample, `stroke ${style.stroke} contrast ${c.toFixed(2)}`);
    }
  }

  // Change cues besides color.
  for (const element of document.querySelectorAll(
    '.class-card.change--added, .class-card.change--modified, .class-card.change--deleted, ' +
      '.class-card__row[class*="change--"], .graph-box[class*="change--"], ' +
      '.flow-box[class*="change--"], .module-box[class*="change--"]',
  )) {
    if (!rendered(element)) {
      continue;
    }
    count('changed boxes and rows');
    const own = element.classList.contains('class-card')
      ? element.querySelector(':scope > * .change-mark, :scope > .change-mark')
      : element.querySelector('.change-mark');
    if (own === null || own.textContent.trim() === '') {
      fail('change cue', element, 'no + ~ − symbol');
    }
  }

  // Text contrast.
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  for (let text = walker.nextNode(); text !== null; text = walker.nextNode()) {
    const element = text.parentElement;
    if (text.data.trim() === '' || element === null || seen.has(element)) {
      continue;
    }
    seen.add(element);
    if (element.closest('script, style, title, option') !== null || !rendered(element)) {
      continue;
    }
    // WCAG 1.4.3 exempts inactive controls; forced colors draw them in GrayText.
    if (element.closest(':disabled, [aria-disabled="true"]') !== null) {
      count('disabled texts (exempt)');
      continue;
    }
    // SVG text is filled, not colored.
    const style = getComputedStyle(element);
    const paint = element instanceof SVGElement ? style.fill : style.color;
    count('texts');
    // The + ~ − change symbols are graphical cues (WCAG 1.4.11, 3:1), as in VS Code's own themes.
    const minimum = element.closest('.change-mark') !== null ? 3 : 4.5;
    const c = contrastOver(element, paint, opacityOf(element));
    if (c < minimum) {
      fail('text', element, `"${text.data.trim().slice(0, 30)}" ${paint} contrast ${c.toFixed(2)}`);
    }
  }

  // Banners.
  for (const banner of document.querySelectorAll('.banner')) {
    count('banners');
    const style = getComputedStyle(banner);
    const color =
      parseFloat(style.outlineWidth) >= 1 && style.outlineStyle !== 'none'
        ? style.outlineColor
        : style.borderTopColor;
    const c = contrastOver(banner.parentElement, color);
    if (c < 3) {
      fail('banner frame', banner, `${color} contrast ${c.toFixed(2)}`);
    }
  }

  // Forced colors: the pressed toolbar buttons keep the system highlight.
  if (forced) {
    for (const button of document.querySelectorAll('.toolbar__button[aria-pressed="true"]')) {
      count('pressed buttons');
      const background = rgb(getComputedStyle(button).backgroundColor);
      if (background !== highlight) {
        fail('forced pressed button', button, `background ${background}, Highlight ${highlight}`);
      }
    }
    if (!matchMedia('(forced-colors: active)').matches) {
      failures.push('forced colors are not active');
    }
  }
  return { failures, counts };
}

/** Runs in the page: the outline of an element, judged against the canvas. */
function outlineOf({ selector, minWidth }) {
  const { contrastOver, firstColor } = window.__hc;
  const element = selector === ':focus' ? document.activeElement : document.querySelector(selector);
  if (element === null || element === document.body) {
    return { ok: false, detail: `no element ${selector}` };
  }
  const flow = document.querySelector('.react-flow');
  const style = getComputedStyle(element);
  const child = element.firstElementChild;
  const childStyle = child === null ? undefined : getComputedStyle(child);
  const candidates = [];
  if (style.outlineStyle !== 'none' && parseFloat(style.outlineWidth) > 0) {
    candidates.push({
      how: 'outline',
      width: parseFloat(style.outlineWidth),
      color: style.outlineColor,
    });
  }
  for (const s of [style, childStyle]) {
    if (s !== undefined && s.boxShadow !== 'none') {
      const width = Math.max(
        ...[...s.boxShadow.matchAll(/(-?[\d.]+)px/g)].map((m) => Math.abs(parseFloat(m[1]))),
      );
      candidates.push({ how: 'box-shadow', width, color: firstColor(s.boxShadow) });
    }
    if (
      s !== undefined &&
      s !== style &&
      s.outlineStyle !== 'none' &&
      parseFloat(s.outlineWidth) > 0
    ) {
      candidates.push({
        how: 'child outline',
        width: parseFloat(s.outlineWidth),
        color: s.outlineColor,
      });
    }
  }
  const judged = candidates.map((candidate) => ({
    ...candidate,
    contrast:
      candidate.color === undefined
        ? 0
        : contrastOver(
            element.closest('.react-flow') ? flow : element.parentElement,
            candidate.color,
          ),
  }));
  const ok = judged.some((c) => c.width >= minWidth && c.contrast >= 3);
  const shown = judged.map((c) => `${c.how} ${c.width}px ${c.color} ${c.contrast.toFixed(2)}`);
  return {
    ok,
    detail: `${element.className?.baseVal ?? element.className} ${JSON.stringify(shown)}`,
  };
}

/** Runs in the page: whether the background of the element is the system's Highlight color. */
function hasHighlightBackground(selector) {
  const element = document.querySelector(selector);
  return (
    element !== null &&
    window.__hc.composite([[getComputedStyle(element).backgroundColor, 1]]).join(',') ===
      window.__hc.system('Highlight')
  );
}

/** Runs in the page: whether a pressed toolbar button shows its state, or why not. */
function pressedState({ forced }) {
  const button = document.querySelector('.toolbar__button[aria-pressed="true"]');
  if (button === null) {
    return 'no pressed button';
  }
  const style = getComputedStyle(button);
  if (forced) {
    const highlight = window.__hc.system('Highlight');
    const background = window.__hc.composite([[style.backgroundColor, 1]]).join(',');
    return background === highlight
      ? undefined
      : `pressed background ${background}, Highlight ${highlight}`;
  }
  // Without forced colors the pressed state needs a visible cue of its own.
  const c = window.__hc.contrastOver(button.parentElement, style.backgroundColor);
  const border = parseFloat(style.borderTopWidth);
  return c >= 3 || border >= 2
    ? undefined
    : `pressed button contrast ${c.toFixed(2)} border ${border}`;
}

/**
 * @param {import('playwright-core').Page} tab
 * @param {Doc} doc
 */
async function showDocument(tab, doc) {
  const document = JSON.parse(readFileSync(path.join(root, doc.document), 'utf8'));
  for (const [nodeId, patch] of Object.entries(doc.nodes ?? {})) {
    const node = document.nodes.find((/** @type {{ id: string }} */ n) => n.id === nodeId);
    if (node === undefined) {
      throw new Error(`${doc.document} has no node ${nodeId}`);
    }
    Object.assign(node, patch);
  }
  (doc.edgeChanges ?? []).forEach((change, index) => {
    if (document.edges[index] !== undefined) {
      document.edges[index].change = change;
    }
  });
  document.diagnostics.push(...(doc.diagnostics ?? []));
  await tab.evaluate((shown) => {
    window.postMessage(
      {
        type: 'setGraph',
        document: shown,
        target: { root: '/work', nodeId: shown.focus },
        compare: null,
        settings: { maxNodes: 300, defaultHops: 2 },
      },
      '*',
    );
  }, document);
  await tab.waitForFunction(
    () => window.__messages.some((m) => m.type === 'layoutDone' || m.type === 'error'),
    null,
    { timeout: 30_000 },
  );
  if (doc.banner !== undefined) {
    await tab.evaluate((banner) => {
      window.postMessage({ type: 'setBanner', banner }, '*');
    }, doc.banner);
  }
  await tab.waitForTimeout(500);
}

/**
 * Real Tab presses until a graph node has the focus, its outline, an arrow key, the selection.
 * @param {import('playwright-core').Page} tab
 * @param {string[]} problems
 * @returns {Promise<number>} the Tab presses it took
 */
async function checkKeyboard(tab, problems) {
  let tabs = 0;
  let onNode = false;
  await tab.evaluate(() => {
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });
  for (; tabs < 60 && !onNode; tabs++) {
    await tab.keyboard.press('Tab');
    onNode = await tab.evaluate(
      () => document.activeElement?.classList.contains('react-flow__node') === true,
    );
  }
  if (!onNode) {
    problems.push('keyboard: Tab never reached a graph node');
    return tabs;
  }
  const focus = await tab.evaluate(outlineOf, { selector: ':focus', minWidth: 2 });
  if (!focus.ok) {
    problems.push(`focus outline: ${focus.detail}`);
  }
  const before = await tab.evaluate(() => document.activeElement?.dataset?.id);
  let moved = false;
  for (const key of ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp']) {
    await tab.keyboard.press(key);
    await tab.waitForTimeout(150);
    const now = await tab.evaluate(() => document.activeElement?.dataset?.id);
    if (now !== undefined && now !== before) {
      moved = true;
      break;
    }
  }
  if (!moved) {
    problems.push('keyboard: no arrow key moved the focus to another node');
  }
  // Selection (as a click does): the frame of the selected node.
  await tab.evaluate(() => {
    document.activeElement?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
  await tab.waitForTimeout(200);
  const selected = await tab.evaluate(outlineOf, {
    selector: '.react-flow__node.selected',
    minWidth: 2,
  });
  if (!selected.ok) {
    problems.push(`selection: ${selected.detail}`);
  }
  return tabs;
}

/**
 * The search matches, the active option and a pressed toolbar button.
 * @param {import('playwright-core').Page} tab
 * @param {Mode} mode
 * @param {Doc} doc
 * @param {string[]} problems
 * @param {Record<string, number>} counts
 */
async function checkSearchAndToolbar(tab, mode, doc, problems, counts) {
  await tab.keyboard.press('Escape');
  await tab.focus('.search__field');
  await tab.keyboard.type(doc.search);
  await tab.waitForTimeout(300);
  await tab.keyboard.press('ArrowDown');
  await tab.waitForTimeout(200);
  const matchSelector = '.react-flow__node.is-search-match, .class-card__row.is-search-match';
  const matches = await tab.evaluate(
    (selector) => document.querySelectorAll(selector).length,
    matchSelector,
  );
  if (matches === 0) {
    problems.push(`search: no match drawn for "${doc.search}"`);
  } else {
    const match = await tab.evaluate(outlineOf, {
      selector: matchSelector,
      minWidth: mode.hc === true ? 2 : 1,
    });
    if (!match.ok) {
      problems.push(`search match: ${match.detail}`);
    }
  }
  const optionSelector = '.search__option[aria-selected="true"]';
  const option = await tab.evaluate(outlineOf, { selector: optionSelector, minWidth: 1 });
  const highlighted =
    mode.forced === true && (await tab.evaluate(hasHighlightBackground, optionSelector));
  if (!option.ok && !highlighted) {
    problems.push(`search option: ${option.detail}`);
  }

  // A pressed toolbar button (focus mode on the selected node) keeps its state visible.
  await tab.keyboard.press('Escape');
  await tab.keyboard.press('Escape');
  const focusButton = tab.locator('button[aria-pressed]', { hasText: 'Focus mode' });
  if ((await focusButton.count()) === 1 && (await focusButton.isEnabled())) {
    await focusButton.click();
    await tab.waitForTimeout(500);
    const pressed = await tab.evaluate(pressedState, { forced: mode.forced === true });
    if (pressed !== undefined) {
      problems.push(`toolbar: ${pressed}`);
    } else {
      counts['pressed buttons'] = 1;
    }
  } else {
    problems.push('toolbar: the focus mode button is not enabled after selecting a node');
  }
}

/**
 * The small panels of checkNarrowControls: beside the editor and a sidebar, and short ones in
 * which the call graph's wrapped Call levels and Compare with language server need more room than
 * the canvas has (260 and 300 px) or are about to (240 px).
 */
const NARROW_PANELS = [
  { width: 320, height: 700 },
  { width: 240, height: 420 },
  { width: 260, height: 400 },
  { width: 300, height: 400 },
];

/** React Flow's zoom buttons are 26 px tall; the check allows 2 px for borders. */
const ZOOM_ROW = 28;

/**
 * The controls on the canvas in small panels (NARROW_PANELS: 320 px wide, a panel beside the
 * editor and a sidebar; about 400 px high, where the call graph's banners and the details pane
 * leave a short canvas): none covers another or leaves the page or the canvas, so that each stays
 * reachable with the pointer, and the zoom controls, the pointer's way to zoom and fit, are there
 * wherever a row of them fits below the panels in the top corners (React Flow's 15 px margins and
 * 4 px below the panels), and a column wherever one fits. The keys zoom and fit without them
 * (checkZoomKeys).
 * @param {import('playwright-core').Page} tab
 * @param {string[]} problems
 * @param {Record<string, number>} counts
 */
async function checkNarrowControls(tab, problems, counts) {
  for (const size of NARROW_PANELS) {
    await tab.setViewportSize(size);
    await tab.waitForTimeout(300);
    const found = await tab.evaluate((zoomRow) => {
      const controls = [
        ...document.querySelectorAll('.react-flow__panel button, .react-flow__panel select'),
      ].filter((element) => element.getClientRects().length > 0);
      const width = document.documentElement.clientWidth;
      const canvas = document.querySelector('.react-flow')?.getBoundingClientRect();
      const rects = controls.map((element) => {
        const rect = element.getBoundingClientRect();
        const name =
          (element.getAttribute('aria-label') ?? element.textContent ?? '').trim().slice(0, 30) ||
          element.tagName;
        return { name, left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom };
      });
      const failures = [];
      for (const [index, a] of rects.entries()) {
        if (a.left < 0 || a.right > width) {
          failures.push(`"${a.name}" leaves the page`);
        }
        if (
          canvas !== undefined &&
          (a.left < canvas.left - 1 ||
            a.right > canvas.right + 1 ||
            a.top < canvas.top - 1 ||
            a.bottom > canvas.bottom + 1)
        ) {
          failures.push(`"${a.name}" leaves the canvas`);
        }
        for (const b of rects.slice(index + 1)) {
          const overlap =
            Math.min(a.right, b.right) - Math.max(a.left, b.left) > 1 &&
            Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) > 1;
          if (overlap) {
            failures.push(`"${a.name}" and "${b.name}" overlap`);
          }
        }
      }
      let zoom = 0;
      if (canvas !== undefined) {
        const panelBottom = Math.max(
          0,
          ...[...document.querySelectorAll('.react-flow__panel.top')].map(
            (panel) => panel.getBoundingClientRect().bottom - canvas.top,
          ),
        );
        const room = canvas.height - (panelBottom > 0 ? panelBottom + 4 : 15) - 15;
        zoom = document.querySelectorAll('.react-flow__controls-button').length;
        if (room >= zoomRow && zoom < 3) {
          failures.push(
            `the zoom controls are missing although a row fits (${String(Math.round(room))} px)`,
          );
        }
        if (
          room >= 3 * zoomRow &&
          document.querySelector('.react-flow__controls.vertical') === null
        ) {
          failures.push(
            `the zoom controls are no column although one fits (${String(Math.round(room))} px)`,
          );
        }
      }
      const compact = document.querySelector('.graph-canvas--compact') === null ? 0 : 1;
      return { failures, controls: rects.length, zoom, compact };
    }, ZOOM_ROW);
    const where = `${String(size.width)} × ${String(size.height)} px`;
    problems.push(...found.failures.map((failure) => `small panel ${where}: ${failure}`));
    counts[`controls at ${where}`] = found.controls;
    counts[`zoom buttons at ${where}`] = found.zoom;
    if (found.compact > 0) {
      counts[`compact panels at ${where}`] = found.compact;
    }
  }
  await tab.setViewportSize({ width: 1400, height: 900 });
}

/** The panel in which checkZoomKeys presses the zoom keys: one of NARROW_PANELS. */
const KEY_PANEL = { width: 240, height: 420 };

/** The aria-keyshortcuts of React Flow's zoom buttons, by their class. */
const ZOOM_KEY_SHORTCUTS = {
  'react-flow__controls-zoomin': 'Plus =',
  'react-flow__controls-zoomout': '-',
  'react-flow__controls-fitview': '0',
};

/** React Flow's step of Zoom in, and the canvas's zoom limits (GraphCanvas.tsx). */
const ZOOM_STEP = 1.2;
const MIN_ZOOM = 0.1;
const MAX_ZOOM = 2;

/** Runs in the page: the canvas's viewport, read from React Flow's transform, and its geometry. */
function readCanvas() {
  const transform =
    /** @type {HTMLElement | null} */ (document.querySelector('.react-flow__viewport'))?.style
      .transform ?? '';
  const parts = /translate\(([^,]+)px,\s*([^)]+)px\)\s*scale\(([^)]+)\)/.exec(transform);
  const canvas = document.querySelector('.react-flow')?.getBoundingClientRect();
  const boxes = [...document.querySelectorAll('.react-flow__node')].map((node) =>
    node.getBoundingClientRect(),
  );
  const active = document.activeElement;
  return {
    transform,
    zoom: parts === null ? Number.NaN : Number(parts[3]),
    canvas:
      canvas === undefined
        ? undefined
        : { left: canvas.left, top: canvas.top, right: canvas.right, bottom: canvas.bottom },
    graph:
      boxes.length === 0
        ? undefined
        : {
            left: Math.min(...boxes.map((box) => box.left)),
            top: Math.min(...boxes.map((box) => box.top)),
            right: Math.max(...boxes.map((box) => box.right)),
            bottom: Math.max(...boxes.map((box) => box.bottom)),
          },
    zoomButtons: document.querySelectorAll('.react-flow__controls-button').length,
    focusedNode:
      active instanceof HTMLElement && active.classList.contains('react-flow__node')
        ? (active.dataset.id ?? null)
        : null,
  };
}

/**
 * The zoom keys (owner decision of 2026-12-16): the zoom buttons name them (aria-keyshortcuts) in
 * the large panel, and in KEY_PANEL real Tab presses reach a graph node, where '-' zooms out and
 * '+' in by the zoom buttons' step ('-' first, so that '+' has room below the highest zoom, where
 * a small graph in the focus mode can start), and '0' fits the graph into the view: React Flow
 * centers it and, above its lowest zoom, shows all of it. A doc with keysWithoutButtons must show
 * no zoom button there.
 * @param {import('playwright-core').Page} tab
 * @param {Doc} doc
 * @param {string[]} problems
 * @param {Record<string, number>} counts
 */
async function checkZoomKeys(tab, doc, problems, counts) {
  // The large panel shows the zoom buttons once the canvas has measured its new size.
  await tab
    .waitForFunction(
      () => document.querySelectorAll('.react-flow__controls-button').length === 3,
      null,
      { timeout: 5_000 },
    )
    .catch(() => undefined);
  const shortcuts = await tab.evaluate(
    (expected) =>
      Object.entries(expected).flatMap(([name, keys]) => {
        const button = document.querySelector(`.${name}`);
        const found = button?.getAttribute('aria-keyshortcuts');
        return found === keys ? [] : [`${name} has aria-keyshortcuts "${String(found)}"`];
      }),
    ZOOM_KEY_SHORTCUTS,
  );
  problems.push(...shortcuts.map((problem) => `zoom buttons: ${problem}`));
  const where = `${String(KEY_PANEL.width)} × ${String(KEY_PANEL.height)} px`;
  await tab.setViewportSize(KEY_PANEL);
  await tab.waitForTimeout(300);
  try {
    const shown = await tab.evaluate(readCanvas);
    if (doc.keysWithoutButtons === true && shown.zoomButtons > 0) {
      problems.push(
        `zoom keys at ${where}: the canvas shows ${String(shown.zoomButtons)} zoom buttons, ` +
          'so the keys are not checked without them',
      );
    }
    await tab.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    let node = null;
    for (let tabs = 0; tabs < 60 && node === null; tabs++) {
      await tab.keyboard.press('Tab');
      node = (await tab.evaluate(readCanvas)).focusedNode;
    }
    if (node === null) {
      problems.push(`zoom keys at ${where}: Tab never reached a graph node`);
      return;
    }
    /**
     * Presses a zoom key and checks the zoom it leaves. The browser keeps six significant digits
     * of the transform.
     * @param {string} key
     * @param {(zoom: number) => number} step
     */
    const zoomsBy = async (key, step) => {
      const before = (await tab.evaluate(readCanvas)).zoom;
      await tab.keyboard.press(key);
      await tab.waitForTimeout(200);
      const after = await tab.evaluate(readCanvas);
      const expected = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, step(before)));
      if (!(Math.abs(after.zoom / expected - 1) < 1e-4)) {
        problems.push(
          `zoom keys at ${where}: '${key}' zoomed from ${String(before)} to ` +
            `${String(after.zoom)}, not ${String(expected)}`,
        );
      }
      return after;
    };
    await zoomsBy('-', (zoom) => zoom / ZOOM_STEP);
    const zoomed = await zoomsBy('+', (zoom) => zoom * ZOOM_STEP);
    await tab.keyboard.press('0');
    await tab.waitForTimeout(300);
    const fitted = await tab.evaluate(readCanvas);
    const { canvas, graph } = fitted;
    if (fitted.transform === zoomed.transform) {
      problems.push(`zoom keys at ${where}: '0' left the viewport as it was`);
    } else if (canvas === undefined || graph === undefined) {
      problems.push(`zoom keys at ${where}: no canvas or no node after '0'`);
    } else {
      const offsetX = (graph.left + graph.right - canvas.left - canvas.right) / 2;
      const offsetY = (graph.top + graph.bottom - canvas.top - canvas.bottom) / 2;
      const inside =
        graph.left >= canvas.left - 1 &&
        graph.right <= canvas.right + 1 &&
        graph.top >= canvas.top - 1 &&
        graph.bottom <= canvas.bottom + 1;
      if (Math.abs(offsetX) > 2 || Math.abs(offsetY) > 2) {
        problems.push(
          `zoom keys at ${where}: '0' left the graph ${offsetX.toFixed(1)}, ` +
            `${offsetY.toFixed(1)} px off the canvas's center`,
        );
      }
      if (!inside && fitted.zoom > MIN_ZOOM + 1e-6) {
        problems.push(`zoom keys at ${where}: '0' left part of the graph outside the canvas`);
      }
    }
    if (fitted.focusedNode !== node) {
      problems.push(`zoom keys at ${where}: the keys moved the focus from the node`);
    }
    counts[`zoom keys at ${where}`] = 1;
  } finally {
    await tab.setViewportSize({ width: 1400, height: 900 });
  }
}

/**
 * @param {import('playwright-core').Browser} browser
 * @param {number} port
 * @param {Mode} mode
 * @param {Doc} doc
 * @param {string} shots
 * @returns {Promise<{ problems: string[], summary: string, tabs: number }>}
 */
async function checkRun(browser, port, mode, doc, shots) {
  const context = await browser.newContext({
    viewport: { width: 1400, height: 900 },
    ...(mode.forced === true ? { forcedColors: 'active', colorScheme: mode.scheme } : {}),
  });
  try {
    const tab = await context.newPage();
    const errors = /** @type {string[]} */ ([]);
    tab.on('console', (message) => {
      if (message.type() === 'error') {
        errors.push(message.text());
      }
    });
    tab.on('pageerror', (error) => errors.push(String(error)));
    await tab.goto(`http://127.0.0.1:${port}/page/${mode.name}`);
    await tab.waitForFunction(() => window.__messages.some((m) => m.type === 'ready'));
    await showDocument(tab, doc);
    await tab.evaluate(installHelpers);
    const problems = [];
    if (!(await tab.evaluate(() => window.__messages.some((m) => m.type === 'layoutDone')))) {
      problems.push('no layoutDone');
    }
    const result = await tab.evaluate(audit, {
      hc: mode.hc === true,
      forced: mode.forced === true,
    });
    problems.push(...result.failures);
    const tabs = await checkKeyboard(tab, problems);
    await checkSearchAndToolbar(tab, mode, doc, problems, result.counts);
    const messages = await tab.evaluate(() =>
      window.__messages.filter((m) => m.type === 'csp' || m.type === 'error'),
    );
    problems.push(...messages.map((message) => `page message: ${JSON.stringify(message)}`));
    problems.push(...errors.map((error) => `console: ${error}`));
    await tab.screenshot({ path: path.join(shots, `${mode.name}-${doc.name}.png`) });
    await checkNarrowControls(tab, problems, result.counts);
    await checkZoomKeys(tab, doc, problems, result.counts);
    const summary = Object.entries(result.counts)
      .map(([what, n]) => `${what} ${String(n)}`)
      .join(', ');
    return { problems, summary, tabs };
  } finally {
    await context.close();
  }
}

/** @returns {{ shots: string | undefined }} */
function parseArguments() {
  const args = process.argv.slice(2);
  let shots;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--shots' && args[index + 1] !== undefined) {
      shots = path.resolve(args[index + 1]);
      index++;
    } else {
      console.error(
        `Unknown argument ${args[index]}. Usage: npm run check:a11y [-- --shots <dir>]`,
      );
      process.exit(2);
    }
  }
  return { shots };
}

async function main() {
  const options = parseArguments();
  if (!existsSync(path.join(root, 'dist', 'webview', 'main.js'))) {
    console.error('dist/webview/main.js is missing: run "npm run build" first.');
    return 2;
  }
  const executablePath =
    process.env.HEARBACK_CHROMIUM ?? (existsSync(DEFAULT_CHROMIUM) ? DEFAULT_CHROMIUM : undefined);
  let browser;
  try {
    browser = await chromium.launch(executablePath === undefined ? {} : { executablePath });
  } catch (error) {
    console.error(
      `Chromium could not be started (${executablePath ?? 'playwright-core default'}): ` +
        `${String(error)}\nSet HEARBACK_CHROMIUM to a Chromium or Chrome executable.`,
    );
    return 2;
  }
  const lines = [];
  let failed = 0;
  let server;
  let shots;
  try {
    shots = options.shots ?? (await mkdtemp(path.join(os.tmpdir(), 'hearback-a11y-')));
    await mkdir(shots, { recursive: true });
    server = await startServer();
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    console.log(`Chromium ${browser.version()}; screenshots in ${shots}`);
    for (const mode of MODES) {
      for (const doc of DOCS) {
        const label = `${mode.name}/${doc.name}`;
        let outcome;
        try {
          outcome = await checkRun(browser, port, mode, doc, shots);
        } catch (error) {
          // A run that could not finish (a timeout, a closed page) fails; the others still run.
          outcome = { problems: [`error: ${String(error)}`], summary: 'not finished', tabs: 0 };
        }
        const { problems, summary, tabs } = outcome;
        const run = [];
        if (problems.length === 0) {
          run.push(`PASS ${label} (${summary}; Tab reached a node after ${String(tabs)})`);
        } else {
          failed++;
          run.push(`FAIL ${label} (${summary})`);
          run.push(...problems.slice(0, 25).map((problem) => `    ${problem}`));
          if (problems.length > 25) {
            run.push(`    ... ${String(problems.length - 25)} more`);
          }
        }
        console.log(run.join('\n'));
        lines.push(...run);
      }
    }
  } finally {
    await browser.close();
    server?.close();
  }
  const runs = MODES.length * DOCS.length;
  await writeFile(path.join(shots, 'report.txt'), `${lines.join('\n')}\n`);
  console.log(
    failed === 0
      ? `A11Y CHECK PASSED: ${String(runs)} of ${String(runs)} runs`
      : `A11Y CHECK FAILED: ${String(failed)} of ${String(runs)} runs`,
  );
  return failed === 0 ? 0 : 1;
}

process.exitCode = await main();
