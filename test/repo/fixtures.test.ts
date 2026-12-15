// The integration workspace's copy of the engine's fixture (WP16): the VS Code tests open
// test/fixtures/workspace/retrying_client.py and run the Show commands on it, so it must be the
// file whose facts the engine's tests pin (P1-133 to P1-156, engine/tests/test_fixture_
// retrying_client.py). Only the engine's copy is the reference; this one must stay byte for byte
// the same (.gitattributes keeps both at LF on every system).
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { repoRoot } from './helpers';

interface MultiRootRepositoryFiles {
  readonly name: string;
  readonly committed: Readonly<Record<string, string>>;
  readonly edits: Readonly<Record<string, string>>;
  readonly deleted: readonly string[];
}

interface GitFixtureModule {
  readonly RETRYING_CLIENT: string;
  writeScenarioEdits(directory: string): {
    readonly directory: string;
    readonly modified: readonly string[];
    readonly untracked: readonly string[];
  };
  readonly MULTI_ROOT_REPOSITORIES: readonly MultiRootRepositoryFiles[];
  readonly MULTI_ROOT_PLAIN_FILES: Readonly<Record<string, string>>;
  multiRootChanges(repository: MultiRootRepositoryFiles): string[];
}

// Not a string literal, so TypeScript does not look for declarations of the .mjs file.
const gitFixturePath = '../../scripts/git-fixture.mjs';
const gitFixture = (await import(/* @vite-ignore */ gitFixturePath)) as GitFixtureModule;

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

describe('test/fixtures/workspace/non_ascii.py', () => {
  // navigation.test.ts (P1-102) clicks the unresolved call on line 5 and expects the editor's
  // selection at the UTF-16 column its own text gives: the line must keep characters whose UTF-8
  // bytes, code points and UTF-16 code units all count differently.
  it('keeps a call after text of 2-byte and 4-byte UTF-8 characters, with LF line ends', () => {
    const text = readFileSync(path.join(repoRoot, 'test/fixtures/workspace/non_ascii.py'), 'utf8');
    expect(text.includes('\r')).toBe(false);
    const line = text.split('\n')[4] ?? '';
    const before = line.slice(0, line.indexOf('handlers[key](größe)'));
    expect(before).toContain('Größe 😀');
    expect(before.length).toBe(31);
    expect(Array.from(before).length).toBe(30);
    expect(Buffer.byteLength(before, 'utf8')).toBe(37);
  });
});

describe('test/fixtures/workspace/nested.py', () => {
  // test/integration/nestedLens.test.ts clicks the lenses of a function nested in a function and
  // of one nested in a method, and the Restricted Mode suite (scripts/test-untrusted.mjs copies
  // the file) counts the lenses and shows its views: keep the definitions, their nesting and LF.
  it('nests weight in a function and in a method, with LF line ends', () => {
    const text = readFileSync(path.join(repoRoot, 'test/fixtures/workspace/nested.py'), 'utf8');
    expect(text.includes('\r')).toBe(false);
    const definitions = text
      .split('\n')
      .map((line, index) => [index, line] as const)
      .filter(([, line]) => /^\s*(?:def|class) /.test(line))
      .map(([index, line]) => `${String(index)} ${line.trimEnd()}`);
    expect(definitions).toEqual([
      '3 def outer(values: list[int]) -> list[int]:',
      '4     def weight(value: int) -> int:',
      '12 class Ranking:',
      '13     def ranked(self, values: list[int]) -> list[int]:',
      '14         def weight(value: int) -> int:',
      '19     def best(self, values: list[int]) -> int:',
    ]);
    // best calls ranked through self: the call graph the untrusted suite compares.
    expect(text).toContain('        return self.ranked(values)[-1]\n');
  });
});

describe('the scenario edits of the changes label (scripts/git-fixture.mjs, WP26)', () => {
  // test/changes/scenario.test.ts copies these files over the fixture repository's work tree and
  // expects exactly these edits of the committed files (P1-157).
  const directory = mkdtempSync(path.join(os.tmpdir(), 'hearback-scenario-test-'));
  const scenario = gitFixture.writeScenarioEdits(directory);
  const read = (relative: string) => readFileSync(path.join(directory, relative), 'utf8');
  // The fixture repository commits the engine's fixture itself.
  const committed = readFileSync(gitFixture.RETRYING_CLIENT, 'utf8');
  const definitions = (text: string) =>
    [...text.matchAll(/^ {4}def (\w+)\(/gm)].map((match) => match[1] ?? '');

  it('writes the edited files, and only them, outside the work tree', () => {
    expect(scenario.directory).toBe(directory);
    expect(scenario.modified).toEqual(['crlf_only.py', 'retrying_client.py']);
    expect(scenario.untracked).toEqual(['untracked_scratch.py']);
    expect(readdirSync(directory).sort()).toEqual([...scenario.modified, ...scenario.untracked]);
  });

  it('deletes _log_retry, keeps get and _send, adds refund, and reformats get only', () => {
    const edited = read('retrying_client.py');
    expect(definitions(committed)).toContain('_log_retry');
    expect(definitions(edited)).toEqual(
      definitions(committed)
        .filter((name) => name !== '_log_retry')
        .concat('refund'),
    );
    expect(edited.includes('\r')).toBe(false);
    expect(edited).toContain('        data = self._request_with_retry(\n            "GET",\n');
    expect(edited).toContain('        response = self.session.request(');
  });

  it('changes nothing but the line endings of crlf_only.py', () => {
    const edited = read('crlf_only.py');
    expect(edited).toContain('\r\n');
    expect(edited.replaceAll('\r\n', '\n').includes('\r')).toBe(false);
    expect(edited.split('\r\n').length).toBeGreaterThan(3);
  });

  it('adds a module that imports the client', () => {
    expect(read('untracked_scratch.py')).toMatch(/^from retrying_client import RetryingClient\n/);
  });

  afterAll(() => {
    rmSync(directory, { recursive: true, force: true });
  });
});

describe('the multi-root workspace of the multiroot label (scripts/git-fixture.mjs, WP26)', () => {
  // test/multiroot/workspace.test.ts expects these repositories, changes and symbols (P1-048).
  const [alpha, beta] = gitFixture.MULTI_ROOT_REPOSITORIES;
  const definitions = (text: string | undefined) =>
    [...(text ?? '').matchAll(/^(?:class|def| {4}def) (\w+)/gm)].map((match) => match[1] ?? '');

  it('has the repositories alpha and beta, and plain without Git', () => {
    expect(gitFixture.MULTI_ROOT_REPOSITORIES.map((repository) => repository.name)).toEqual([
      'alpha',
      'beta',
    ]);
    expect(Object.keys(gitFixture.MULTI_ROOT_PLAIN_FILES)).toEqual(['plain.py']);
    expect(definitions(gitFixture.MULTI_ROOT_PLAIN_FILES['plain.py'])).toEqual(['Note', 'text']);
  });

  it('lists each work tree change of a repository, and none of the other', () => {
    expect(alpha && gitFixture.multiRootChanges(alpha)).toEqual([
      'alpha_new.py added',
      'shared.py modified',
    ]);
    expect(beta && gitFixture.multiRootChanges(beta)).toEqual([
      'beta_gone.py deleted',
      'beta_only.py modified',
    ]);
  });

  it("commits the same shared.py in both, and only alpha's work tree changes it", () => {
    expect(alpha?.committed['shared.py']).toBe(beta?.committed['shared.py']);
    expect(beta?.edits['shared.py']).toBeUndefined();
    const committed = alpha?.committed['shared.py'];
    const edited = alpha?.edits['shared.py'];
    expect(definitions(committed)).toEqual(['Ledger', 'add', 'total']);
    expect(definitions(edited)).toEqual(['Ledger', 'add', 'total', 'close']);
    // add changes, total stays.
    expect(committed).toContain('return amount + 1');
    expect(edited).toContain('return amount + 2');
    expect(edited?.startsWith(committed?.replace('amount + 1', 'amount + 2') ?? '-')).toBe(true);
  });

  it("keeps alpha's new module calling Ledger.add, and beta's edit inside beta_total", () => {
    expect(alpha?.edits['alpha_new.py']).toMatch(/^from shared import Ledger\n[\s\S]*def book\(/);
    expect(alpha?.edits['alpha_new.py']).toContain('ledger.add(1)');
    expect(definitions(beta?.committed['beta_only.py'])).toEqual(['beta_total']);
    expect(definitions(beta?.edits['beta_only.py'])).toEqual(['beta_total']);
    expect(beta?.edits['beta_only.py']).not.toBe(beta?.committed['beta_only.py']);
    expect(definitions(beta?.committed['beta_gone.py'])).toEqual(['gone']);
  });

  it('writes LF-only text', () => {
    const texts = [
      ...gitFixture.MULTI_ROOT_REPOSITORIES.flatMap((repository) => [
        ...Object.values(repository.committed),
        ...Object.values(repository.edits),
      ]),
      ...Object.values(gitFixture.MULTI_ROOT_PLAIN_FILES),
    ];
    expect(texts.every((text) => text.endsWith('\n') && !text.includes('\r'))).toBe(true);
  });
});
