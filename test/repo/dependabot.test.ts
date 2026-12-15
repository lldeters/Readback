// Dependabot's version updates (owner decision D-M3-6): npm, pip and the GitHub actions, with
// commit subjects that the commit check of CI accepts (scripts/check-commits.mjs, ADR 020), and the
// engine's vendored packages left to the vendoring procedure (CLAUDE.md, ADR 007). The
// configuration arrives with the documentation lane of milestone 7; until both are merged, this
// suite is skipped.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readText, repoRoot } from './helpers';
import { isMapping, readYaml, type YamlValue } from './yamlSubset';

interface CheckCommits {
  subjectProblem(subject: string, parents: number): string | undefined;
}

// Not a string literal, so TypeScript does not look for declarations of the .mjs file.
const checkCommitsPath = '../../scripts/check-commits.mjs';
const commits = (await import(/* @vite-ignore */ checkCommitsPath)) as CheckCommits;

const FILE = '.github/dependabot.yml';
const PRESENT = existsSync(path.join(repoRoot, FILE));

/** The prefix each ecosystem's commits get: build for packages, ci for the workflows' actions. */
const PREFIXES: Readonly<Record<string, string>> = {
  'npm /': 'build',
  'pip /engine': 'build',
  'github-actions /': 'ci',
};

function text(value: YamlValue | undefined): string {
  return typeof value === 'string' ? value : '';
}

function updates(): Record<string, YamlValue>[] {
  const root = readYaml(readText(FILE));
  if (!isMapping(root) || !Array.isArray(root.updates)) {
    throw new Error(`${FILE}: no updates`);
  }
  expect(root.version).toBe('2');
  return root.updates.filter(isMapping);
}

/** The subjects Dependabot writes for an update entry, as its documentation describes them. */
function sampleSubjects(update: Record<string, YamlValue>): string[] {
  const message = isMapping(update['commit-message']) ? update['commit-message'] : {};
  const prefix = text(message.prefix);
  const development = text(message['prefix-development']) || prefix;
  // include: scope adds (deps) or (deps-dev) after the prefix.
  const scoped = (base: string, scope: string) =>
    text(message.include) === 'scope' ? `${base}(${scope})` : base;
  const subjects = [
    `${scoped(prefix, 'deps')}: bump example from 1.2.3 to 1.2.4`,
    `${scoped(prefix, 'deps')}: bump example from 1.2.3 to 1.2.4 in /engine`,
  ];
  if (update['package-ecosystem'] !== 'github-actions') {
    subjects.push(`${scoped(development, 'deps-dev')}: bump example from 1.2.3 to 2.0.0`);
  }
  for (const group of Object.keys(isMapping(update.groups) ? update.groups : {})) {
    subjects.push(
      `${scoped(prefix, 'deps')}: bump the ${group} group across 1 directory with 3 updates`,
    );
  }
  return subjects;
}

describe.skipIf(!PRESENT)(`${FILE} (D-M3-6)`, () => {
  it('updates npm, the engine requirements and the actions every week', () => {
    const entries = updates();
    expect(
      entries.map((update) => `${text(update['package-ecosystem'])} ${text(update.directory)}`),
    ).toEqual(Object.keys(PREFIXES));
    for (const update of entries) {
      const schedule = isMapping(update.schedule) ? update.schedule : {};
      expect(schedule.interval).toBe('weekly');
    }
  });

  it('writes commit subjects that the commit check accepts', () => {
    for (const update of updates()) {
      const key = `${text(update['package-ecosystem'])} ${text(update.directory)}`;
      const message = isMapping(update['commit-message']) ? update['commit-message'] : {};
      expect(message.prefix, key).toBe(PREFIXES[key]);
      expect(message.include, key).toBe('scope');
      for (const subject of sampleSubjects(update)) {
        expect(commits.subjectProblem(subject, 1), subject).toBeUndefined();
      }
    }
  });

  it('leaves the vendored engine packages to the vendoring procedure', () => {
    const vendored = [
      ...readText('engine/requirements-vendor.txt').matchAll(/^([A-Za-z0-9_.-]+)==/gm),
    ].map((match) => (match[1] ?? '').toLowerCase());
    expect(vendored.length).toBeGreaterThan(0);
    const pip = updates().find((update) => update['package-ecosystem'] === 'pip') ?? {};
    const ignored = (Array.isArray(pip.ignore) ? pip.ignore : [])
      .filter(isMapping)
      .filter((rule) => rule.versions === undefined && rule['update-types'] === undefined)
      .map((rule) => text(rule['dependency-name']).toLowerCase());
    expect(ignored).toEqual(expect.arrayContaining(vendored));
  });

  // A grouped update of the actions must not carry actions/download-artifact past the pin that the
  // plan approved: workflows.test.ts would fail and block the whole group (CLAUDE.md, ADR 020).
  it('leaves actions/download-artifact at the approved pin to updates by hand', () => {
    expect(readText('.github/workflows/release.yml')).toContain(
      'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2',
    );
    const actions =
      updates().find((update) => update['package-ecosystem'] === 'github-actions') ?? {};
    const rules = (Array.isArray(actions.ignore) ? actions.ignore : []).filter(isMapping);
    expect(rules.filter((rule) => rule['dependency-name'] === 'actions/download-artifact')).toEqual(
      [{ 'dependency-name': 'actions/download-artifact' }],
    );
  });

  // requirements-dev.txt pins coverage once per interpreter; an update of one pin alone could
  // break Python 3.10's install or the combined coverage gate (ADR 020).
  it('leaves the per-interpreter coverage pins to updates by hand', () => {
    const pins = [...readText('engine/requirements-dev.txt').matchAll(/^coverage==\S+; (.+)$/gm)];
    expect(pins.map((match) => match[1])).toEqual([
      'python_version < "3.11"',
      'python_version >= "3.11"',
    ]);
    const pip = updates().find((update) => update['package-ecosystem'] === 'pip') ?? {};
    const rules = (Array.isArray(pip.ignore) ? pip.ignore : []).filter(isMapping);
    expect(rules.filter((rule) => rule['dependency-name'] === 'coverage')).toEqual([
      { 'dependency-name': 'coverage' },
    ]);
  });
});
