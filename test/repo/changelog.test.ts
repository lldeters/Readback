// CHANGELOG.md is the user-facing record of each release (P1-003, WP29). The section of 0.1.0,
// the first release, has the Added, Changed and Security subsections; every contributed command
// and setting is named in the section of a version, or under Unreleased until its release, so a
// later release that only fixes something needs no more than a Fixed subsection. Every section
// keeps the Keep a Changelog form that scripts/release-check.mjs checks again at release time for
// the current version, where the heading must also carry the release date and Unreleased must
// hold no entries.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { asRecord, readJson, readText, repoRoot } from './helpers';

const REPOSITORY = 'https://github.com/lldeters/Readback';
/** The Phase 1 release whose section P1-003 describes. */
const FIRST_RELEASE = '0.1.0';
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

/**
 * The `## [label] - date` sections, newest first, each up to the next one or the link
 * references.
 */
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

/** The `### Name` subsection headings of a section, in order. */
function subsections(body: string): string[] {
  return [...body.matchAll(/^### (.+?)\s*$/gm)].map((match) => match[1] ?? '');
}

const all = sections(changelog);
const versions = all.filter((section) => section.label !== 'Unreleased');
const first = versions.find((section) => section.label === FIRST_RELEASE);
/** Everything the sections say, the way the marketplace shows it. */
const named = all.map((section) => shownText(section.body)).join(' ');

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

  it('keeps the Keep a Changelog subsections in their order, each with an entry', () => {
    for (const section of all) {
      const names = subsections(section.body);
      if (section.label !== 'Unreleased') {
        expect(names.length, section.label).toBeGreaterThan(0);
      }
      expect(
        names.every((name) => CHANGE_TYPES.includes(name)),
        `${section.label}: ${names.join(', ')}`,
      ).toBe(true);
      const order = names.map((name) => CHANGE_TYPES.indexOf(name));
      expect(order, section.label).toEqual([...order].sort((a, b) => a - b));
      expect(new Set(names).size, section.label).toBe(names.length);
      for (const part of section.body.split(/^### .*$/m).slice(1)) {
        expect(part, section.label).toMatch(/^- \S/m);
      }
    }
  });

  it('has the subsections Added, Changed and Security in the section of 0.1.0 (P1-003)', () => {
    expect(first, FIRST_RELEASE).toBeDefined();
    expect(subsections(first?.body ?? '')).toEqual(
      expect.arrayContaining(['Added', 'Changed', 'Security']),
    );
  });

  it('names every contributed command by its title in one of its sections (P1-003)', () => {
    const commands = contributes.commands as Record<string, unknown>[];
    expect(commands.length).toBeGreaterThan(0);
    const titles = commands.map((command) => `Hearback: ${title(command)}`);
    expect(titles.filter((text) => !named.includes(text))).toEqual([]);
  });

  it('names every setting in one of its sections (P1-003)', () => {
    const properties = Object.keys(asRecord(asRecord(contributes.configuration).properties));
    expect(properties.length).toBeGreaterThan(0);
    expect(properties.filter((setting) => !named.includes(`\`${setting}\``))).toEqual([]);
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
