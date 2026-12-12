// What the host accepts from the page's export (WP25): known formats within their limits, real PNG
// bytes, and file names that are valid on Windows, macOS and Linux.
import { describe, expect, it } from 'vitest';
import { hasBidiControl } from '../shared/text';
import {
  MAX_COPY_TEXT_LENGTH,
  MAX_EXPORT_PNG_BYTES,
  MAX_EXPORT_TEXT_LENGTH,
} from '../shared/webviewProtocol';
import {
  FALLBACK_FILE_STEM,
  MAX_FILE_NAME_BYTES,
  PNG_SIGNATURE,
  checkCopyText,
  checkExport,
  exportFileName,
  hasPngSignature,
  isExportFormat,
} from './exportPolicy';

const PNG = new Uint8Array([...PNG_SIGNATURE, 0, 0, 0, 13]);

describe('checkExport', () => {
  it('accepts the four formats and gives the bytes to write', () => {
    expect(checkExport('png', PNG)).toEqual({ ok: true, format: 'png', bytes: PNG });
    const svg = checkExport('svg', '<svg>ä</svg>');
    expect(svg.ok && [...svg.bytes]).toEqual([...new TextEncoder().encode('<svg>ä</svg>')]);
    expect(checkExport('mermaid', 'flowchart LR\n').ok).toBe(true);
    expect(checkExport('json', '{}\n').ok).toBe(true);
  });

  it('writes text as UTF-8 with unpaired surrogates replaced', () => {
    const checked = checkExport('json', '"\uD800"');
    expect(checked.ok && [...checked.bytes]).toEqual([0x22, 0xef, 0xbf, 0xbd, 0x22]);
  });

  it('rejects unknown formats', () => {
    expect(checkExport('pdf', 'x')).toEqual({ ok: false, reason: 'unknownFormat' });
    expect(checkExport(undefined, 'x')).toEqual({ ok: false, reason: 'unknownFormat' });
    expect(checkExport('__proto__', 'x')).toEqual({ ok: false, reason: 'unknownFormat' });
  });

  it('rejects data of the wrong type', () => {
    expect(checkExport('png', 'iVBOR')).toEqual({ ok: false, reason: 'wrongData' });
    expect(checkExport('png', [...PNG])).toEqual({ ok: false, reason: 'wrongData' });
    expect(checkExport('svg', PNG)).toEqual({ ok: false, reason: 'wrongData' });
  });

  it('rejects bytes that are not a PNG image', () => {
    expect(checkExport('png', new TextEncoder().encode('<svg/>'))).toEqual({
      ok: false,
      reason: 'notPng',
    });
    expect(hasPngSignature(PNG.subarray(0, 4))).toBe(false);
  });

  it('rejects oversized data', () => {
    expect(checkExport('svg', 'x'.repeat(MAX_EXPORT_TEXT_LENGTH + 1))).toEqual({
      ok: false,
      reason: 'tooLarge',
    });
    // The limit counts UTF-16 code units, as the protocol does: UTF-8 may need three bytes for one.
    const wide = checkExport('mermaid', '中'.repeat(MAX_EXPORT_TEXT_LENGTH));
    expect(wide.ok && wide.bytes.byteLength).toBe(3 * MAX_EXPORT_TEXT_LENGTH);
    const huge = new Uint8Array(MAX_EXPORT_PNG_BYTES + 1);
    huge.set(PNG_SIGNATURE);
    expect(checkExport('png', huge)).toEqual({ ok: false, reason: 'tooLarge' });
  });
});

describe('checkCopyText', () => {
  it('accepts text up to 1 Mi UTF-16 code units', () => {
    expect(checkCopyText('flowchart LR\n')).toEqual({ ok: true, text: 'flowchart LR\n' });
    expect(checkCopyText('x'.repeat(MAX_COPY_TEXT_LENGTH)).ok).toBe(true);
  });

  it('rejects more, and anything but text', () => {
    expect(checkCopyText('x'.repeat(MAX_COPY_TEXT_LENGTH + 1))).toEqual({
      ok: false,
      reason: 'tooLarge',
    });
    expect(checkCopyText(42)).toEqual({ ok: false, reason: 'wrongData' });
  });
});

describe('exportFileName', () => {
  it('keeps a good name and ends it in the extension of the format', () => {
    expect(exportFileName('RetryingClient-class-anatomy.svg', 'svg')).toBe(
      'RetryingClient-class-anatomy.svg',
    );
    expect(exportFileName('graph', 'mermaid')).toBe('graph.mmd');
    expect(exportFileName('graph.SVG', 'svg')).toBe('graph.svg');
    expect(exportFileName('graph.svg', 'png')).toBe('graph.svg.png');
  });

  it('replaces what any platform forbids, and bidirectional controls', () => {
    expect(exportFileName('a<b>c:d"e/f\\g|h?i*j\u0007k.svg', 'svg')).toBe(
      'a_b_c_d_e_f_g_h_i_j_k.svg',
    );
    expect(exportFileName('invoice\u202Egvs.png', 'png')).toBe('invoice_gvs.png');
    // Every bidirectional control the page escapes in labels (src/shared/text.ts).
    const controls = '\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u202E\u2066\u2067\u2068\u2069';
    expect(hasBidiControl(controls)).toBe(true);
    const name = exportFileName(`a${controls}b`, 'svg');
    expect(name).toBe(`a${'_'.repeat(controls.length)}b.svg`);
    expect(hasBidiControl(name)).toBe(false);
  });

  it('trims dots and spaces at either end', () => {
    expect(exportFileName(' ..graph.. ', 'json')).toBe('graph.json');
    expect(exportFileName('...', 'json')).toBe(`${FALLBACK_FILE_STEM}.json`);
    expect(exportFileName('', 'svg')).toBe(`${FALLBACK_FILE_STEM}.svg`);
  });

  it('never gives a Windows device name', () => {
    for (const name of ['CON', 'con.svg', 'Nul', 'COM1', 'lpt9', 'aux']) {
      expect(exportFileName(name, 'svg').startsWith('_')).toBe(true);
    }
    expect(exportFileName('console', 'svg')).toBe('console.svg');
  });

  it('stays within 255 bytes of UTF-8 at whole characters', () => {
    const euro = exportFileName('€'.repeat(200), 'json');
    expect(new TextEncoder().encode(euro).byteLength).toBeLessThanOrEqual(MAX_FILE_NAME_BYTES);
    expect(euro.endsWith('€.json')).toBe(true);
    const emoji = exportFileName('😀'.repeat(100), 'png');
    expect(new TextEncoder().encode(emoji).byteLength).toBeLessThanOrEqual(MAX_FILE_NAME_BYTES);
    expect(emoji).toMatch(/^(😀)+\.png$/u);
  });
});

describe('isExportFormat', () => {
  it('knows exactly the four formats', () => {
    expect(['svg', 'png', 'mermaid', 'json', 'pdf', 'toString'].map(isExportFormat)).toEqual([
      true,
      true,
      true,
      true,
      false,
      false,
    ]);
  });
});
