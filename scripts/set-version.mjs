// @ts-check
// Sets the version of Hearback everywhere it is written (CLAUDE.md, Conventions, Versions):
//   - package.json, and the two root entries of package-lock.json that npm keeps equal to it;
//   - ENGINE_VERSION in engine/hearback_engine/__init__.py;
//   - the [project] version of engine/pyproject.toml;
//   - engineVersion in the shared examples (shared/examples/*.json), which are engine results
//     (npm run snapshots:update would write the same).
// test/repo/versions.test.ts checks that they agree. Only these lines change; the rest of each
// file stays byte for byte as it was.
//
// Usage: npm run version:set -- <major.minor.patch> [--root <dir>]
// Exit codes: 0 set (or already set), 1 a file could not be updated, 2 usage error.
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const USAGE = 'Usage: npm run version:set -- <major.minor.patch> [--root <dir>]';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_USAGE = 2;

/**
 * The marketplaces accept major.minor.patch only (no pre-release suffix): pre-releases are
 * marked by vsce's --pre-release flag instead (ADR 020).
 */
export const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Replaces exactly one match of `pattern` in `text`, keeping its first and third groups.
 * @param {string} text
 * @param {RegExp} pattern three groups: before, the old version, after
 * @param {string} version
 * @param {string} what for the error message
 */
function replaceOnce(text, pattern, version, what) {
  const matches = [...text.matchAll(new RegExp(pattern.source, `${pattern.flags}g`))];
  if (matches.length !== 1) {
    throw new Error(`${what}: expected one version, found ${String(matches.length)}`);
  }
  return text.replace(pattern, (_, before, _old, after) => `${before}${version}${after}`);
}

/**
 * package.json with a new version. The top-level "version" is the only key at two spaces'
 * indentation with that name.
 * @param {string} text
 * @param {string} version
 */
export function setPackageVersion(text, version) {
  const result = replaceOnce(text, /^( {2}"version": ")([^"]*)(",?)$/m, version, 'package.json');
  if (/** @type {{ version?: unknown }} */ (JSON.parse(result)).version !== version) {
    throw new Error('package.json: the top-level version did not change');
  }
  return result;
}

/**
 * package-lock.json with a new version in its two root entries: the top-level "version" and
 * packages[""].version, as `npm version` writes them.
 * @param {string} text
 * @param {string} version
 */
export function setLockVersion(text, version) {
  const withTop = replaceOnce(
    text,
    /^( {2}"version": ")([^"]*)(",?)$/m,
    version,
    'package-lock.json (top level)',
  );
  const result = replaceOnce(
    withTop,
    /^( {4}"": \{\n(?: {6}"[^"]+": [^\n]*\n)*? {6}"version": ")([^"]*)(",?)$/m,
    version,
    'package-lock.json (packages[""])',
  );
  const lock =
    /** @type {{ version?: unknown, packages?: Record<string, { version?: unknown }> }} */ (
      JSON.parse(result)
    );
  if (lock.version !== version || lock.packages?.['']?.version !== version) {
    throw new Error('package-lock.json: the root entries did not change');
  }
  return result;
}

/**
 * engine/hearback_engine/__init__.py with a new ENGINE_VERSION.
 * @param {string} text
 * @param {string} version
 */
export function setEngineVersion(text, version) {
  return replaceOnce(
    text,
    /^(ENGINE_VERSION = ")([^"]*)(")$/m,
    version,
    'engine/hearback_engine/__init__.py',
  );
}

/**
 * engine/pyproject.toml with a new version in its [project] table (the first "version" key after
 * the table header, before the next table).
 * @param {string} text
 * @param {string} version
 */
export function setPyprojectVersion(text, version) {
  return replaceOnce(
    text,
    /^(\[project\]\n(?:(?!\[)[^\n]*\n)*?version = ")([^"]*)(")$/m,
    version,
    'engine/pyproject.toml',
  );
}

/**
 * A shared example with a new engineVersion wherever it carries one; unchanged otherwise.
 * @param {string} text
 * @param {string} version
 */
export function setExampleVersion(text, version) {
  return text.replace(
    /("engineVersion":\s*")([^"]*)(")/g,
    (_, before, _old, after) => `${before}${version}${after}`,
  );
}

/**
 * The files that carry the version, relative to `root`, each with the function that sets it.
 * @param {string} root
 * @returns {[string, (text: string, version: string) => string][]}
 */
export function versionFiles(root) {
  const examples = readdirSync(path.join(root, 'shared', 'examples'))
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => `shared/examples/${name}`);
  return [
    ['package.json', setPackageVersion],
    ['package-lock.json', setLockVersion],
    ['engine/hearback_engine/__init__.py', setEngineVersion],
    ['engine/pyproject.toml', setPyprojectVersion],
    ...examples.map(
      (file) => /** @type {[string, typeof setExampleVersion]} */ ([file, setExampleVersion]),
    ),
  ];
}

/**
 * Sets `version` in every file under `root`. All files are computed before any is written, so a
 * failure leaves the files as they were.
 * @param {string} root
 * @param {string} version
 * @returns {string[]} the files that changed, relative to root
 */
export function setVersion(root, version) {
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(`"${version}" is not a version of the form major.minor.patch, such as 0.1.0`);
  }
  const updates = versionFiles(root).map(([file, set]) => {
    const absolute = path.join(root, file);
    const before = readFileSync(absolute, 'utf8');
    return { file, absolute, before, after: set(before, version) };
  });
  const changed = updates.filter(({ before, after }) => before !== after);
  for (const { absolute, after } of changed) {
    writeFileSync(absolute, after);
  }
  return changed.map(({ file }) => file);
}

/**
 * The command line: one version and an optional --root.
 * @param {readonly string[]} argv
 * @returns {{ code: number, out: string[], err: string[] }}
 */
export function run(argv) {
  /** @type {string | undefined} */
  let version;
  let root = repoRoot;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index] ?? '';
    if (argument === '--root') {
      const next = argv[index + 1];
      if (next === undefined) {
        return { code: EXIT_USAGE, out: [], err: ['--root needs a directory', USAGE] };
      }
      root = path.resolve(next);
      index++;
    } else if (version === undefined && !argument.startsWith('-')) {
      version = argument;
    } else {
      return { code: EXIT_USAGE, out: [], err: [`Unexpected argument ${argument}`, USAGE] };
    }
  }
  if (version === undefined) {
    return { code: EXIT_USAGE, out: [], err: [USAGE] };
  }
  if (!VERSION_PATTERN.test(version)) {
    return {
      code: EXIT_USAGE,
      out: [],
      err: [`"${version}" is not a version of the form major.minor.patch, such as 0.1.0`],
    };
  }
  try {
    const changed = setVersion(root, version);
    return {
      code: EXIT_OK,
      out:
        changed.length === 0
          ? [`Every file already carries ${version}.`]
          : [`Set ${version} in:`, ...changed.map((file) => `  ${file}`)],
      err: [],
    };
  } catch (error) {
    return {
      code: EXIT_FAILED,
      out: [],
      err: [error instanceof Error ? error.message : String(error)],
    };
  }
}

if (
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { code, out, err } = run(process.argv.slice(2));
  for (const line of out) {
    console.log(line);
  }
  for (const line of err) {
    console.error(line);
  }
  process.exitCode = code;
}
