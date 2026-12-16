// Restricted Mode writes nothing into the workspace (P1-010 for Restricted Mode, which takes other
// code paths than test/changes/noWrites.test.ts covers: no Git, the restricted rules file, the
// interpreter policy). A root hook records the size, modification time and SHA-256 of every file
// and folder of the untrusted workspace before any suite runs; this file's suite, which
// test/untrusted/index.ts loads last (it sorts the files by name), compares them after every other
// suite ran: the views, the lenses, the Changes view, the rules file, the language-server
// comparison and the exports, which go outside the workspace. No .hearback folder may appear.
import * as assert from 'node:assert';
import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

function required(name: string): string {
  const value = process.env[name];
  assert.ok(value, `${name} is not set; run this suite through scripts/test-untrusted.mjs`);
  return value;
}

const workspaceFolder = required('HEARBACK_UNTRUSTED_WORKSPACE');

/** Every file and folder under `root`, by relative path: its kind, size, mtime and hash. */
function snapshot(root: string): Map<string, string> {
  const entries = new Map<string, string>();
  const walk = (folder: string): void => {
    for (const name of readdirSync(folder).sort()) {
      const full = path.join(folder, name);
      const relative = path.relative(root, full);
      const stat = lstatSync(full);
      if (stat.isDirectory()) {
        entries.set(`${relative}/`, 'folder');
        walk(full);
      } else {
        const hash = stat.isFile()
          ? createHash('sha256').update(readFileSync(full)).digest('hex')
          : 'not a regular file';
        entries.set(relative, `${String(stat.size)} bytes, mtime ${String(stat.mtimeMs)}, ${hash}`);
      }
    }
  };
  walk(root);
  return entries;
}

let before: Map<string, string> | undefined;

// A root hook: it runs once, before the first suite of the run.
suiteSetup(() => {
  before = snapshot(workspaceFolder);
});

suite('Restricted Mode: no writes into the workspace', function () {
  test('every file and folder of the workspace is as it was before the first suite', () => {
    assert.ok(before !== undefined, 'the root hook took no snapshot');
    assert.ok(before.has('nested.py'), JSON.stringify([...before.keys()]));
    const after = snapshot(workspaceFolder);
    const changed = [...new Set([...before.keys(), ...after.keys()])]
      .filter((key) => before?.get(key) !== after.get(key))
      .map((key) => `${key}: ${before?.get(key) ?? 'absent'} -> ${after.get(key) ?? 'absent'}`);
    assert.deepStrictEqual(changed, []);
    assert.ok(
      [...after.keys()].every((key) => key.split(/[\\/]/)[0] !== '.hearback'),
      'a .hearback folder appeared in the workspace',
    );
  });
});
