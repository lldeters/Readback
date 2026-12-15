// The extension icon (WP29): package.json names a square PNG of at least 128 pixels, as the
// marketplaces ask, which the VSIX includes. Its source, scripts/icon.svg, stays out of media/,
// whose every file ships, and scripts/render-icon.mjs draws the PNG from it.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { asRecord, readJson, readText, repoRoot } from './helpers';

const manifest = asRecord(readJson('package.json'));
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** The width and height in a PNG's IHDR chunk, which always comes first. */
function pngSize(bytes: Buffer): { width: number; height: number } {
  expect([...bytes.subarray(0, 8)]).toEqual(PNG_SIGNATURE);
  expect(bytes.toString('latin1', 12, 16)).toBe('IHDR');
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

describe('the extension icon', () => {
  it('is a square PNG of at least 128 pixels', () => {
    expect(manifest.icon).toBe('media/icon.png');
    const { width, height } = pngSize(readFileSync(path.join(repoRoot, String(manifest.icon))));
    expect(width).toBe(height);
    expect(width).toBeGreaterThanOrEqual(128);
  });

  it('is packaged, and its source is not', () => {
    const lines = readText('.vscodeignore').split(/\r?\n/);
    expect(lines).toContain(`!${String(manifest.icon)}`);
    expect(existsSync(path.join(repoRoot, 'scripts', 'icon.svg'))).toBe(true);
    expect(
      lines.filter((line) => line.startsWith('!') && /icon\.svg|scripts\//.test(line)),
    ).toEqual([]);
  });
});
