// The release-check self-tests (WP29) and the tests of the other CI scripts: commit subjects
// (scripts/check-commits.mjs), release checks (scripts/release-check.mjs), release notes
// (scripts/release-notes.mjs) and the release environments (scripts/check-environments.mjs),
// against synthetic repositories, manifests and REST API answers.
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { readText, repoRoot } from './helpers';

interface Result {
  readonly code: number;
  readonly out: string[];
  readonly err: string[];
}

interface Manifest {
  readonly name: string;
  readonly publisher: string;
  readonly version: string;
  readonly repository: string;
  readonly engine: string;
  readonly extensionKind: string[];
  readonly icon: string | undefined;
}

/** The parts of the scripts' API the tests use; the scripts are plain JavaScript. */
interface CheckCommits {
  readonly TYPES: readonly string[];
  subjectProblem(subject: string, parents: number): string | undefined;
  checkLog(text: string, options?: { annotate?: boolean }): Result;
}

interface ReleaseCheck {
  readonly CHANGE_TYPES: readonly string[];
  readonly ICON_MIN_PIXELS: number;
  pngSize(bytes: Buffer): { width: number; height: number } | undefined;
  iconProblems(icon: string | undefined, read: (relative: string) => Buffer | undefined): string[];
  readManifestFields(json: unknown): Manifest;
  versionProblems(version: string, engineInit: string, pyproject: string): string[];
  tagProblems(tag: string, version: string): string[];
  hasEntries(body: string): boolean;
  changelogProblems(
    changelog: string,
    version: string,
    context: { repository: string; exists: (relative: string) => boolean },
  ): string[];
  vsixManifestProblems(
    xml: string,
    manifest: Manifest,
    context: { preRelease: boolean; exists: (relative: string) => boolean },
  ): string[];
  run(argv: readonly string[], environment?: { annotate?: boolean }): Result;
}

interface ReleaseNotes {
  releaseBody(
    changelog: string,
    version: string,
    context: { repository: string; tag: string },
  ): string | undefined;
  unwrap(markdown: string): string;
  releaseNotes(body: string, checksums: string | undefined): string;
  run(argv: readonly string[]): { code: number; out: string; err: string[] };
}

/** An answer of the fake REST API: its status and JSON body, or a failed request. */
interface ApiAnswer {
  readonly status?: number;
  readonly body?: unknown;
  readonly fails?: string;
}

type Fetch = (
  url: string,
  init: { headers: Record<string, string>; signal?: AbortSignal },
) => Promise<{ status: number; json(): Promise<unknown> }>;

interface CheckEnvironments {
  readonly TAG_POLICY: string;
  readonly API_VERSION: string;
  reviewerCount(environment: Record<string, unknown>): number;
  environmentProblems(name: string, environment: unknown): string[];
  environmentWarnings(name: string, environment: unknown): string[];
  policyProblems(name: string, policies: readonly unknown[]): string[];
  run(
    argv: readonly string[],
    environment: Record<string, string | undefined>,
    fetch?: Fetch,
  ): Promise<Result>;
}

// Not string literals, so TypeScript does not look for declarations of the .mjs files.
const checkCommitsPath = '../../scripts/check-commits.mjs';
const releaseCheckPath = '../../scripts/release-check.mjs';
const releaseNotesPath = '../../scripts/release-notes.mjs';
const checkEnvironmentsPath = '../../scripts/check-environments.mjs';
const commits = (await import(/* @vite-ignore */ checkCommitsPath)) as CheckCommits;
const release = (await import(/* @vite-ignore */ releaseCheckPath)) as ReleaseCheck;
const notes = (await import(/* @vite-ignore */ releaseNotesPath)) as ReleaseNotes;
const environments = (await import(/* @vite-ignore */ checkEnvironmentsPath)) as CheckEnvironments;

const REPOSITORY = 'https://github.com/lldeters/Readback';
const temporary: string[] = [];

afterAll(() => {
  for (const directory of temporary) {
    rmSync(directory, { recursive: true, force: true });
  }
});

const CHANGELOG = `# Changelog

Intro with a [link](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

## [0.2.0] - 2027-01-15

### Added

- A new view, described in [ADR 020](docs/adr/020-release-and-publishing.md).

### Changed

- Faster layouts, see the
  [architecture](docs/architecture.md#webview).

### Security

- Safer exports.

## [0.1.0] - 2026-12-20

### Added

- The first release.

[Unreleased]: ${REPOSITORY}/compare/v0.2.0...HEAD
[0.2.0]: ${REPOSITORY}/compare/v0.1.0...v0.2.0
[0.1.0]: ${REPOSITORY}/releases/tag/v0.1.0
`;

const EXISTING = new Set(['docs/adr/020-release-and-publishing.md', 'docs/architecture.md']);
const context = { repository: REPOSITORY, exists: (file: string) => EXISTING.has(file) };

function changelogProblems(changelog: string, version = '0.2.0'): string[] {
  return release.changelogProblems(changelog, version, context);
}

const MANIFEST: Manifest = {
  name: 'hearback',
  publisher: 'lldeters',
  version: '0.1.0',
  repository: REPOSITORY,
  engine: '^1.105.0',
  extensionKind: ['workspace'],
  icon: undefined,
};

function vsixManifest(options: { preRelease?: boolean; version?: string; icon?: string } = {}) {
  const preRelease =
    options.preRelease === false
      ? ''
      : '<Property Id="Microsoft.VisualStudio.Code.PreRelease" Value="true" />';
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011">
  <Metadata>
    <Identity Language="en-US" Id="hearback" Version="${options.version ?? '0.1.0'}" Publisher="lldeters" />
    <DisplayName>Hearback &amp; more</DisplayName>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="^1.105.0" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="workspace" />
      ${preRelease}
    </Properties>
    ${options.icon === undefined ? '' : `<Icon>${options.icon}</Icon>`}
  </Metadata>
</PackageManifest>`;
}

/** The start of a PNG file: its signature and IHDR chunk (RGBA, 8 bits), without image data. */
function pngHeader(width: number, height: number): Buffer {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'latin1');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  header.writeUInt8(8, 24);
  header.writeUInt8(6, 25);
  return header;
}

/** A synthetic repository root with the files release-check reads. */
function fakeRepository(
  options: {
    version?: string;
    engineVersion?: string;
    changelog?: string;
    icon?: string | null;
    iconBytes?: Buffer;
  } = {},
): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'hearback-release-'));
  temporary.push(root);
  const version = options.version ?? '0.2.0';
  mkdirSync(path.join(root, 'engine', 'hearback_engine'), { recursive: true });
  mkdirSync(path.join(root, 'docs', 'adr'), { recursive: true });
  mkdirSync(path.join(root, 'media'), { recursive: true });
  const icon = options.icon === undefined ? 'media/icon.png' : options.icon;
  writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      name: 'hearback',
      publisher: 'lldeters',
      version,
      repository: { type: 'git', url: `${REPOSITORY}.git` },
      engines: { vscode: '^1.105.0' },
      extensionKind: ['workspace'],
      ...(icon === null ? {} : { icon }),
    }),
  );
  writeFileSync(path.join(root, 'media', 'icon.png'), options.iconBytes ?? pngHeader(256, 256));
  writeFileSync(
    path.join(root, 'engine', 'hearback_engine', '__init__.py'),
    `ENGINE_VERSION = "${options.engineVersion ?? version}"\n`,
  );
  writeFileSync(
    path.join(root, 'engine', 'pyproject.toml'),
    `[project]\nname = "hearback-engine"\nversion = "${version}"\ndependencies = []\n`,
  );
  writeFileSync(path.join(root, 'CHANGELOG.md'), options.changelog ?? CHANGELOG);
  writeFileSync(path.join(root, 'docs', 'adr', '020-release-and-publishing.md'), '# ADR 020\n');
  writeFileSync(path.join(root, 'docs', 'architecture.md'), '# Architecture\n');
  return root;
}

describe('scripts/check-commits.mjs (P1-009)', () => {
  it.each([
    'feat: add the module graph',
    'fix(engine): keep the cache bounded',
    'docs(adr): record the release workflow',
    'test(repo): check workflow pins',
    'refactor!: drop the old protocol',
    'feat(webview)!: new layout options',
    'build(deps): bump elkjs from 0.12.1 to 0.12.2',
    'build(deps-dev): bump vitest from 5.0.5 to 5.0.6 in the npm group',
    'ci(deps): bump actions/checkout from 7.0.1 to 7.0.2',
    'chore: tidy up',
    'revert: feat: add the module graph',
    'Revert "feat: add the module graph"',
    // git 2.43 and newer, reverting a revert.
    'Reapply "feat: add the module graph"',
    'Revert "Revert "feat: add the module graph""',
    // Dependabot's grouped updates.
    'build(deps): bump the npm-minor-and-patch group across 1 directory with 3 updates',
    'ci(deps): bump the actions-minor-and-patch group with 2 updates',
  ])('accepts %j', (subject) => {
    expect(commits.subjectProblem(subject, 1)).toBeUndefined();
  });

  it.each([
    'Update README',
    'feat add the module graph',
    'feat:add the module graph',
    'feat: ',
    'Feat: add the module graph',
    'feature: add the module graph',
    'feat(Engine): upper-case scope',
    'feat(): empty scope',
    'fixup! feat: add the module graph',
    'squash! fix: something',
    'WIP',
    'Reapply feat: add the module graph',
    'Revert ""',
  ])('rejects %j', (subject) => {
    expect(commits.subjectProblem(subject, 1)).toBeDefined();
  });

  it("accepts merge commits as 'merge: …' and as git and GitHub write them", () => {
    expect(commits.subjectProblem('merge: milestone 6 lanes', 2)).toBeUndefined();
    expect(commits.subjectProblem("Merge branch 'm7-ci'", 2)).toBeUndefined();
    expect(
      commits.subjectProblem('Merge pull request #12 from lldeters/phase-1', 2),
    ).toBeUndefined();
    expect(commits.subjectProblem('feat: an octopus', 3)).toBeDefined();
    expect(commits.subjectProblem('fixup! merge: lanes', 2)).toBeDefined();
    // 'merge:' is for merge commits only.
    expect(commits.subjectProblem('merge: not a merge', 1)).toBeDefined();
  });

  it('skips the root commit', () => {
    expect(commits.subjectProblem('Initial commit', 0)).toBeUndefined();
  });

  it('reads git log output and reports every bad subject', () => {
    const log = [
      `${'a'.repeat(40)}\t${'b'.repeat(40)}\tfeat: one`,
      `${'c'.repeat(40)}\t${'d'.repeat(40)}\tUpdate things`,
      `${'e'.repeat(40)}\t${'f'.repeat(40)} ${'0'.repeat(40)}\tmerge: lanes`,
      `${'1'.repeat(40)}\t\tInitial commit`,
      '',
    ].join('\n');
    const result = commits.checkLog(log, { annotate: true });
    expect(result.code).toBe(1);
    expect(result.err[0]).toBe(
      `::error title=Commit subject::${'c'.repeat(12)} "Update things": expected 'type(scope): description' with a type of ${commits.TYPES.join(', ')}`,
    );
    expect(result.err.at(-1)).toContain('1 of 4 commits');
    expect(commits.checkLog(log.split('\n').slice(0, 1).join('\n')).code).toBe(0);
    expect(commits.checkLog('').out).toEqual([
      'check-commits: 0 commits checked, all follow Conventional Commits.',
    ]);
    expect(commits.checkLog('not a log line').code).toBe(2);
  });

  it('passes every commit of this repository', () => {
    const log = spawnSync('git', ['log', '--format=%H%x09%P%x09%s', '-n', '1000'], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    if (log.status !== 0) {
      // A source archive without Git history.
      return;
    }
    expect(commits.checkLog(log.stdout).err).toEqual([]);
  });

  it('runs as a filter', () => {
    const run = spawnSync(process.execPath, [path.join(repoRoot, 'scripts', 'check-commits.mjs')], {
      input: `${'a'.repeat(40)}\t${'b'.repeat(40)}\tnope\n`,
      encoding: 'utf8',
      env: { ...process.env, GITHUB_ACTIONS: '' },
    });
    expect(run.status).toBe(1);
    expect(run.stderr).toContain('"nope"');
  });
});

describe('scripts/release-check.mjs: versions and tag', () => {
  it('reads package.json', () => {
    expect(
      release.readManifestFields({
        name: 'hearback',
        publisher: 'lldeters',
        version: '0.1.0',
        repository: { url: 'git+https://github.com/lldeters/Readback.git' },
        engines: { vscode: '^1.105.0' },
        extensionKind: ['workspace'],
        icon: 'media/icon.png',
      }),
    ).toEqual({ ...MANIFEST, icon: 'media/icon.png' });
  });

  it('requires the same version in package.json, the engine and pyproject.toml', () => {
    const init = 'ENGINE_VERSION = "0.1.0"\n';
    const pyproject = '[project]\nname = "x"\nversion = "0.1.0"\n';
    expect(release.versionProblems('0.1.0', init, pyproject)).toEqual([]);
    expect(release.versionProblems('0.1.1', init, pyproject)).toHaveLength(2);
    expect(release.versionProblems('0.1.0', 'ENGINE_VERSION = "0.0.1"\n', pyproject)).toEqual([
      'engine/hearback_engine/__init__.py: ENGINE_VERSION is "0.0.1", package.json has 0.1.0',
    ]);
    expect(release.versionProblems('0.1.0-beta.1', init, pyproject)[0]).toContain(
      'is not major.minor.patch',
    );
    expect(release.versionProblems('0.01.0', init, pyproject)[0]).toContain(
      'is not major.minor.patch',
    );
  });

  it('matches the tag against the version', () => {
    expect(release.tagProblems('v0.1.0', '0.1.0')).toEqual([]);
    expect(release.tagProblems('refs/tags/v0.1.0', '0.1.0')).toEqual([]);
    expect(release.tagProblems('0.1.0', '0.1.0')).toHaveLength(1);
    expect(release.tagProblems('v0.1.1', '0.1.0')).toHaveLength(1);
  });

  it('matches the repository: the three versions agree today', () => {
    const manifest = release.readManifestFields(JSON.parse(readText('package.json')));
    expect(
      release.versionProblems(
        manifest.version,
        readText('engine/hearback_engine/__init__.py'),
        readText('engine/pyproject.toml'),
      ),
    ).toEqual([]);
    expect(manifest.repository).toBe(REPOSITORY);
  });
});

describe('scripts/release-check.mjs: the extension icon (WP29)', () => {
  const files = new Map<string, Buffer>([
    ['media/icon.png', pngHeader(128, 128)],
    ['media/small.png', pngHeader(127, 256)],
    ['media/fake.png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
    ['media/icon.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')],
  ]);
  const read = (file: string) => files.get(file);

  it('reads the size of a PNG from its IHDR chunk', () => {
    expect(release.pngSize(pngHeader(256, 128))).toEqual({ width: 256, height: 128 });
    expect(release.pngSize(pngHeader(256, 128).subarray(0, 23))).toBeUndefined();
    expect(release.pngSize(Buffer.from('GIF89a and more than twenty-four bytes'))).toBeUndefined();
  });

  it('accepts a PNG of at least 128 by 128 pixels', () => {
    expect(release.ICON_MIN_PIXELS).toBe(128);
    expect(release.iconProblems('media/icon.png', read)).toEqual([]);
    expect(release.iconProblems('./media/icon.png', read)).toEqual([]);
  });

  it('wants an icon, in the repository, as a PNG, large enough', () => {
    expect(release.iconProblems(undefined, read)).toEqual([
      'package.json: no icon; the marketplaces want a PNG of at least 128 by 128 pixels',
    ]);
    expect(release.iconProblems('media/missing.png', read)).toEqual([
      'package.json: the icon media/missing.png does not exist',
    ]);
    expect(release.iconProblems('media/small.png', read)).toEqual([
      'media/small.png: 127 by 256 pixels; the marketplaces want at least 128 by 128 pixels',
    ]);
    expect(release.iconProblems('media/fake.png', read)).toEqual([
      'media/fake.png: not a PNG file',
    ]);
    expect(release.iconProblems('media/icon.svg', read)).toEqual([
      'package.json: the icon media/icon.svg is not a PNG',
    ]);
    for (const outside of [
      '../icon.png',
      'media/../../icon.png',
      '/etc/icon.png',
      'C:\\icon.png',
    ]) {
      expect(release.iconProblems(outside, () => pngHeader(256, 256))).toEqual([
        `package.json: the icon ${outside} is not a file of the repository`,
      ]);
    }
  });

  it('stops a release without the icon', () => {
    expect(release.run(['--root', fakeRepository({ icon: null })]).err).toEqual([
      'release-check: package.json: no icon; the marketplaces want a PNG of at least 128 by 128 pixels',
    ]);
    expect(
      release.run(['--root', fakeRepository({ iconBytes: pngHeader(64, 64) }), '--tag', 'v0.2.0']),
    ).toEqual({
      code: 1,
      out: [],
      err: [
        'release-check: media/icon.png: 64 by 64 pixels; the marketplaces want at least 128 by 128 pixels',
      ],
    });
  });
});

describe('scripts/release-check.mjs: CHANGELOG (P1-003)', () => {
  it('accepts a dated newest section with Keep a Changelog subsections and links', () => {
    expect(changelogProblems(CHANGELOG)).toEqual([]);
  });

  it('accepts the first release, linked to its tag', () => {
    const first = CHANGELOG.replace(/## \[0\.2\.0\][\s\S]*?(?=## \[0\.1\.0\])/, '')
      .replace(/^\[0\.2\.0\]:.*\n/m, '')
      .replace('compare/v0.2.0...HEAD', 'compare/v0.1.0...HEAD');
    expect(changelogProblems(first, '0.1.0')).toEqual([]);
  });

  it('needs a section for the version', () => {
    expect(changelogProblems(CHANGELOG, '0.3.0')).toEqual([
      'CHANGELOG.md: no section "## [0.3.0] - YYYY-MM-DD"',
    ]);
  });

  it('needs a release date and the newest place', () => {
    expect(changelogProblems(CHANGELOG.replace('## [0.2.0] - 2027-01-15', '## [0.2.0]'))).toEqual([
      'CHANGELOG.md line 7: the heading needs a release date, "## [0.2.0] - YYYY-MM-DD"',
    ]);
    expect(changelogProblems(CHANGELOG.replace('2027-01-15', '2027-02-30'))[0]).toContain(
      'needs a release date',
    );
    expect(changelogProblems(CHANGELOG, '0.1.0')).toContain(
      'CHANGELOG.md line 22: 0.1.0 is not the newest version section',
    );
  });

  it('allows only Keep a Changelog subsections, in order, each with entries', () => {
    expect(changelogProblems(CHANGELOG.replace('### Changed', '### Improved'))).toContain(
      'CHANGELOG.md line 7: "### Improved" is not one of Added, Changed, Deprecated, Removed, Fixed, Security',
    );
    expect(changelogProblems(CHANGELOG.replace('### Security', '### Added'))).toContain(
      'CHANGELOG.md line 7: repeated subsections Added',
    );
    expect(
      changelogProblems(
        CHANGELOG.replace('### Added', '### Fixed').replace('### Security', '### Removed'),
      ),
    ).toContain(
      'CHANGELOG.md line 7: subsections are not in the order Added, Changed, Deprecated, Removed, Fixed, Security',
    );
    expect(changelogProblems(CHANGELOG.replace('- Safer exports.', ''))).toContain(
      'CHANGELOG.md line 7: a subsection has no entry',
    );
    expect(
      changelogProblems(
        CHANGELOG.replace(/### Added\n\n- A new view[^\n]*\n/, '').replace(
          /### Changed[\s\S]*?### Security\n\n- Safer exports\.\n/,
          'Just text.\n',
        ),
      ),
    ).toContain(
      'CHANGELOG.md line 7: the section has no subsection (### Added, ### Changed, ### Deprecated, ### Removed, ### Fixed, ### Security)',
    );
  });

  it('needs link references to the tag or the comparison with the previous version', () => {
    expect(changelogProblems(CHANGELOG.replace(/^\[0\.2\.0\]:.*\n/m, ''))).toEqual([
      `CHANGELOG.md: no link reference "[0.2.0]: ${REPOSITORY}/releases/tag/v0.2.0"`,
      'CHANGELOG.md line 7: no link reference for [0.2.0]',
    ]);
    expect(
      changelogProblems(CHANGELOG.replace('compare/v0.1.0...v0.2.0', 'releases/tag/v0.2.0')),
    ).toEqual([]);
    expect(
      changelogProblems(CHANGELOG.replace('compare/v0.1.0...v0.2.0', 'compare/v0.0.9...v0.2.0')),
    ).toEqual([
      `CHANGELOG.md: [0.2.0] links to ${REPOSITORY}/compare/v0.0.9...v0.2.0, expected ${REPOSITORY}/releases/tag/v0.2.0 or ${REPOSITORY}/compare/v0.1.0...v0.2.0`,
    ]);
    expect(changelogProblems(CHANGELOG.replace(/^\[Unreleased\]:.*\n/m, ''))).toEqual([
      'CHANGELOG.md line 5: no link reference for [Unreleased]',
    ]);
  });

  it('checks the links of the section: https only, and relative ones must exist', () => {
    expect(
      changelogProblems(CHANGELOG.replace('docs/architecture.md#webview', 'docs/missing.md')),
    ).toEqual(['CHANGELOG.md line 7: the link docs/missing.md names no file of the repository']);
    expect(
      changelogProblems(CHANGELOG.replace('docs/architecture.md#webview', 'http://example.com')),
    ).toEqual(['CHANGELOG.md line 7: http://example.com is not https']);
    expect(changelogProblems(CHANGELOG.replace('docs/architecture.md#webview', '#anchor'))).toEqual(
      [],
    );
    // Outside the repository, even when the file exists next to the checkout.
    const outside = { repository: REPOSITORY, exists: () => true };
    for (const target of ['../README.md', 'docs/../../README.md', '..', '/etc/hosts']) {
      expect(
        release.changelogProblems(
          CHANGELOG.replace('docs/architecture.md#webview', target),
          '0.2.0',
          outside,
        ),
      ).toEqual([`CHANGELOG.md line 7: the link ${target} names no file of the repository`]);
    }
  });

  it('wants a date on every older version section', () => {
    expect(changelogProblems(CHANGELOG.replace('## [0.1.0] - 2026-12-20', '## [0.1.0]'))).toEqual([
      'CHANGELOG.md line 22: "## [0.1.0]" has no release date',
    ]);
  });

  it('wants no entries under [Unreleased] at release time; an empty heading is fine', () => {
    const unreleased = (body: string) =>
      CHANGELOG.replace('## [Unreleased]\n', `## [Unreleased]\n${body}`);
    const left =
      'CHANGELOG.md line 5: [Unreleased] still has entries; move them into the section of 0.2.0 before the release';
    for (const body of [
      '\n### Added\n\n- A command that ships later.\n',
      '\n- An entry without a subsection.\n',
      '\nA note about the coming version.\n',
      '\n<!-- planned -->\n### Fixed\n\n* A fix.\n',
    ]) {
      expect(changelogProblems(unreleased(body)), body).toEqual([left]);
    }
    for (const body of [
      '',
      '\n\n',
      '\n### Added\n\n### Fixed\n',
      '\n<!-- Next:\n- an idea, commented out -->\n',
    ]) {
      expect(changelogProblems(unreleased(body)), body).toEqual([]);
    }
    // The label is matched without regard to case, as Markdown matches link labels.
    expect(
      changelogProblems(
        CHANGELOG.replace('## [Unreleased]\n', '## [unreleased]\n\n### Added\n\n- Later.\n'),
      ),
    ).toEqual([left]);
    expect(release.hasEntries('\n### Added\n')).toBe(false);
    expect(release.hasEntries('<!-- open comment\n- x')).toBe(false);
    expect(release.hasEntries('#### Details')).toBe(true);
  });

  it('stops the release command when [Unreleased] has entries', () => {
    const changelog = CHANGELOG.replace(
      '## [Unreleased]\n',
      '## [Unreleased]\n\n### Added\n\n- Later.\n',
    );
    const result = release.run(['--root', fakeRepository({ changelog }), '--tag', 'v0.2.0']);
    expect(result.code).toBe(1);
    expect(result.err).toEqual([
      'release-check: CHANGELOG.md line 5: [Unreleased] still has entries; move them into the section of 0.2.0 before the release',
    ]);
  });
});

describe('scripts/release-check.mjs: the VSIX manifest (P1-161)', () => {
  const exists = () => true;

  it('accepts a pre-release of the package.json identity', () => {
    expect(
      release.vsixManifestProblems(vsixManifest(), MANIFEST, { preRelease: true, exists }),
    ).toEqual([]);
    expect(
      release.vsixManifestProblems(vsixManifest({ preRelease: false }), MANIFEST, {
        preRelease: false,
        exists,
      }),
    ).toEqual([]);
  });

  it('wants the PreRelease property exactly for pre-releases', () => {
    expect(
      release.vsixManifestProblems(vsixManifest({ preRelease: false }), MANIFEST, {
        preRelease: true,
        exists,
      }),
    ).toEqual([
      'extension.vsixmanifest: no Microsoft.VisualStudio.Code.PreRelease property with the value true; package with --pre-release',
    ]);
    expect(
      release.vsixManifestProblems(vsixManifest(), MANIFEST, { preRelease: false, exists }),
    ).toEqual([
      'extension.vsixmanifest: Microsoft.VisualStudio.Code.PreRelease is true, but this is no pre-release',
    ]);
  });

  it('compares the identity, the engine and the extension kind with package.json', () => {
    expect(
      release.vsixManifestProblems(vsixManifest({ version: '0.0.1' }), MANIFEST, {
        preRelease: true,
        exists,
      }),
    ).toEqual(['extension.vsixmanifest: Identity Version is "0.0.1", expected "0.1.0"']);
    expect(
      release.vsixManifestProblems(
        vsixManifest(),
        { ...MANIFEST, publisher: 'someone', engine: '^1.106.0', extensionKind: ['ui'] },
        { preRelease: true, exists },
      ),
    ).toEqual([
      'extension.vsixmanifest: Identity Publisher is "lldeters", expected "someone"',
      'extension.vsixmanifest: engine is "^1.105.0", expected "^1.106.0"',
      'extension.vsixmanifest: extension kind is "workspace", expected "ui"',
    ]);
    expect(
      release.vsixManifestProblems('<PackageManifest />', MANIFEST, { preRelease: true, exists }),
    ).toEqual(['extension.vsixmanifest: no Identity element']);
  });

  it('wants the icon package.json names, packaged', () => {
    const withIcon = { ...MANIFEST, icon: 'media/icon.png' };
    expect(
      release.vsixManifestProblems(vsixManifest({ icon: 'extension/media/icon.png' }), withIcon, {
        preRelease: true,
        exists,
      }),
    ).toEqual([]);
    expect(
      release.vsixManifestProblems(vsixManifest(), withIcon, { preRelease: true, exists }),
    ).toEqual(['extension.vsixmanifest: Icon is null, expected extension/media/icon.png']);
    expect(
      release.vsixManifestProblems(vsixManifest({ icon: 'extension/media/icon.png' }), withIcon, {
        preRelease: true,
        exists: () => false,
      }),
    ).toEqual(['the icon extension/media/icon.png is not in the VSIX']);
  });
});

describe('scripts/release-check.mjs: the command line', () => {
  it('prints the outputs of a release that passes', () => {
    const root = fakeRepository();
    expect(release.run(['--root', root, '--tag', 'v0.2.0'])).toEqual({
      code: 0,
      out: [
        'name=hearback',
        'version=0.2.0',
        'tag=v0.2.0',
        'vsix=hearback-0.2.0.vsix',
        'pre-release=true',
      ],
      err: [],
    });
  });

  it('marks only 0.x as a pre-release', () => {
    const changelog = CHANGELOG.replaceAll('0.2.0', '1.0.0');
    const root = fakeRepository({ version: '1.0.0', changelog });
    expect(release.run(['--root', root]).out).toContain('pre-release=false');
  });

  it('reports every problem, as annotations in GitHub Actions', () => {
    const root = fakeRepository({ engineVersion: '0.1.9' });
    const result = release.run(['--root', root, '--tag', 'v0.2.1'], { annotate: true });
    expect(result.code).toBe(1);
    expect(result.out).toEqual([]);
    expect(result.err).toEqual([
      '::error title=Release check::engine/hearback_engine/__init__.py: ENGINE_VERSION is "0.1.9", package.json has 0.2.0',
      "::error title=Release check::the tag v0.2.1 does not match package.json's version 0.2.0 (expected v0.2.0)",
    ]);
  });

  it('checks an unpacked VSIX', () => {
    const root = fakeRepository({ version: '0.1.0' });
    const unpacked = path.join(root, 'vsix');
    mkdirSync(path.join(unpacked, 'extension', 'media'), { recursive: true });
    writeFileSync(path.join(unpacked, 'extension', 'media', 'icon.png'), pngHeader(256, 256));
    writeFileSync(
      path.join(unpacked, 'extension.vsixmanifest'),
      vsixManifest({ icon: 'extension/media/icon.png' }),
    );
    const manifestPath = path.join(unpacked, 'extension.vsixmanifest');
    expect(release.run(['--root', root, '--vsix-manifest', manifestPath, '--pre-release'])).toEqual(
      { code: 0, out: ['extension.vsixmanifest: lldeters.hearback 0.1.0, pre-release'], err: [] },
    );
    expect(release.run(['--root', root, '--vsix-manifest', manifestPath]).code).toBe(1);
  });

  it('refuses wrong usage with exit code 2', () => {
    expect(release.run(['--tag']).code).toBe(2);
    expect(release.run(['--pre-release']).code).toBe(2);
    expect(release.run(['--unknown']).code).toBe(2);
    expect(release.run(['--root', path.join(os.tmpdir(), 'hearback-no-such-folder')]).code).toBe(2);
  });

  it('runs from the command line', () => {
    const root = fakeRepository();
    const run = spawnSync(
      process.execPath,
      [path.join(repoRoot, 'scripts', 'release-check.mjs'), '--root', root, '--tag', 'v0.2.0'],
      { encoding: 'utf8' },
    );
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('vsix=hearback-0.2.0.vsix\n');
  });
});

describe('scripts/release-notes.mjs', () => {
  const tagContext = { repository: REPOSITORY, tag: 'v0.2.0' };

  it('takes the section of the version and makes its relative links absolute at the tag', () => {
    const body = notes.releaseBody(CHANGELOG, '0.2.0', tagContext) ?? '';
    expect(body.startsWith('### Added')).toBe(true);
    expect(body).toContain(
      `[ADR 020](${REPOSITORY}/blob/v0.2.0/docs/adr/020-release-and-publishing.md)`,
    );
    expect(body).toContain(`(${REPOSITORY}/blob/v0.2.0/docs/architecture.md#webview)`);
    expect(body).not.toContain('## [0.1.0]');
    expect(body).not.toContain('[0.1.0]:');
    expect(notes.releaseBody(CHANGELOG, '9.9.9', tagContext)).toBeUndefined();
  });

  it('points images at the raw file and keeps absolute links and anchors', () => {
    const changelog = CHANGELOG.replace(
      '- Safer exports.',
      '- Safer exports: ![the dialog](docs/images/export.png), [notes](https://example.com/a) and [above](#added).',
    );
    const body = notes.releaseBody(changelog, '0.2.0', tagContext) ?? '';
    expect(body).toContain(`![the dialog](${REPOSITORY}/raw/v0.2.0/docs/images/export.png)`);
    expect(body).toContain('[notes](https://example.com/a) and [above](#added).');
  });

  it('joins wrapped lines but keeps lists, headings and code', () => {
    expect(
      notes.unwrap(
        [
          '### Added',
          '',
          '- one',
          '  wrapped',
          '  - nested',
          '- two',
          '',
          '```text',
          'a',
          'b',
          '```',
          'para',
          'graph',
        ].join('\n'),
      ),
    ).toBe(
      [
        '### Added',
        '',
        '- one wrapped',
        '  - nested',
        '- two',
        '',
        '```text',
        'a',
        'b',
        '```',
        'para graph',
      ].join('\n'),
    );
  });

  it('appends the checksums', () => {
    const text = notes.releaseNotes('### Added\n\n- x', `${'a'.repeat(64)}  hearback-0.2.0.vsix\n`);
    expect(text).toContain(
      '### SHA-256\n\nThe attached VSIX, as `sha256sum --check SHA256SUMS` verifies it:\n',
    );
    expect(text).toContain(`\`\`\`text\n${'a'.repeat(64)}  hearback-0.2.0.vsix\n\`\`\`\n`);
    expect(notes.releaseNotes('### Added\n\n- x', undefined)).toBe('### Added\n\n- x\n');
  });

  it('runs with the version of package.json', () => {
    const root = fakeRepository();
    const sums = path.join(root, 'SHA256SUMS');
    writeFileSync(sums, `${'b'.repeat(64)}  hearback-0.2.0.vsix\n`);
    const result = notes.run(['--root', root, '--checksums', sums]);
    expect(result.code).toBe(0);
    expect(result.out).toContain('- Faster layouts, see the [architecture](');
    expect(result.out).toContain(`${'b'.repeat(64)}  hearback-0.2.0.vsix`);
    expect(notes.run(['--root', root, '--version', '0.3.0']).code).toBe(1);
    expect(notes.run(['--version']).code).toBe(2);
  });
});

describe('scripts/check-environments.mjs (D-M7-b)', () => {
  const API = 'https://api.github.com';
  const BASE = '/repos/lldeters/Readback/environments';
  const ENV = { GITHUB_TOKEN: 'job-token', GITHUB_REPOSITORY: 'lldeters/Readback' };

  /** An environment as GET .../environments/{name} returns it, protected as docs/releasing.md says. */
  function protectedEnvironment(name: string, changes: Record<string, unknown> = {}) {
    return {
      id: 161088068,
      node_id: 'MDExOkVudmlyb25tZW50MTYxMDg4MDY4',
      name,
      url: `${API}${BASE}/${name}`,
      html_url: `https://github.com/lldeters/Readback/deployments/activity_log?environments_filter=${name}`,
      created_at: '2026-12-15T10:00:00Z',
      updated_at: '2026-12-15T10:00:00Z',
      protection_rules: [
        {
          id: 3755,
          node_id: 'MDQ6R2F0ZTM3NTU=',
          prevent_self_review: false,
          type: 'required_reviewers',
          reviewers: [{ type: 'User', reviewer: { login: 'lldeters', id: 1, type: 'User' } }],
        },
        { id: 3756, node_id: 'MDQ6R2F0ZTM3NTY=', type: 'branch_policy' },
      ],
      deployment_branch_policy: { protected_branches: false, custom_branch_policies: true },
      // Not in the REST API's description; client libraries read it from this answer.
      can_admins_bypass: false,
      ...changes,
    };
  }

  /** The answer of GET .../deployment-branch-policies. */
  function policies(entries: { name: string; type?: string }[], total = entries.length) {
    return {
      total_count: total,
      branch_policies: entries.map((entry, index) => ({
        id: 361471 + index,
        node_id: `MDE2OkdhdGVCcmFuY2hQb2xpY3kzNjE0${String(index)}`,
        ...entry,
      })),
    };
  }

  const policiesPath = (name: string, page = 1) =>
    `${BASE}/${name}/deployment-branch-policies?per_page=100&page=${String(page)}`;

  /** The API's answers for these environments, each protected. */
  function protectedApi(
    names: readonly string[] = ['release', 'release-openvsx'],
  ): Record<string, ApiAnswer> {
    const answers: Record<string, ApiAnswer> = {};
    for (const name of names) {
      answers[`${BASE}/${name}`] = { status: 200, body: protectedEnvironment(name) };
      answers[policiesPath(name)] = { status: 200, body: policies([{ name: 'v*', type: 'tag' }]) };
    }
    return answers;
  }

  /** A fake REST API that answers 404 for every path it does not know, and its requests. */
  function fakeApi(answers: Record<string, ApiAnswer>) {
    const requests: { url: string; headers: Record<string, string> }[] = [];
    const fetch: Fetch = (url, init) => {
      requests.push({ url, headers: init.headers });
      expect(init.signal).toBeInstanceOf(AbortSignal);
      const answer = answers[url.startsWith(API) ? url.slice(API.length) : url] ?? {
        status: 404,
        body: { message: 'Not Found', documentation_url: 'https://docs.github.com/rest' },
      };
      if (answer.fails !== undefined) {
        return Promise.reject(new TypeError(answer.fails));
      }
      return Promise.resolve({
        status: answer.status ?? 200,
        json: () =>
          answer.body === undefined
            ? Promise.reject(new SyntaxError('Unexpected end of JSON input'))
            : Promise.resolve(answer.body),
      });
    };
    return { fetch, requests };
  }

  function check(
    answers: Record<string, ApiAnswer>,
    argv: readonly string[] = ['release', 'release-openvsx'],
    env: Record<string, string | undefined> = ENV,
  ) {
    const api = fakeApi(answers);
    return { result: environments.run(argv, env, api.fetch), requests: api.requests };
  }

  it('passes when both environments exist, require a reviewer and admit only the tag rule v*', async () => {
    const { result, requests } = check(protectedApi());
    expect(await result).toEqual({
      code: 0,
      out: [
        'check-environments: tag run: a problem with release, release-openvsx stops the release before anything is published.',
        'release: exists, 1 required reviewer, no administrator bypass, deployments only through the tag rule v*',
        'release-openvsx: exists, 1 required reviewer, no administrator bypass, deployments only through the tag rule v*',
        'check-environments: release, release-openvsx: each exists, requires a reviewer and admits deployments only through the tag rule v*.',
      ],
      err: [],
    });
    expect(requests.map(({ url }) => url)).toEqual([
      `${API}${BASE}/release`,
      `${API}${policiesPath('release')}`,
      `${API}${BASE}/release-openvsx`,
      `${API}${policiesPath('release-openvsx')}`,
    ]);
    for (const { headers } of requests) {
      expect(headers).toEqual({
        accept: 'application/vnd.github+json',
        authorization: 'Bearer job-token',
        'x-github-api-version': environments.API_VERSION,
        'user-agent': 'hearback-release-check',
      });
    }
    expect(environments.API_VERSION).toBe('2022-11-28');
    expect(environments.TAG_POLICY).toBe('v*');
  });

  it('fails a tag run on a missing environment and reports it on a dry run', async () => {
    const answers = protectedApi(['release']);
    const missing =
      'release-openvsx: the environment does not exist (HTTP 404); a publish job that names it would create it without reviewers or tag rule and run unapproved';
    const tag = await check(answers).result;
    expect(tag.code).toBe(1);
    expect(tag.err).toEqual([`check-environments: error: ${missing}`]);
    expect(tag.out.at(-1)).toBe('check-environments: tag run: 1 problem; no publish job runs.');

    const dry = await check(answers, ['--report-only', 'release', 'release-openvsx']).result;
    expect(dry.code).toBe(0);
    expect(dry.err).toEqual([`check-environments: warning: ${missing}`]);
    expect(dry.out[0]).toBe(
      'check-environments: dry run: problems with release, release-openvsx are reported as warnings; a tag run stops on them.',
    );
    expect(dry.out.at(-1)).toBe(
      'check-environments: dry run: 1 problem reported; a tag run would stop here.',
    );
  });

  it('writes GitHub Actions annotations: errors on a tag run, warnings on a dry run', async () => {
    const env = { ...ENV, GITHUB_ACTIONS: 'true' };
    const answers = protectedApi(['release-openvsx']);
    expect((await check(answers, ['release'], env).result).err[0]).toMatch(
      /^::error title=Release environments::release: the environment does not exist/,
    );
    expect((await check(answers, ['--report-only', 'release'], env).result).err[0]).toMatch(
      /^::warning title=Release environments::release: the environment does not exist/,
    );
  });

  // docs/releasing.md turns "Allow administrators to bypass configured protection rules" off. The
  // API description has no field for it, but client libraries read can_admins_bypass.
  it('stops a tag run when administrators may bypass the protection rules', async () => {
    const bypass =
      'release: administrators may bypass its protection rules (can_admins_bypass true), and with them its required reviewer; clear "Allow administrators to bypass configured protection rules"';
    expect(
      environments.environmentProblems(
        'release',
        protectedEnvironment('release', { can_admins_bypass: true }),
      ),
    ).toEqual([bypass]);
    const answers = protectedApi(['release']);
    answers[`${BASE}/release`] = {
      status: 200,
      body: protectedEnvironment('release', { can_admins_bypass: true }),
    };
    const tag = await check(answers, ['release']).result;
    expect(tag.code).toBe(1);
    expect(tag.err).toEqual([`check-environments: error: ${bypass}`]);
    const dry = await check(answers, ['--report-only', 'release']).result;
    expect(dry.code).toBe(0);
    expect(dry.err).toEqual([`check-environments: warning: ${bypass}`]);
  });

  it('warns, also on a tag run, when the answer does not report the administrator bypass', async () => {
    const unreported = (value: string) =>
      `release: the API's answer does not report the administrator bypass (${value}); check yourself that "Allow administrators to bypass configured protection rules" is off`;
    const { can_admins_bypass: _, ...withoutField } = protectedEnvironment('release');
    expect(environments.environmentWarnings('release', withoutField)).toEqual([
      unreported('no can_admins_bypass'),
    ]);
    for (const [value, shown] of [
      [null, 'can_admins_bypass null'],
      ['false', 'can_admins_bypass "false"'],
      [0, 'can_admins_bypass 0'],
    ] as const) {
      expect(
        environments.environmentWarnings(
          'release',
          protectedEnvironment('release', { can_admins_bypass: value }),
        ),
      ).toEqual([unreported(shown)]);
      // Only true is a problem.
      expect(
        environments.environmentProblems(
          'release',
          protectedEnvironment('release', { can_admins_bypass: value }),
        ),
      ).toEqual([]);
    }
    for (const value of [true, false]) {
      expect(
        environments.environmentWarnings(
          'release',
          protectedEnvironment('release', { can_admins_bypass: value }),
        ),
      ).toEqual([]);
    }
    expect(environments.environmentWarnings('release', 'not an environment')).toEqual([]);

    const answers = protectedApi();
    answers[`${BASE}/release`] = { status: 200, body: withoutField };
    expect(await check(answers).result).toEqual({
      code: 0,
      out: [
        'check-environments: tag run: a problem with release, release-openvsx stops the release before anything is published.',
        'release: exists, 1 required reviewer, administrator bypass not reported, deployments only through the tag rule v*',
        'release-openvsx: exists, 1 required reviewer, no administrator bypass, deployments only through the tag rule v*',
        'check-environments: release, release-openvsx: each exists, requires a reviewer and admits deployments only through the tag rule v*.',
        'check-environments: 1 warning: check what it names yourself before you approve a deployment.',
      ],
      err: [`check-environments: warning: ${unreported('no can_admins_bypass')}`],
    });
    const annotated = await check(answers, undefined, { ...ENV, GITHUB_ACTIONS: 'true' }).result;
    expect(annotated.err).toEqual([
      `::warning title=Release environments::${unreported('no can_admins_bypass')}`,
    ]);

    // A problem stops the tag run, and the warning is still reported, after it.
    answers[policiesPath('release')] = { status: 200, body: policies([]) };
    const failed = await check(answers).result;
    expect(failed.code).toBe(1);
    expect(failed.err).toEqual([
      'check-environments: error: release: no deployment tag rule v*; add the tag rule v*',
      `check-environments: warning: ${unreported('no can_admins_bypass')}`,
    ]);

    // So does a problem in the environment's own answer, which ends its check before the policies.
    answers[`${BASE}/release`] = { status: 200, body: { ...withoutField, protection_rules: [] } };
    const noReviewer =
      'release: no required reviewer, so its publish job would run without approval; add the owner under "Required reviewers"';
    const unapproved = check(answers);
    const stopped = await unapproved.result;
    expect(stopped.code).toBe(1);
    expect(stopped.err).toEqual([
      `check-environments: error: ${noReviewer}`,
      `check-environments: warning: ${unreported('no can_admins_bypass')}`,
    ]);
    expect(unapproved.requests.map(({ url }) => url)).not.toContain(
      `${API}${policiesPath('release')}`,
    );
    const reported = await check(answers, ['--report-only', 'release', 'release-openvsx']).result;
    expect(reported.code).toBe(0);
    expect(reported.err).toEqual([
      `check-environments: warning: ${noReviewer}`,
      `check-environments: warning: ${unreported('no can_admins_bypass')}`,
    ]);
  });

  // The policies are read after the environment's own answer, whose warnings each failed
  // request of them must keep.
  it('keeps the bypass warning when reading the policies fails', async () => {
    const unreported = `release: the API's answer does not report the administrator bypass (no can_admins_bypass); check yourself that "Allow administrators to bypass configured protection rules" is off`;
    const { can_admins_bypass: _, ...withoutField } = protectedEnvironment('release');
    for (const [policyAnswer, problem] of [
      [
        { fails: 'socket hang up' },
        `release: GET ${policiesPath('release')} failed: socket hang up`,
      ],
      [{ status: 502 }, `release: GET ${policiesPath('release')} answered HTTP 502`],
      [
        { status: 200, body: { branch_policies: [] } },
        "release: the API's answer is not a list of policies",
      ],
    ] as const) {
      const answers: Record<string, ApiAnswer> = {
        [`${BASE}/release`]: { status: 200, body: withoutField },
        [policiesPath('release')]: policyAnswer,
      };
      const tag = await check(answers, ['release']).result;
      expect(tag.code, problem).toBe(1);
      expect(tag.err, problem).toEqual([
        `check-environments: error: ${problem}`,
        `check-environments: warning: ${unreported}`,
      ]);
      const dry = await check(answers, ['--report-only', 'release']).result;
      expect(dry.code, problem).toBe(0);
      expect(dry.err, problem).toEqual([
        `check-environments: warning: ${problem}`,
        `check-environments: warning: ${unreported}`,
      ]);
    }
  });

  it('wants a required_reviewers rule with at least one reviewer', () => {
    const noReviewer =
      'release: no required reviewer, so its publish job would run without approval; add the owner under "Required reviewers"';
    const rules = protectedEnvironment('release').protection_rules;
    expect(environments.environmentProblems('release', protectedEnvironment('release'))).toEqual(
      [],
    );
    for (const protection_rules of [
      [],
      rules.filter((rule) => rule.type !== 'required_reviewers'),
      [{ id: 1, node_id: 'G', type: 'required_reviewers', reviewers: [] }],
      [{ id: 1, node_id: 'G', type: 'required_reviewers' }],
      [{ id: 1, node_id: 'G', type: 'required_reviewers', reviewers: [{ type: 'User' }] }],
      [{ id: 1, node_id: 'G', type: 'wait_timer', wait_timer: 30, reviewers: rules[0]?.reviewers }],
    ]) {
      expect(
        environments.environmentProblems(
          'release',
          protectedEnvironment('release', { protection_rules }),
        ),
        JSON.stringify(protection_rules),
      ).toEqual([noReviewer]);
    }
    const team = { type: 'Team', reviewer: { id: 1, slug: 'maintainers' } };
    expect(
      environments.reviewerCount(
        protectedEnvironment('release', {
          protection_rules: [
            { ...rules[0], reviewers: [...(rules[0]?.reviewers ?? []), team] },
            rules[1],
          ],
        }),
      ),
    ).toBe(2);
  });

  it('wants deployments limited to custom policies', async () => {
    const unlimited = (policy: unknown) =>
      `release: deployments are not limited to selected branches and tags (deployment_branch_policy ${JSON.stringify(policy)}); select "Selected branches and tags" with only the tag rule v*`;
    for (const policy of [
      null,
      { protected_branches: true, custom_branch_policies: false },
      { protected_branches: false },
      { protected_branches: false, custom_branch_policies: 'true' },
      // The API description has the two as opposites; protected branches might deploy as well.
      { protected_branches: true, custom_branch_policies: true },
      { custom_branch_policies: true },
      { protected_branches: 'false', custom_branch_policies: true },
    ]) {
      expect(
        environments.environmentProblems(
          'release',
          protectedEnvironment('release', { deployment_branch_policy: policy }),
        ),
      ).toEqual([unlimited(policy)]);
    }
    expect(environments.environmentProblems('release', [])).toEqual([
      "release: the API's answer is not an environment",
    ]);
    // The policies are not read when the environment already fails.
    const { result, requests } = check(
      {
        [`${BASE}/release`]: {
          status: 200,
          body: protectedEnvironment('release', { deployment_branch_policy: null }),
        },
      },
      ['release'],
    );
    expect((await result).err).toEqual([`check-environments: error: ${unlimited(null)}`]);
    expect(requests).toHaveLength(1);
  });

  it('wants the tag policy v*, as a tag policy', () => {
    expect(environments.policyProblems('release', [{ name: 'v*', type: 'tag' }])).toEqual([]);
    expect(
      environments.policyProblems('release', [
        { name: 'v*', type: 'branch' },
        { name: 'v*.*.*', type: 'tag' },
        { name: 'v*' },
      ]),
    ).toEqual([
      'release: no deployment tag rule v* (it has branch "v*", tag "v*.*.*", undefined "v*"); replace them with the tag rule v*',
    ]);
    expect(environments.policyProblems('release', [{ name: 'main', type: 'branch' }])).toEqual([
      'release: no deployment tag rule v* (it has branch "main"); replace it with the tag rule v*',
    ]);
    expect(environments.policyProblems('release', [])).toEqual([
      'release: no deployment tag rule v*; add the tag rule v*',
    ]);
  });

  // docs/releasing.md sets up the tag rule v* alone; another rule would let other refs deploy to
  // the environment, whose OIDC token a registry's trusted publishing accepts.
  it('wants no deployment policy but the tag policy v*', async () => {
    const extra = (listed: string) =>
      `release: besides the tag rule v*, it admits deployments through ${listed}; delete every rule but the tag rule v*`;
    const tag = { name: 'v*', type: 'tag' };
    for (const [entries, listed] of [
      [[{ name: 'main', type: 'branch' }, tag], 'branch "main"'],
      [[{ name: '*', type: 'branch' }, tag], 'branch "*"'],
      [[{ name: '*', type: 'tag' }, tag], 'tag "*"'],
      [
        [tag, { name: 'v*', type: 'branch' }, { name: 'v*.*.*', type: 'tag' }],
        'branch "v*", tag "v*.*.*"',
      ],
      [[tag, { name: 'v*' }, null, 'v*'], 'undefined "v*", null, "v*"'],
    ] as const) {
      expect(environments.policyProblems('release', entries), listed).toEqual([extra(listed)]);
    }
    // The same through the API, on a tag run and on a dry run.
    const answers = protectedApi(['release']);
    answers[policiesPath('release')] = {
      status: 200,
      body: policies([{ name: '*', type: 'branch' }, tag]),
    };
    const run = await check(answers, ['release']).result;
    expect(run.code).toBe(1);
    expect(run.err).toEqual([`check-environments: error: ${extra('branch "*"')}`]);
    const dry = await check(answers, ['--report-only', 'release']).result;
    expect(dry.code).toBe(0);
    expect(dry.err).toEqual([`check-environments: warning: ${extra('branch "*"')}`]);
  });

  it('reads every page of the policies', async () => {
    const answers = protectedApi();
    const branches = Array.from({ length: 100 }, (_, index) => ({
      name: `branch-${String(index)}`,
      type: 'branch',
    }));
    answers[policiesPath('release')] = { status: 200, body: policies(branches, 101) };
    answers[policiesPath('release', 2)] = {
      status: 200,
      body: {
        total_count: 101,
        branch_policies: [{ id: 1, node_id: 'P', name: 'v*', type: 'tag' }],
      },
    };
    const { result, requests } = check(answers, ['release']);
    // The tag rule on the second page is found, so the problem is the branch rules beside it.
    const listed = branches.map(({ name }) => `branch "${name}"`).join(', ');
    expect((await result).err).toEqual([
      `check-environments: error: release: besides the tag rule v*, it admits deployments through ${listed}; delete every rule but the tag rule v*`,
    ]);
    expect(requests.map(({ url }) => url)).toEqual([
      `${API}${BASE}/release`,
      `${API}${policiesPath('release')}`,
      `${API}${policiesPath('release', 2)}`,
    ]);
  });

  it('fails closed on every other answer', async () => {
    const cases: [Record<string, ApiAnswer>, string][] = [
      [
        {
          [`${BASE}/release`]: {
            status: 403,
            body: { message: 'Resource not accessible by integration' },
          },
        },
        `release: GET ${BASE}/release answered HTTP 403: Resource not accessible by integration; the job's token lacks actions: read, which a re-run does not change: release.yml of the tagged commit grants it (docs/releasing.md, Fallbacks)`,
      ],
      [
        {
          [`${BASE}/release`]: {
            status: 403,
            body: {
              message:
                'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
            },
          },
        },
        `release: GET ${BASE}/release answered HTTP 403: You have exceeded a secondary rate limit. Please wait a few minutes before you try again.; a rate limit of the API: wait a few minutes, then use "Re-run failed jobs"`,
      ],
      [
        { [`${BASE}/release`]: { status: 429 } },
        `release: GET ${BASE}/release answered HTTP 429; a rate limit of the API: wait a few minutes, then use "Re-run failed jobs"`,
      ],
      // A 403 that names neither cause gets no hint.
      [
        { [`${BASE}/release`]: { status: 403, body: { message: 'Forbidden' } } },
        `release: GET ${BASE}/release answered HTTP 403: Forbidden`,
      ],
      [{ [`${BASE}/release`]: { status: 502 } }, `release: GET ${BASE}/release answered HTTP 502`],
      [
        { [`${BASE}/release`]: { fails: 'fetch failed' } },
        `release: GET ${BASE}/release failed: fetch failed`,
      ],
      [
        { [`${BASE}/release`]: { status: 200, body: 'not json' } },
        "release: the API's answer is not an environment",
      ],
      // Objects to typeof, but no environment: neither gets a warning about the bypass either.
      [
        { [`${BASE}/release`]: { status: 200, body: null } },
        "release: the API's answer is not an environment",
      ],
      [
        { [`${BASE}/release`]: { status: 200, body: [] } },
        "release: the API's answer is not an environment",
      ],
      [
        {
          [`${BASE}/release`]: { status: 200, body: protectedEnvironment('release') },
          [policiesPath('release')]: { status: 401, body: { message: 'Bad credentials' } },
        },
        `release: GET ${policiesPath('release')} answered HTTP 401: Bad credentials; the API refused the job's token: "Re-run failed jobs" runs the job with a new one`,
      ],
      [
        {
          [`${BASE}/release`]: { status: 200, body: protectedEnvironment('release') },
          [policiesPath('release')]: { status: 200, body: { branch_policies: [] } },
        },
        "release: the API's answer is not a list of policies",
      ],
      [
        {
          [`${BASE}/release`]: { status: 200, body: protectedEnvironment('release') },
          [policiesPath('release')]: {
            status: 200,
            body: { total_count: 1, branch_policies: null },
          },
        },
        "release: the API's answer is not a list of policies",
      ],
      [
        {
          [`${BASE}/release`]: { status: 200, body: protectedEnvironment('release') },
          [policiesPath('release')]: { fails: 'socket hang up' },
        },
        `release: GET ${policiesPath('release')} failed: socket hang up`,
      ],
      [
        {
          [`${BASE}/release`]: {
            status: 500,
            body: { message: 'Server error\n::notice::injected' },
          },
        },
        `release: GET ${BASE}/release answered HTTP 500: Server error ::notice::injected`,
      ],
    ];
    for (const [answers, problem] of cases) {
      const result = await check(answers, ['release']).result;
      expect(result.code, problem).toBe(1);
      expect(result.err, problem).toEqual([`check-environments: error: ${problem}`]);
    }
  });

  it('fails without a token and asks for nothing', async () => {
    const { result, requests } = check(protectedApi(), ['release'], {
      GITHUB_REPOSITORY: 'lldeters/Readback',
    });
    expect((await result).err).toEqual([
      'check-environments: error: no GITHUB_TOKEN: the step passes the job token, which needs actions: read, to read the environments',
    ]);
    expect(requests).toEqual([]);
  });

  it('encodes the environment name and uses GITHUB_API_URL', async () => {
    const { result, requests } = check({}, ['--repository', 'someone/else', 'odd name/x'], {
      GITHUB_TOKEN: 't',
      GITHUB_API_URL: 'https://ghe.example.com/api/v3/',
    });
    expect((await result).code).toBe(1);
    expect(requests.map(({ url }) => url)).toEqual([
      'https://ghe.example.com/api/v3/repos/someone/else/environments/odd%20name%2Fx',
    ]);
  });

  it('refuses wrong usage with exit code 2, also on a dry run', async () => {
    for (const [argv, env] of [
      [[], ENV],
      [['--report-only'], ENV],
      [['--unknown', 'release'], ENV],
      [['--repository'], ENV],
      [['release'], { GITHUB_TOKEN: 't' }],
      [['release'], { ...ENV, GITHUB_REPOSITORY: 'no-slash' }],
      [['--report-only', 'release'], { ...ENV, GITHUB_API_URL: 'http://api.github.com' }],
    ] as const) {
      const { result, requests } = check(protectedApi(), argv, env);
      expect((await result).code, JSON.stringify(argv)).toBe(2);
      expect(requests).toEqual([]);
    }
  });

  it('runs from the command line', () => {
    const script = path.join(repoRoot, 'scripts', 'check-environments.mjs');
    const env = { PATH: process.env.PATH ?? '', GITHUB_REPOSITORY: 'lldeters/Readback' };
    // Without a token it reads nothing, so the test stays offline.
    const tag = spawnSync(process.execPath, [script, 'release'], { encoding: 'utf8', env });
    expect(tag.status).toBe(1);
    expect(tag.stdout).toContain('check-environments: tag run:');
    expect(tag.stderr).toContain('no GITHUB_TOKEN');
    const dry = spawnSync(process.execPath, [script, '--report-only', 'release'], {
      encoding: 'utf8',
      env,
    });
    expect(dry.status).toBe(0);
    expect(dry.stdout).toContain('check-environments: dry run:');
  });
});
