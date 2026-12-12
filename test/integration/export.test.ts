// The export of the graph panel in the real webview and host (WP25, ADR 019; P1-111 to P1-114,
// P1-099, P1-100, P1-128). The test hook hearback._test.exportTo makes the page export the shown
// graph as its export menu does (test mode only) and has the host write the export to a file in
// os.tmpdir() through workspace.fs, without the save dialog. The page draws SVG and PNG from the
// same display list, so the PNG has twice the SVG's size; neither may cause a CSP violation.
// What the pictures and the Mermaid text contain is checked by the webview's unit tests
// (webview/test/export/), the save dialog and the clipboard by src/views/exportFile.test.ts and
// src/views/graphPanel.test.ts.
import * as assert from 'node:assert';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { GraphDocument } from '../../src/shared/generated/graph';
import type { ExportFormat } from '../../src/shared/webviewProtocol';
import type { ExportResult } from '../../src/views/exportFile';
import { command, extension, graphPanelState, showGraph, waitFor } from './helpers';

/** A label that would be markup if an export did not escape it (P1-100). */
const HOSTILE = '<img src=x onerror=alert(1)>';

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The engine's class anatomy of retrying_client.py, plus a function with a hostile label. */
function document(): GraphDocument {
  const file = path.join(
    extension().extensionPath,
    'engine',
    'tests',
    'snapshots',
    'test_class_anatomy',
    'retrying_client.json',
  );
  const shown = JSON.parse(readFileSync(file, 'utf8')) as GraphDocument;
  const id = `py:export_test.f${String(Date.now())}`;
  return { ...shown, nodes: [...shown.nodes, { id, kind: 'function', label: HOSTILE }] };
}

suite('Export', function () {
  this.timeout(120_000);
  let folder: string;
  let shown: GraphDocument;

  /** Exports the shown graph to a file of the temporary folder and returns its bytes. */
  async function exportAs(format: ExportFormat, name: string): Promise<Buffer> {
    const file = path.join(folder, name);
    const result = await command<ExportResult>('hearback._test.exportTo', format, file);
    assert.deepStrictEqual(result, { outcome: 'saved', bytes: statSync(file).size });
    return readFileSync(file);
  }

  suiteSetup(async () => {
    folder = mkdtempSync(path.join(os.tmpdir(), 'hearback-export-'));
    await command('hearback.openGraphView');
    await waitFor(
      async () => ((await graphPanelState()).ready ? true : undefined),
      30_000,
      'the graph view to report ready',
    );
    shown = document();
    await showGraph(shown);
  });

  suiteTeardown(() => {
    rmSync(folder, { recursive: true, force: true });
  });

  test('writes the shown graph as an inert SVG with its labels as escaped text (P1-111)', async () => {
    const svg = (await exportAs('svg', 'class-anatomy.svg')).toString('utf8');
    assert.ok(svg.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n<svg '), svg.slice(0, 80));
    assert.ok(svg.trimEnd().endsWith('</svg>'));
    assert.match(svg, />RetryingClient</);
    assert.ok(svg.includes('&lt;img src=x onerror=alert(1)&gt;'), 'the hostile label is text');
    for (const forbidden of [/<img/i, /<script/i, /<foreignObject/i, /<image/i, /href=/i]) {
      assert.doesNotMatch(svg, forbidden);
    }
    assert.doesNotMatch(svg, /url\(/i);
    // No event handler attribute in any tag; the hostile label's text has one, escaped.
    assert.doesNotMatch(svg, /<[^>]*\son[a-z]+=/i);
  });

  test('writes a PNG with the PNG signature at twice the size of the SVG (P1-112)', async () => {
    const svg = (await exportAs('svg', 'size.svg')).toString('utf8');
    const size = /^<svg[^>]* width="([\d.]+)" height="([\d.]+)"/m.exec(svg);
    assert.ok(size, 'the SVG has a width and a height');
    const png = await exportAs('png', 'class-anatomy.png');
    assert.deepStrictEqual([...png.subarray(0, 8)], PNG_SIGNATURE);
    assert.strictEqual(png.toString('latin1', 12, 16), 'IHDR');
    const width = png.readUInt32BE(16);
    const height = png.readUInt32BE(20);
    // The SVG rounds its size to two decimals, the canvas takes whole pixels.
    for (const [actual, side] of [
      [width, Number(size[1])],
      [height, Number(size[2])],
    ] as const) {
      const expected = Math.min(16_384, Math.floor(side * 2));
      assert.ok(Math.abs(actual - expected) <= 1, `${String(actual)} px for ${String(side)}`);
    }
    assert.ok(png.byteLength <= 64 * 1024 * 1024);
  });

  test('writes the Mermaid class diagram and the full document as JSON (P1-113, P1-114)', async () => {
    const mermaid = (await exportAs('mermaid', 'class-anatomy.mmd')).toString('utf8');
    assert.ok(mermaid.startsWith('classDiagram\n'), mermaid.slice(0, 40));
    assert.match(mermaid, /class c\d+\["RetryingClient"\]/);
    assert.doesNotMatch(mermaid, /<img|\bclick\b|%%/);
    const json = JSON.parse(
      (await exportAs('json', 'class-anatomy.json')).toString('utf8'),
    ) as GraphDocument;
    assert.deepStrictEqual(json, shown);
  });

  test('exports without a CSP violation or a page error (P1-099)', async () => {
    const state = await graphPanelState();
    assert.deepStrictEqual(state.cspViolations, []);
    assert.deepStrictEqual(state.errors, []);
  });

  test('refuses an unknown format and a relative path', async () => {
    await assert.rejects(
      command('hearback._test.exportTo', 'pdf', path.join(folder, 'g.pdf')),
      /needs a format/,
    );
    await assert.rejects(command('hearback._test.exportTo', 'svg', 'g.svg'), /absolute file path/);
  });
});
