// hearback.sideEffects.rulesFile: resolved relative to the workspace folder and read
// with a bounded regular-file reader, so that a FIFO, a device such as /dev/zero or a symlink to
// one cannot hang the extension host. The contents are never logged or echoed: problems become a
// rules-file-invalid diagnostic whose detail describes the problem only. The problem itself is a
// closed set of reasons, so that the editor can show the detail in the display language
// (src/views/diagnosticText.ts, P1-011); the English text stays for the log and the fallback.
import { constants, promises as fsPromises, type Stats } from 'node:fs';
import path from 'node:path';
import type { RulesSource } from '../../shared/generated/engineProtocol';
import type { Diagnostic } from '../../shared/generated/graph';

/** The largest rules file read, as for source files in the engine. */
export const MAX_RULES_FILE_BYTES = 1024 * 1024;

/** Why the rules file cannot be used. */
export type RulesFileProblem =
  | { readonly reason: 'notFound' }
  | { readonly reason: 'notRegular' }
  | { readonly reason: 'tooLarge'; readonly limit: number }
  | { readonly reason: 'notUtf8' }
  | { readonly reason: 'accessDenied' }
  /** A relative path outside every workspace folder. */
  | { readonly reason: 'needsFolder' }
  /** Any other file system error, with its code (such as EIO) when Node reports one. */
  | { readonly reason: 'readFailed'; readonly code?: string };

export type RulesFileProblemReason = RulesFileProblem['reason'];

export type RulesFileResult =
  /** The setting is empty: the built-in rules only. */
  | { readonly kind: 'none' }
  | { readonly kind: 'ok'; readonly source: RulesSource }
  /**
   * The built-in rules still apply; the diagnostic explains in English why the file was not used,
   * rulesFileDiagnostic() with a localized detail in the display language.
   */
  | {
      readonly kind: 'invalid';
      readonly path: string;
      readonly problem: RulesFileProblem;
      readonly diagnostic: Diagnostic;
    };

/** The parts of node:fs the reader uses; tests replace them to reach the race checks. */
export interface RulesFileSystem {
  stat(file: string): Promise<Stats>;
  open(file: string, flags: number): Promise<RulesFileHandle>;
}

export interface RulesFileHandle {
  stat(): Promise<Stats>;
  read(buffer: Uint8Array, offset: number, length: number): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

export const nodeRulesFileSystem: RulesFileSystem = {
  stat: (file) => fsPromises.stat(file),
  open: async (file, flags) => {
    const handle = await fsPromises.open(file, flags);
    return {
      stat: () => handle.stat(),
      read: (buffer, offset, length) => handle.read(buffer, offset, length, null),
      close: () => handle.close(),
    };
  },
};

/** O_NONBLOCK where the platform has it (not on Windows): opening a FIFO must not wait. */
const OPEN_FLAGS = constants.O_RDONLY | ((constants.O_NONBLOCK as number | undefined) ?? 0);

/** The problem in English, for the log and the diagnostic's fallback message. */
export function describeRulesProblem(problem: RulesFileProblem): string {
  switch (problem.reason) {
    case 'notFound':
      return 'The file does not exist.';
    case 'notRegular':
      return 'It is not a regular file.';
    case 'tooLarge':
      return `It is larger than ${String(problem.limit)} bytes.`;
    case 'notUtf8':
      return 'It is not valid UTF-8.';
    case 'accessDenied':
      return 'Access to the file was denied.';
    case 'needsFolder':
      return 'A relative path needs a workspace folder.';
    case 'readFailed':
      return problem.code === undefined
        ? 'The file could not be read.'
        : `The file could not be read (${problem.code}).`;
  }
}

/**
 * The rules-file-invalid diagnostic of a problem. The message is always English (the fallback);
 * args.detail is the given text, by default the English one too.
 */
export function rulesFileDiagnostic(
  file: string,
  problem: RulesFileProblem,
  detail: string = describeRulesProblem(problem),
): Diagnostic {
  return {
    severity: 'warning',
    code: 'rules-file-invalid',
    message: `The side-effect rules file ${file} cannot be used: ${describeRulesProblem(problem)} The built-in rules still apply.`,
    args: { path: file, detail },
  };
}

class RulesFileError extends Error {
  constructor(readonly problem: RulesFileProblem) {
    super(describeRulesProblem(problem));
  }
}

function invalid(file: string, problem: RulesFileProblem): RulesFileResult {
  return { kind: 'invalid', path: file, problem, diagnostic: rulesFileDiagnostic(file, problem) };
}

function problemOf(error: unknown): RulesFileProblem {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  switch (code) {
    case 'ENOENT':
    case 'ENOTDIR':
      return { reason: 'notFound' };
    case 'EACCES':
    case 'EPERM':
      return { reason: 'accessDenied' };
    case 'EISDIR':
      return { reason: 'notRegular' };
    default:
      return typeof code === 'string' ? { reason: 'readFailed', code } : { reason: 'readFailed' };
  }
}

const TOO_LARGE: RulesFileProblem = { reason: 'tooLarge', limit: MAX_RULES_FILE_BYTES };

function checkStats(stats: Stats): void {
  if (!stats.isFile()) {
    throw new RulesFileError({ reason: 'notRegular' });
  }
  if (stats.size > MAX_RULES_FILE_BYTES) {
    throw new RulesFileError(TOO_LARGE);
  }
}

/** The absolute path the setting names, or a problem; undefined for an empty setting. */
export function resolveRulesPath(
  setting: string,
  folder: string | undefined,
): { readonly path: string } | { readonly problem: RulesFileProblem } | undefined {
  const value = setting.trim();
  if (value === '') {
    return undefined;
  }
  if (path.isAbsolute(value)) {
    return { path: path.normalize(value) };
  }
  if (folder === undefined) {
    return { problem: { reason: 'needsFolder' } };
  }
  return { path: path.resolve(folder, value) };
}

/**
 * Reads at most MAX_RULES_FILE_BYTES + 1 bytes from a regular file: stat (following symlinks),
 * open without blocking, check the open file again, then read. Never throws.
 */
export async function readRulesFile(
  file: string,
  fs: RulesFileSystem = nodeRulesFileSystem,
): Promise<{ readonly text: string } | { readonly problem: RulesFileProblem }> {
  try {
    checkStats(await fs.stat(file));
    const handle = await fs.open(file, OPEN_FLAGS);
    let bytes: Uint8Array;
    try {
      // The path may have been replaced since the first check.
      checkStats(await handle.stat());
      const buffer = new Uint8Array(MAX_RULES_FILE_BYTES + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length);
        if (bytesRead === 0) {
          break;
        }
        length += bytesRead;
      }
      if (length > MAX_RULES_FILE_BYTES) {
        throw new RulesFileError(TOO_LARGE);
      }
      bytes = buffer.subarray(0, length);
    } finally {
      await handle.close().catch(() => undefined);
    }
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes) };
    } catch {
      throw new RulesFileError({ reason: 'notUtf8' });
    }
  } catch (error) {
    return { problem: error instanceof RulesFileError ? error.problem : problemOf(error) };
  }
}

interface CachedRules {
  readonly key: string;
  readonly text: string;
}

function statsKey(stats: Stats): string {
  return [stats.dev, stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(':');
}

/**
 * The rules file of a request, read again only when the file changed since the last request, so
 * that a new setting or an edited file applies to the next request.
 */
export class RulesFileReader {
  private readonly cache = new Map<string, CachedRules>();

  constructor(private readonly fs: RulesFileSystem = nodeRulesFileSystem) {}

  async read(setting: string, folder: string | undefined): Promise<RulesFileResult> {
    const resolved = resolveRulesPath(setting, folder);
    if (resolved === undefined) {
      return { kind: 'none' };
    }
    if ('problem' in resolved) {
      return invalid(setting.trim(), resolved.problem);
    }
    const file = resolved.path;
    let key: string | undefined;
    try {
      const stats = await this.fs.stat(file);
      key = stats.isFile() ? statsKey(stats) : undefined;
    } catch {
      // readRulesFile reports it.
    }
    const cached = this.cache.get(file);
    if (key !== undefined && cached?.key === key) {
      return { kind: 'ok', source: { path: file, text: cached.text } };
    }
    this.cache.delete(file);
    const outcome = await readRulesFile(file, this.fs);
    if ('problem' in outcome) {
      return invalid(file, outcome.problem);
    }
    if (key !== undefined) {
      this.cache.set(file, { key, text: outcome.text });
    }
    return { kind: 'ok', source: { path: file, text: outcome.text } };
  }
}
