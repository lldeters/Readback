// The VS Code versions CI tests the extension on: the engines.vscode minimum and the current
// release, for the integration labels and for Restricted Mode alike (P1-013, P1-051, P1-126). The
// workflow is read as text, job by job; ci.yml keeps each matrix list on one line.
import { describe, expect, it } from 'vitest';
import { asRecord, readJson, readText } from './helpers';

const workflow = readText('.github/workflows/ci.yml').split(/\r?\n/);

/** The lines of one job of ci.yml: from `  <name>:` up to the next job or top-level key. */
function job(name: string): string[] {
  const start = workflow.indexOf(`  ${name}:`);
  expect(start, `the job ${name}`).toBeGreaterThan(0);
  const end = workflow.findIndex((line, index) => index > start && /^ {0,2}\S/.test(line));
  return workflow.slice(start, end < 0 ? undefined : end);
}

/** The values of the job's `vscode:` matrix list. */
function versions(lines: readonly string[]): string[] {
  const found = lines.map((line) => /^ {8}vscode: \[(.*)\]$/.exec(line)?.[1]).filter(Boolean);
  expect(found, 'one vscode matrix list').toHaveLength(1);
  return (found[0] ?? '').split(',').map((value) => value.trim().replace(/^'(.*)'$/, '$1'));
}

describe('CI', () => {
  const engines = String(asRecord(asRecord(readJson('package.json')).engines).vscode);

  it('runs the integration tests on the engines.vscode minimum and on stable', () => {
    const minimum = /^\^(\d+\.\d+)\.0$/.exec(engines)?.[1];
    expect(minimum, engines).toBeDefined();
    const [pinned, latest, ...rest] = versions(job('integration'));
    expect(pinned).toMatch(new RegExp(`^${(minimum ?? '').replace('.', '\\.')}\\.\\d+$`));
    expect([latest, ...rest]).toEqual(['stable']);
  });

  it('runs the Restricted Mode tests on the same versions as the integration tests', () => {
    expect(versions(job('untrusted'))).toEqual(versions(job('integration')));
  });

  it.each(['integration', 'untrusted'])(
    "has the %s job test the matrix's version and cache each version's download apart",
    (name) => {
      const lines = job(name);
      expect(lines).toContain('      VSCODE_TEST_VERSION: ${{ matrix.vscode }}');
      const keys = lines.filter((line) => line.trimStart().startsWith('key: vscode-test-'));
      expect(keys).toEqual([
        '          key: vscode-test-${{ runner.os }}-${{ matrix.vscode }}-${{ steps.vscode-cache.outputs.suffix }}',
      ]);
    },
  );
});
