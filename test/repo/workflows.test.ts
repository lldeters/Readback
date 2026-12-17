// The GitHub workflows' security rules (P1-009, P1-165, ADR 020): every action pinned by commit
// SHA with its version in a comment, minimal permissions per job, no literal tokens, id-token only
// on the two publish jobs, each in its own environment (release for the Marketplace,
// release-openvsx for Open VSX, whose job alone reads OVSX_PAT), contents: write only on the
// GitHub release, expressions reaching scripts only through env, no cache and only first-party
// actions where a job can publish or write, tools from the lockfile, release steps that fail on
// their own, a fail-closed check of both environments before either publish job (D-M7-b), the
// gates the plan puts into CI (WP27, WP29), and a VS Code download with retries in every job that
// starts VS Code. actionlint 1.7.12 lints the same files in CI.
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { asRecord, readJson, readText, repoRoot } from './helpers';
import { isMapping, readYaml, type YamlValue } from './yamlSubset';

const DIRECTORY = '.github/workflows';
const FILES = readdirSync(path.join(repoRoot, DIRECTORY)).sort();

interface Workflow {
  readonly file: string;
  readonly text: string;
  readonly root: Record<string, YamlValue>;
  readonly jobs: Record<string, Record<string, YamlValue>>;
}

function load(file: string): Workflow {
  const text = readText(`${DIRECTORY}/${file}`);
  const root = readYaml(text);
  if (!isMapping(root) || !isMapping(root.jobs)) {
    throw new Error(`${file}: no jobs`);
  }
  const jobs: Record<string, Record<string, YamlValue>> = {};
  for (const [id, job] of Object.entries(root.jobs)) {
    if (!isMapping(job)) {
      throw new Error(`${file}: job ${id} is not a mapping`);
    }
    jobs[id] = job;
  }
  return { file, text, root, jobs };
}

const WORKFLOWS = FILES.map(load);
const CI = WORKFLOWS.find(({ file }) => file === 'ci.yml');
const RELEASE = WORKFLOWS.find(({ file }) => file === 'release.yml');

function workflow(file: 'ci.yml' | 'release.yml'): Workflow {
  const found = file === 'ci.yml' ? CI : RELEASE;
  if (found === undefined) {
    throw new Error(`${DIRECTORY}/${file} is missing`);
  }
  return found;
}

/** A scalar's text; '' for null, sequences and mappings. */
function scalarText(value: YamlValue | undefined): string {
  return typeof value === 'string' ? value : '';
}

/** Every value below `value`, with its path, depth first. */
function* walk(value: YamlValue, at: string[] = []): Generator<[string[], YamlValue]> {
  yield [at, value];
  if (Array.isArray(value)) {
    for (const [index, item] of value.entries()) {
      yield* walk(item, [...at, String(index)]);
    }
  } else if (isMapping(value)) {
    for (const [key, item] of Object.entries(value)) {
      yield* walk(item, [...at, key]);
    }
  }
}

function steps(job: Record<string, YamlValue>): Record<string, YamlValue>[] {
  return Array.isArray(job.steps) ? job.steps.filter(isMapping) : [];
}

/** All run: scripts of a job, joined. */
function scripts(job: Record<string, YamlValue>): string {
  return steps(job)
    .map((step) => (typeof step.run === 'string' ? step.run : ''))
    .join('\n');
}

/** The step of `job` with this name. */
function stepNamed(
  job: Record<string, YamlValue> | undefined,
  name: string,
): Record<string, YamlValue> {
  const found = steps(job ?? {}).find((step) => step.name === name);
  if (found === undefined) {
    throw new Error(`no step ${JSON.stringify(name)}`);
  }
  return found;
}

/**
 * Runs a step's script with `bash -e`, the shell GitHub uses when a workflow names none: without
 * pipefail, so that a step must fail on its own. Returns the exit code, what it wrote to
 * $GITHUB_OUTPUT and its log (stdout, then stderr).
 */
function runStep(
  script: string,
  env: Record<string, string>,
): { status: number; output: string; log: string } {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'hearback-step-'));
  try {
    const output = path.join(directory, 'output');
    const result = spawnSync('bash', ['-e', '-c', script], {
      cwd: repoRoot,
      encoding: 'utf8',
      env: {
        PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ''}`,
        GITHUB_OUTPUT: output,
        ...env,
      },
    });
    let written = '';
    try {
      written = readFileSync(output, 'utf8');
    } catch {
      // The step wrote no output.
    }
    return {
      status: result.status ?? -1,
      output: written,
      log: `${result.stdout}${result.stderr}`,
    };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** A job's permissions as scope → level; the workflow's when the job names none. */
function permissionsOf(workflow: Workflow, job: Record<string, YamlValue>): Record<string, string> {
  const value = job.permissions ?? workflow.root.permissions;
  if (value === undefined || value === null) {
    throw new Error(`${workflow.file}: a job without permissions inherits the repository default`);
  }
  if (typeof value === 'string') {
    // read-all and write-all are never minimal.
    return { '*': value };
  }
  if (!isMapping(value)) {
    throw new Error(`${workflow.file}: permissions must be a mapping`);
  }
  return Object.fromEntries(
    Object.entries(value).map(([scope, level]) => [scope, scalarText(level)]),
  );
}

/** The write permissions the plan allows (ADR 020): file → job → scopes. */
const WRITE_PERMISSIONS: Readonly<Record<string, Readonly<Record<string, readonly string[]>>>> = {
  'release.yml': {
    'publish-marketplace': ['id-token'],
    'publish-openvsx': ['id-token'],
    'github-release': ['contents'],
  },
};

/** The publish jobs and their GitHub environments (owner decision of 2026-12-15, ADR 020). */
const PUBLISH_JOBS: Readonly<Record<string, string>> = {
  'publish-marketplace': 'release',
  'publish-openvsx': 'release-openvsx',
};

describe('workflow files', () => {
  it('are ci.yml and release.yml, as .yml', () => {
    expect(FILES).toEqual(['ci.yml', 'release.yml']);
  });

  it('parse in the subset the checks read', () => {
    for (const { file, root } of WORKFLOWS) {
      expect(Object.keys(root), file).toEqual(expect.arrayContaining(['name', 'on', 'jobs']));
    }
  });
});

describe('actions are pinned (P1-165)', () => {
  const USES_LINE = /^\s*(?:-\s+)?uses:\s*(.*)$/;
  const PINNED =
    /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)(?:\/[A-Za-z0-9_./-]+)?@([0-9a-f]{40}) # (v\d+(?:\.\d+){0,2})$/;
  const LOCAL_WORKFLOW = /^\.\/\.github\/workflows\/[a-z-]+\.yml$/;

  it('by full commit SHA with the version in a comment, or as a local workflow', () => {
    const problems: string[] = [];
    for (const { file, text } of WORKFLOWS) {
      text.split('\n').forEach((line, index) => {
        const uses = USES_LINE.exec(line)?.[1]?.trim();
        if (uses !== undefined && !PINNED.test(uses) && !LOCAL_WORKFLOW.test(uses)) {
          problems.push(`${file}:${String(index + 1)}: ${uses}`);
        }
      });
    }
    expect(problems).toEqual([]);
  });

  it('finds every uses: the parser sees, and no docker:// image', () => {
    for (const { file, text, root } of WORKFLOWS) {
      const parsed = [...walk(root)]
        .filter(([at, value]) => at.at(-1) === 'uses' && typeof value === 'string')
        .map(([, value]) => scalarText(value));
      const lines = text.split('\n').filter((line) => USES_LINE.test(line));
      expect(lines.length, file).toBe(parsed.length);
      expect(
        parsed.filter((uses) => uses.startsWith('docker://')),
        file,
      ).toEqual([]);
    }
  });

  it('with one SHA and one version per action across the workflows', () => {
    const pins = new Map<string, Set<string>>();
    for (const { text } of WORKFLOWS) {
      for (const line of text.split('\n')) {
        const match = PINNED.exec(USES_LINE.exec(line)?.[1]?.trim() ?? '');
        if (match) {
          const action = match[1] ?? '';
          pins.set(
            action,
            (pins.get(action) ?? new Set()).add(`${match[2] ?? ''} ${match[3] ?? ''}`),
          );
        }
      }
    }
    const inconsistent = [...pins].filter(([, versions]) => versions.size > 1);
    expect(inconsistent).toEqual([]);
    expect(pins.size).toBeGreaterThanOrEqual(6);
  });

  // The plan approved this exact pin. A newer version needs the owner's approval (CLAUDE.md), and
  // its pull request changes this line too; until then CI fails here. Dependabot leaves the action
  // alone (.github/dependabot.yml, checked by dependabot.test.ts).
  it('pins actions/download-artifact at v8.0.2 as the plan approved it', () => {
    expect(workflow('release.yml').text).toContain(
      'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2',
    );
  });
});

describe('permissions are minimal (P1-165)', () => {
  it('are read-only, or none, for each workflow as a whole', () => {
    for (const { file, root } of WORKFLOWS) {
      const value = root.permissions;
      expect(isMapping(value), file).toBe(true);
      for (const level of Object.values(isMapping(value) ? value : {})) {
        expect(level, file).toBe('read');
      }
    }
  });

  it('grant write access only where the plan allows it', () => {
    const writes: string[] = [];
    for (const workflow of WORKFLOWS) {
      for (const [id, job] of Object.entries(workflow.jobs)) {
        for (const [scope, level] of Object.entries(permissionsOf(workflow, job))) {
          expect(['read', 'write', 'none'], `${workflow.file} ${id} ${scope}`).toContain(level);
          if (level === 'write') {
            writes.push(`${workflow.file} ${id} ${scope}`);
          }
        }
      }
    }
    const allowed = Object.entries(WRITE_PERMISSIONS).flatMap(([file, jobs]) =>
      Object.entries(jobs).flatMap(([id, scopes]) =>
        scopes.map((scope) => `${file} ${id} ${scope}`),
      ),
    );
    expect(writes.sort()).toEqual(allowed.sort());
  });

  it('are named by every job of the release workflow, whose default is none', () => {
    const release = workflow('release.yml');
    expect(release.root.permissions).toEqual({});
    for (const [id, job] of Object.entries(release.jobs)) {
      expect(isMapping(job.permissions), id).toBe(true);
    }
  });

  it('give the reusable CI only read access', () => {
    const release = workflow('release.yml');
    const callers = Object.entries(release.jobs).filter(([, job]) => typeof job.uses === 'string');
    expect(callers.map(([id]) => id)).toEqual(['ci']);
    for (const [, job] of callers) {
      expect(job.permissions).toEqual({ contents: 'read' });
      expect(job.secrets).toBeUndefined();
    }
  });
});

describe('secrets and tokens (P1-009)', () => {
  const LITERAL_TOKENS = [
    /\bgh[pousr]_[A-Za-z0-9]{30,}/,
    /\bgithub_pat_[A-Za-z0-9_]{20,}/,
    /\bnpm_[A-Za-z0-9]{30,}/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
    /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
    /\b[a-z2-7]{52}\b/, // an Azure DevOps personal access token
    /Authorization:\s*(?:Bearer|Basic|token)\s+[A-Za-z0-9._~+/-]{8,}/i,
  ];
  const SECRET_NAME = /(?:^|[-_])(?:token|pat|password|passwd|secret|credentials?|api[-_]?key)$/i;

  it('contain no literal token', () => {
    for (const { file, text } of WORKFLOWS) {
      for (const pattern of LITERAL_TOKENS) {
        expect(pattern.test(text), `${file}: ${String(pattern)}`).toBe(false);
      }
    }
  });

  it('pass secret-like inputs and variables only as expressions', () => {
    const literal: string[] = [];
    for (const { file, root } of WORKFLOWS) {
      for (const [at, value] of walk(root)) {
        const key = at.at(-1) ?? '';
        const parent = at.at(-2) ?? '';
        if (
          ['env', 'with'].includes(parent) &&
          SECRET_NAME.test(key) &&
          // actions/checkout's switch, which every checkout sets to false.
          key !== 'persist-credentials' &&
          typeof value === 'string' &&
          !/^\$\{\{\s*(?:secrets\.[A-Z_]+|github\.token)\s*\}\}$/.test(value)
        ) {
          literal.push(`${file} ${at.join('.')}`);
        }
      }
    }
    expect(literal).toEqual([]);
  });

  it('use secrets only where the plan allows: OVSX_PAT for the first Open VSX release, the job token for the GitHub release and the environment check', () => {
    const uses: string[] = [];
    for (const { file, root } of WORKFLOWS) {
      for (const [at, value] of walk(root)) {
        if (typeof value === 'string') {
          for (const match of value.matchAll(
            /\b(secrets\.[A-Za-z_]+|github\.token|secrets:\s*inherit)/g,
          )) {
            uses.push(`${file} ${at.slice(0, 2).join('.')} ${match[1] ?? ''}`);
          }
        }
        if (at.at(-1) === 'secrets') {
          uses.push(`${file} ${at.join('.')} secrets: ${JSON.stringify(value)}`);
        }
      }
    }
    expect(uses.sort()).toEqual([
      'release.yml jobs.environments github.token',
      'release.yml jobs.github-release github.token',
      'release.yml jobs.publish-openvsx secrets.OVSX_PAT',
    ]);
  });

  // The Marketplace's policy names the environment release, so a token minted in the Open VSX job
  // is refused there; OVSX_PAT is read only from release-openvsx, in its one step.
  it('read OVSX_PAT only in the Open VSX step, in the environment release-openvsx', () => {
    const release = workflow('release.yml');
    for (const [id, job] of Object.entries(release.jobs)) {
      const text = JSON.stringify(job);
      if (text.includes('OVSX_PAT')) {
        expect(job.environment, id).toBe('release-openvsx');
      }
      if (job.environment === 'release') {
        expect(text, id).not.toMatch(/secrets\.|OVSX/);
      }
    }
    const reading = Object.entries(release.jobs).flatMap(([id, job]) =>
      steps(job)
        .filter((step) => JSON.stringify(step).includes('OVSX_PAT'))
        .map((step) => `${id}: ${scalarText(step.name)}`),
    );
    expect(reading).toEqual(['publish-openvsx: Publish to Open VSX']);
    // Not in the job's env, where every step would see it.
    const env = release.jobs['publish-openvsx']?.env;
    expect(isMapping(env) ? Object.keys(env) : []).not.toContain('OVSX_PAT');
  });

  it('never use VSCE_PAT: the Marketplace takes the OIDC token (D18)', () => {
    for (const { file, text } of WORKFLOWS) {
      expect(text, file).not.toMatch(/VSCE_PAT|\b(?:vsce|ovsx(?:@[\d.]+)?) [^\n]*(?:--pat|\s-p)\b/);
    }
  });

  it('check out without keeping credentials', () => {
    for (const { file, jobs } of WORKFLOWS) {
      for (const [id, job] of Object.entries(jobs)) {
        for (const step of steps(job).filter((item) =>
          scalarText(item.uses).startsWith('actions/checkout@'),
        )) {
          expect(
            isMapping(step.with) ? step.with['persist-credentials'] : undefined,
            `${file} ${id}`,
          ).toBe('false');
        }
      }
    }
  });
});

/**
 * The jobs that can publish or write, or read with the job token: a write permission, a secret or
 * the GitHub token.
 */
function privilegedJobs(): { readonly key: string; readonly job: Record<string, YamlValue> }[] {
  return WORKFLOWS.flatMap((workflow) =>
    Object.entries(workflow.jobs)
      .filter(
        ([, job]) =>
          Object.values(permissionsOf(workflow, job)).includes('write') ||
          /\b(?:secrets\.|github\.token\b)/.test(JSON.stringify(job)),
      )
      .map(([id, job]) => ({ key: `${workflow.file} ${id}`, job })),
  );
}

/** Every match of `pattern` in the run: scripts of the workflow's jobs. */
function inScripts(workflow: Workflow, pattern: RegExp): string[] {
  return Object.values(workflow.jobs).flatMap((job) =>
    [...scripts(job).matchAll(pattern)].map((match) => match[0]),
  );
}

/**
 * Every npx call in the workflow's run: scripts, outside comments, as its first four words (fewer if
 * its line has fewer), so that `npx --no -- <tool>` and `npx --yes <package>@<version> <command>`
 * compare exactly.
 */
function npxCalls(workflow: Workflow): string[] {
  return Object.values(workflow.jobs)
    .flatMap((job) => scripts(job).split('\n'))
    .filter((line) => !line.trim().startsWith('#'))
    .flatMap((line) => [...line.matchAll(/\bnpx\s[^\n]*/g)])
    .map((match) => match[0].trim().split(/\s+/).slice(0, 4).join(' '));
}

describe('script injection, caches and tools (ADR 020)', () => {
  it('pass expressions to run: scripts only through env', () => {
    const inline: string[] = [];
    for (const { file, jobs } of WORKFLOWS) {
      for (const [id, job] of Object.entries(jobs)) {
        for (const step of steps(job)) {
          if (scalarText(step.run).includes('${{')) {
            inline.push(`${file} ${id}: ${scalarText(step.name) || scalarText(step.run)}`);
          }
        }
      }
    }
    expect(inline).toEqual([]);
  });

  it('never let a check pass on error', () => {
    for (const { file, jobs } of WORKFLOWS) {
      for (const [id, job] of Object.entries(jobs)) {
        expect(job['continue-on-error'], `${file} ${id}`).toBeUndefined();
        for (const step of steps(job)) {
          expect(step['continue-on-error'], `${file} ${id}`).toBeUndefined();
        }
      }
    }
  });

  it('keep the jobs that can publish or write, or hold the job token, to first-party actions and no cache', () => {
    const privileged = privilegedJobs();
    expect(privileged.map(({ key }) => key)).toEqual([
      'release.yml environments',
      'release.yml publish-marketplace',
      'release.yml publish-openvsx',
      'release.yml github-release',
    ]);
    for (const { key, job } of privileged) {
      for (const step of steps(job)) {
        const uses = scalarText(step.uses);
        if (uses !== '') {
          // checkout, setup-node and download-artifact; never actions/cache.
          expect(uses, key).toMatch(/^actions\/(?:checkout|setup-node|download-artifact)@/);
        }
        expect(isMapping(step.with) ? Object.keys(step.with) : [], key).not.toContain('cache');
      }
    }
  });

  it("turn off setup-node's own npm cache in every release job", () => {
    const release = workflow('release.yml');
    const setups = Object.values(release.jobs).flatMap((job) =>
      steps(job).filter((step) => scalarText(step.uses).startsWith('actions/setup-node@')),
    );
    expect(setups).toHaveLength(5);
    for (const step of setups) {
      expect(step.with).toEqual({
        'node-version-file': '.nvmrc',
        'package-manager-cache': 'false',
      });
    }
  });

  // npx takes the word after --no for the option's value: `npx --no vsce --version` would print
  // npm's version. `--` ends npx's options, so the tool's own arguments can never reach npm.
  it("run the lockfile's tools through npx --no --, and ovsx at 1.3.0 without install scripts", () => {
    expect(npxCalls(workflow('ci.yml'))).toEqual([
      'npx --no -- vsce',
      'npx --no -- vsce',
      'npx --no -- vitest',
    ]);
    const release = workflow('release.yml');
    expect(npxCalls(release)).toEqual(['npx --no -- vsce', 'npx --yes ovsx@1.3.0 publish']);
    const ovsx = stepNamed(release.jobs['publish-openvsx'], 'Publish to Open VSX');
    expect(ovsx.env).toEqual({
      OVSX_PAT: '${{ secrets.OVSX_PAT }}',
      NPM_CONFIG_IGNORE_SCRIPTS: 'true',
    });
  });

  it('install nothing in the release but vsce from the lockfile, without install scripts', () => {
    const release = workflow('release.yml');
    expect(inScripts(release, /\b(?:npm|pnpm|yarn|pip|curl|wget)\s[^\n]*/g)).toEqual([
      'npm ci --ignore-scripts',
    ]);
    // In the Marketplace's job only: the Open VSX job installs nothing from the lockfile.
    expect(scripts(release.jobs['publish-marketplace'] ?? {})).toContain('npm ci --ignore-scripts');
  });

  it("run each registry's tool only in that registry's job", () => {
    const release = workflow('release.yml');
    const tools = Object.entries(release.jobs).map(([id, job]) => {
      const run = scripts(job);
      return [id, ['vsce', 'ovsx'].filter((tool) => new RegExp(`\\b${tool}\\b`).test(run))];
    });
    expect(Object.fromEntries(tools)).toEqual({
      check: [],
      environments: [],
      ci: [],
      'publish-marketplace': ['vsce'],
      'publish-openvsx': ['ovsx'],
      'github-release': [],
    });
  });
});

describe('triggers, environments and jobs', () => {
  it('never run on pull_request_target or workflow_run', () => {
    for (const { file, root } of WORKFLOWS) {
      const on = root.on;
      expect(isMapping(on), file).toBe(true);
      expect(Object.keys(isMapping(on) ? on : {}), file).not.toEqual(
        expect.arrayContaining(['pull_request_target']),
      );
      expect(Object.keys(isMapping(on) ? on : {}), file).not.toContain('workflow_run');
    }
  });

  it('use the environment release for the Marketplace and release-openvsx for Open VSX only', () => {
    const environments: string[] = [];
    for (const { file, jobs } of WORKFLOWS) {
      for (const [id, job] of Object.entries(jobs)) {
        if (job.environment !== undefined) {
          environments.push(`${file} ${id} ${JSON.stringify(job.environment)}`);
        }
      }
    }
    expect(environments).toEqual(
      Object.entries(PUBLISH_JOBS).map(([id, name]) => `release.yml ${id} ${JSON.stringify(name)}`),
    );
  });

  it('give every job a timeout, a runner or a reusable workflow, and a name', () => {
    for (const { file, jobs } of WORKFLOWS) {
      for (const [id, job] of Object.entries(jobs)) {
        expect(typeof job.name, `${file} ${id}`).toBe('string');
        if (typeof job.uses === 'string') {
          expect(job['runs-on'], `${file} ${id}`).toBeUndefined();
        } else {
          expect(job['runs-on'], `${file} ${id}`).toBeDefined();
          expect(job['timeout-minutes'], `${file} ${id}`).toMatch(/^\d+$/);
        }
      }
    }
  });

  it('keep the release workflow out of the CI concurrency group (names compare case-insensitively)', () => {
    const groups = WORKFLOWS.flatMap(({ file, root, jobs }) =>
      [root, ...Object.values(jobs)]
        .map((holder) => holder.concurrency)
        .filter(isMapping)
        .map((concurrency) => `${file}: ${scalarText(concurrency.group)}`),
    );
    expect(groups).toEqual([
      'ci.yml: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}',
      'release.yml: hearback-publish',
      'release.yml: hearback-publish',
    ]);
    const release = workflow('release.yml');
    for (const id of Object.keys(PUBLISH_JOBS)) {
      expect(release.jobs[id]?.concurrency, id).toEqual({
        group: 'hearback-publish',
        'cancel-in-progress': 'false',
      });
    }
  });
});

describe('the release workflow (WP29, D18)', () => {
  const release = workflow('release.yml');

  it('runs on v* tags and as a workflow_dispatch dry run', () => {
    expect(release.root.on).toEqual({ push: { tags: ['v*'] }, workflow_dispatch: null });
  });

  it('checks, packages once through ci.yml, publishes to each registry, then creates the GitHub release', () => {
    expect(Object.keys(release.jobs)).toEqual([
      'check',
      'environments',
      'ci',
      'publish-marketplace',
      'publish-openvsx',
      'github-release',
    ]);
    expect(release.jobs.ci?.uses).toBe('./.github/workflows/ci.yml');
    expect(release.jobs.ci?.needs).toBe('check');
    expect(release.jobs.ci?.with).toEqual({
      'release-ref': '${{ github.ref_name }}',
      'pre-release': "${{ needs.check.outputs.pre-release == 'true' }}",
    });
    expect(release.jobs['publish-marketplace']?.needs).toEqual(['check', 'environments', 'ci']);
    // Open VSX only after the Marketplace (two approvals, D-M7-a), and the GitHub release only
    // after both.
    expect(release.jobs['publish-openvsx']?.needs).toEqual([
      'check',
      'environments',
      'ci',
      'publish-marketplace',
    ]);
    expect(release.jobs['github-release']?.needs).toEqual([
      'check',
      'ci',
      'publish-marketplace',
      'publish-openvsx',
    ]);
  });

  it('publishes only from a v* tag, never from the dry run', () => {
    for (const id of [...Object.keys(PUBLISH_JOBS), 'github-release']) {
      expect(release.jobs[id]?.if, id).toBe(
        "github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v')",
      );
    }
    expect(release.jobs.check?.if).toBeUndefined();
    expect(release.jobs.environments?.if).toBeUndefined();
    expect(release.jobs.ci?.if).toBeUndefined();
  });

  // GitHub creates an environment that a job names when it does not exist, without reviewer or
  // tag rule, and that job then runs unapproved (ADR 020, owner decision D-M7-b).
  describe('checks both environments before either publish job (D-M7-b)', () => {
    const job = release.jobs.environments ?? {};
    const step = stepNamed(job, 'Check that both release environments exist and are protected');

    it('in a job of its own that both publish jobs need, on tag runs and dry runs', () => {
      for (const id of Object.keys(PUBLISH_JOBS)) {
        expect(release.jobs[id]?.needs, id).toContain('environments');
      }
      expect(job.needs).toBeUndefined();
      expect(job.if).toBeUndefined();
      expect(step.if).toBeUndefined();
    });

    it('with actions: read in that job alone, and never in a publish job', () => {
      expect(job.permissions).toEqual({ actions: 'read', contents: 'read' });
      const reading = WORKFLOWS.flatMap((workflow) =>
        Object.entries(workflow.jobs)
          .filter(([, other]) => 'actions' in permissionsOf(workflow, other))
          .map(([id]) => `${workflow.file} ${id}`),
      );
      expect(reading).toEqual(['release.yml environments']);
    });

    it('reads exactly the environments of the publish jobs with the job token', () => {
      expect(step.env).toEqual({
        GITHUB_TOKEN: '${{ github.token }}',
        EVENT: '${{ github.event_name }}',
      });
      const run = scalarText(step.run);
      expect(run).toContain(`args=(${Object.values(PUBLISH_JOBS).join(' ')})`);
      expect(run).toContain('node scripts/check-environments.mjs "${args[@]}"');
      expect(steps(job).map((item) => scalarText(item.uses).split('@')[0])).toEqual([
        'actions/checkout',
        'actions/setup-node',
        '',
      ]);
    });

    // Without a token the script reads nothing, so these runs stay offline; the missing token is
    // the problem they report.
    it.skipIf(process.platform === 'win32')(
      'fails every run but the dry run on a problem, and says which run it is',
      () => {
        const env = { GITHUB_REPOSITORY: 'lldeters/Readback' };
        for (const event of ['push', '', 'pull_request']) {
          const result = runStep(scalarText(step.run), { ...env, EVENT: event });
          expect(result.status, event).toBe(1);
          expect(result.log, event).toContain('check-environments: tag run:');
          expect(result.log, event).toContain('no GITHUB_TOKEN');
        }
        const dry = runStep(scalarText(step.run), { ...env, EVENT: 'workflow_dispatch' });
        expect(dry.status).toBe(0);
        expect(dry.log).toContain('check-environments: dry run:');
        expect(dry.log).toContain('check-environments: warning: no GITHUB_TOKEN');
      },
    );
  });

  it('checks the tag, the versions, the CHANGELOG and that the tag is on main', () => {
    const check = scripts(release.jobs.check ?? {});
    expect(check).toContain('node scripts/release-check.mjs');
    expect(check).toContain('--tag "$REF_NAME"');
    // Exactly, so that no condition or edit can turn the check off.
    const main = stepNamed(release.jobs.check, 'Check that the tag is on main');
    expect(main).toEqual({
      name: 'Check that the tag is on main',
      if: "github.event_name == 'push'",
      run: [
        'if ! git merge-base --is-ancestor "$GITHUB_SHA" origin/main; then',
        '  echo "::error::$GITHUB_REF_NAME ($GITHUB_SHA) is not on main; tag a commit of main."',
        '  exit 1',
        'fi',
        '',
      ].join('\n'),
    });
    const checkout = steps(release.jobs.check ?? {})[0];
    expect(isMapping(checkout?.with) ? checkout.with['fetch-depth'] : undefined).toBe('0');
  });

  it('runs every step with bash -eo pipefail (shell: bash)', () => {
    for (const { file, root } of WORKFLOWS) {
      expect(root.defaults, file).toEqual({ run: { shell: 'bash' } });
    }
  });

  // GitHub runs `bash -e` when a workflow names no shell; the steps that decide what is
  // published must fail on their own even then (ADR 020).
  it.skipIf(process.platform === 'win32')(
    'fails the check step on its own when the check fails, with no outputs',
    () => {
      const check = stepNamed(
        release.jobs.check,
        'Check the versions, the CHANGELOG and, for a tag, the tag',
      );
      const result = runStep(scalarText(check.run), { EVENT: 'push', REF_NAME: 'v999.0.0' });
      expect(result.status).not.toBe(0);
      expect(result.output).toBe('');
    },
  );

  it.skipIf(process.platform === 'win32')(
    'publishes and releases only with a pre-release output of true or false',
    () => {
      for (const id of [...Object.keys(PUBLISH_JOBS), 'github-release']) {
        const job = release.jobs[id];
        const guard = stepNamed(job, "Require the check job's pre-release output");
        expect(steps(job ?? {}).indexOf(guard), id).toBe(0);
        for (const value of ['', 'True', 'yes', 'true\nfalse']) {
          expect(
            runStep(scalarText(guard.run), { PRE_RELEASE: value }).status,
            `${id} ${value}`,
          ).toBe(1);
        }
        for (const value of ['true', 'false']) {
          expect(
            runStep(scalarText(guard.run), { PRE_RELEASE: value }).status,
            `${id} ${value}`,
          ).toBe(0);
        }
      }
    },
  );

  it('shows the release notes for review before the deployment is approved', () => {
    const check = release.jobs.check ?? {};
    const notes = steps(check).find(
      (step) => typeof step.run === 'string' && step.run.includes('node scripts/release-notes.mjs'),
    );
    expect(notes?.run).toContain('} >> "$GITHUB_STEP_SUMMARY"');
    expect(isMapping(notes?.env) ? notes.env.TAG : undefined).toBe(
      '${{ steps.check.outputs.tag }}',
    );
    expect(isMapping(check.outputs) ? Object.keys(check.outputs) : []).toEqual([
      'name',
      'version',
      'pre-release',
    ]);
  });

  it('verifies the SHA-256 twice in each publish job before it publishes with Trusted Publishing', () => {
    const commands: Record<string, string> = {
      'publish-marketplace': 'args=(publish --packagePath "release/$VSIX" --oidc --skip-duplicate)',
      'publish-openvsx': 'npx --yes ovsx@1.3.0 publish "release/$VSIX" --skip-duplicate',
    };
    for (const [id, command] of Object.entries(commands)) {
      const publish = scripts(release.jobs[id] ?? {});
      const sums = publish.indexOf('sha256sum --check --strict SHA256SUMS');
      const recorded = publish.indexOf('[ "$actual" != "$SHA256" ]');
      expect(sums, id).toBeGreaterThanOrEqual(0);
      expect(recorded, id).toBeGreaterThan(sums);
      expect(publish.indexOf(command), id).toBeGreaterThan(recorded);
      const env = release.jobs[id]?.env;
      expect(isMapping(env) ? env.SHA256 : undefined, id).toBe('${{ needs.ci.outputs.sha256 }}');
    }
    expect(scripts(release.jobs['publish-marketplace'] ?? {})).toContain('args+=(--pre-release)');
  });

  it('creates a GitHub release from the tag with the VSIX and SHA256SUMS', () => {
    const github = scripts(release.jobs['github-release'] ?? {});
    expect(github).toContain('sha256sum --check --strict SHA256SUMS');
    expect(github).toContain('node scripts/release-notes.mjs --checksums release/SHA256SUMS');
    expect(github).toContain('release create "$TAG" --verify-tag');
    expect(github).toContain('args+=(--prerelease)');
    expect(github).toContain('gh "${args[@]}" "release/$VSIX" release/SHA256SUMS');
  });
});

/** A command that starts VS Code itself; `.vscode-test/` paths do not count. */
const STARTS_VSCODE = /(?<![\w./-])vscode-test\b|\bscripts\/test-untrusted\.mjs\b/;

/** Whether `command` runs one of `names` through `npm run <name>` or `npm test`. */
function callsScript(command: string, names: ReadonlySet<string>): boolean {
  return [...command.matchAll(/\bnpm (?:run )?([\w:-]+)/g)].some((match) =>
    names.has(match[1] ?? ''),
  );
}

/**
 * The npm scripts that start VS Code: they run vscode-test or scripts/test-untrusted.mjs, or
 * another such script (`npm test` runs `npm run test:integration`).
 */
function vscodeScripts(): ReadonlySet<string> {
  const scripts = Object.entries(asRecord(asRecord(readJson('package.json')).scripts)).map(
    ([name, command]) => [name, String(command)] as const,
  );
  const found = new Set<string>();
  let grew: boolean;
  do {
    grew = false;
    for (const [name, command] of scripts) {
      if (!found.has(name) && (STARTS_VSCODE.test(command) || callsScript(command, found))) {
        found.add(name);
        grew = true;
      }
    }
  } while (grew);
  return found;
}

const VSCODE_SCRIPTS = vscodeScripts();

/** Whether a run: script starts VS Code, directly or through an npm script. */
function startsVSCode(run: string): boolean {
  return STARTS_VSCODE.test(run) || callsScript(run, VSCODE_SCRIPTS);
}

/** The step that downloads VS Code with retries (scripts/download-vscode.mjs). */
const DOWNLOAD_STEP = {
  name: 'Download VS Code (up to four attempts)',
  run: 'node scripts/download-vscode.mjs',
};

describe('the CI gates (WP27)', () => {
  const ci = workflow('ci.yml');

  it('can be called by the release with release-ref and pre-release, and reports the VSIX', () => {
    const on = ci.root.on;
    const call = isMapping(on) && isMapping(on.workflow_call) ? on.workflow_call : {};
    const inputs = isMapping(call.inputs) ? call.inputs : {};
    expect(Object.keys(inputs)).toEqual(['release-ref', 'pre-release']);
    expect(isMapping(inputs['release-ref']) ? inputs['release-ref'].type : undefined).toBe(
      'string',
    );
    expect(isMapping(inputs['pre-release']) ? inputs['pre-release'].type : undefined).toBe(
      'boolean',
    );
    expect(Object.keys(isMapping(call.outputs) ? call.outputs : {})).toEqual([
      'artifact',
      'vsix',
      'sha256',
    ]);
    expect(isMapping(on) ? Object.keys(on) : []).toEqual(['push', 'pull_request', 'workflow_call']);
    // A push to one of Dependabot's branches runs nothing: its pull request runs CI once.
    const push = isMapping(on) ? on.push : undefined;
    expect(isMapping(push) ? push.branches : undefined).toEqual(['**', '!dependabot/**']);
  });

  it('keeps every artifact of a release run for 35 days', () => {
    expect(isMapping(ci.root.env) ? ci.root.env.RETENTION_DAYS : undefined).toBe(
      "${{ inputs.release-ref != '' && 35 || 14 }}",
    );
    const uploads = Object.values(ci.jobs).flatMap((job) =>
      steps(job).filter((step) => scalarText(step.uses).startsWith('actions/upload-artifact@')),
    );
    expect(uploads.length).toBe(3);
    for (const step of uploads) {
      expect(isMapping(step.with) ? step.with['retention-days'] : undefined).toBe(
        '${{ env.RETENTION_DAYS }}',
      );
    }
  });

  it('has the jobs the plan names', () => {
    expect(Object.keys(ci.jobs)).toEqual([
      'lint',
      'workflows',
      'commits',
      'unit',
      'perf',
      'perf-vscode',
      'engine',
      'engine-perf',
      'coverage',
      'integration',
      'untrusted',
      'a11y',
      'package',
    ]);
  });

  it('combines the engine coverage of 3.10 and 3.15 and gates python_analysis at 85 % (P1-132)', () => {
    const coverage = scripts(ci.jobs.coverage ?? {});
    expect(coverage).toContain('python3.10 -m coverage run --parallel-mode -m pytest');
    expect(coverage).toContain('python3.15 -m coverage run --parallel-mode -m pytest');
    expect(coverage).toContain('python3.15 -m coverage combine');
    expect(coverage).toMatch(
      /coverage report --include='hearback_engine\/python_analysis\/\*' \\\n\s+--fail-under=85/,
    );
    // The per-run gate stays: each engine job's pytest --cov reaches fail_under on its own.
    expect(scripts(ci.jobs.engine ?? {})).toContain('python -m pytest --cov');
    expect(readText('engine/pyproject.toml')).toMatch(/^fail_under = 85$/m);
  });

  it('lints the workflows with the checksum-verified actionlint 1.7.12', () => {
    const job = ci.jobs.workflows ?? {};
    expect(job.env).toEqual({
      ACTIONLINT_VERSION: '1.7.12',
      ACTIONLINT_SHA256: '8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8',
    });
    const run = scripts(job);
    expect(run.indexOf('sha256sum --check --strict')).toBeLessThan(run.indexOf('tar -xzf'));
    expect(run).toContain('"$RUNNER_TEMP/actionlint" -color');
  });

  it('checks the commit subjects of pushes and pull requests (P1-009)', () => {
    const job = ci.jobs.commits ?? {};
    expect(job.if).toBe(
      "github.event_name == 'pull_request' || (github.event_name == 'push' && startsWith(github.ref, 'refs/heads/'))",
    );
    const run = scripts(job);
    expect(run).toContain(
      'git log --format=\'%H%x09%P%x09%s\' "${range[@]}" | node scripts/check-commits.mjs',
    );
    // --exclude names refs as --remotes lists them; a refs/remotes/ prefix would match nothing.
    expect(run).toContain(
      'range=("$AFTER" --not --exclude=origin/HEAD --exclude="origin/$BRANCH" --remotes=origin)',
    );
  });

  it('runs the layout gate on Linux and reports it on Windows (P1-131)', () => {
    const job = ci.jobs.perf ?? {};
    const strategy = job.strategy;
    const matrix = isMapping(strategy) ? strategy.matrix : undefined;
    expect(isMapping(matrix) ? matrix.os : undefined).toEqual(['ubuntu-latest', 'windows-latest']);
    expect(scripts(job)).toContain('npm run test:perf');
    // The tests gate on process.platform themselves; a gate that only reports is never wanted.
    expect(readText('webview/test/perf/layout.perf.test.ts')).toContain(
      "const GATED = PLATFORM === 'linux';",
    );
  });

  it('runs the layout gate in VS Code on ubuntu-latest with the production bundles (P1-131)', () => {
    const job = ci.jobs['perf-vscode'] ?? {};
    expect(job['runs-on']).toBe('ubuntu-latest');
    expect(job.env).toEqual({ VSCODE_TEST_VERSION: 'stable' });
    // The integration job's actions at the same pins; it needs no Python, since it shows
    // documents without the engine.
    const uses = steps(job)
      .map((step) => scalarText(step.uses))
      .filter((used) => used !== '');
    const integration = steps(ci.jobs.integration ?? {}).map((step) => scalarText(step.uses));
    for (const used of uses) {
      expect(integration).toContain(used);
    }
    expect(uses.some((used) => used.startsWith('actions/setup-python@'))).toBe(false);
    expect(stepNamed(job, 'Layout gate in VS Code (virtual display)').run).toBe(
      'xvfb-run -a npm run test:perf:vscode',
    );
    expect(readText('package.json')).toContain(
      '"test:perf:vscode": "node esbuild.mjs --tests --production && vscode-test --label perf"',
    );
    // The label runs only when asked for by name, and the integration label leaves its file out.
    const config = readText('.vscode-test.mjs');
    expect(config).toContain("...(labels.includes('perf') ? perf() : []),");
    expect(config).toContain("files: 'out/test/integration/**/!(layoutPerf).test.js',");
    expect(config).toContain("files: 'out/test/integration/layoutPerf.test.js',");
    const gate = readText('test/integration/layoutPerf.test.ts');
    expect(gate).toContain('const LAYOUT_LIMIT_MS = 2000;');
    expect(gate).toContain('const LONG_TASK_LIMIT_MS = 200;');
    // Each gated benchmark is the best of up to three rounds, as in the Node gate, after an
    // untimed warm-up, and the suite refuses to measure anything but the production bundles.
    expect(gate).toContain('const ROUNDS = 3;');
    expect(gate).toContain('  for (const document of WARM_UPS) {');
    expect(gate).toContain('  assertProductionBundles();');
  });

  it('refuses a stray .only on CI and a run without tests in both VS Code runners', () => {
    // Both runners create Mocha themselves, so the command line's defaults never reach them. A
    // label written as mocha: { ui: 'tdd', timeout } would run without forbidOnly and failZero.
    const config = readText('.vscode-test.mjs');
    const options = [...config.matchAll(/\bmocha:\s*([^,\n]*)/g)].map((match) => match[1]);
    // The integration label, the labels of withGit() (changes, multiroot) and perf.
    expect(options).toHaveLength(3);
    for (const option of options) {
      expect(option).toMatch(/^mochaOptions\(\d+\)$/);
    }
    expect(config).toContain("const ci = process.env.CI === 'true';");
    expect(config).toContain('...(ci ? { forbidOnly: true } : {}),');
    expect(config).toContain('...(filtered ? {} : { failZero: true }),');
    const untrusted = readText('test/untrusted/index.ts');
    expect(untrusted).toContain("forbidOnly: process.env.CI === 'true',");
    expect(untrusted).toContain('failZero: true,');
    // npm run lint catches one locally, after chained modifiers such as it.skipIf(x) too.
    expect(readText('eslint.config.mjs')).toContain(
      "'no-restricted-properties': ['error', { property: 'only', message: NO_ONLY }],",
    );
  });

  it("gates the engine's analysis budget on Linux and reports it on Windows, with Python 3.10 and 3.15 (P1-130)", () => {
    const job = ci.jobs['engine-perf'] ?? {};
    expect(job['runs-on']).toBe('${{ matrix.os }}');
    const strategy = job.strategy;
    const matrix = isMapping(strategy) ? strategy.matrix : undefined;
    expect(isMapping(matrix) ? matrix.os : undefined).toEqual(['ubuntu-latest', 'windows-latest']);
    expect(isMapping(matrix) ? matrix.python : undefined).toEqual(['3.10', '3.15']);
    // The engine job's setup: the same actions at the same pins, the same install and vendoring.
    const uses = (id: string) =>
      steps(ci.jobs[id] ?? {})
        .map((step) => scalarText(step.uses))
        .filter((used) => used !== '');
    expect(uses('engine-perf')).toEqual(uses('engine'));
    const run = scripts(job);
    for (const fragment of [
      'python -m pip install -r engine/requirements-dev.txt',
      'python scripts/vendor_engine.py',
      'python scripts/vendor_engine.py --check',
    ]) {
      expect(scripts(ci.jobs.engine ?? {})).toContain(fragment);
      expect(run).toContain(fragment);
    }
    const pytest = stepNamed(job, 'pytest -m perf');
    expect(pytest['working-directory']).toBe('engine');
    expect(pytest.run).toBe('python -m pytest -m perf');
    // The tests the job runs, and the script that runs them locally.
    expect(readText('engine/pyproject.toml')).toContain('"-m", "not perf"');
    // The budget, its rounds (the plan's perf job: up to three) and the systems it gates on; the
    // test gates on sys.platform itself, like the Node layout gate.
    const budget = readText('engine/tests/perf/test_analysis_budget.py');
    expect(budget).toContain('BUDGET_MS: Final = 300.0');
    expect(budget).toContain('ROUNDS: Final = 3');
    expect(budget).toContain('ENFORCED: Final = sys.platform == "linux"');
    expect(readText('package.json')).toContain(
      '"test:engine:perf": "node scripts/python.mjs -m pytest engine -m perf"',
    );
  });

  // test-electron looks the version up once, without retrying a failed connection, which failed a
  // job on a cold cache; the download step retries, so every OS of each matrix runs it.
  it('downloads VS Code with retries after its cache step and before VS Code starts', () => {
    expect([...VSCODE_SCRIPTS].sort()).toEqual([
      'test',
      'test:integration',
      'test:perf:vscode',
      'test:untrusted',
    ]);
    const starting = WORKFLOWS.flatMap((workflow) =>
      Object.entries(workflow.jobs)
        .filter(([, job]) => steps(job).some((step) => startsVSCode(scalarText(step.run))))
        .map(([id, job]) => ({ key: `${workflow.file} ${id}`, job })),
    );
    expect(starting.map(({ key }) => key)).toEqual([
      'ci.yml perf-vscode',
      'ci.yml integration',
      'ci.yml untrusted',
    ]);
    for (const { key, job } of starting) {
      const list = steps(job);
      const cache = list.findIndex((step) => step.name === 'Cache the VS Code download');
      const download = list.findIndex((step) => step.name === DOWNLOAD_STEP.name);
      const first = list.findIndex((step) => startsVSCode(scalarText(step.run)));
      expect(cache, key).toBeGreaterThan(0);
      expect(isMapping(list[cache]?.with) ? list[cache].with.path : undefined, key).toBe(
        '.vscode-test/vscode-*',
      );
      expect(download, key).toBe(cache + 1);
      // No condition and no env of its own: it runs on every OS with the job's version.
      expect(list[download], key).toEqual(DOWNLOAD_STEP);
      expect(isMapping(job.env) ? job.env.VSCODE_TEST_VERSION : undefined, key).toBeDefined();
      expect(first, key).toBeGreaterThan(download);
    }
    const runs = WORKFLOWS.flatMap(({ jobs }) =>
      Object.values(jobs).flatMap((job) =>
        steps(job).filter((step) => scalarText(step.run).includes('download-vscode')),
      ),
    );
    expect(runs).toHaveLength(starting.length);
  });

  it('runs Restricted Mode on Linux and macOS', () => {
    const strategy = ci.jobs.untrusted?.strategy;
    const matrix = isMapping(strategy) ? strategy.matrix : undefined;
    expect(isMapping(matrix) ? matrix.os : undefined).toEqual(['ubuntu-latest', 'macos-latest']);
  });

  it('runs the High Contrast and keyboard check on Linux and keeps its report (D-M4-9)', () => {
    const job = ci.jobs.a11y ?? {};
    expect(job['runs-on']).toBe('ubuntu-latest');
    const run = scripts(job);
    expect(run.indexOf('npm run build')).toBeLessThan(run.indexOf('npm run check:a11y'));
    expect(run).toContain('npm run check:a11y -- --shots a11y-report');
    const upload = steps(job).find((step) =>
      scalarText(step.uses).startsWith('actions/upload-artifact@'),
    );
    expect(upload?.if).toBe('always()');
  });

  it('packages <name>-<version>.vsix with SHA256SUMS and checks what it holds (P1-008, P1-161, P1-167)', () => {
    const run = scripts(ci.jobs.package ?? {});
    for (const fragment of [
      'echo "vsix=$name-$version.vsix"',
      'args=(package --no-dependencies --out "$VSIX")',
      'args+=(--githubBranch "$RELEASE_REF")',
      'sha256sum "$VSIX" > SHA256SUMS',
      'node scripts/release-check.mjs "${args[@]}"',
      'cmp "node_modules/elkjs/$file" "$shipped"',
      'budget=12000000',
      'if [ "$count" -gt 2000 ]; then',
      'python scripts/vendor_engine.py --check --vendor-dir vsix/extension/engine/vendor',
    ]) {
      expect(run).toContain(fragment);
    }
  });

  it('expects media, the rules schema and elkjs in the VSIX', () => {
    const run = scripts(ci.jobs.package ?? {});
    expect(run).toMatch(
      /find engine\/run_engine\.py engine\/hearback_engine engine\/vendor media -type f/,
    );
    for (const file of [
      'shared/side-effect-rules.schema.json',
      'dist/webview/elkjs/elk.bundled.js',
      'dist/webview/elkjs/LICENSE.md',
      'media/hearback-activitybar.svg',
    ]) {
      expect(run).toContain(file);
    }
    // The extension icon comes through media/; a release requires it (release-check.mjs), but no
    // run of a branch without it fails for it.
    expect(run).not.toContain('media/icon.png');
  });
});
