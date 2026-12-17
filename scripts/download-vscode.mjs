// @ts-check
// Downloads the VS Code build that VSCODE_TEST_VERSION names (default 'stable', as
// .vscode-test.mjs reads it) into .vscode-test/, where npm run test:integration,
// npm run test:perf:vscode (through @vscode/test-cli) and npm run test:untrusted look for it.
// CI runs it before the step that starts VS Code:
//   node scripts/download-vscode.mjs
// @vscode/test-electron looks a pinned version up in the update service's list of releases unless
// its build is already in the folder, and it makes that request once: on a cold cache one failed
// connection failed a job before any test ran. This script makes up to four attempts at the whole
// download, the version lookup included, waiting 5, 10 and 20 s in between, and retries nothing
// else. With the build in the folder, a pinned version needs no network; for 'stable',
// test-electron asks for the newest release and falls back to the newest build in the folder when
// that request fails. The command line also gives each address of a host 2 s to connect instead of
// Node's 250 ms (network family autoselection): the failed connection on a cold cache was an
// AggregateError [ETIMEDOUT] from that default. Exit codes: 0 the build is in the folder; 1 every
// attempt failed.
import { realpathSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;

/** The waits between the attempts, in milliseconds: four attempts in all. */
export const DELAYS_MS = Object.freeze([5_000, 10_000, 20_000]);

/**
 * How long the command line lets each address of a host try to connect, in milliseconds, in place
 * of Node's default of 250 (net.setDefaultAutoSelectFamilyAttemptTimeout).
 */
export const CONNECT_ATTEMPT_TIMEOUT_MS = 2_000;

/**
 * The folder the test runs use: test-cli leaves test-electron's default, `.vscode-test` in the
 * working directory, which npm run sets to the repository root, and scripts/test-untrusted.mjs
 * names the same folder.
 */
export const CACHE_PATH = path.join(
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  '.vscode-test',
);

/**
 * @typedef {{ report(report: { stage: string } & Record<string, unknown>): void,
 *   error(error: unknown): void }} Reporter
 * @typedef {(options: { version: string, cachePath: string, reporter: Reporter }) =>
 *   Promise<string>} Download
 * @typedef {(milliseconds: number) => Promise<void>} Sleep
 * @typedef {(line: string) => void} Log
 */

/** @param {unknown} error */
export function describeError(error) {
  return typeof error === 'string' ? error : inspect(error);
}

/**
 * Calls `attempt` until it resolves, at most `delays.length + 1` times, and resolves with its
 * result. After each failure it logs the error and waits the next delay; after the last one it
 * rejects with that failure's error.
 * @template T
 * @param {(attempt: number) => Promise<T>} attempt Called with the attempt's number, from 1.
 * @param {{ delays: readonly number[], sleep: Sleep, log: Log }} options
 * @returns {Promise<T>}
 */
export async function withRetries(attempt, { delays, sleep, log }) {
  const attempts = String(delays.length + 1);
  for (let index = 0; ; index++) {
    try {
      return await attempt(index + 1);
    } catch (error) {
      const failed = `download-vscode: attempt ${String(index + 1)} of ${attempts} failed`;
      log(`${failed}: ${describeError(error)}`);
      const delay = delays[index];
      if (delay === undefined) {
        throw error;
      }
      log(`download-vscode: retrying in ${String(delay / 1000)} s`);
      await sleep(delay);
    }
  }
}

/**
 * test-electron's progress as plain lines: its console reporter starts a spinner for every
 * attempt, which a failed attempt would leave running in a terminal. Progress goes to `out`; the
 * failures that test-electron reports, its own retries of the archive download among them, go to
 * `err`.
 * @param {Log} out
 * @param {Log} err
 * @returns {Reporter}
 */
function lineReporter(out, err) {
  return {
    report(report) {
      const { stage } = report;
      if (stage === 'resolvedVersion') {
        out(`Validated version: ${String(report.version)}`);
      } else if (stage === 'foundMatchingInstall') {
        out(`Found existing install in ${String(report.downloadedPath)}`);
      } else if (stage === 'downloading' && report.bytesSoFar === 0) {
        out(`Downloading ${String(report.url)}`);
      } else if (stage === 'retrying') {
        const cause = describeError(report.error);
        err(`download-vscode: test-electron retries the download after: ${cause}`);
      } else if (stage === 'newInstallComplete') {
        out(`Downloaded VS Code into ${String(report.downloadedPath)}`);
      }
    },
    error(error) {
      // test-electron calls this with the cause, such as a reset stream or a failed unzip, before
      // it throws a generic error ('Failed to download and unzip VS Code <version>' after its last
      // try at the archive), which is all that withRetries sees.
      err(`download-vscode: test-electron: ${describeError(error)}`);
    },
  };
}

/** @type {Download} */
async function downloadAndUnzip(options) {
  const { downloadAndUnzipVSCode } = await import('@vscode/test-electron');
  return downloadAndUnzipVSCode(options);
}

/** @type {Sleep} */
function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * Downloads `version` into `cachePath`, with retries.
 * @param {{ version: string, cachePath?: string, download?: Download, sleep?: Sleep,
 *   delays?: readonly number[], out?: Log, err?: Log }} options
 * @returns {Promise<number>} The exit code.
 */
export async function run({
  version,
  cachePath = CACHE_PATH,
  download = downloadAndUnzip,
  sleep = wait,
  delays = DELAYS_MS,
  out = console.log,
  err = console.error,
}) {
  out(`download-vscode: VS Code ${version} into ${cachePath}`);
  try {
    const executable = await withRetries(
      () => download({ version, cachePath, reporter: lineReporter(out, err) }),
      { delays, sleep, log: err },
    );
    out(`download-vscode: VS Code ${version} is ready: ${executable}`);
    return EXIT_OK;
  } catch {
    err(`download-vscode: no attempt downloaded VS Code ${version}.`);
    return EXIT_FAILED;
  }
}

/**
 * The command line: gives each address of a host CONNECT_ATTEMPT_TIMEOUT_MS to connect, downloads
 * the version that VSCODE_TEST_VERSION names, 'stable' without it, and sets the process's exit
 * code to run()'s, so that the CI step fails after the last attempt.
 * @param {Record<string, string | undefined>} env
 * @param {typeof run} runImpl
 * @param {(milliseconds: number) => void} setConnectAttemptTimeout
 */
export async function main(
  env = process.env,
  runImpl = run,
  setConnectAttemptTimeout = net.setDefaultAutoSelectFamilyAttemptTimeout,
) {
  setConnectAttemptTimeout(CONNECT_ATTEMPT_TIMEOUT_MS);
  process.exitCode = await runImpl({ version: env.VSCODE_TEST_VERSION ?? 'stable' });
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
  await main();
}
