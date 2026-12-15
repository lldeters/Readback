// The manifest's when and enablement clauses as the VS Code under test parses them: the repository
// test (test/repo/manifest.test.ts) checks their text, this one that the editor reads them. VS Code
// drops a clause that it cannot parse, and the entry then shows everywhere, so a broken stub check
// would put the Hearback submenu on every file (D20). CI runs it on the minimum version (1.105.1)
// and on stable.
import * as assert from 'node:assert';
import { command, extension } from './helpers';

/** A problem that VS Code's _validateWhenClauses reports for a clause. */
interface WhenClauseProblem {
  readonly errorMessage: string;
  readonly offset: number;
  readonly length: number;
}

/** Every when and enablement clause below a part of the manifest, with the path to it. */
function clauses(
  value: unknown,
  where: string,
  found: [string, string][] = [],
): [string, string][] {
  if (Array.isArray(value)) {
    value.forEach((item, index) => {
      clauses(item, `${where}[${String(index)}]`, found);
    });
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      if ((key === 'when' || key === 'enablement') && typeof item === 'string') {
        found.push([`${where}.${key}`, item]);
      } else {
        clauses(item, `${where}.${key}`, found);
      }
    }
  }
  return found;
}

suite('Manifest', () => {
  test('VS Code parses every when and enablement clause, the stub check too (D20)', async () => {
    const { contributes } = extension().packageJSON as { contributes: unknown };
    const found = clauses(contributes, 'contributes');
    assert.ok(
      found.some(([, clause]) => clause.includes('!(resourceExtname =~ /^\\.pyi$/i)')),
      'the menus check for stub files',
    );
    // The validator of VS Code's own extension-editing extension, a command of the extension host
    // that parses strictly (no recovery from a malformed regular expression). The unclosed group
    // at the end shows that it reports at all.
    const unclosed = '!(resourceExtname =~ /^\\.pyi$/i';
    const problems = await command<WhenClauseProblem[][]>('_validateWhenClauses', [
      ...found.map(([, clause]) => clause),
      unclosed,
    ]);
    assert.strictEqual(problems.length, found.length + 1);
    assert.notDeepStrictEqual(problems[found.length] ?? [], [], 'a problem for the unclosed group');
    assert.deepStrictEqual(
      found.flatMap(([where, clause], index) =>
        (problems[index] ?? []).map((problem) => `${where} (${clause}): ${problem.errorMessage}`),
      ),
      [],
    );
  });
});
