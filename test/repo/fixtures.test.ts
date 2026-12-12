// The integration workspace's copy of the engine's fixture (WP16): the VS Code tests open
// test/fixtures/workspace/retrying_client.py and run the Show commands on it, so it must be the
// file whose facts the engine's tests pin (P1-133 to P1-156, engine/tests/test_fixture_
// retrying_client.py). Only the engine's copy is the reference; this one must stay byte for byte
// the same (.gitattributes keeps both at LF on every system).
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { repoRoot } from './helpers';

const COPIES: readonly [copy: string, original: string][] = [
  ['test/fixtures/workspace/retrying_client.py', 'engine/tests/fixtures/python/retrying_client.py'],
];

describe('integration fixtures', () => {
  it.each(COPIES)('%s is a byte-identical copy of %s', (copy, original) => {
    const actual = readFileSync(path.join(repoRoot, copy));
    const expected = readFileSync(path.join(repoRoot, original));
    expect(actual.equals(expected), `${copy} differs from ${original}`).toBe(true);
    // Not empty, and LF only: a CRLF checkout of one of them would differ from the other.
    expect(expected.length).toBeGreaterThan(0);
    expect(expected.includes('\r')).toBe(false);
  });
});
