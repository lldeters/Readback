// @ts-check
// Renders the README's screenshots in docs/images/ (WP29): the four views of a small example in
// VS Code's Dark Modern theme, and the class anatomy in Light Modern as well. Every picture shows
// a real result: the script starts the analysis engine from engine/, asks it for each view of the
// example compared with a base, as the extension does, and shows the result in the built webview
// (dist/webview) in Chromium, served with the webview's Content Security Policy like
// scripts/a11y-check.mjs does.
//
// The example is the integration workspace's retrying_client.py (test/fixtures/workspace) as the
// base, with the edit below as the working version, and the small shop below, which the script
// writes to a temporary folder for the module graph.
//
// With --vscode it also draws changes-view.png: VS Code itself (the version of VSCODE_TEST_VERSION,
// default stable, from .vscode-test/ as the integration tests download it) with this checkout as a
// development extension, opened on a temporary Git repository that scripts/git-fixture.mjs builds
// hermetically: the Changes view with the edited file expanded, the editor with its CodeLenses and
// the Hearback panel. VS Code needs a screen of at least 2400 by 1500 pixels, its window at twice
// the resolution, since it sizes its sidebar by the screen; the script refuses a smaller one. On
// headless Linux, run it under `xvfb-run -a -s "-screen 0 2560x1600x24"`: xvfb-run's default
// screen of 1280 by 1024 is too small. This picture depends on timing and is less exact than the
// others.
//
// Usage, after `npm run build`:
//   npm run screenshots -- [--out <dir>] [--vscode]
//   xvfb-run -a -s "-screen 0 2560x1600x24" npm run screenshots -- --vscode   (headless Linux)
// The pictures go to docs/images/ unless --out names another folder. Their size is fixed: a page
// of 960 by 600 pixels drawn at twice the resolution (1920 by 1200 pixels), and VS Code's window
// of 1200 by 750 likewise, so that they stay sharp when the README column scales them down.
// Python is HEARBACK_PYTHON when set, else python3 or python (CPython 3.10 or newer; `py -3` on
// Windows); Chromium is HEARBACK_CHROMIUM, else /opt/pw-browsers/chromium when it exists, else the
// one playwright-core finds. Every result must report exactly the diagnostics its shot expects:
// on a busy machine Jedi's time budget can run out, which adds a warning and changes a placeholder,
// so the script asks once more and then fails instead of writing such a picture. On an idle
// machine, the same Chromium, fonts and Python give the same pictures; others may move a pixel.
// Exit code 0 when every picture was written, 1 when one failed, 2 when the script cannot run.

/* global document, window */
import { spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { downloadAndUnzipVSCode } from '@vscode/test-electron';
import { _electron, chromium } from 'playwright-core';
import jsonrpc from 'vscode-jsonrpc/node';
import { copyInto, createSandbox, gitAvailable } from './git-fixture.mjs';

const { createMessageConnection, StreamMessageReader, StreamMessageWriter } = jsonrpc;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CHROMIUM = '/opt/pw-browsers/chromium';
const NONCE = 'c2NyZWVuc2hvdHNub25jZTEyMzQ';
const VIEWPORT = { width: 960, height: 600 };
/** VS Code's window, in the same logical pixels. */
const VSCODE_WINDOW = { width: 1200, height: 750 };
/** Device pixels per logical pixel of every picture. */
const SCALE = 2;
/** A made-up commit SHA for the base; the pictures do not show it. */
const REVISION = '5e1f0c7a2b9d4e8f6a3c1b0d9e8f7a6b5c4d3e2f';
/** The engine's protocol version, from the engine itself (versions.test.ts keeps both sides equal). */
const PROTOCOL_VERSION = Number(
  /^PROTOCOL_VERSION = (\d+)$/m.exec(
    readFileSync(path.join(root, 'engine', 'hearback_engine', '__init__.py'), 'utf8'),
  )?.[1],
);

const SAMPLE_ROOT = path.join(root, 'test', 'fixtures', 'workspace');
const SAMPLE = path.join(SAMPLE_ROOT, 'retrying_client.py');
const CLIENT = 'py:retrying_client.RetryingClient';

/**
 * The working version of retrying_client.py, as an AI agent might have edited it: a new post()
 * method, backoff and logging in _request_with_retry, a body for _send, and _log_retry deleted.
 */
const EDITED_SAMPLE = `import logging
import time

logger = logging.getLogger(__name__)


class BaseClient:
    def __init__(self, session) -> None:
        self.session = session


class RetryingClient(BaseClient):
    max_retries: int = 3

    def __init__(self, session, timeout: float = 5.0, backoff: float = 0.5) -> None:
        super().__init__(session)
        self._timeout = timeout
        self._backoff = backoff
        self._cache: dict[str, bytes] = {}

    @property
    def timeout(self) -> float:
        return self._timeout

    def get(self, url: str) -> bytes:
        if url in self._cache:
            return self._cache[url]
        data = self._request_with_retry("GET", url)
        self._cache[url] = data
        return data

    def post(self, url: str, body: bytes) -> bytes:
        self._cache.pop(url, None)
        return self._request_with_retry("POST", url, body)

    def _request_with_retry(self, method: str, url: str, body: bytes | None = None) -> bytes:
        for attempt in range(self.max_retries):
            try:
                return self._send(method, url, body)
            except TimeoutError:
                logger.warning("retry %d of %s %s", attempt + 1, method, url)
                time.sleep(self._backoff * 2**attempt)
        raise RuntimeError("retries exhausted")

    def _send(self, method: str, url: str, body: bytes | None = None) -> bytes:
        return self.session.request(method, url, data=body, timeout=self._timeout)

    def call_by_name(self, name: str):
        return getattr(self, name)()
`;

/**
 * The module graph's example, a small shop as an AI agent might have changed it: the discounts
 * gave way to an audit log, and the entry point exports the order in a format chosen by name. The
 * orders and the stock import each other at import time, an import cycle that both versions have.
 * @type {Record<string, string>}
 */
const SHOP = {
  'app.py': `"""The command line entry point: places an order and exports it."""

import json
import sys

from shop import place_order
from shop.exporters import load_exporter


def main(path: str, export_format: str = "csv") -> None:
    with open(path, encoding="utf-8") as stream:
        order = json.load(stream)
    total = place_order(order)
    sys.stdout.write(load_exporter(export_format).export(order, total))
`,
  'shop/__init__.py': `"""A small shop: orders, prices, stock and exports."""

from .orders import place_order

__all__ = ["place_order"]
`,
  'shop/models.py': `"""The data model."""


class Item:
    def __init__(self, sku: str, price: float, quantity: int = 1) -> None:
        self.sku = sku
        self.price = price
        self.quantity = quantity


class Order:
    def __init__(self, customer: str, items: list[Item]) -> None:
        self.customer = customer
        self.items = items
`,
  'shop/orders.py': `"""Placing orders."""

from . import audit, inventory, pricing
from .models import Order

OPEN: list[Order] = []


def place_order(order: Order) -> float:
    inventory.reserve(order)
    total = pricing.total(order)
    audit.record(order, total)
    OPEN.append(order)
    return total


def open_orders() -> list[Order]:
    return list(OPEN)
`,
  'shop/inventory.py': `"""Stock levels."""

from .models import Order
from .orders import open_orders

STOCK: dict[str, int] = {}


def available(sku: str) -> int:
    reserved = sum(
        item.quantity for order in open_orders() for item in order.items if item.sku == sku
    )
    return STOCK.get(sku, 0) - reserved


def reserve(order: Order) -> None:
    for item in order.items:
        if available(item.sku) < item.quantity:
            raise ValueError(f"{item.sku} is out of stock")
`,
  'shop/pricing.py': `"""Prices with tax."""

from .models import Order

TAX_RATE = 0.19


def total(order: Order) -> float:
    net = sum(item.price * item.quantity for item in order.items)
    return round(net * (1 + TAX_RATE), 2)
`,
  'shop/audit.py': `"""The audit log of placed orders."""

import logging

from .models import Order

log = logging.getLogger(__name__)


def record(order: Order, total: float) -> None:
    log.info("order of %s: %.2f", order.customer, total)
`,
  'shop/exporters.py': `"""Exporters, loaded by the name of their format."""

import importlib

DEFAULT = importlib.import_module("shop.export_csv")


def load_exporter(name: str):
    return importlib.import_module(f"shop.export_{name}")
`,
  'shop/export_csv.py': `"""Exports an order as CSV."""

from .models import Order


def export(order: Order, total: float) -> str:
    rows = [f"{item.sku},{item.quantity},{item.price}" for item in order.items]
    return "\\n".join([*rows, f"total,,{total}", ""])
`,
};

/**
 * The shop's base versions of the files that changed: shop/audit.py did not exist, shop/discounts.py
 * was deleted since, and app.py, orders.py and pricing.py were edited.
 */
const SHOP_BASES = [
  {
    file: 'app.py',
    text: `"""The command line entry point: places an order."""

import json

from shop import place_order


def main(path: str) -> None:
    with open(path, encoding="utf-8") as stream:
        order = json.load(stream)
    print(place_order(order))
`,
  },
  {
    file: 'shop/orders.py',
    text: `"""Placing orders."""

from . import inventory, pricing
from .models import Order

OPEN: list[Order] = []


def place_order(order: Order) -> float:
    inventory.reserve(order)
    total = pricing.total(order)
    OPEN.append(order)
    return total


def open_orders() -> list[Order]:
    return list(OPEN)
`,
  },
  {
    file: 'shop/pricing.py',
    text: `"""Prices with tax and discounts."""

from .discounts import discount
from .models import Order

TAX_RATE = 0.19


def total(order: Order) -> float:
    net = sum(item.price * item.quantity for item in order.items) - discount(order)
    return round(net * (1 + TAX_RATE), 2)
`,
  },
  { file: 'shop/audit.py', text: null },
  {
    file: 'shop/discounts.py',
    text: `"""Discounts for regular customers."""

from .models import Order

REGULARS = {"ada", "grace"}


def discount(order: Order) -> float:
    return 5.0 if order.customer in REGULARS else 0.0
`,
  },
];

/** The common variables of the theme files below. */
const FONTS = `
  --vscode-font-family: Inter, system-ui, sans-serif;
  --vscode-font-size: 13px;
  --vscode-font-weight: normal;
  --vscode-editor-font-family: 'DejaVu Sans Mono', monospace;
  --vscode-editor-font-size: 13px;`;

/** The color variables the webview reads, as VS Code's Dark Modern and Light Modern set them. */
const THEMES = {
  dark: {
    body: 'vscode-dark',
    css: `:root {${FONTS}
  --vscode-editor-background: #1f1f1f;
  --vscode-editor-foreground: #cccccc;
  --vscode-foreground: #cccccc;
  --vscode-descriptionForeground: #9d9d9d;
  --vscode-errorForeground: #f85149;
  --vscode-editorWidget-background: #202020;
  --vscode-editorWidget-border: #313131;
  --vscode-widget-border: #313131;
  --vscode-widget-shadow: rgba(0, 0, 0, 0.36);
  --vscode-focusBorder: #0078d4;
  --vscode-icon-foreground: #cccccc;
  --vscode-toolbar-hoverBackground: rgba(90, 93, 94, 0.31);
  --vscode-gitDecoration-addedResourceForeground: #81b88b;
  --vscode-gitDecoration-modifiedResourceForeground: #e2c08d;
  --vscode-gitDecoration-deletedResourceForeground: #c74e39;
  --vscode-keybindingLabel-background: rgba(128, 128, 128, 0.17);
  --vscode-textBlockQuote-background: #2b2b2b;
  --vscode-textBlockQuote-border: #616161;
  --vscode-input-background: #313131;
  --vscode-input-foreground: #cccccc;
  --vscode-input-border: #3c3c3c;
  --vscode-button-background: #0078d4;
  --vscode-button-foreground: #ffffff;
  --vscode-button-border: rgba(255, 255, 255, 0.07);
  --vscode-button-secondaryBackground: #313131;
  --vscode-button-secondaryForeground: #cccccc;
  --vscode-dropdown-background: #313131;
  --vscode-dropdown-foreground: #cccccc;
  --vscode-dropdown-border: #3c3c3c;
  --vscode-sideBar-background: #181818;
  --vscode-panel-border: #2b2b2b;
  --vscode-textLink-foreground: #4daafc;
  --vscode-textLink-activeForeground: #4daafc;
  --vscode-quickInput-foreground: #cccccc;
  --vscode-list-hoverBackground: #2a2d2e;
  --vscode-list-activeSelectionBackground: #04395e;
  --vscode-list-activeSelectionForeground: #ffffff;
  --vscode-list-highlightForeground: #2aaaff;
  --vscode-editorError-foreground: #f14c4c;
  --vscode-editorWarning-foreground: #cca700;
  --vscode-editorInfo-foreground: #3794ff;
  --vscode-editor-findMatchHighlightBackground: rgba(234, 92, 0, 0.33);
  --vscode-editor-selectionHighlightBackground: rgba(173, 214, 255, 0.15);
}`,
  },
  light: {
    body: 'vscode-light',
    css: `:root {${FONTS}
  --vscode-editor-background: #ffffff;
  --vscode-editor-foreground: #3b3b3b;
  --vscode-foreground: #3b3b3b;
  --vscode-descriptionForeground: #3b3b3b;
  --vscode-errorForeground: #f85149;
  --vscode-editorWidget-background: #f8f8f8;
  --vscode-editorWidget-border: #c8c8c8;
  --vscode-widget-border: #e5e5e5;
  --vscode-widget-shadow: rgba(0, 0, 0, 0.16);
  --vscode-focusBorder: #005fb8;
  --vscode-icon-foreground: #3b3b3b;
  --vscode-toolbar-hoverBackground: rgba(184, 184, 184, 0.31);
  --vscode-gitDecoration-addedResourceForeground: #587c0c;
  --vscode-gitDecoration-modifiedResourceForeground: #895503;
  --vscode-gitDecoration-deletedResourceForeground: #ad0707;
  --vscode-keybindingLabel-background: rgba(221, 221, 221, 0.4);
  --vscode-textBlockQuote-background: #f8f8f8;
  --vscode-textBlockQuote-border: #e5e5e5;
  --vscode-input-background: #ffffff;
  --vscode-input-foreground: #3b3b3b;
  --vscode-input-border: #cecece;
  --vscode-button-background: #005fb8;
  --vscode-button-foreground: #ffffff;
  --vscode-button-border: rgba(0, 0, 0, 0.1);
  --vscode-button-secondaryBackground: #e5e5e5;
  --vscode-button-secondaryForeground: #3b3b3b;
  --vscode-dropdown-background: #ffffff;
  --vscode-dropdown-foreground: #3b3b3b;
  --vscode-dropdown-border: #cecece;
  --vscode-sideBar-background: #f8f8f8;
  --vscode-panel-border: #e5e5e5;
  --vscode-textLink-foreground: #005fb8;
  --vscode-textLink-activeForeground: #005fb8;
  --vscode-quickInput-foreground: #3b3b3b;
  --vscode-list-hoverBackground: #f2f2f2;
  --vscode-list-activeSelectionBackground: #e8e8e8;
  --vscode-list-activeSelectionForeground: #000000;
  --vscode-list-highlightForeground: #0066bf;
  --vscode-editorError-foreground: #e51400;
  --vscode-editorWarning-foreground: #bf8803;
  --vscode-editorInfo-foreground: #1a85ff;
  --vscode-editor-findMatchHighlightBackground: rgba(234, 92, 0, 0.33);
  --vscode-editor-selectionHighlightBackground: rgba(173, 214, 255, 0.5);
}`,
  },
};

/**
 * A picture: its file name, theme, engine request, the codes of the diagnostics its result must
 * report (sorted), the node it selects (which the details pane then describes) and whether it
 * closes the details pane to give the graph the whole width. The request gets the folder of the
 * shop example.
 * @typedef {{ name: string, theme: keyof typeof THEMES,
 *   request: (shop: string) => [string, object], diagnostics: string[], select?: string,
 *   hideDetails?: boolean }} Shot
 */

const sampleWorkspace = () => ({
  root: SAMPLE_ROOT,
  files: pythonFiles(SAMPLE_ROOT),
  baseRevision: REVISION,
  bases: [{ file: SAMPLE, base: { revision: REVISION, text: readFileSync(SAMPLE, 'utf8') } }],
});
const sampleSource = () => ({ file: SAMPLE, text: EDITED_SAMPLE });
const sampleBase = () => ({ revision: REVISION, text: readFileSync(SAMPLE, 'utf8') });
const OPTIONS = { useJedi: true };

/** @returns {[string, object]} */
const classAnatomy = () => [
  'python/classAnatomy',
  {
    source: sampleSource(),
    symbol: CLIENT,
    base: sampleBase(),
    workspace: sampleWorkspace(),
    options: OPTIONS,
  },
];

/** @type {Shot[]} */
const SHOTS = [
  {
    name: 'class-anatomy',
    theme: 'dark',
    request: classAnatomy,
    diagnostics: [],
    select: `${CLIENT}._request_with_retry`,
  },
  {
    name: 'class-anatomy-light',
    theme: 'light',
    request: classAnatomy,
    diagnostics: [],
    select: `${CLIENT}._request_with_retry`,
  },
  {
    name: 'call-graph',
    theme: 'dark',
    hideDetails: true,
    diagnostics: [],
    request: () => [
      'python/callGraph',
      {
        source: sampleSource(),
        symbol: `${CLIENT}._request_with_retry`,
        hops: 2,
        direction: 'both',
        base: sampleBase(),
        workspace: sampleWorkspace(),
        options: OPTIONS,
      },
    ],
  },
  {
    name: 'control-flow',
    theme: 'dark',
    hideDetails: true,
    diagnostics: [],
    request: () => [
      'python/controlFlow',
      {
        source: sampleSource(),
        symbol: `${CLIENT}._request_with_retry`,
        base: sampleBase(),
        workspace: { root: SAMPLE_ROOT },
        options: OPTIONS,
      },
    ],
  },
  {
    name: 'module-graph',
    theme: 'dark',
    hideDetails: true,
    diagnostics: ['import-cycle'],
    request: (shop) => [
      'python/moduleGraph',
      {
        workspace: {
          root: shop,
          files: pythonFiles(shop),
          baseRevision: REVISION,
          bases: SHOP_BASES.map(({ file, text }) => ({
            file: path.join(shop, file),
            base: { revision: REVISION, text },
          })),
        },
        focusFile: path.join(shop, 'app.py'),
        options: OPTIONS,
      },
    ],
  },
];

/**
 * The Python files below a folder, sorted, as absolute paths.
 * @param {string} folder
 * @returns {string[]}
 */
function pythonFiles(folder) {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .map((name) => path.join(folder, name))
    .filter(
      (file) => file.endsWith('.py') && !file.includes('__pycache__') && statSync(file).isFile(),
    )
    .sort();
}

/** @returns {{ command: string, args: string[] } | undefined} a CPython 3.10 or newer */
function findPython() {
  const candidates = process.env.HEARBACK_PYTHON
    ? [[process.env.HEARBACK_PYTHON]]
    : process.platform === 'win32'
      ? [['py', '-3'], ['python'], ['python3']]
      : [['python3'], ['python']];
  for (const [command, ...args] of candidates) {
    if (command === undefined) {
      continue;
    }
    const probe = spawnSync(
      command,
      [
        ...args,
        '-c',
        "import sys; print(sys.implementation.name == 'cpython' and sys.version_info >= (3, 10))",
      ],
      { encoding: 'utf8' },
    );
    if (probe.status === 0 && probe.stdout.trim() === 'True') {
      return { command, args };
    }
  }
  return undefined;
}

/**
 * Starts the engine as the extension does (isolated mode, in engine/) and completes the handshake.
 * Jedi keeps its cache in a temporary storage folder, which stop() deletes.
 * @param {{ command: string, args: string[] }} python
 */
async function startEngine(python) {
  if (!Number.isInteger(PROTOCOL_VERSION)) {
    throw new Error('engine/hearback_engine/__init__.py names no PROTOCOL_VERSION');
  }
  const engineDirectory = path.join(root, 'engine');
  const storageDirectory = await mkdtemp(path.join(os.tmpdir(), 'hearback-screenshots-'));
  const child = spawn(
    python.command,
    [...python.args, '-I', '-S', '-X', 'utf8', path.join(engineDirectory, 'run_engine.py')],
    { cwd: engineDirectory, stdio: ['pipe', 'pipe', 'pipe'] },
  );
  /** @type {string[]} */
  const stderr = [];
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (/** @type {string} */ text) => stderr.push(text));
  const connection = createMessageConnection(
    new StreamMessageReader(child.stdout),
    new StreamMessageWriter(child.stdin),
  );
  connection.listen();
  const version = String(
    /** @type {{ version: string }} */ (
      JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
    ).version,
  );
  try {
    await connection.sendRequest('engine/initialize', {
      protocolVersion: PROTOCOL_VERSION,
      client: { name: 'hearback-screenshots', version },
      logLevel: 'warning',
      workspaceTrusted: true,
      locale: 'en',
      storageDirectory,
    });
  } catch (error) {
    child.kill();
    await rm(storageDirectory, { recursive: true, force: true });
    throw new Error(`the engine did not start: ${String(error)}\n${stderr.join('')}`, {
      cause: error,
    });
  }
  return {
    /**
     * @param {string} method
     * @param {object} params
     * @returns {Promise<any>}
     */
    request: (method, params) => connection.sendRequest(method, params),
    async stop() {
      try {
        await Promise.race([
          connection.sendRequest('engine/shutdown'),
          new Promise((resolve) => setTimeout(resolve, 2000)),
        ]);
        await connection.sendNotification('engine/exit');
      } finally {
        connection.dispose();
        child.kill();
        await rm(storageDirectory, { recursive: true, force: true });
      }
    },
  };
}

/**
 * Writes the shop example into a new temporary folder.
 * @returns {Promise<string>} the folder, with symbolic links resolved
 */
async function writeShop() {
  const folder = realpathSync(await mkdtemp(path.join(os.tmpdir(), 'hearback-shop-')));
  for (const [file, text] of Object.entries(SHOP)) {
    mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    writeFileSync(path.join(folder, file), text);
  }
  return folder;
}

/**
 * The engine's result for a shot, once its diagnostics are the expected ones. Anything else, such
 * as jedi-budget-exceeded on a busy machine, gets one more request (Jedi's cache is warm then);
 * a second miss fails the shot rather than draw a picture the README does not describe.
 * @param {{ request: (method: string, params: object) => Promise<any> }} engine
 * @param {Shot} shot
 * @param {string} shop
 */
async function expectedResult(engine, shot, shop) {
  const expected = JSON.stringify(shot.diagnostics);
  for (let attempt = 1; ; attempt++) {
    const [method, params] = shot.request(shop);
    const graph = await engine.request(method, params);
    const codes = /** @type {{ code: string }[]} */ (graph.diagnostics ?? [])
      .map((diagnostic) => diagnostic.code)
      .sort();
    if (JSON.stringify(codes) === expected) {
      return graph;
    }
    const found = `diagnostics [${codes.join(', ')}] instead of [${shot.diagnostics.join(', ')}]`;
    if (attempt === 2) {
      throw new Error(`the engine reported ${found} twice; retry on an idle machine`);
    }
    console.warn(`${shot.name}: the engine reported ${found}; asking once more`);
  }
}

/** @param {string} text */
const escapeAttribute = (text) =>
  text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');

/** The stub of the VS Code webview API: it records the page's messages and CSP violations. */
const STUB = `window.__messages = []; window.__state = undefined;
window.acquireVsCodeApi = () => ({
  postMessage: (m) => window.__messages.push(m),
  getState: () => window.__state,
  setState: (s) => { window.__state = JSON.parse(JSON.stringify(s)); },
});
document.addEventListener('securitypolicyviolation', (e) =>
  window.__messages.push({ type: 'csp', directive: e.violatedDirective, uri: e.blockedURI }));`;

/**
 * The page as src/views/webviewHtml.ts renders it, with the same Content Security Policy, plus a
 * theme stylesheet and the stub script (as in scripts/a11y-check.mjs).
 * @param {string} origin
 * @param {keyof typeof THEMES} theme
 */
function pageHtml(origin, theme) {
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
<link rel="stylesheet" href="${origin}/theme/${theme}.css">
<link rel="stylesheet" href="${origin}/dist/webview/main.css">
<meta id="hearback-boot" data-boot="${escapeAttribute(JSON.stringify(boot))}">
</head>
<body class="${escapeAttribute(THEMES[theme].body)}">
<div id="root"></div>
<script nonce="${NONCE}" src="${origin}/theme/stub.js"></script>
<script nonce="${NONCE}" src="${origin}/dist/webview/main.js"></script>
</body>
</html>`;
}

const TYPES = /** @type {Record<string, string>} */ ({
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
});

/**
 * Serves the pages, the theme stylesheets, the stub and the built files of dist/webview only.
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
    const page = /^\/page\/([a-z]+)$/.exec(url.pathname)?.[1];
    if (page !== undefined && Object.hasOwn(THEMES, page)) {
      send('text/html', pageHtml(origin, /** @type {keyof typeof THEMES} */ (page)));
      return;
    }
    if (url.pathname === '/theme/stub.js') {
      send('text/javascript', STUB);
      return;
    }
    const theme = /^\/theme\/([a-z]+)\.css$/.exec(url.pathname)?.[1];
    if (theme !== undefined && Object.hasOwn(THEMES, theme)) {
      send('text/css', THEMES[/** @type {keyof typeof THEMES} */ (theme)].css);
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

/**
 * Shows a document in a new page and saves the picture.
 * @param {import('playwright-core').Browser} browser
 * @param {number} port
 * @param {Shot} shot
 * @param {any} graph the engine's result
 * @param {string} out
 */
async function takeShot(browser, port, shot, graph, out) {
  const context = await browser.newContext({ viewport: VIEWPORT, deviceScaleFactor: SCALE });
  try {
    const tab = await context.newPage();
    /** @type {string[]} */
    const errors = [];
    tab.on('console', (message) => {
      if (message.type() === 'error') {
        errors.push(message.text());
      }
    });
    tab.on('pageerror', (error) => errors.push(String(error)));
    await tab.goto(`http://127.0.0.1:${String(port)}/page/${shot.theme}`);
    await tab.waitForFunction(() => window.__messages.some((m) => m.type === 'ready'));
    await tab.evaluate(
      ({ shown, revision }) => {
        window.postMessage(
          {
            type: 'setGraph',
            document: shown,
            target: { root: '/workspace', nodeId: shown.focus },
            compare: { base: 'HEAD', revision },
            settings: { maxNodes: 300, defaultHops: 2 },
          },
          '*',
        );
      },
      { shown: graph, revision: REVISION },
    );
    await tab.waitForFunction(
      () => window.__messages.some((m) => m.type === 'layoutDone' || m.type === 'error'),
      null,
      { timeout: 60_000 },
    );
    if (shot.select !== undefined) {
      await tab.evaluate((nodeId) => {
        window.postMessage({ type: 'focusNode', nodeId }, '*');
      }, shot.select);
    }
    if (shot.hideDetails === true) {
      const details = tab.locator('button[aria-expanded="true"]', { hasText: 'Details' });
      if ((await details.count()) === 1) {
        await details.click();
        // The canvas grows; fit the graph to it again.
        await tab.waitForTimeout(300);
        await tab.getByRole('button', { name: 'Fit view' }).click();
      }
    }
    // The viewport's fit and the selection settle; the fonts are loaded.
    await tab.waitForTimeout(800);
    await tab.evaluate(() => document.fonts.ready);
    const problems = await tab.evaluate(() =>
      window.__messages.filter((m) => m.type === 'csp' || m.type === 'error'),
    );
    if (problems.length > 0 || errors.length > 0) {
      throw new Error(`the page reported ${JSON.stringify([...problems, ...errors])}`);
    }
    if (!(await tab.evaluate(() => window.__messages.some((m) => m.type === 'layoutDone')))) {
      throw new Error('no layoutDone');
    }
    const file = path.join(out, `${shot.name}.png`);
    await tab.screenshot({ path: file });
    return file;
  } finally {
    await context.close();
  }
}

/** @returns {{ out: string, vscode: boolean }} */
function parseArguments() {
  const args = process.argv.slice(2);
  let out = path.join(root, 'docs', 'images');
  let vscode = false;
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--') {
      // npm passes on a second "--" of `npm run screenshots -- --out x -- --vscode`.
      continue;
    }
    if (args[index] === '--out' && args[index + 1] !== undefined) {
      out = path.resolve(args[index + 1] ?? '');
      index++;
    } else if (args[index] === '--vscode') {
      vscode = true;
    } else {
      console.error(
        `Unknown argument ${String(args[index])}. ` +
          'Usage: npm run screenshots -- [--out <dir>] [--vscode]',
      );
      process.exit(2);
    }
  }
  return { out, vscode };
}

/** VS Code's user settings for the picture: Dark Modern, no welcome, tips, chat or minimap. */
const VSCODE_SETTINGS = {
  'workbench.colorTheme': 'Default Dark Modern',
  'window.titleBarStyle': 'native',
  'window.menuBarVisibility': 'hidden',
  'window.commandCenter': false,
  'workbench.layoutControl.enabled': false,
  'workbench.startupEditor': 'none',
  'workbench.tips.enabled': false,
  'workbench.secondarySideBar.defaultVisibility': 'hidden',
  'workbench.editor.enablePreview': false,
  'chat.disableAIFeatures': true,
  'telemetry.telemetryLevel': 'off',
  'update.mode': 'none',
  'extensions.autoCheckUpdates': false,
  'extensions.ignoreRecommendations': true,
  'git.openRepositoryInParentFolders': 'never',
  'editor.minimap.enabled': false,
  'editor.fontFamily': "'DejaVu Sans Mono', monospace",
  'editor.fontSize': 13,
};

/**
 * Draws changes-view.png in VS Code: see the comment at the top.
 * @param {string} out
 * @returns {Promise<string>} the file written
 */
async function vscodeShot(out) {
  if (!gitAvailable()) {
    throw new Error('git is not on PATH');
  }
  const sandbox = createSandbox('hearback-shot-');
  try {
    const repository = path.join(sandbox.directory, 'retrying-client');
    mkdirSync(repository);
    copyInto(repository, {
      'retrying_client.py': SAMPLE,
      'sample.py': path.join(SAMPLE_ROOT, 'sample.py'),
    });
    sandbox.git(repository, 'init', '-q');
    sandbox.git(repository, 'add', '.');
    sandbox.git(repository, 'commit', '-q', '-m', 'Add the retrying client');
    writeFileSync(path.join(repository, 'retrying_client.py'), EDITED_SAMPLE);
    const userData = path.join(sandbox.directory, 'user-data');
    mkdirSync(path.join(userData, 'User'), { recursive: true });
    writeFileSync(
      path.join(userData, 'User', 'settings.json'),
      `${JSON.stringify(VSCODE_SETTINGS, null, 2)}\n`,
    );
    const executablePath = await downloadAndUnzipVSCode({
      version: process.env.VSCODE_TEST_VERSION ?? 'stable',
      cachePath: path.join(root, '.vscode-test'),
    });
    /** @type {Record<string, string>} */
    const env = {};
    for (const [key, value] of Object.entries({ ...process.env, ...sandbox.env })) {
      if (value !== undefined) {
        env[key] = value;
      }
    }
    const app = await _electron.launch({
      executablePath,
      env,
      timeout: 60_000,
      args: [
        // Chromium's sandbox refuses to run as root, as in containers.
        ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
        `--user-data-dir=${userData}`,
        `--extensions-dir=${path.join(sandbox.directory, 'extensions')}`,
        `--extensionDevelopmentPath=${root}`,
        '--skip-welcome',
        '--skip-release-notes',
        '--disable-workspace-trust',
        '--disable-gpu',
        `--force-device-scale-factor=${String(SCALE)}`,
        repository,
        path.join(repository, 'retrying_client.py'),
      ],
    });
    try {
      const window = await app.firstWindow();
      // VS Code fits its first window into the screen and sizes the sidebar by that window, a
      // quarter of its width up to 300 pixels. On a smaller screen the sidebar stays narrow after
      // the resize below and cuts off the Changes tree, so such a screen cannot draw the picture.
      const workArea = await app.evaluate(({ screen }) => screen.getPrimaryDisplay().workAreaSize);
      if (workArea.width < VSCODE_WINDOW.width || workArea.height < VSCODE_WINDOW.height) {
        const { width, height } = VSCODE_WINDOW;
        throw new Error(
          `the screen offers ${String(workArea.width)} by ${String(workArea.height)} pixels at ` +
            `scale ${String(SCALE)}, less than VS Code's window of ${String(width)} by ` +
            `${String(height)}, and VS Code would size its sidebar for it: use a screen of at ` +
            `least ${String(width * SCALE)} by ${String(height * SCALE)} pixels (on headless ` +
            'Linux: xvfb-run -a -s "-screen 0 2560x1600x24" npm run screenshots -- --vscode)',
        );
      }
      await window.waitForSelector('.monaco-workbench', { timeout: 60_000 });
      await app.evaluate(({ BrowserWindow }, size) => {
        BrowserWindow.getAllWindows()[0]?.setContentSize(size.width, size.height);
      }, VSCODE_WINDOW);
      await window.waitForTimeout(6000);
      /** Runs a command through the Command Palette. @param {string} title */
      const run = async (title) => {
        await window.keyboard.press('F1');
        await window.waitForSelector('.quick-input-widget input', { state: 'visible' });
        await window.keyboard.type(title);
        await window.waitForTimeout(700);
        await window.keyboard.press('Enter');
        await window.waitForTimeout(1000);
      };
      await run('Notifications: Clear All Notifications');
      await run('View: Show Hearback');
      await window.waitForTimeout(3000);
      // Expand the edited file in the Changes view, then show its class in the panel.
      await window.locator('.monaco-list-row', { hasText: 'retrying_client.py' }).first().click();
      await window.keyboard.press('ArrowRight');
      await window.waitForTimeout(5000);
      await window.locator('.monaco-list-row', { hasText: 'RetryingClient' }).first().click();
      await window.waitForTimeout(8000);
      // Close the panel's details pane and fit the graph to the larger canvas.
      for (const frame of window.frames()) {
        const details = frame.locator('button[aria-expanded="true"]', { hasText: 'Details' });
        if ((await details.count()) === 1) {
          await details.click();
          await window.waitForTimeout(500);
          await frame.getByRole('button', { name: 'Fit view' }).click();
        }
      }
      await run('Notifications: Clear All Notifications');
      await window.waitForTimeout(1500);
      const file = path.join(out, 'changes-view.png');
      await window.screenshot({ path: file });
      return file;
    } finally {
      await app.close();
    }
  } finally {
    sandbox.dispose();
  }
}

async function main() {
  const { out, vscode } = parseArguments();
  if (!existsSync(path.join(root, 'dist', 'webview', 'main.js'))) {
    console.error('dist/webview/main.js is missing: run "npm run build" first.');
    return 2;
  }
  const python = findPython();
  if (python === undefined) {
    console.error('No CPython 3.10 or newer found. Set HEARBACK_PYTHON to one.');
    return 2;
  }
  const executablePath =
    process.env.HEARBACK_CHROMIUM ?? (existsSync(DEFAULT_CHROMIUM) ? DEFAULT_CHROMIUM : undefined);
  let engine;
  try {
    engine = await startEngine(python);
  } catch (error) {
    console.error(String(error));
    return 2;
  }
  let browser;
  try {
    browser = await chromium.launch(executablePath === undefined ? {} : { executablePath });
  } catch (error) {
    await engine.stop();
    console.error(
      `Chromium could not be started (${executablePath ?? 'playwright-core default'}): ` +
        `${String(error)}\nSet HEARBACK_CHROMIUM to a Chromium or Chrome executable.`,
    );
    return 2;
  }
  let failed = 0;
  let server;
  const shop = await writeShop();
  try {
    await mkdir(out, { recursive: true });
    server = await startServer();
    const address = server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    console.log(`Chromium ${browser.version()}; pictures in ${out}`);
    for (const shot of SHOTS) {
      try {
        const graph = await expectedResult(engine, shot, shop);
        const file = await takeShot(browser, port, shot, graph, out);
        console.log(`wrote ${path.relative(process.cwd(), file)}`);
      } catch (error) {
        failed++;
        console.error(`FAILED ${shot.name}: ${String(error)}`);
      }
    }
  } finally {
    await browser.close();
    server?.close();
    await engine.stop();
    await rm(shop, { recursive: true, force: true });
  }
  if (vscode) {
    try {
      const file = await vscodeShot(out);
      console.log(`wrote ${path.relative(process.cwd(), file)}`);
    } catch (error) {
      failed++;
      console.error(`FAILED changes-view: ${String(error)}`);
    }
  }
  return failed === 0 ? 0 : 1;
}

process.exitCode = await main();
