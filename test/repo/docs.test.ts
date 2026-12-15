// The agent guidelines name every npm script, and nothing else (P1-005, WP28), and the documents
// keep no TODO marker past the work it waits for: README.md and CHANGELOG.md ship in the VSIX and
// in the release notes, where an HTML comment is invisible but still there.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { asRecord, readJson, readText, repoRoot } from './helpers';

/** The documents whose TODO markers are checked. */
const DOCUMENTS = [
  'README.md',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'docs/architecture.md',
  'docs/manual-test-checklist.md',
];

/**
 * Markers that wait for work merged after them, each allowed only while that work is missing.
 * Milestone 6 (D-M5-1 and WP26) brings the multiroot test label, so its merge must resolve its
 * markers; WP27's quality gates may take until the release. Remove an entry once its markers are
 * gone.
 */
const PENDING: readonly { readonly prefix: string; readonly pending: () => boolean }[] = [
  {
    prefix: 'TODO(milestone 6',
    pending: () => !existsSync(path.join(repoRoot, 'test', 'multiroot')),
  },
  { prefix: 'TODO(WP27, milestone 7', pending: () => true },
];

/** The TODO markers of a text, as `line: marker`. */
function todoMarkers(text: string): string[] {
  return text.split(/\r?\n/).flatMap((line, index) => {
    const at = line.indexOf('TODO');
    return at < 0 ? [] : [`${String(index + 1)}: ${line.slice(at)}`];
  });
}

/** Whether CHANGELOG.md's newest version still says Unreleased instead of a release date. */
function unreleased(changelog: string): boolean {
  const newest = [...changelog.matchAll(/^## \[([^\]]+)\](?: - (\S+))?\s*$/gm)].find(
    (match) => match[1] !== 'Unreleased',
  );
  return newest?.[2] === 'Unreleased';
}

/** The lines of the Markdown section that starts with the heading `heading`. */
function section(markdown: string, heading: string): string[] {
  const lines = markdown.split(/\r?\n/);
  const start = lines.indexOf(heading);
  if (start < 0) {
    throw new Error(`${heading} not found`);
  }
  const level = /^#+/.exec(heading)?.[0].length ?? 1;
  let fenced = false;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    if (line.startsWith('```')) {
      fenced = !fenced;
    } else if (!fenced && /^#+ /.test(line) && (/^#+/.exec(line)?.[0].length ?? 0) <= level) {
      end = index;
      break;
    }
  }
  return lines.slice(start + 1, end);
}

/** The scripts that the first column of the section's command table names, in table order. */
function tableScripts(lines: readonly string[]): string[] {
  const scripts: string[] = [];
  for (const line of lines) {
    const cell = /^\|\s*`npm (?:run ([^`\s]+)|(test))`\s*\|/.exec(line);
    if (cell) {
      scripts.push(cell[1] ?? cell[2] ?? '');
    }
  }
  return scripts;
}

describe('TODO markers in the documents', () => {
  it('appear only for pending work, and not at all once the version has its release date', () => {
    const open = unreleased(readText('CHANGELOG.md'));
    const stale = DOCUMENTS.flatMap((file) =>
      todoMarkers(readText(file))
        .filter(
          (marker) =>
            !open ||
            !PENDING.some((entry) => marker.includes(`: ${entry.prefix}`) && entry.pending()),
        )
        .map((marker) => `${file}:${marker}`),
    );
    expect(stale).toEqual([]);
  });

  it('reads markers and the release state the way they are written', () => {
    expect(todoMarkers('a\n<!-- TODO(milestone 6): x -->\r\nb TODO c')).toEqual([
      '2: TODO(milestone 6): x -->',
      '3: TODO c',
    ]);
    expect(unreleased('# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - Unreleased\n')).toBe(true);
    expect(unreleased('## [0.2.0] - 2027-01-10\n\n## [0.1.0] - 2026-12-20\n')).toBe(false);
  });
});

describe('CLAUDE.md', () => {
  const commands = section(readText('CLAUDE.md'), '## Commands');
  const scripts = Object.keys(asRecord(asRecord(readJson('package.json')).scripts));

  it('has a command table', () => {
    expect(tableScripts(commands).length).toBeGreaterThan(0);
  });

  it("lists every package.json script exactly once in its command table, and nothing that isn't one", () => {
    const listed = tableScripts(commands);
    expect(listed.filter((script, index) => listed.indexOf(script) !== index)).toEqual([]);
    expect([...listed].sort()).toEqual([...scripts].sort());
  });

  it('reads the table rows the way they are written', () => {
    expect(
      tableScripts([
        '| `npm run build`            | Type check. |',
        '| `npm test`                 | Unit tests. |',
        '| `npm run test:unit` | Vitest. |',
        'Text that mentions `npm run lint` outside the table.',
      ]),
    ).toEqual(['build', 'test', 'test:unit']);
  });
});
