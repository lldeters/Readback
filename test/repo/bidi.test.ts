// The Trojan Source guard (CVE-2021-42574; review of milestone 5): no text file of the repository
// (code, tests, scripts, schemas, workflows, documents) holds a raw bidirectional control
// character. A reviewer cannot see one, an editor may reorder the line it stands in, and GitHub
// flags the whole file. Code and tests that need such a character write it as an escape
// ('\u202E'); the UI shows it escaped as ⟨U+202E⟩, as src/shared/text.ts does for the set it
// escapes in names and messages.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasBidiControl } from '../../src/shared/text';
import { repoRoot } from './helpers';

/** The set of src/shared/text.ts: ALM, LRM, RLM, LRE to RLO, and LRI to PDI. */
const BIDI_CONTROL = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

/** Folders that hold no source of ours: dependencies, build output, caches, test downloads. */
const SKIPPED_FOLDERS = new Set([
  '.git',
  'node_modules',
  'dist',
  'out',
  'coverage',
  '.vscode-test',
  '.vitest',
  '.cache',
  '.venv',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  'htmlcov',
  '.claude',
]);
/** Skipped below a particular folder only: the vendored engine dependencies (never committed). */
const SKIPPED_PATHS = new Set(['engine/vendor']);
const BINARY_EXTENSIONS = new Set(['.png', '.ico', '.gif', '.jpg', '.jpeg', '.vsix', '.pyc']);

/** The files below a folder of the repository, without the skipped folders and binary types. */
function textFiles(directory = ''): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(path.join(repoRoot, directory), { withFileTypes: true })) {
    const relative = directory === '' ? entry.name : `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_FOLDERS.has(entry.name) && !SKIPPED_PATHS.has(relative)) {
        files.push(...textFiles(relative));
      }
    } else if (entry.isFile() && !BINARY_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      files.push(relative);
    }
  }
  return files;
}

const DECODER = new TextDecoder('utf-8', { fatal: true });

/** A file's text, or undefined for a binary file (a NUL byte, or no UTF-8). */
function textOf(relative: string): string | undefined {
  const bytes = readFileSync(path.join(repoRoot, relative));
  if (bytes.includes(0)) {
    return undefined;
  }
  try {
    return DECODER.decode(bytes);
  } catch {
    return undefined;
  }
}

/** Where a text holds raw bidirectional controls, as 'line N: U+XXXX'. */
function bidiControlsIn(text: string): string[] {
  const found: string[] = [];
  for (const [index, line] of text.split('\n').entries()) {
    for (const character of line) {
      if (BIDI_CONTROL.test(character)) {
        const code = (character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0');
        found.push(`line ${String(index + 1)}: U+${code}`);
      }
    }
  }
  return found;
}

describe('the Trojan Source guard', () => {
  it('finds no raw bidirectional control in any text file of the repository', () => {
    const hits: string[] = [];
    for (const file of textFiles()) {
      const text = textOf(file);
      for (const where of text === undefined ? [] : bidiControlsIn(text)) {
        hits.push(`${file} ${where}`);
      }
    }
    expect(hits, 'write bidirectional controls as escapes, such as \\u202E').toEqual([]);
  });

  it('searches code, tests, scripts, schemas, workflows and documents', () => {
    const files = textFiles();
    for (const expected of [
      'src/extension.ts',
      'src/shared/text.ts',
      'webview/src/bootstrap.tsx',
      'test/repo/bidi.test.ts',
      'scripts/notices.mjs',
      'engine/hearback_engine/__init__.py',
      'shared/graph-schema.json',
      '.github/workflows/ci.yml',
      'docs/architecture.md',
      'package.json',
    ]) {
      expect(files).toContain(expected);
    }
    expect(files.some((file) => file.startsWith('engine/vendor/'))).toBe(false);
    expect(files.some((file) => file.split('/').includes('node_modules'))).toBe(false);
  });

  it('knows the controls that the host and the page escape', () => {
    // Every BMP code point (the controls all lie there) is a control here exactly when
    // src/shared/text.ts escapes it.
    const differing: string[] = [];
    for (let code = 0; code <= 0xffff; code++) {
      const character = String.fromCharCode(code);
      if (BIDI_CONTROL.test(character) !== hasBidiControl(character)) {
        differing.push(code.toString(16));
      }
    }
    expect(differing).toEqual([]);
  });

  it('finds each control in every form it looks for, with its line', () => {
    expect(bidiControlsIn('plain\nab\u202Ec\u2066')).toEqual(['line 2: U+202E', 'line 2: U+2066']);
    const sample = ['\u061C', '\u200E', '\u200F', '\u202A', '\u202E', '\u2066', '\u2069'].join('x');
    expect(bidiControlsIn(sample)).toHaveLength(7);
    // Neighbors of the set are no controls: ZWJ, the narrow no-break space and U+2065.
    expect(bidiControlsIn('\u200D\u202F\u2065')).toEqual([]);
  });
});
