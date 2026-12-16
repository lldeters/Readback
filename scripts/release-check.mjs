// @ts-check
// Release checks (WP29, ADR 020, docs/releasing.md). Run before tagging and by the release workflow
// before anything is packaged or published:
//   node scripts/release-check.mjs [--tag v0.1.0]
//     package.json, ENGINE_VERSION in engine/hearback_engine/__init__.py and engine/pyproject.toml
//     carry the same version; with --tag, the tag is v<version>; CHANGELOG.md has a dated section
//     for the version (newest first, Keep a Changelog subsections with entries), a link reference
//     for it, and only links that resolve, and its [Unreleased] section holds no entries;
//     package.json names an icon, a PNG of at least 128 by 128 pixels in the repository. On
//     success it prints name, version, tag, vsix and pre-release as key=value lines for
//     $GITHUB_OUTPUT (versions 0.x are pre-releases).
//   node scripts/release-check.mjs --vsix-manifest <dir>/extension.vsixmanifest [--pre-release]
//     The manifest of a packaged and unpacked VSIX: its Identity (publisher, name, version), engine
//     and extension kind match package.json, the PreRelease property is present exactly with
//     --pre-release, and the icon package.json names was packaged.
// Options: --root <dir> reads package.json, the engine and CHANGELOG.md from <dir> (default: the
// repository). Exit codes: 0 every check passes, 1 a check fails, 2 usage or input error.
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/** The subsections Keep a Changelog 1.1.0 defines, in its order. */
export const CHANGE_TYPES = Object.freeze([
  'Added',
  'Changed',
  'Deprecated',
  'Removed',
  'Fixed',
  'Security',
]);

const PRE_RELEASE_PROPERTY = 'Microsoft.VisualStudio.Code.PreRelease';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
/** The smallest icon the marketplaces accept, in pixels per side. */
export const ICON_MIN_PIXELS = 128;
const USAGE = `Usage:
  node scripts/release-check.mjs [--tag v<version>] [--root <dir>]
  node scripts/release-check.mjs --vsix-manifest <extension.vsixmanifest> [--pre-release] [--root <dir>]`;

class UsageError extends Error {}

/**
 * @typedef {{ name: string, publisher: string, version: string, repository: string,
 *   engine: string, extensionKind: string[], icon: string | undefined }} Manifest
 */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value */
function text(value) {
  return typeof value === 'string' ? value : '';
}

/**
 * The fields of package.json the checks use. The repository URL loses a trailing .git.
 * @param {unknown} json
 * @returns {Manifest}
 */
export function readManifestFields(json) {
  if (!isRecord(json)) {
    throw new UsageError('package.json is not a JSON object');
  }
  const repository = isRecord(json.repository) ? text(json.repository.url) : text(json.repository);
  return {
    name: text(json.name),
    publisher: text(json.publisher),
    version: text(json.version),
    repository: repository.replace(/^git\+/, '').replace(/\.git$/, ''),
    engine: isRecord(json.engines) ? text(json.engines.vscode) : '',
    extensionKind: Array.isArray(json.extensionKind) ? json.extensionKind.map(text) : [],
    icon: typeof json.icon === 'string' ? json.icon : undefined,
  };
}

/**
 * Problems with the versions in package.json, the engine package and pyproject.toml.
 * @param {string} version package.json's
 * @param {string} engineInit engine/hearback_engine/__init__.py
 * @param {string} pyproject engine/pyproject.toml
 * @returns {string[]}
 */
export function versionProblems(version, engineInit, pyproject) {
  const problems = [];
  if (!/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(version)) {
    // The Marketplace accepts major.minor.patch only (semver, so without leading zeros);
    // pre-releases are marked, not suffixed.
    problems.push(`package.json: version ${JSON.stringify(version)} is not major.minor.patch`);
  }
  const engine = /^ENGINE_VERSION\s*=\s*"([^"]*)"/m.exec(engineInit)?.[1];
  if (engine !== version) {
    problems.push(
      `engine/hearback_engine/__init__.py: ENGINE_VERSION is ${JSON.stringify(engine ?? null)}, package.json has ${version}`,
    );
  }
  // The first version key, which is the [project] table's (as test/repo/versions.test.ts reads it).
  const project = /^version\s*=\s*"([^"]*)"/m.exec(pyproject)?.[1];
  if (project !== version) {
    problems.push(
      `engine/pyproject.toml: version is ${JSON.stringify(project ?? null)}, package.json has ${version}`,
    );
  }
  return problems;
}

/**
 * Problems with the tag that triggered a release.
 * @param {string} tag
 * @param {string} version
 * @returns {string[]}
 */
export function tagProblems(tag, version) {
  const name = tag.replace(/^refs\/tags\//, '');
  return name === `v${version}`
    ? []
    : [`the tag ${name} does not match package.json's version ${version} (expected v${version})`];
}

/**
 * The width and height of a PNG, from its IHDR chunk, which always comes first; undefined for
 * anything else.
 * @param {Buffer} bytes
 * @returns {{ width: number, height: number } | undefined}
 */
export function pngSize(bytes) {
  if (
    bytes.length < 24 ||
    !bytes.subarray(0, 8).equals(PNG_SIGNATURE) ||
    bytes.toString('latin1', 12, 16) !== 'IHDR'
  ) {
    return undefined;
  }
  return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

/**
 * Problems with the extension icon for a release (plan WP29): package.json names a PNG inside the
 * repository of at least 128 by 128 pixels. vsce packages without one, so the release checks it.
 * @param {string | undefined} icon package.json's icon
 * @param {(relativePath: string) => Buffer | undefined} read a file of the repository
 * @returns {string[]}
 */
export function iconProblems(icon, read) {
  const minimum = `${String(ICON_MIN_PIXELS)} by ${String(ICON_MIN_PIXELS)} pixels`;
  if (icon === undefined || icon.trim() === '') {
    return [`package.json: no icon; the marketplaces want a PNG of at least ${minimum}`];
  }
  const file = path.posix.normalize(icon.replaceAll('\\', '/'));
  if (
    file === '..' ||
    file.startsWith('../') ||
    path.posix.isAbsolute(file) ||
    /^[a-z]:/i.test(file)
  ) {
    return [`package.json: the icon ${icon} is not a file of the repository`];
  }
  if (!/\.png$/i.test(file)) {
    return [`package.json: the icon ${icon} is not a PNG`];
  }
  const bytes = read(file);
  if (bytes === undefined) {
    return [`package.json: the icon ${icon} does not exist`];
  }
  const size = pngSize(bytes);
  if (size === undefined) {
    return [`${icon}: not a PNG file`];
  }
  if (size.width < ICON_MIN_PIXELS || size.height < ICON_MIN_PIXELS) {
    return [
      `${icon}: ${String(size.width)} by ${String(size.height)} pixels; the marketplaces want at least ${minimum}`,
    ];
  }
  return [];
}

/**
 * The version sections of a Keep a Changelog file, newest first.
 * @param {string} changelog
 * @returns {{ label: string, date: string | undefined, heading: string, body: string, line: number }[]}
 */
export function changelogSections(changelog) {
  const lines = changelog.split(/\r?\n/);
  /** @type {{ label: string, date: string | undefined, heading: string, body: string, line: number }[]} */
  const sections = [];
  let fenced = false;
  /** @type {{ label: string, date: string | undefined, heading: string, start: number, line: number } | undefined} */
  let open;
  const close = (/** @type {number} */ end) => {
    if (open !== undefined) {
      const { start, ...rest } = open;
      sections.push({ ...rest, body: lines.slice(start, end).join('\n') });
    }
  };
  lines.forEach((line, index) => {
    if (line.startsWith('```')) {
      fenced = !fenced;
    }
    if (fenced || !line.startsWith('## ')) {
      return;
    }
    close(index);
    const match = /^## \[([^\]]+)\](?: - (\S+))?\s*$/.exec(line);
    open = {
      label: match?.[1] ?? line.slice(3).trim(),
      date: match?.[2],
      heading: line,
      start: index + 1,
      line: index + 1,
    };
  });
  // The link references after the last section are not part of it.
  const end = lines.findIndex(
    (line, index) => index >= (open?.start ?? lines.length) && /^\[[^\]]+\]:\s/.test(line),
  );
  close(end === -1 ? lines.length : end);
  return sections;
}

/**
 * The link reference definitions ([label]: url) of a Markdown text, by lower-case label.
 * @param {string} markdown
 * @returns {Map<string, string>}
 */
export function linkReferences(markdown) {
  const references = new Map();
  for (const match of markdown.matchAll(/^\[([^\]]+)\]:\s*(\S+)/gm)) {
    references.set((match[1] ?? '').toLowerCase(), match[2] ?? '');
  }
  return references;
}

/** @param {string} date */
function isCalendarDate(date) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (!match) {
    return false;
  }
  const parsed = new Date(`${date}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().startsWith(date);
}

/**
 * Whether an [Unreleased] section's body holds entries: any text but blank lines, HTML comments
 * and subsection headings, so that `## [Unreleased]` alone, or with empty headings, passes.
 * @param {string} body
 */
export function hasEntries(body) {
  return body
    .replace(/<!--[\s\S]*?(?:-->|$)/g, '')
    .split(/\r?\n/)
    .some((line) => line.trim() !== '' && !/^###\s/.test(line));
}

/**
 * Problems with CHANGELOG.md for a release of `version`.
 * @param {string} changelog
 * @param {string} version
 * @param {{ repository: string, exists: (relativePath: string) => boolean }} context
 * @returns {string[]}
 */
export function changelogProblems(changelog, version, context) {
  /** @type {string[]} */
  const problems = [];
  const sections = changelogSections(changelog);
  const versions = sections.filter(({ label }) => label.toLowerCase() !== 'unreleased');
  const matching = versions.filter(({ label }) => label === version);
  if (matching.length !== 1) {
    return [
      matching.length === 0
        ? `CHANGELOG.md: no section "## [${version}] - YYYY-MM-DD"`
        : `CHANGELOG.md: ${String(matching.length)} sections for ${version}`,
    ];
  }
  const section = matching[0];
  if (section === undefined) {
    return problems;
  }
  const where = `CHANGELOG.md line ${String(section.line)}`;
  if (section.date === undefined || !isCalendarDate(section.date)) {
    problems.push(`${where}: the heading needs a release date, "## [${version}] - YYYY-MM-DD"`);
  }
  if (versions[0] !== section) {
    problems.push(`${where}: ${version} is not the newest version section`);
  }
  for (const other of sections) {
    if (
      other !== section &&
      other.label.toLowerCase() !== 'unreleased' &&
      other.date === undefined
    ) {
      problems.push(
        `CHANGELOG.md line ${String(other.line)}: "${other.heading}" has no release date`,
      );
    }
  }
  // What is still under Unreleased would ship without its section, and changelog.test.ts would
  // count it toward the commands and settings the released sections must name.
  for (const other of sections) {
    if (other.label.toLowerCase() === 'unreleased' && hasEntries(other.body)) {
      problems.push(
        `CHANGELOG.md line ${String(other.line)}: [Unreleased] still has entries; move them into the section of ${version} before the release`,
      );
    }
  }

  const subsections = [...section.body.matchAll(/^### (.+?)\s*$/gm)].map((match) => match[1] ?? '');
  if (subsections.length === 0) {
    problems.push(`${where}: the section has no subsection (### ${CHANGE_TYPES.join(', ### ')})`);
  }
  for (const name of subsections) {
    if (!CHANGE_TYPES.includes(name)) {
      problems.push(`${where}: "### ${name}" is not one of ${CHANGE_TYPES.join(', ')}`);
    }
  }
  const duplicates = subsections.filter((name, index) => subsections.indexOf(name) !== index);
  if (duplicates.length > 0) {
    problems.push(`${where}: repeated subsections ${[...new Set(duplicates)].join(', ')}`);
  }
  const order = subsections.map((name) => CHANGE_TYPES.indexOf(name)).filter((index) => index >= 0);
  if (order.some((index, position) => position > 0 && index < (order[position - 1] ?? -1))) {
    problems.push(`${where}: subsections are not in the order ${CHANGE_TYPES.join(', ')}`);
  }
  for (const part of section.body.split(/^### .*$/m).slice(1)) {
    if (!/^\s*[-*] \S/m.test(part)) {
      problems.push(`${where}: a subsection has no entry`);
      break;
    }
  }

  const references = linkReferences(changelog);
  const own = references.get(version.toLowerCase());
  const repository = context.repository;
  const previous = versions[versions.indexOf(section) + 1]?.label;
  const expected = [`${repository}/releases/tag/v${version}`];
  if (previous !== undefined) {
    expected.push(`${repository}/compare/v${previous}...v${version}`);
  }
  if (own === undefined) {
    problems.push(`CHANGELOG.md: no link reference "[${version}]: ${expected[0] ?? ''}"`);
  } else if (!expected.includes(own)) {
    problems.push(`CHANGELOG.md: [${version}] links to ${own}, expected ${expected.join(' or ')}`);
  }
  for (const { label, line } of sections) {
    if (!references.has(label.toLowerCase())) {
      problems.push(`CHANGELOG.md line ${String(line)}: no link reference for [${label}]`);
    }
  }

  for (const match of section.body.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = match[1] ?? '';
    if (/^http:\/\//i.test(target)) {
      problems.push(`${where}: ${target} is not https`);
    } else if (!/^(https:|mailto:|#)/i.test(target)) {
      const file = target.split('#')[0] ?? '';
      // A link that leaves the repository breaks on GitHub, even when the file exists locally.
      const normalized = path.posix.normalize(file);
      const outside = file.startsWith('/') || normalized === '..' || normalized.startsWith('../');
      if (file === '' || outside || !context.exists(file)) {
        problems.push(`${where}: the link ${target} names no file of the repository`);
      }
    }
  }
  return problems;
}

/** @param {string} value */
function unescapeXml(value) {
  return value
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&amp;', '&');
}

/** @param {string} attributes @returns {Map<string, string>} */
function attributesOf(attributes) {
  const map = new Map();
  for (const match of attributes.matchAll(/([\w:.-]+)\s*=\s*"([^"]*)"/g)) {
    map.set(match[1] ?? '', unescapeXml(match[2] ?? ''));
  }
  return map;
}

/**
 * The parts of extension.vsixmanifest the checks use.
 * @param {string} xml
 */
export function readVsixManifest(xml) {
  const identity = /<Identity\b([^>]*?)\/?>/.exec(xml);
  /** @type {Map<string, string>} */
  const properties = new Map();
  for (const match of xml.matchAll(/<Property\b([^>]*?)\/?>/g)) {
    const attributes = attributesOf(match[1] ?? '');
    properties.set(attributes.get('Id') ?? '', attributes.get('Value') ?? '');
  }
  const icon = /<Icon>([^<]*)<\/Icon>/.exec(xml)?.[1];
  return {
    identity: identity === null ? undefined : attributesOf(identity[1] ?? ''),
    properties,
    icon: icon === undefined ? undefined : unescapeXml(icon.trim()),
  };
}

/**
 * Problems with a packaged VSIX's manifest.
 * @param {string} xml
 * @param {Manifest} manifest
 * @param {{ preRelease: boolean, exists: (relativePath: string) => boolean }} context
 *   exists() answers for paths inside the unpacked VSIX
 * @returns {string[]}
 */
export function vsixManifestProblems(xml, manifest, context) {
  const { identity, properties, icon } = readVsixManifest(xml);
  if (identity === undefined) {
    return ['extension.vsixmanifest: no Identity element'];
  }
  const problems = [];
  /** @type {[string, string | undefined, string][]} */
  const expected = [
    ['Identity Id', identity.get('Id'), manifest.name],
    ['Identity Publisher', identity.get('Publisher'), manifest.publisher],
    ['Identity Version', identity.get('Version'), manifest.version],
    ['Identity Language', identity.get('Language'), 'en-US'],
    ['engine', properties.get('Microsoft.VisualStudio.Code.Engine'), manifest.engine],
    [
      'extension kind',
      properties.get('Microsoft.VisualStudio.Code.ExtensionKind'),
      manifest.extensionKind.join(','),
    ],
  ];
  for (const [what, actual, wanted] of expected) {
    if (actual !== wanted) {
      problems.push(
        `extension.vsixmanifest: ${what} is ${JSON.stringify(actual ?? null)}, expected ${JSON.stringify(wanted)}`,
      );
    }
  }
  const preRelease = properties.get(PRE_RELEASE_PROPERTY);
  if (context.preRelease && preRelease !== 'true') {
    problems.push(
      `extension.vsixmanifest: no ${PRE_RELEASE_PROPERTY} property with the value true; package with --pre-release`,
    );
  } else if (!context.preRelease && preRelease !== undefined) {
    problems.push(
      `extension.vsixmanifest: ${PRE_RELEASE_PROPERTY} is ${preRelease}, but this is no pre-release`,
    );
  }
  if (manifest.icon !== undefined) {
    const packaged = `extension/${manifest.icon.replace(/^\.\//, '')}`;
    if (icon !== packaged) {
      problems.push(
        `extension.vsixmanifest: Icon is ${JSON.stringify(icon ?? null)}, expected ${packaged}`,
      );
    } else if (!context.exists(packaged)) {
      problems.push(`the icon ${packaged} is not in the VSIX`);
    }
  }
  return problems;
}

/**
 * @param {readonly string[]} argv
 * @returns {{ tag?: string, vsixManifest?: string, preRelease: boolean, root: string }}
 */
export function parseArguments(argv) {
  /** @type {{ tag?: string, vsixManifest?: string, preRelease: boolean, root: string }} */
  const options = { preRelease: false, root: repoRoot };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const value = () => {
      const next = argv[++index];
      if (next === undefined || next.startsWith('--')) {
        throw new UsageError(`${String(argument)} needs a value`);
      }
      return next;
    };
    switch (argument) {
      case '--tag':
        options.tag = value();
        break;
      case '--vsix-manifest':
        options.vsixManifest = value();
        break;
      case '--root':
        options.root = path.resolve(value());
        break;
      case '--pre-release':
        options.preRelease = true;
        break;
      default:
        throw new UsageError(`unknown argument ${String(argument)}`);
    }
  }
  if (options.vsixManifest === undefined && options.preRelease) {
    throw new UsageError('--pre-release goes with --vsix-manifest');
  }
  if (options.vsixManifest !== undefined && options.tag !== undefined) {
    throw new UsageError('--tag and --vsix-manifest are separate checks');
  }
  return options;
}

/** @param {string} file */
function readInput(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    throw new UsageError(`cannot read ${file}: ${String(error)}`);
  }
}

/**
 * Runs the checks. Returns the exit code and the lines for stdout and stderr.
 * @param {readonly string[]} argv
 * @param {{ annotate?: boolean }} [environment] GitHub Actions error annotations
 * @returns {{ code: number, out: string[], err: string[] }}
 */
export function run(argv, environment = {}) {
  /** @type {string[]} */
  let problems;
  /** @type {string[]} */
  let out;
  try {
    const options = parseArguments(argv);
    let packageJson;
    try {
      packageJson = JSON.parse(readInput(path.join(options.root, 'package.json')));
    } catch (error) {
      throw error instanceof UsageError ? error : new UsageError(`package.json: ${String(error)}`);
    }
    const manifest = readManifestFields(packageJson);
    if (options.vsixManifest !== undefined) {
      const unpacked = path.dirname(path.resolve(options.vsixManifest));
      problems = vsixManifestProblems(readInput(options.vsixManifest), manifest, {
        preRelease: options.preRelease,
        exists: (relative) => existsSync(path.join(unpacked, relative)),
      });
      out = [
        `extension.vsixmanifest: ${manifest.publisher}.${manifest.name} ${manifest.version}` +
          (options.preRelease ? ', pre-release' : ''),
      ];
    } else {
      problems = [
        ...versionProblems(
          manifest.version,
          readInput(path.join(options.root, 'engine', 'hearback_engine', '__init__.py')),
          readInput(path.join(options.root, 'engine', 'pyproject.toml')),
        ),
        ...(options.tag === undefined ? [] : tagProblems(options.tag, manifest.version)),
        ...changelogProblems(readInput(path.join(options.root, 'CHANGELOG.md')), manifest.version, {
          repository: manifest.repository,
          exists: (relative) => existsSync(path.join(options.root, relative)),
        }),
        ...iconProblems(manifest.icon, (relative) => {
          try {
            return readFileSync(path.join(options.root, relative));
          } catch {
            return undefined;
          }
        }),
      ];
      const major = Number(manifest.version.split('.')[0]);
      out = [
        `name=${manifest.name}`,
        `version=${manifest.version}`,
        `tag=v${manifest.version}`,
        `vsix=${manifest.name}-${manifest.version}.vsix`,
        `pre-release=${String(major === 0)}`,
      ];
    }
  } catch (error) {
    if (error instanceof UsageError) {
      return { code: EXIT_USAGE, out: [], err: [`release-check: ${error.message}`, USAGE] };
    }
    throw error;
  }
  if (problems.length > 0) {
    return {
      code: EXIT_FAILED,
      out: [],
      err: problems.map((problem) =>
        environment.annotate === true
          ? `::error title=Release check::${problem}`
          : `release-check: ${problem}`,
      ),
    };
  }
  return { code: EXIT_OK, out, err: [] };
}

function isMainModule() {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const { code, out, err } = run(process.argv.slice(2), {
    annotate: process.env.GITHUB_ACTIONS === 'true',
  });
  for (const line of out) {
    console.log(line);
  }
  for (const line of err) {
    console.error(line);
  }
  process.exitCode = code;
}
