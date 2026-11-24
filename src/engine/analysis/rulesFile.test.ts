import { execFileSync } from 'node:child_process';
import { promises as fsPromises, type Stats } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  MAX_RULES_FILE_BYTES,
  RulesFileReader,
  describeRulesProblem,
  nodeRulesFileSystem,
  readRulesFile,
  resolveRulesPath,
  rulesFileDiagnostic,
  type RulesFileProblem,
  type RulesFileSystem,
} from './rulesFile';

const posix = process.platform !== 'win32';

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(path.join(os.tmpdir(), 'hearback-rules-'));
});

afterEach(async () => {
  await rm(folder, { recursive: true, force: true });
});

/** Reads and checks that the read returned quickly, i.e. did not block on the file. */
async function quickly(file: string, fs?: RulesFileSystem) {
  const started = Date.now();
  const outcome = await readRulesFile(file, fs);
  expect(Date.now() - started).toBeLessThan(2_000);
  return outcome;
}

describe('resolveRulesPath', () => {
  it('resolves relative to the folder and keeps absolute paths', () => {
    expect(resolveRulesPath('', folder)).toBeUndefined();
    expect(resolveRulesPath('   ', folder)).toBeUndefined();
    expect(resolveRulesPath('config/rules.json', folder)).toEqual({
      path: path.join(folder, 'config', 'rules.json'),
    });
    expect(resolveRulesPath(' ../shared/rules.json ', folder)).toEqual({
      path: path.resolve(folder, '..', 'shared', 'rules.json'),
    });
    const absolute = path.join(os.tmpdir(), 'x', '..', 'rules.json');
    expect(resolveRulesPath(absolute, undefined)).toEqual({ path: path.normalize(absolute) });
  });

  it('needs a folder for a relative path', () => {
    expect(resolveRulesPath('rules.json', undefined)).toEqual({
      problem: { reason: 'needsFolder' },
    });
  });
});

describe('readRulesFile', () => {
  it('reads a regular file of at most 1 MiB as UTF-8', async () => {
    const file = path.join(folder, 'rules.json');
    await writeFile(file, '﻿{"rules": ["ä"]}');
    await expect(readRulesFile(file)).resolves.toEqual({ text: '{"rules": ["ä"]}' });
    const limit = path.join(folder, 'limit.json');
    await writeFile(limit, Buffer.alloc(MAX_RULES_FILE_BYTES, 0x20));
    await expect(readRulesFile(limit)).resolves.toMatchObject({
      text: expect.stringMatching(/^ +$/) as unknown,
    });
  });

  it('refuses a file of 1 MiB + 1 byte', async () => {
    const file = path.join(folder, 'big.json');
    await writeFile(file, Buffer.alloc(MAX_RULES_FILE_BYTES + 1, 0x20));
    await expect(quickly(file)).resolves.toEqual({
      problem: { reason: 'tooLarge', limit: MAX_RULES_FILE_BYTES },
    });
  });

  it('reports a missing file and a directory', async () => {
    await expect(readRulesFile(path.join(folder, 'missing.json'))).resolves.toEqual({
      problem: { reason: 'notFound' },
    });
    const directory = path.join(folder, 'dir.json');
    await mkdir(directory);
    await expect(readRulesFile(directory)).resolves.toEqual({
      problem: { reason: 'notRegular' },
    });
  });

  it('refuses bytes that are not UTF-8 without echoing them', async () => {
    const file = path.join(folder, 'latin1.json');
    await writeFile(file, Buffer.from([0x7b, 0xe4, 0x7d]));
    await expect(readRulesFile(file)).resolves.toEqual({ problem: { reason: 'notUtf8' } });
  });

  it.runIf(posix)('refuses /dev/zero and a symlink to it without blocking', async () => {
    await expect(quickly('/dev/zero')).resolves.toEqual({ problem: { reason: 'notRegular' } });
    const link = path.join(folder, 'zero.json');
    await symlink('/dev/zero', link);
    await expect(quickly(link)).resolves.toEqual({ problem: { reason: 'notRegular' } });
  });

  it.runIf(posix)('refuses a FIFO without blocking', async () => {
    const fifo = path.join(folder, 'fifo.json');
    execFileSync('mkfifo', [fifo]);
    await expect(quickly(fifo)).resolves.toEqual({ problem: { reason: 'notRegular' } });
  });

  it.runIf(process.platform === 'win32')('refuses the NUL device without blocking', async () => {
    for (const device of ['\\\\.\\NUL', path.join(folder, 'NUL')]) {
      const outcome = await quickly(device);
      expect(outcome, device).toHaveProperty('problem');
    }
  });

  it('checks the opened file again: a path swapped for a FIFO is refused and closed', async () => {
    const file = path.join(folder, 'rules.json');
    await writeFile(file, '{}');
    const regular = await fsPromises.stat(file);
    let closed = 0;
    let opened = 0;
    const fifo = { isFile: () => false, size: 0 } as Stats;
    const swapped: RulesFileSystem = {
      stat: () => Promise.resolve(regular),
      open: (_file, flags) => {
        opened = flags;
        return Promise.resolve({
          stat: () => Promise.resolve(fifo),
          read: () => Promise.resolve({ bytesRead: 0 }),
          close: () => {
            closed += 1;
            return Promise.resolve();
          },
        });
      },
    };
    await expect(quickly(file, swapped)).resolves.toEqual({ problem: { reason: 'notRegular' } });
    expect(closed).toBe(1);
    if (posix) {
      expect(opened & fsPromises.constants.O_NONBLOCK).toBe(fsPromises.constants.O_NONBLOCK);
    }
  });

  it('reads at most 1 MiB + 1 byte from a file that grew after the check', async () => {
    const file = path.join(folder, 'rules.json');
    await writeFile(file, '{}');
    const small = await fsPromises.stat(file);
    let requested = 0;
    const growing: RulesFileSystem = {
      stat: () => Promise.resolve(small),
      open: () =>
        Promise.resolve({
          stat: () => Promise.resolve(small),
          read: (buffer, offset, length) => {
            requested += length;
            buffer.fill(0x20, offset, offset + length);
            return Promise.resolve({ bytesRead: length });
          },
          close: () => Promise.resolve(),
        }),
    };
    await expect(quickly(file, growing)).resolves.toEqual({
      problem: { reason: 'tooLarge', limit: MAX_RULES_FILE_BYTES },
    });
    expect(requested).toBe(MAX_RULES_FILE_BYTES + 1);
  });
});

describe('RulesFileReader', () => {
  function counting(): { fs: RulesFileSystem; opens: () => number } {
    let opens = 0;
    return {
      opens: () => opens,
      fs: {
        stat: (file) => nodeRulesFileSystem.stat(file),
        open: (file, flags) => {
          opens += 1;
          return nodeRulesFileSystem.open(file, flags);
        },
      },
    };
  }

  it('is empty without a setting', async () => {
    await expect(new RulesFileReader().read('', folder)).resolves.toEqual({ kind: 'none' });
  });

  it('reads the file again only after it changed', async () => {
    const file = path.join(folder, 'rules.json');
    await writeFile(file, '{"version": 1}');
    const { fs, opens } = counting();
    const reader = new RulesFileReader(fs);
    const expected = { kind: 'ok', source: { path: file, text: '{"version": 1}' } };
    await expect(reader.read('rules.json', folder)).resolves.toEqual(expected);
    await expect(reader.read('rules.json', folder)).resolves.toEqual(expected);
    expect(opens()).toBe(1);
    await writeFile(file, '{"version": 22}');
    const later = new Date(Date.now() + 5_000);
    await utimes(file, later, later);
    await expect(reader.read('rules.json', folder)).resolves.toEqual({
      kind: 'ok',
      source: { path: file, text: '{"version": 22}' },
    });
    expect(opens()).toBe(2);
  });

  it('turns problems into a rules-file-invalid diagnostic without the contents', async () => {
    const reader = new RulesFileReader();
    const file = path.join(folder, 'big.json');
    await writeFile(file, `"${'secret '.repeat(200_000)}"`);
    const outcome = await reader.read(file, undefined);
    expect(outcome).toMatchObject({
      kind: 'invalid',
      path: file,
      problem: { reason: 'tooLarge', limit: MAX_RULES_FILE_BYTES },
      diagnostic: {
        severity: 'warning',
        code: 'rules-file-invalid',
        message: `The side-effect rules file ${file} cannot be used: It is larger than ${String(MAX_RULES_FILE_BYTES)} bytes. The built-in rules still apply.`,
        args: { path: file, detail: `It is larger than ${String(MAX_RULES_FILE_BYTES)} bytes.` },
      },
    });
    expect(JSON.stringify(outcome)).not.toContain('secret');
    await expect(reader.read('rules.json', undefined)).resolves.toMatchObject({
      kind: 'invalid',
      problem: { reason: 'needsFolder' },
      diagnostic: {
        args: { path: 'rules.json', detail: 'A relative path needs a workspace folder.' },
      },
    });
  });

  it('keeps the English message when the detail is localized', () => {
    expect(rulesFileDiagnostic('/ws/x.json', { reason: 'notFound' }, 'Die Datei fehlt.')).toEqual({
      severity: 'warning',
      code: 'rules-file-invalid',
      message:
        'The side-effect rules file /ws/x.json cannot be used: The file does not exist. The built-in rules still apply.',
      args: { path: '/ws/x.json', detail: 'Die Datei fehlt.' },
    });
  });

  it('describes every problem in English', () => {
    const problems: RulesFileProblem[] = [
      { reason: 'notFound' },
      { reason: 'notRegular' },
      { reason: 'tooLarge', limit: 10 },
      { reason: 'notUtf8' },
      { reason: 'accessDenied' },
      { reason: 'needsFolder' },
      { reason: 'readFailed', code: 'EIO' },
      { reason: 'readFailed' },
    ];
    expect(problems.map(describeRulesProblem)).toEqual([
      'The file does not exist.',
      'It is not a regular file.',
      'It is larger than 10 bytes.',
      'It is not valid UTF-8.',
      'Access to the file was denied.',
      'A relative path needs a workspace folder.',
      'The file could not be read (EIO).',
      'The file could not be read.',
    ]);
  });

  it('forgets a file that became unusable', async () => {
    const file = path.join(folder, 'rules.json');
    await writeFile(file, '{}');
    const reader = new RulesFileReader();
    await expect(reader.read(file, undefined)).resolves.toMatchObject({ kind: 'ok' });
    await rm(file);
    await expect(reader.read(file, undefined)).resolves.toMatchObject({
      kind: 'invalid',
      diagnostic: { args: { detail: 'The file does not exist.' } },
    });
  });
});
