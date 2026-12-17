// scripts/download-vscode.mjs, which CI runs before the steps that start VS Code: bounded retries
// with growing waits around test-electron's download, and nothing else retried, without network
// (the download and the waits are injected), the folder that the test runs read, and the exit code
// of the command line.
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readText, repoRoot } from './helpers';

/** The download's progress reporter, as test-electron calls it. */
interface Reporter {
  report(report: { stage: string } & Record<string, unknown>): void;
  error(error: unknown): void;
}

type Download = (options: {
  version: string;
  cachePath: string;
  reporter: Reporter;
}) => Promise<string>;

/** The parts of the script's API the tests use; the script is plain JavaScript. */
interface DownloadVscode {
  readonly EXIT_OK: number;
  readonly EXIT_FAILED: number;
  readonly DELAYS_MS: readonly number[];
  readonly CONNECT_ATTEMPT_TIMEOUT_MS: number;
  readonly CACHE_PATH: string;
  describeError(error: unknown): string;
  withRetries<T>(
    attempt: (attempt: number) => Promise<T>,
    options: {
      delays: readonly number[];
      sleep: (milliseconds: number) => Promise<void>;
      log: (line: string) => void;
    },
  ): Promise<T>;
  run(options: {
    version: string;
    cachePath?: string;
    download?: Download;
    sleep?: (milliseconds: number) => Promise<void>;
    delays?: readonly number[];
    out?: (line: string) => void;
    err?: (line: string) => void;
  }): Promise<number>;
  main(
    env?: Record<string, string | undefined>,
    runImpl?: (options: { version: string }) => Promise<number>,
    setConnectAttemptTimeout?: (milliseconds: number) => void,
  ): Promise<void>;
}

// Not a string literal, so TypeScript does not look for declarations of the .mjs file.
const scriptPath = '../../scripts/download-vscode.mjs';
const script = (await import(/* @vite-ignore */ scriptPath)) as DownloadVscode;

/** Leaves Node's connect attempt timeout of the test process as it is. */
const keepConnectTimeout = () => undefined;

/** A recorder of the calls, in order: each attempt, wait and log line. */
function recorder() {
  const events: string[] = [];
  return {
    events,
    sleep: (milliseconds: number) => {
      events.push(`sleep ${String(milliseconds)}`);
      return Promise.resolve();
    },
    log: (line: string) => {
      events.push(`log ${line}`);
    },
  };
}

/** An attempt that fails `failures` times with these errors in turn, then resolves `result`. */
function failingTimes(failures: readonly unknown[], result = 'done', events?: string[]) {
  let calls = 0;
  const attempt = (number: number): Promise<string> => {
    calls += 1;
    events?.push(`attempt ${String(number)}`);
    const failure = failures[calls - 1];
    // test-electron rejects with strings too ('Failed to get VS Code archive location').
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- see above.
    return calls <= failures.length ? Promise.reject(failure) : Promise.resolve(result);
  };
  return { attempt, calls: () => calls };
}

/** Resolves once every promise callback queued so far has run. */
function settled(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('scripts/download-vscode.mjs: the retries', () => {
  it('makes four attempts with growing waits of a few seconds', () => {
    expect(script.DELAYS_MS).toEqual([5_000, 10_000, 20_000]);
    expect(Object.isFrozen(script.DELAYS_MS)).toBe(true);
  });

  it('tries once, waits for nothing and logs nothing when the first attempt succeeds', async () => {
    const { events, sleep, log } = recorder();
    const { attempt, calls } = failingTimes([], '/vscode/code', events);
    await expect(
      script.withRetries(attempt, { delays: script.DELAYS_MS, sleep, log }),
    ).resolves.toBe('/vscode/code');
    expect(calls()).toBe(1);
    expect(events).toEqual(['attempt 1']);
  });

  it('logs each failure with its error, waits, and stops at the first success', async () => {
    const { events, sleep, log } = recorder();
    const timeout = Object.assign(new AggregateError([], ''), { code: 'ETIMEDOUT' });
    const { attempt, calls } = failingTimes(
      [timeout, 'Failed to get VS Code archive location'],
      '/vscode/code',
      events,
    );
    await expect(
      script.withRetries(attempt, { delays: script.DELAYS_MS, sleep, log }),
    ).resolves.toBe('/vscode/code');
    expect(calls()).toBe(3);
    expect(events).toEqual([
      'attempt 1',
      `log download-vscode: attempt 1 of 4 failed: ${script.describeError(timeout)}`,
      'log download-vscode: retrying in 5 s',
      'sleep 5000',
      'attempt 2',
      'log download-vscode: attempt 2 of 4 failed: Failed to get VS Code archive location',
      'log download-vscode: retrying in 10 s',
      'sleep 10000',
      'attempt 3',
    ]);
    expect(script.describeError(timeout)).toContain('ETIMEDOUT');
  });

  it('rejects with the last error after the last attempt, without a wait after it', async () => {
    const { events, sleep, log } = recorder();
    const errors = [1, 2, 3, 4, 5].map((number) => new Error(`connect failed ${String(number)}`));
    const { attempt, calls } = failingTimes(errors, 'never', events);
    await expect(
      script.withRetries(attempt, { delays: script.DELAYS_MS, sleep, log }),
    ).rejects.toBe(errors[3]);
    expect(calls()).toBe(4);
    expect(events.filter((event) => event.startsWith('sleep '))).toEqual([
      'sleep 5000',
      'sleep 10000',
      'sleep 20000',
    ]);
    const failures = events.filter((event) => event.includes(' failed: '));
    expect(failures).toHaveLength(4);
    for (const [index, line] of failures.entries()) {
      expect(line).toContain(`attempt ${String(index + 1)} of 4 failed: Error: connect failed`);
    }
    expect(events.at(-1)).toMatch(/^log download-vscode: attempt 4 of 4 failed: /);
  });

  it('waits for each wait to end before the next attempt', async () => {
    const waits: number[] = [];
    const pending: (() => void)[] = [];
    const { attempt, calls } = failingTimes([new Error('connect ETIMEDOUT')], '/vscode/code');
    const result = script.withRetries(attempt, {
      delays: [5_000],
      sleep: (milliseconds) => {
        waits.push(milliseconds);
        return new Promise((resolve) => pending.push(resolve));
      },
      log: () => undefined,
    });
    await settled();
    expect(calls()).toBe(1);
    expect(waits).toEqual([5_000]);
    expect(pending).toHaveLength(1);
    await settled();
    expect(calls()).toBe(1);
    for (const resolve of pending.splice(0)) {
      resolve();
    }
    await settled();
    expect(calls()).toBe(2);
    await expect(result).resolves.toBe('/vscode/code');
  });

  it('counts the attempts from the delays it is given', async () => {
    const { events, sleep, log } = recorder();
    const { attempt, calls } = failingTimes(['a', 'b'], 'never', events);
    await expect(script.withRetries(attempt, { delays: [1], sleep, log })).rejects.toBe('b');
    expect(calls()).toBe(2);
    expect(events).toContain('log download-vscode: attempt 2 of 2 failed: b');
    await expect(
      script.withRetries(failingTimes(['only']).attempt, { delays: [], sleep, log }),
    ).rejects.toBe('only');
  });
});

describe('scripts/download-vscode.mjs: run()', () => {
  it('downloads the version into the folder and reports the install it finds', async () => {
    const calls: { version: string; cachePath: string }[] = [];
    const out: string[] = [];
    const err: string[] = [];
    const code = await script.run({
      version: '1.105.1',
      cachePath: '/cache',
      download: ({ version, cachePath, reporter }) => {
        calls.push({ version, cachePath });
        reporter.report({ stage: 'resolvedVersion', version });
        reporter.report({ stage: 'foundMatchingInstall', downloadedPath: '/cache/vscode-1' });
        return Promise.resolve('/cache/vscode-1/code');
      },
      sleep: () => Promise.reject(new Error('no wait expected')),
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    expect(code).toBe(script.EXIT_OK);
    expect(calls).toEqual([{ version: '1.105.1', cachePath: '/cache' }]);
    expect(out).toEqual([
      'download-vscode: VS Code 1.105.1 into /cache',
      'Validated version: 1.105.1',
      'Found existing install in /cache/vscode-1',
      'download-vscode: VS Code 1.105.1 is ready: /cache/vscode-1/code',
    ]);
    expect(err).toEqual([]);
  });

  it('succeeds after failed attempts and logs them to stderr', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const waits: number[] = [];
    let calls = 0;
    const code = await script.run({
      version: 'stable',
      cachePath: '/cache',
      download: () => {
        calls += 1;
        return calls < 3
          ? Promise.reject(new Error('getaddrinfo EAI_AGAIN'))
          : Promise.resolve('/cache/code');
      },
      sleep: (milliseconds) => {
        waits.push(milliseconds);
        return Promise.resolve();
      },
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    expect(code).toBe(script.EXIT_OK);
    expect(calls).toBe(3);
    expect(waits).toEqual([5_000, 10_000]);
    expect(err.filter((line) => line.includes('getaddrinfo EAI_AGAIN'))).toHaveLength(2);
    expect(out.at(-1)).toBe('download-vscode: VS Code stable is ready: /cache/code');
  });

  it('exits with 1 once every attempt failed, and says so', async () => {
    const err: string[] = [];
    let calls = 0;
    const code = await script.run({
      version: '1.105.1',
      cachePath: '/cache',
      download: () => {
        calls += 1;
        return Promise.reject(new Error('connect ECONNREFUSED'));
      },
      sleep: () => Promise.resolve(),
      delays: [1, 2],
      out: () => undefined,
      err: (line) => err.push(line),
    });
    expect(code).toBe(script.EXIT_FAILED);
    expect(code).not.toBe(script.EXIT_OK);
    expect(calls).toBe(3);
    expect(
      err.filter((line) => line.includes(' failed: Error: connect ECONNREFUSED')),
    ).toHaveLength(3);
    expect(err.at(-1)).toBe('download-vscode: no attempt downloaded VS Code 1.105.1.');
  });

  it("logs test-electron's retries and the cause behind its generic error", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const code = await script.run({
      version: '1.105.1',
      cachePath: '/cache',
      download: ({ version, reporter }) => {
        reporter.report({ stage: 'resolvedVersion', version });
        reporter.report({
          stage: 'retrying',
          attempt: 1,
          totalAttempts: 3,
          error: new Error('read ECONNRESET'),
        });
        reporter.error(new Error('checksum mismatch'));
        return Promise.reject(new Error(`Failed to download and unzip VS Code ${version}`));
      },
      sleep: () => Promise.resolve(),
      delays: [],
      out: (line) => out.push(line),
      err: (line) => err.push(line),
    });
    expect(code).toBe(script.EXIT_FAILED);
    // describeError() adds the stack after the first line of an Error.
    expect(err.map((line) => line.split('\n')[0])).toEqual([
      'download-vscode: test-electron retries the download after: Error: read ECONNRESET',
      'download-vscode: test-electron: Error: checksum mismatch',
      'download-vscode: attempt 1 of 1 failed: Error: Failed to download and unzip VS Code 1.105.1',
      'download-vscode: no attempt downloaded VS Code 1.105.1.',
    ]);
    expect(out).toEqual([
      'download-vscode: VS Code 1.105.1 into /cache',
      'Validated version: 1.105.1',
    ]);
  });
});

describe('scripts/download-vscode.mjs: the folder', () => {
  it('is .vscode-test in the repository root, which the test runs read', () => {
    expect(script.CACHE_PATH).toBe(path.join(repoRoot, '.vscode-test'));
    // test-cli passes no cachePath, so test-electron takes .vscode-test in the working directory,
    // the repository root under npm run; the Restricted Mode launcher names the same folder.
    expect(readText('.vscode-test.mjs')).not.toContain('cachePath');
    expect(readText('scripts/test-untrusted.mjs')).toContain(
      "cachePath: path.join(root, '.vscode-test'),",
    );
  });

  it('reads the version as .vscode-test.mjs and the Restricted Mode launcher do', async () => {
    // main() below gives VSCODE_TEST_VERSION the same default.
    const read = "process.env.VSCODE_TEST_VERSION ?? 'stable'";
    expect(readText('.vscode-test.mjs')).toContain(read);
    expect(readText('scripts/test-untrusted.mjs')).toContain(read);
    const versions: string[] = [];
    const runImpl = ({ version }: { version: string }) => {
      versions.push(version);
      return Promise.resolve(script.EXIT_OK);
    };
    const exitCode = process.exitCode;
    vi.stubEnv('VSCODE_TEST_VERSION', '1.104.0');
    try {
      await script.main({ VSCODE_TEST_VERSION: '1.105.1' }, runImpl, keepConnectTimeout);
      await script.main({}, runImpl, keepConnectTimeout);
      await script.main(undefined, runImpl, keepConnectTimeout);
    } finally {
      vi.unstubAllEnvs();
      process.exitCode = exitCode;
    }
    expect(versions).toEqual(['1.105.1', 'stable', '1.104.0']);
  });
});

describe('scripts/download-vscode.mjs: the command line', () => {
  it("exits with run()'s code, 1 once every attempt failed", async () => {
    const exitCode = process.exitCode;
    const codes: (typeof process.exitCode)[] = [];
    try {
      for (const code of [script.EXIT_FAILED, script.EXIT_OK]) {
        process.exitCode = undefined;
        await script.main(
          { VSCODE_TEST_VERSION: '1.105.1' },
          () => Promise.resolve(code),
          keepConnectTimeout,
        );
        codes.push(process.exitCode);
      }
    } finally {
      process.exitCode = exitCode;
    }
    expect(codes).toEqual([1, 0]);
  });

  it("gives each address 2 s to connect, not Node's 250 ms, before it downloads", async () => {
    // The failure on a cold cache was an AggregateError [ETIMEDOUT] from Node's network family
    // autoselection, which gives each address 250 ms by default.
    expect(script.CONNECT_ATTEMPT_TIMEOUT_MS).toBe(2_000);
    const events: string[] = [];
    const exitCode = process.exitCode;
    try {
      await script.main(
        { VSCODE_TEST_VERSION: '1.105.1' },
        () => {
          events.push('download');
          return Promise.resolve(script.EXIT_OK);
        },
        (milliseconds) => events.push(`connect timeout ${String(milliseconds)}`),
      );
    } finally {
      process.exitCode = exitCode;
    }
    expect(events).toEqual(['connect timeout 2000', 'download']);
    // By default main() sets Node's own default, which net.getDefaultAutoSelectFamilyAttemptTimeout
    // then reports.
    expect(readText('scripts/download-vscode.mjs')).toContain(
      'setConnectAttemptTimeout = net.setDefaultAutoSelectFamilyAttemptTimeout,',
    );
  });

  it('runs main() when Node starts the script', () => {
    expect(readText('scripts/download-vscode.mjs')).toMatch(
      /^if \(isMainModule\(\)\) \{\n {2}await main\(\);\n\}\n$/m,
    );
  });
});
