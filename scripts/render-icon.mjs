// @ts-check
// Renders the extension icon media/icon.png (256 by 256 pixels, transparent outside its tile) from
// its source scripts/icon.svg in Chromium, so the PNG can be redrawn from the SVG at any time. The
// source stays out of media/, which ships in the VSIX as a whole, and out of the VSIX.
//
// Usage: node scripts/render-icon.mjs
// Chromium is HEARBACK_CHROMIUM when set, else /opt/pw-browsers/chromium when it exists, else the
// one playwright-core finds. The same Chromium gives the same file. Exit code 0 when the icon was
// written, 2 when Chromium cannot start.
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CHROMIUM = '/opt/pw-browsers/chromium';
const SIZE = 256;

async function main() {
  const svg = readFileSync(path.join(root, 'scripts', 'icon.svg'), 'utf8').replace(
    /^<\?xml[^>]*>\s*/,
    '',
  );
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
  try {
    const page = await browser.newPage({
      viewport: { width: SIZE, height: SIZE },
      deviceScaleFactor: 1,
    });
    // The SVG is inline markup of this repository, shown on a transparent page without scripts.
    await page.setContent(
      `<!DOCTYPE html><html><body style="margin:0;background:transparent">${svg}</body></html>`,
    );
    const file = path.join(root, 'media', 'icon.png');
    await page.screenshot({
      path: file,
      omitBackground: true,
      clip: { x: 0, y: 0, width: SIZE, height: SIZE },
    });
    console.log(`wrote ${path.relative(process.cwd(), file)}`);
    return 0;
  } finally {
    await browser.close();
  }
}

process.exitCode = await main();
