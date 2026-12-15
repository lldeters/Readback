// Trojan Source guard (CVE-2021-42574): no raw bidirectional control character in the repository's
// own text files, where it could make code read differently from how it runs. Code and tests write
// them as escapes ('\u202E'); the UI shows them escaped as ⟨U+202E⟩ (src/shared/text.ts).
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from './helpers';

/** The set of src/shared/text.ts: ALM, LRM, RLM, LRE to RLO, LRI to PDI. */
const BIDI_CONTROL = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;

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
/** Skipped below a particular folder only. */
const SKIPPED_PATHS = new Set(['engine/vendor']);
const BINARY_EXTENSIONS = new Set(['.png', '.ico', '.gif', '.jpg', '.jpeg', '.vsix', '.pyc']);

/**
 * Files that still hold raw controls, with their count, until the owning lanes write them as
 * escapes. Each is a unit test that passes a raw U+202E as test input; a new one fails.
 */
const KNOWN_RAW_CONTROLS: Readonly<Record<string, number>> = {
  'src/shared/text.test.ts': 1,
  'src/views/callHierarchyMerge.test.ts': 3,
  'src/views/changesTree.test.ts': 1,
  'src/views/navigation.test.ts': 2,
};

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

/** Each file with raw bidirectional controls, and how many. */
function rawControls(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const file of textFiles()) {
    const bytes = readFileSync(path.join(repoRoot, file));
    if (bytes.includes(0)) {
      continue;
    }
    const count = bytes.toString('utf8').match(BIDI_CONTROL)?.length ?? 0;
    if (count > 0) {
      found[file] = count;
    }
  }
  return found;
}

describe('bidirectional control characters (Trojan Source)', () => {
  it('appear raw in no text file of the repository, apart from the known test inputs', () => {
    expect(rawControls()).toEqual(KNOWN_RAW_CONTROLS);
  });

  it('are searched in code, tests, scripts, workflows and documents', () => {
    const files = textFiles();
    for (const expected of [
      'src/extension.ts',
      'webview/src/bootstrap.tsx',
      'test/repo/bidi.test.ts',
      'scripts/notices.mjs',
      'engine/hearback_engine/__init__.py',
      '.github/workflows/ci.yml',
      'docs/architecture.md',
      'package.json',
    ]) {
      expect(files).toContain(expected);
    }
    expect(files.some((file) => file.startsWith('engine/vendor/'))).toBe(false);
  });

  it('are found in every form the guard looks for', () => {
    const sample = ['\u061C', '\u200E', '\u200F', '\u202A', '\u202E', '\u2066', '\u2069'].join('x');
    expect(sample.match(BIDI_CONTROL)).toHaveLength(7);
    expect('\u200D\u202F\u2065'.match(BIDI_CONTROL)).toBeNull();
  });
});
