// CHANGELOG.md is the user-facing record of each release (P1-003, WP29). The section of the
// current version names every contributed command and setting and has the Added, Changed and
// Security subsections; the file keeps the Keep a Changelog form that scripts/release-check.mjs
// checks again at release time, where the heading must also carry the release date.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { asRecord, readJson, readText, repoRoot } from './helpers';

const REPOSITORY = 'https://github.com/lldeters/Readback';
/** The subsections Keep a Changelog 1.1.0 defines, in its order. */
const CHANGE_TYPES = ['Added', 'Changed', 'Deprecated', 'Removed', 'Fixed', 'Security'];

const changelog = readText('CHANGELOG.md');
const manifest = asRecord(readJson('package.json'));
const contributes = asRecord(manifest.contributes);
const nls = asRecord(readJson('package.nls.json'));
const version = String(manifest.version);

interface Section {
  readonly label: string;
  readonly date: string | undefined;
  readonly body: string;
}

/** The `## [label] - date` sections, newest first, each up to the next one or the link references. */
function sections(markdown: string): Section[] {
  const lines = markdown.split(/\r?\n/);
  const found: { label: string; date: string | undefined; start: number; end: number }[] = [];
  let fenced = false;
  lines.forEach((line, index) => {
    if (line.startsWith('```')) {
      fenced = !fenced;
    }
    if (fenced) {
      return;
    }
    const heading = /^## \[([^\]]+)\](?: - (\S+))?\s*$/.exec(line);
    if (heading) {
      const previous = found.at(-1);
      if (previous) {
        previous.end = index;
      }
      found.push({
        label: heading[1] ?? '',
        date: heading[2],
        start: index + 1,
        end: lines.length,
      });
    } else if (/^\[[^\]]+\]:\s/.test(line)) {
      const previous = found.at(-1);
      if (previous?.end === lines.length) {
        previous.end = index;
      }
    }
  });
  return found.map(({ label, date, start, end }) => ({
    label,
    date,
    body: lines.slice(start, end).join('\n'),
  }));
}

/** Markdown as the marketplace shows it: without HTML comments, with lines joined. */
function shownText(markdown: string): string {
  return markdown
    .replace(/<!--[\s\S]*?-->/g, '')
    .replaceAll('**', '')
    .replace(/\s+/g, ' ');
}

/** The English title of a contributed command. */
function title(command: Record<string, unknown>): string {
  const text = String(command.title);
  const key = /^%(.+)%$/.exec(text)?.[1];
  return key === undefined ? text : String(nls[key]);
}

const versions = sections(changelog).filter((section) => section.label !== 'Unreleased');
const current = versions.find((section) => section.label === version);

describe('CHANGELOG.md', () => {
  it("starts with the section of package.json's version", () => {
    expect(versions.map((section) => section.label)[0]).toBe(version);
    const labels = versions.map((section) => section.label);
    expect(labels.filter((label, index) => labels.indexOf(label) !== index)).toEqual([]);
  });

  it('dates every version, or marks the coming one as Unreleased until the release', () => {
    for (const section of versions) {
      const dated = /^\d{4}-\d{2}-\d{2}$/.test(section.date ?? '');
      expect(
        dated || (section === versions[0] && section.date === 'Unreleased'),
        `${section.label} - ${String(section.date)}`,
      ).toBe(true);
    }
  });

  it('has the subsections Added, Changed and Security, in the order of Keep a Changelog (P1-003)', () => {
    const names = [...(current?.body ?? '').matchAll(/^### (.+?)\s*$/gm)].map(
      (match) => match[1] ?? '',
    );
    expect(names).toEqual(expect.arrayContaining(['Added', 'Changed', 'Security']));
    expect(
      names.every((name) => CHANGE_TYPES.includes(name)),
      names.join(', '),
    ).toBe(true);
    const order = names.map((name) => CHANGE_TYPES.indexOf(name));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(new Set(names).size).toBe(names.length);
    for (const part of (current?.body ?? '').split(/^### .*$/m).slice(1)) {
      expect(part).toMatch(/^- \S/m);
    }
  });

  it('names every contributed command by its title (P1-003)', () => {
    const text = shownText(current?.body ?? '');
    const commands = contributes.commands as Record<string, unknown>[];
    expect(commands.length).toBeGreaterThan(0);
    for (const command of commands) {
      expect(text, String(command.command)).toContain(`Hearback: ${title(command)}`);
    }
  });

  it('names every setting (P1-003)', () => {
    const text = shownText(current?.body ?? '');
    const properties = Object.keys(asRecord(asRecord(contributes.configuration).properties));
    expect(properties.length).toBeGreaterThan(0);
    for (const setting of properties) {
      expect(text).toContain(`\`${setting}\``);
    }
  });

  it('has a link reference for every section, the current one at its tag', () => {
    const references = new Map(
      [...changelog.matchAll(/^\[([^\]]+)\]:\s*(\S+)/gm)].map((match) => [
        (match[1] ?? '').toLowerCase(),
        match[2] ?? '',
      ]),
    );
    for (const section of sections(changelog)) {
      expect(references.has(section.label.toLowerCase()), section.label).toBe(true);
    }
    const previous = versions[1]?.label;
    expect([
      `${REPOSITORY}/releases/tag/v${version}`,
      ...(previous === undefined ? [] : [`${REPOSITORY}/compare/v${previous}...v${version}`]),
    ]).toContain(references.get(version));
  });

  it('links only to files of the repository and to https', () => {
    expect(changelog).not.toMatch(/http:\/\//i);
    for (const match of shownText(changelog).matchAll(/\]\(([^)\s]+)\)/g)) {
      const target = match[1] ?? '';
      if (/^(https:|mailto:|#)/i.test(target)) {
        continue;
      }
      const file = target.split('#')[0] ?? '';
      expect(existsSync(path.join(repoRoot, file)), target).toBe(true);
    }
  });

  it('reads sections the way they are written', () => {
    const sample = [
      '# Changelog',
      '## [Unreleased]',
      '## [1.1.0] - 2027-02-01',
      '### Added',
      '- New.',
      '```markdown',
      '## [9.9.9] - 2000-01-01',
      '```',
      '## [1.0.0] - 2027-01-01',
      '### Fixed',
      '- Old.',
      '',
      '[1.1.0]: https://example.org/1.1.0',
    ].join('\n');
    expect(sections(sample)).toEqual([
      { label: 'Unreleased', date: undefined, body: '' },
      {
        label: '1.1.0',
        date: '2027-02-01',
        body: '### Added\n- New.\n```markdown\n## [9.9.9] - 2000-01-01\n```',
      },
      { label: '1.0.0', date: '2027-01-01', body: '### Fixed\n- Old.\n' },
    ]);
    expect(shownText('**Hearback: Show\n  Control Flow** <!-- x\ny -->`a`')).toBe(
      'Hearback: Show Control Flow `a`',
    );
  });
});
