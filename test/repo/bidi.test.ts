// The Trojan Source guard (CVE-2021-42574; review of milestone 5): no source, test, script or
// schema file holds a raw bidirectional control character. A reviewer cannot see one, an editor
// may reorder the line it stands in, and GitHub flags the whole file. Code and tests that need such
// a character write it as an escape ('\u202E'), as src/shared/text.ts does for the set it escapes
// in names and messages.
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hasBidiControl } from '../../src/shared/text';
import { repoRoot } from './helpers';

/** The folders that are scanned, relative to the repository root. */
const ROOTS = ['src', 'webview', 'test', 'scripts', 'engine', 'shared'];
/** Folders that are not ours: the vendored engine dependencies (never committed). */
const SKIPPED_FOLDERS = new Set(['engine/vendor']);
/** Folders that hold no sources wherever they are: dependencies and caches. */
const SKIPPED_NAMES = new Set(['node_modules', '__pycache__']);

/** Unicode's bidirectional controls: ALM, LRM, RLM, LRE to RLO, and LRI to PDI. */
const BIDI_CONTROL = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;

/** The files below a folder; hidden ones (.venv, caches) and skipped folders are left out. */
function filesBelow(relative: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(path.join(repoRoot, relative), { withFileTypes: true })) {
    const child = `${relative}/${entry.name}`;
    if (entry.name.startsWith('.') || SKIPPED_NAMES.has(entry.name)) {
      continue;
    }
    if (entry.isDirectory()) {
      if (!SKIPPED_FOLDERS.has(child)) {
        files.push(...filesBelow(child));
      }
    } else if (entry.isFile()) {
      files.push(child);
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
  it('finds no raw bidirectional control in the sources, tests, scripts and schemas', () => {
    const files = ROOTS.flatMap((root) => filesBelow(root));
    // The scan reaches the trees it is meant for.
    expect(files).toContain('src/shared/text.ts');
    expect(files).toContain('engine/hearback_engine/__init__.py');
    expect(files).toContain('shared/graph-schema.json');
    expect(files.some((file) => file.startsWith('engine/vendor/'))).toBe(false);
    const hits: string[] = [];
    for (const file of files) {
      const text = textOf(file);
      for (const where of text === undefined ? [] : bidiControlsIn(text)) {
        hits.push(`${file} ${where}`);
      }
    }
    expect(hits, 'write bidirectional controls as escapes, such as \\u202E').toEqual([]);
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
    expect(bidiControlsIn('plain\nab\u202Ec\u2066')).toEqual(['line 2: U+202E', 'line 2: U+2066']);
    expect(bidiControlsIn('\u061C\u200E\u200F')).toHaveLength(3);
  });
});
