// @ts-check
// The notes of a GitHub release (WP29, ADR 020): the CHANGELOG.md section of the version, with
// relative links made absolute at the tag, and the SHA-256 of the attached VSIX from SHA256SUMS.
//   node scripts/release-notes.mjs [--version 0.1.0] [--checksums SHA256SUMS] [--root <dir>]
// The version defaults to package.json's, the tag to v<version>. The notes go to stdout.
// Exit codes: 0 written, 1 the CHANGELOG has no section for the version, 2 usage or input error.
import { readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { changelogSections, readManifestFields } from './release-check.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

const USAGE =
  'Usage: node scripts/release-notes.mjs [--version <x.y.z>] [--checksums <SHA256SUMS>] [--root <dir>]';

class UsageError extends Error {}

/**
 * The body of the CHANGELOG section of `version`, without its heading, with relative links made
 * absolute at `tag` on GitHub: pages under blob/, images under raw/ (as vsce does for the README).
 * Undefined when there is no such section.
 * @param {string} changelog
 * @param {string} version
 * @param {{ repository: string, tag: string }} context
 * @returns {string | undefined}
 */
export function releaseBody(changelog, version, context) {
  const section = changelogSections(changelog).find(({ label }) => label === version);
  if (section === undefined) {
    return undefined;
  }
  const absolute = (/** @type {string} */ target, /** @type {boolean} */ image) =>
    /^([a-z][a-z0-9+.-]*:|#)/i.test(target)
      ? target
      : `${context.repository}/${image ? 'raw' : 'blob'}/${context.tag}/${target.replace(/^\.\//, '')}`;
  return section.body
    .replace(
      /(!\[[^\]]*)?\]\(([^)\s]+)\)/g,
      (_, /** @type {string | undefined} */ image, /** @type {string} */ target) =>
        `${image ?? ''}](${absolute(target, image !== undefined)})`,
    )
    .trim();
}

/**
 * Joins the lines that the CHANGELOG wraps at 100 columns, because GitHub shows every line break
 * of a release's notes. Headings, list items, tables, quotes and code blocks keep their lines.
 * @param {string} markdown
 * @returns {string}
 */
export function unwrap(markdown) {
  /** @type {string[]} */
  const lines = [];
  let fenced = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      lines.push(line);
      continue;
    }
    const previous = lines.at(-1);
    const joins =
      !fenced &&
      previous !== undefined &&
      previous.trim() !== '' &&
      !/^\s*(#|```|\|)/.test(previous) &&
      line.trim() !== '' &&
      !/^\s*(#|[-*+] |\d+\. |\||>)/.test(line);
    if (joins) {
      lines[lines.length - 1] = `${previous} ${line.trim()}`;
    } else {
      lines.push(line);
    }
  }
  return lines.join('\n');
}

/**
 * The release notes: the CHANGELOG body and, when given, the checksums of SHA256SUMS. The release
 * attaches the VSIX and SHA256SUMS, which holds the VSIX's line only (ci.yml's package job).
 * @param {string} body
 * @param {string | undefined} checksums the text of a SHA256SUMS file
 * @returns {string}
 */
export function releaseNotes(body, checksums) {
  const lines = [unwrap(body)];
  const sums = (checksums ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (sums.length > 0) {
    lines.push(
      '',
      '### SHA-256',
      '',
      'The attached VSIX, as `sha256sum --check SHA256SUMS` verifies it:',
      '',
      '```text',
      ...sums,
      '```',
    );
  }
  return `${lines.join('\n')}\n`;
}

/**
 * @param {readonly string[]} argv
 * @returns {{ version?: string, checksums?: string, root: string }}
 */
export function parseArguments(argv) {
  /** @type {{ version?: string, checksums?: string, root: string }} */
  const options = { root: repoRoot };
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new UsageError(`${String(argument)} needs a value`);
    }
    index++;
    switch (argument) {
      case '--version':
        options.version = next;
        break;
      case '--checksums':
        options.checksums = next;
        break;
      case '--root':
        options.root = path.resolve(next);
        break;
      default:
        throw new UsageError(`unknown argument ${String(argument)}`);
    }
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
 * @param {readonly string[]} argv
 * @returns {{ code: number, out: string, err: string[] }}
 */
export function run(argv) {
  try {
    const options = parseArguments(argv);
    let packageJson;
    try {
      packageJson = JSON.parse(readInput(path.join(options.root, 'package.json')));
    } catch (error) {
      throw error instanceof UsageError ? error : new UsageError(`package.json: ${String(error)}`);
    }
    const manifest = readManifestFields(packageJson);
    const version = options.version ?? manifest.version;
    const body = releaseBody(readInput(path.join(options.root, 'CHANGELOG.md')), version, {
      repository: manifest.repository,
      tag: `v${version}`,
    });
    if (body === undefined) {
      return {
        code: EXIT_FAILED,
        out: '',
        err: [`release-notes: CHANGELOG.md has no section for ${version}`],
      };
    }
    const checksums = options.checksums === undefined ? undefined : readInput(options.checksums);
    return { code: EXIT_OK, out: releaseNotes(body, checksums), err: [] };
  } catch (error) {
    if (error instanceof UsageError) {
      return { code: EXIT_USAGE, out: '', err: [`release-notes: ${error.message}`, USAGE] };
    }
    throw error;
  }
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
  const { code, out, err } = run(process.argv.slice(2));
  process.stdout.write(out);
  for (const line of err) {
    console.error(line);
  }
  process.exitCode = code;
}
