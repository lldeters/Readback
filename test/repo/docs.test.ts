// The agent guidelines name every npm script, and nothing else (P1-005, WP28).
import { describe, expect, it } from 'vitest';
import { asRecord, readJson, readText } from './helpers';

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
