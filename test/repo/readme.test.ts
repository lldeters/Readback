// The README is the marketplace page (P1-125, P1-168, WP28): its command and settings tables follow
// the manifest, its images are PNG files of this repository, and vsce gets nothing it refuses.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020';
import { describe, expect, it } from 'vitest';
import { asRecord, readJson, readText, repoRoot } from './helpers';

const readme = readText('README.md');
const manifest = asRecord(readJson('package.json'));
const contributes = asRecord(manifest.contributes);
const nls = asRecord(readJson('package.nls.json'));

/** The README without HTML comments, which the marketplace does not show. */
const shown = readme.replace(/<!--[\s\S]*?-->/g, '');

/** The lines of the section under `## heading`, up to the next heading of level 2 or higher. */
function section(heading: string): string[] {
  const lines = shown.split(/\r?\n/);
  const start = lines.indexOf(`## ${heading}`);
  expect(start, `README section ${heading}`).toBeGreaterThanOrEqual(0);
  let fenced = false;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.startsWith('```')) {
      fenced = !fenced;
    } else if (!fenced && /^#{1,2} /.test(line)) {
      end = index;
      break;
    }
  }
  return lines.slice(start + 1, end);
}

/** The cells of the table rows in `lines`, without the header and the separator row. */
function tableRows(lines: readonly string[]): string[][] {
  const rows = lines
    .filter((line) => line.startsWith('|'))
    .map((line) =>
      line
        .slice(1, -1)
        .split(/(?<!\\)\|/)
        .map((cell) => cell.trim()),
    );
  return rows.slice(2);
}

/** The English title of a contributed command or the text of a %key% reference. */
function localized(value: unknown): string {
  const text = String(value);
  const key = /^%(.+)%$/.exec(text)?.[1];
  return key === undefined ? text : String(nls[key]);
}

/** How the README writes a setting's default. */
function defaultCell(value: unknown): string {
  return value === '' ? 'empty' : `\`${String(value)}\``;
}

/** Markdown images and HTML img elements, with their targets. */
function images(markdown: string): string[] {
  return [
    ...[...markdown.matchAll(/!\[[^\]]*\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+"[^"]*")?\s*\)/g)].map(
      (match) => match[1] ?? match[2] ?? '',
    ),
    ...[...markdown.matchAll(/!\[[^\]]*\]\[([^\]]+)\]/g)].map((match) => {
      const label = match[1] ?? '';
      const definition = new RegExp(
        `^\\[${label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\]:\\s*(\\S+)`,
        'mi',
      ).exec(markdown);
      return definition?.[1] ?? `undefined reference ${label}`;
    }),
    ...[...markdown.matchAll(/<img\b[^>]*\bsrc\s*=\s*["']?([^"'\s>]+)/gi)].map(
      (match) => match[1] ?? '',
    ),
  ];
}

/** Relative link targets of Markdown links (not images), without their fragments. */
function relativeLinks(markdown: string): string[] {
  return [...markdown.matchAll(/(?<!!)\[[^\]]*\]\(\s*([^)\s]+)\s*\)/g)]
    .map((match) => match[1] ?? '')
    .filter((target) => !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith('#'))
    .map((target) => target.split('#')[0] ?? '');
}

describe('README.md', () => {
  it('lists every contributed command with its title, and no other', () => {
    const rows = tableRows(section('Commands'));
    const listed = rows.map((row) => row[0] ?? '');
    const commands = contributes.commands as Record<string, unknown>[];
    expect(listed).toHaveLength(commands.length);
    for (const command of commands) {
      expect(listed).toContain(
        `Hearback: ${localized(command.title)} (\`${String(command.command)}\`)`,
      );
    }
    for (const row of rows) {
      expect(row[1], row[0]).toMatch(/\S/);
    }
  });

  it('lists every setting with its default, and no other (P1-125)', () => {
    const rows = tableRows(section('Settings'));
    const properties = asRecord(asRecord(contributes.configuration).properties);
    expect(rows.map((row) => row[0])).toEqual(Object.keys(properties).map((key) => `\`${key}\``));
    for (const row of rows) {
      const key = (row[0] ?? '').replaceAll('`', '');
      expect(row[1], key).toBe(defaultCell(asRecord(properties[key]).default));
      expect(row[2], key).toMatch(/\S/);
    }
  });

  it('names every setting that Restricted Mode ignores in its Restricted Mode section', () => {
    const restricted = asRecord(asRecord(manifest.capabilities).untrustedWorkspaces)
      .restrictedConfigurations as string[];
    const text = section('Restricted Mode').join('\n');
    for (const setting of restricted) {
      expect(text).toContain(`\`${setting}\``);
    }
  });

  it('shows only PNG images that exist in the repository (P1-168)', () => {
    for (const target of images(shown)) {
      expect(target, target).not.toMatch(/^[a-z][a-z0-9+.-]*:/i);
      expect(target.toLowerCase(), target).toMatch(/\.png$/);
      const file = path.join(repoRoot, decodeURI(target));
      expect(existsSync(file) && statSync(file).isFile(), `${target} exists`).toBe(true);
      // The PNG signature: vsce and the marketplaces refuse SVG content under any name.
      expect([...readFileSync(file).subarray(0, 8)], target).toEqual([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);
    }
  });

  it('shows every picture of docs/images, which scripts/screenshots.mjs writes (WP29)', () => {
    const shownImages = images(shown);
    expect(shownImages.length).toBeGreaterThan(0);
    const pictures = readdirSync(path.join(repoRoot, 'docs', 'images'))
      .filter((name) => name.toLowerCase().endsWith('.png'))
      .map((name) => `docs/images/${name}`);
    expect(pictures.length).toBeGreaterThan(0);
    for (const picture of pictures) {
      expect(shownImages, picture).toContain(picture);
    }
  });

  it('contains no SVG image and no http:// link (vsce refuses both)', () => {
    expect(images(readme).filter((target) => /\.svg(?:[?#]|$)/i.test(target))).toEqual([]);
    expect(readme).not.toMatch(/http:\/\//i);
  });

  it('links only to files that exist', () => {
    for (const target of relativeLinks(shown)) {
      expect(existsSync(path.join(repoRoot, decodeURI(target))), target).toBe(true);
    }
  });

  it('shows a side-effect rules file that the schema accepts', () => {
    const blocks = [...shown.matchAll(/```json\n([\s\S]*?)```/g)].map((match): unknown =>
      JSON.parse(match[1] ?? ''),
    );
    const rules = blocks.filter((block) => asRecord(block).version === 1);
    expect(rules).toHaveLength(1);
    const ajv = new Ajv2020({ strict: false });
    const validate = ajv.compile(asRecord(readJson('shared/side-effect-rules.schema.json')));
    for (const block of rules) {
      expect(validate(block), JSON.stringify(validate.errors)).toBe(true);
    }
  });

  it('reads tables, images and links the way they are written', () => {
    expect(tableRows(['| A | B |', '| --- | --- |', '| `x` | a \\| b |'])).toEqual([
      ['`x`', 'a \\| b'],
    ]);
    expect(
      images(
        '![a](docs/images/a.png) ![b](<docs/b c.png> "t") ![c][ref] <img alt="d" src="e.png">\n' +
          '[ref]: docs/images/c.png',
      ),
    ).toEqual(['docs/images/a.png', 'docs/b c.png', 'docs/images/c.png', 'e.png']);
    expect(
      relativeLinks('[a](CONTRIBUTING.md) [b](https://x.org) [c](#top) [d](docs/x.md#y)'),
    ).toEqual(['CONTRIBUTING.md', 'docs/x.md']);
  });
});
