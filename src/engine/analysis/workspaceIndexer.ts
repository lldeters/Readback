// The workspace index (ADR 012): workspace-wide views first fill the engine's per-file summaries
// with python/indexFiles batches of at most 250 files or 4 MB of source, so that every request
// fits hearback.engine.timeoutMs and foreground requests interleave between the batches. A run
// that failed resumes from the engine's cached summaries: the next run sends the same batches,
// and the engine reuses every summary it still has (IndexResult.reused).
import { promises as fsPromises } from 'node:fs';
import type { FileOverlay, IndexFilesParams } from '../../shared/generated/engineProtocol';
import type { Diagnostic, IndexResult } from '../../shared/generated/graph';
import { pathKey } from '../../shared/pathKey';
import type { AnalysisClient, AnalysisHandle } from './analysisClient';
import type { AnalysisFailure } from './failureState';
import { ENGINE_FILE_LIMIT, fileTooLargeDiagnostic, jsonStringBytes, utf8Length } from './fileSet';
import type { AnalysisRequestType } from './requests';
import type { DropReason } from './scheduler';

export const MAX_BATCH_FILES = 250;
export const MAX_BATCH_BYTES = 4 * 1024 * 1024;

export interface BatchLimits {
  readonly files: number;
  readonly bytes: number;
}

export const DEFAULT_BATCH_LIMITS: BatchLimits = { files: MAX_BATCH_FILES, bytes: MAX_BATCH_BYTES };

export interface SizedFile {
  readonly file: string;
  /**
   * What the file costs: its overlay's text as sent (JSON), else the bytes the engine reads from
   * disk, at most ENGINE_FILE_LIMIT (it skips larger files without reading them).
   */
  readonly bytes: number;
  /** The overlay is sent with the batch, so its whole size counts. */
  readonly overlay?: boolean;
}

/** Splits files into batches in order; a batch holds at least one file. */
export function planBatches(
  files: readonly SizedFile[],
  limits: BatchLimits = DEFAULT_BATCH_LIMITS,
): SizedFile[][] {
  const batches: SizedFile[][] = [];
  let current: SizedFile[] = [];
  let bytes = 0;
  for (const file of files) {
    const size = Math.max(file.bytes, 0);
    const cost = file.overlay === true ? size : Math.min(size, ENGINE_FILE_LIMIT);
    if (current.length > 0 && (current.length >= limits.files || bytes + cost > limits.bytes)) {
      batches.push(current);
      current = [];
      bytes = 0;
    }
    current.push(file);
    bytes += cost;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

export interface IndexInput {
  /** The workspace folder. */
  readonly root: string;
  /** Its analyzed files (selectPythonFiles). */
  readonly files: readonly string[];
  /**
   * The dirty documents among them. One above ENGINE_FILE_LIMIT is not indexed: the engine would
   * refuse its text, so it gets a host file-too-large diagnostic.
   */
  readonly overlays: readonly FileOverlay[];
}

export interface IndexProgress {
  readonly root: string;
  /** Files indexed so far, for 'Indexing {0} of {1} files'. */
  readonly done: number;
  readonly total: number;
}

export type IndexOutcome =
  | {
      readonly status: 'ok';
      readonly files: number;
      readonly parsed: number;
      readonly reused: number;
      /** Files that could not be read or parsed. */
      readonly diagnostics: readonly Diagnostic[];
    }
  | { readonly status: 'dropped'; readonly reason: DropReason }
  | {
      readonly status: 'failed';
      readonly failure: AnalysisFailure;
      /** Files indexed before the failure; their summaries stay in the engine's cache. */
      readonly done: number;
    };

export interface IndexOptions {
  /** A user action asked for the view that needs the index (one notification on failure). */
  readonly userAction: boolean;
  readonly onProgress?: (progress: IndexProgress) => void;
}

export interface IndexRun {
  readonly outcome: Promise<IndexOutcome>;
  cancel(): void;
}

/** One run of index(); stopped by a newer run of its folder or by its caller. */
class RunState {
  private reason: DropReason | undefined;
  batch: AnalysisHandle<IndexResult> | undefined;

  stop(reason: DropReason): void {
    this.reason ??= reason;
    this.batch?.cancel();
  }

  stopReason(): DropReason | undefined {
    return this.reason;
  }
}

async function sizeOnDisk(file: string): Promise<number> {
  try {
    return (await fsPromises.stat(file)).size;
  } catch {
    // The engine reports a missing or unreadable file.
    return 0;
  }
}

export class WorkspaceIndexer {
  private readonly runs = new Map<string, RunState>();

  constructor(
    private readonly client: Pick<AnalysisClient, 'request'>,
    private readonly requestType: AnalysisRequestType<IndexFilesParams, IndexResult>,
    private readonly options: {
      readonly limits?: BatchLimits;
      readonly sizeOf?: (file: string) => Promise<number>;
    } = {},
  ) {}

  /** Indexes a folder; a newer run for the same folder replaces this one. */
  index(input: IndexInput, options: IndexOptions): IndexRun {
    const key = pathKey(input.root, process.platform);
    this.runs.get(key)?.stop('superseded');
    const run = new RunState();
    this.runs.set(key, run);
    const outcome = this.execute(run, input, options).finally(() => {
      if (this.runs.get(key) === run) {
        this.runs.delete(key);
      }
    });
    return {
      outcome,
      cancel: () => {
        run.stop('cancelled');
      },
    };
  }

  private async execute(
    run: RunState,
    input: IndexInput,
    options: IndexOptions,
  ): Promise<IndexOutcome> {
    const overlays = new Map(
      input.overlays.map((overlay) => [pathKey(overlay.file, process.platform), overlay]),
    );
    const sizeOf = this.options.sizeOf ?? sizeOnDisk;
    const diagnostics: Diagnostic[] = [];
    const indexed = input.files.filter((file) => {
      const overlay = overlays.get(pathKey(file, process.platform));
      const size = overlay === undefined ? 0 : utf8Length(overlay.text);
      if (size > ENGINE_FILE_LIMIT) {
        diagnostics.push(fileTooLargeDiagnostic(file, size));
        return false;
      }
      return true;
    });
    const sized = await Promise.all(
      indexed.map(async (file): Promise<SizedFile> => {
        const overlay = overlays.get(pathKey(file, process.platform));
        return overlay
          ? { file, bytes: jsonStringBytes(overlay.text), overlay: true }
          : { file, bytes: await sizeOf(file) };
      }),
    );
    const total = sized.length;
    let done = 0;
    let parsed = 0;
    let reused = 0;
    options.onProgress?.({ root: input.root, done, total });
    for (const batch of planBatches(sized, this.options.limits)) {
      const stopped = run.stopReason();
      if (stopped) {
        return { status: 'dropped', reason: stopped };
      }
      const files = batch.map((entry) => entry.file);
      const batchOverlays = files.flatMap((file) => {
        const overlay = overlays.get(pathKey(file, process.platform));
        return overlay ? [overlay] : [];
      });
      const handle = this.client.request({
        type: this.requestType,
        key: { owner: 'index', view: 'indexFiles', root: input.root },
        // Index batches are background work: anything the user asks for goes first.
        priority: 'background',
        userAction: options.userAction,
        folder: input.root,
        params: () => ({
          workspace: {
            root: input.root,
            files,
            ...(batchOverlays.length > 0 ? { overlays: batchOverlays } : {}),
          },
        }),
      });
      run.batch = handle;
      const outcome = await handle.outcome;
      run.batch = undefined;
      if (outcome.status === 'dropped') {
        return { status: 'dropped', reason: run.stopReason() ?? outcome.reason };
      }
      if (outcome.status === 'failed') {
        return { status: 'failed', failure: outcome.failure, done };
      }
      done += files.length;
      parsed += outcome.result.parsed;
      reused += outcome.result.reused;
      diagnostics.push(...outcome.result.diagnostics);
      options.onProgress?.({ root: input.root, done, total });
    }
    const stopped = run.stopReason();
    if (stopped) {
      return { status: 'dropped', reason: stopped };
    }
    return { status: 'ok', files: total, parsed, reused, diagnostics };
  }
}
