// The diff base and the changed Python files of every open Git repository (spec 5.4, D07,
// P1-048, P1-050). Git is acquired lazily, on the first start() (the Changes view or a view
// request), never in activate(). A repository is followed only once the Git API is initialized,
// and gets its first snapshot once Git reports a HEAD. After that, every change event of the
// repository recomputes its snapshot 500 ms after the last one, and onDidChange fires only when
// a snapshot differs. Against the merge base, the base is resolved once per HEAD and settings,
// and the commits' changes since it (diffBetween) are read once per merge base and HEAD commit, so
// a snapshot then only reads the state groups of the last git status. Base texts come from
// Repository.show and are cached by (revision, path). A comparison reads them in a fixed order, a
// few at a time, and stops once its budget is spent, so a large diff never reads more than it can
// send; a cancelled request stops reading.
// vscode-free: Git comes in through GitSource (gitAccess.ts), the settings through a callback
// that reads them per repository root.
import { stat } from 'node:fs/promises';
import { posix, win32 } from 'node:path';
import type { Uri } from 'vscode';
import { Emitter, type CancellationToken, type Event } from 'vscode-jsonrpc/node';
import {
  ENGINE_FILE_LIMIT,
  isAnalyzedFile,
  jsonStringBytes,
  MAX_BASE_BYTES,
  MAX_FILES_PER_ROOT,
  packageDirectories,
  utf8Length,
  type Comparison,
} from '../engine/analysis/fileSet';
import { CHANGE_SETTINGS, type ChangeSettings } from '../engine/settings';
import type { BaseVersion, FileBase } from '../shared/generated/engineProtocol';
import { pathKey } from '../shared/pathKey';
import type { GitUnavailableReason } from '../shared/generated/graph';
import { errorMessage, safeLogger, type Logger } from '../util/log';
import {
  resolveBase,
  type BaseProblem,
  type BaseResolution,
  type ResolvedBase,
} from './baseResolver';
import {
  changesSinceCommit,
  changesSinceHead,
  hidesCopies,
  repositoryPath,
  type ChangeEntry,
  type FileChange,
  type StatusGroups,
} from './changeSet';
import type { GitAcquisition, GitApi, GitRepository, GitSource } from './gitAccess';
import { pathUnavailableReason, type ExtensionUnavailableReason } from './gitAvailability';

/** Time between a repository's last change event and its new snapshot. */
export const SNAPSHOT_DEBOUNCE_MS = 500;
/** Base texts kept in memory. */
export const BASE_CACHE_BYTES = 32 * 1024 * 1024;
/** How long ready() waits for Git to settle before it answers false. */
export const READY_WAIT_MS = 5_000;
/**
 * How long a lookup waits for Git's first answer (the API initialized, a snapshot of every
 * repository) before it answers 'pending'. Once there is a snapshot, lookups answer from it at
 * once, also while a newer one is being computed: it is at most one git status old, and
 * onDidChange tells when to ask again.
 */
export const LOOKUP_WAIT_MS = 1_000;
/** Base texts read at the same time (Repository.show runs one git process each). */
export const PARALLEL_READS = 8;

export interface ChangeTrackerPorts {
  readonly git: GitSource;
  /** hearback.diff.* for a repository root (resource-scoped settings). */
  readonly settings: (root: string) => ChangeSettings;
  readonly log: Logger;
  readonly platform?: NodeJS.Platform;
  readonly debounceMs?: number;
  readonly cacheBytes?: number;
  /**
   * The size of a file in the working tree, undefined when it has none: an estimate of its base's
   * size that lets a comparison skip bases it could not send without reading them. fs.stat by
   * default.
   */
  readonly sizeOf?: (file: string) => Promise<number | undefined>;
}

async function sizeOnDisk(file: string): Promise<number | undefined> {
  try {
    return (await stat(file)).size;
  } catch {
    return undefined;
  }
}

/** What a lookup waits for, and how long. */
export interface LookupOptions {
  /** How long to wait for Git's first answer; LOOKUP_WAIT_MS by default. */
  readonly waitMs?: number;
  /** Ends the wait and the reading early: the lookup then answers 'cancelled'. */
  readonly token?: CancellationToken;
}

/**
 * idle: Git not acquired yet. acquiring: activating the Git extension. initializing: its API
 * has not finished the initial repository scan. ready: repositories are followed. unavailable:
 * see reason.
 */
export type TrackerStatus = 'idle' | 'acquiring' | 'initializing' | 'ready' | 'unavailable';

export interface HeadState {
  /** The branch; undefined for a detached HEAD. */
  readonly name?: string;
  /** undefined on a branch without commits. */
  readonly commit?: string;
}

export interface RepositorySnapshot {
  /** The repository root, as the Git extension reports it. */
  readonly root: string;
  /** The hearback.diff.* settings of the root that this snapshot used. */
  readonly settings: ChangeSettings;
  /** undefined until the Git extension reports a HEAD. */
  readonly head?: HeadState;
  /** undefined until HEAD is known. */
  readonly base?: BaseResolution;
  /** The changed Python files; empty without a resolved base. */
  readonly changes: readonly FileChange[];
}

export interface ChangeTrackerState {
  readonly status: TrackerStatus;
  /** With status 'unavailable'. */
  readonly reason?: ExtensionUnavailableReason;
  /** Sorted by root. */
  readonly repositories: readonly RepositorySnapshot[];
}

export type RepositoryLookup =
  | { readonly kind: 'repository'; readonly snapshot: RepositorySnapshot }
  | { readonly kind: 'unavailable'; readonly reason: GitUnavailableReason }
  /** Git has not settled yet; ask again after onDidChange. */
  | { readonly kind: 'pending' }
  /** The caller's token was cancelled. */
  | { readonly kind: 'cancelled' };

type NoBase =
  | { readonly kind: 'problem'; readonly problem: BaseProblem }
  | { readonly kind: 'unavailable'; readonly reason: GitUnavailableReason }
  | { readonly kind: 'pending' }
  | { readonly kind: 'cancelled' };

/** What a single-file request compares its source file with. */
export type BaseLookup =
  /** BaseVersion.text is null for an added file. */
  | { readonly kind: 'base'; readonly base: BaseVersion }
  /** The file equals its base: no base text is needed (WorkspaceFiles.baseRevision). */
  | { readonly kind: 'unchanged'; readonly revision: string }
  /**
   * The base text could not be read, or is larger than the engine accepts (ENGINE_FILE_LIMIT): no
   * change status (changes-partial).
   */
  | { readonly kind: 'omitted'; readonly revision: string }
  | NoBase;

/** What a workspace-wide request compares a folder with. */
export type ComparisonLookup =
  { readonly kind: 'compared'; readonly comparison: Comparison } | NoBase;

interface Waiter {
  readonly condition: () => boolean;
  readonly finish: (met: boolean) => void;
}

interface Tracked {
  readonly key: string;
  readonly root: string;
  readonly repository: GitRepository;
  subscription: { dispose(): unknown } | undefined;
  snapshot: RepositorySnapshot | undefined;
  timer: ReturnType<typeof setTimeout> | undefined;
  computing: boolean;
  /** Counts the requests to compute; one that arrives during a computation repeats it. */
  requests: number;
  /**
   * The merge base resolved for a HEAD and settings (key), reused until either changes or the
   * user refreshes: resolving runs git config and up to six git merge-base processes, each with
   * Source Control progress.
   */
  resolved: { readonly key: string; readonly resolution: BaseResolution } | undefined;
  /**
   * The commits' changes between a merge base and a HEAD commit (key), which never change: a git
   * status then costs no git process of Hearback's at all.
   */
  commits?: { readonly key: string; readonly diff: readonly ChangeEntry[] };
}

/** A base text as read: its text, oversized when it exceeds ENGINE_FILE_LIMIT, undefined if none. */
type BaseText = { readonly text: string } | { readonly oversized: number } | undefined;

/** What one comparison has stored in the cache, so that it never flushes the cache by itself. */
interface Scan {
  stored: number;
}

/** How long a base text that could not be read is not asked for again, in milliseconds. */
export const FAILED_READ_MS = 30_000;

/**
 * Base texts by (revision, path): the text of a revision never changes. Least recent go first.
 * Texts above ENGINE_FILE_LIMIT are never sent; only their size is remembered, also the size that
 * getObjectDetails() reports before a text is read. A read that failed is not repeated for
 * FAILED_READ_MS: a text too large to decode would otherwise be read on every comparison.
 */
class BaseTexts {
  private readonly entries = new Map<string, { readonly text: string; readonly bytes: number }>();
  private readonly oversized = new Map<string, number>();
  private readonly sizes = new Map<string, number | undefined>();
  private readonly failed = new Map<string, number>();
  private readonly reading = new Map<string, Promise<BaseText>>();
  private bytes = 0;

  constructor(
    private readonly budget: number,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {}

  /**
   * The size of a base text as Git stores it, asked once per key (lookup); undefined when Git
   * cannot tell. Above ENGINE_FILE_LIMIT the text counts as oversized without being read.
   */
  async size(key: string, lookup: () => Promise<number>): Promise<number | undefined> {
    const oversized = this.oversized.get(key);
    if (oversized !== undefined) {
      return oversized;
    }
    if (this.sizes.has(key)) {
      return this.sizes.get(key);
    }
    const size = await lookup().then(
      (found) => (Number.isFinite(found) && found >= 0 ? found : undefined),
      () => undefined,
    );
    if (size !== undefined && size > ENGINE_FILE_LIMIT) {
      this.rememberOversized(key, size);
    } else {
      this.sizes.set(key, size);
      if (this.sizes.size > MAX_FILES_PER_ROOT) {
        const [oldest] = this.sizes.keys();
        if (oldest !== undefined) {
          this.sizes.delete(oldest);
        }
      }
    }
    return size;
  }

  read(key: string, show: () => Promise<string>, what: string, scan?: Scan): Promise<BaseText> {
    const cached = this.entries.get(key);
    if (cached !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      if (scan !== undefined) {
        // Part of the scan's footprint: storing more would evict it.
        scan.stored += cached.bytes;
      }
      return Promise.resolve({ text: cached.text });
    }
    const size = this.oversized.get(key);
    if (size !== undefined) {
      return Promise.resolve({ oversized: size });
    }
    const failedAt = this.failed.get(key);
    if (failedAt !== undefined && this.now() - failedAt < FAILED_READ_MS) {
      return Promise.resolve(undefined);
    }
    this.failed.delete(key);
    let pending = this.reading.get(key);
    if (pending === undefined) {
      pending = show()
        .then(
          (text): BaseText => {
            const bytes = utf8Length(text);
            if (bytes > ENGINE_FILE_LIMIT) {
              this.rememberOversized(key, bytes);
              return { oversized: bytes };
            }
            this.store(key, text, bytes, scan);
            return { text };
          },
          (error: unknown) => {
            this.log.debug(`The base version of ${what} cannot be read: ${errorMessage(error)}`);
            this.failed.set(key, this.now());
            if (this.failed.size > MAX_FILES_PER_ROOT) {
              const [oldest] = this.failed.keys();
              if (oldest !== undefined) {
                this.failed.delete(oldest);
              }
            }
            return undefined;
          },
        )
        .finally(() => {
          this.reading.delete(key);
        });
      this.reading.set(key, pending);
    }
    return pending;
  }

  private rememberOversized(key: string, bytes: number): void {
    this.oversized.set(key, bytes);
    if (this.oversized.size > MAX_FILES_PER_ROOT) {
      const [oldest] = this.oversized.keys();
      if (oldest !== undefined) {
        this.oversized.delete(oldest);
      }
    }
  }

  private store(key: string, text: string, bytes: number, scan: Scan | undefined): void {
    if (bytes > this.budget) {
      return;
    }
    // A scan larger than the cache would only evict its own first texts: it stops storing once
    // what it read and found reaches the cache's size.
    if (scan !== undefined) {
      if (scan.stored + bytes > this.budget) {
        return;
      }
      scan.stored += bytes;
    }
    this.entries.set(key, { text, bytes });
    this.bytes += bytes;
    for (const [oldest, entry] of this.entries) {
      if (this.bytes <= this.budget) {
        break;
      }
      this.entries.delete(oldest);
      this.bytes -= entry.bytes;
    }
  }
}

/** One file whose base a comparison needs. */
interface BaseJob {
  /** The file as the folder spells it. */
  readonly file: string;
  readonly root: string;
  readonly revision: string;
  /** undefined for a dirty document that Git reports as unchanged. */
  readonly change?: FileChange;
  /** A conflict against the merge base, whose kind is a guess: the base text decides. */
  readonly uncertain?: true;
}

/** Whether change is a conflict whose kind is a guess (changesSinceCommit). */
function uncertainKind(change: FileChange, base: ResolvedBase): boolean {
  return change.conflict === true && base.kind === 'mergeBase';
}

function sameSnapshot(a: RepositorySnapshot | undefined, b: RepositorySnapshot): boolean {
  return a !== undefined && JSON.stringify(a) === JSON.stringify(b);
}

function headState(head: { readonly name?: string; readonly commit?: string }): HeadState {
  return {
    ...(head.name !== undefined ? { name: head.name } : {}),
    ...(head.commit !== undefined ? { commit: head.commit } : {}),
  };
}

function describeBase(snapshot: RepositorySnapshot): string {
  const base = snapshot.base;
  if (base === undefined) {
    return 'waiting for HEAD';
  }
  if (base.status === 'problem') {
    return `no base (${base.problem.kind})`;
  }
  const { kind, revision, mainBranch } = base.base;
  const short = revision.slice(0, 12);
  return kind === 'HEAD' ? `HEAD ${short}` : `the merge base ${short} with ${mainBranch ?? '?'}`;
}

export class ChangeTracker {
  private readonly log: Logger;
  private readonly platform: NodeJS.Platform;
  private readonly debounceMs: number;
  private readonly emitter = new Emitter<void>();
  /** Fires when the status, the set of repositories or a repository's snapshot changed. */
  readonly onDidChange: Event<void> = this.emitter.event;
  private status: TrackerStatus = 'idle';
  private reason: ExtensionUnavailableReason | undefined;
  private api: GitApi | undefined;
  private apiSubscriptions: { dispose(): unknown }[] = [];
  private availability: { dispose(): unknown } | undefined;
  private acquiring: Promise<void> | undefined;
  /** Counts the requests to acquire; one that arrives while acquiring repeats it. */
  private acquireRequests = 0;
  private readonly tracked = new Map<string, Tracked>();
  private readonly waiters = new Set<Waiter>();
  private readonly texts: BaseTexts;
  private readonly sizeOf: (file: string) => Promise<number | undefined>;
  private disposed = false;

  constructor(private readonly ports: ChangeTrackerPorts) {
    this.log = safeLogger(ports.log);
    this.platform = ports.platform ?? process.platform;
    this.debounceMs = ports.debounceMs ?? SNAPSHOT_DEBOUNCE_MS;
    this.texts = new BaseTexts(ports.cacheBytes ?? BASE_CACHE_BYTES, this.log);
    this.sizeOf = ports.sizeOf ?? sizeOnDisk;
  }

  /** Acquires Git and starts following its repositories, once; later calls do nothing. */
  start(): void {
    if (this.disposed || this.status !== 'idle') {
      return;
    }
    this.availability = this.ports.git.onDidChangeAvailability(() => {
      if (!this.disposed) {
        void this.acquire();
      }
    });
    void this.acquire();
  }

  /**
   * Starts tracking if needed and waits until Git is unavailable or every repository has an
   * up-to-date snapshot; false when waitMs ran out or the token was cancelled first.
   */
  ready(waitMs = READY_WAIT_MS, token?: CancellationToken): Promise<boolean> {
    return this.wait(() => this.isSettled(), waitMs, token);
  }

  state(): ChangeTrackerState {
    const repositories = [...this.tracked.values()]
      .flatMap((tracked) => (tracked.snapshot ? [tracked.snapshot] : []))
      .sort((a, b) => (a.root < b.root ? -1 : a.root > b.root ? 1 : 0));
    return {
      status: this.status,
      ...(this.status === 'unavailable' && this.reason !== undefined
        ? { reason: this.reason }
        : {}),
      repositories,
    };
  }

  /** The repository of a file or folder, or why it has none. */
  async lookup(file: string, options: LookupOptions = {}): Promise<RepositoryLookup> {
    await this.wait(() => this.answerable(), options.waitMs ?? LOOKUP_WAIT_MS, options.token);
    if (options.token?.isCancellationRequested === true) {
      return { kind: 'cancelled' };
    }
    if (this.status === 'unavailable') {
      return { kind: 'unavailable', reason: this.reason ?? 'gitMissing' };
    }
    const api = this.api;
    if (this.status !== 'ready' || api === undefined) {
      return { kind: 'pending' };
    }
    const repository = api.repositoryOf(file);
    if (repository === null) {
      return {
        kind: 'unavailable',
        reason: await pathUnavailableReason(file, (candidate) =>
          this.ports.git.hasGitMarker(candidate),
        ),
      };
    }
    const root = repository.rootUri.fsPath;
    if (await this.inUnopenedRepository(root, file)) {
      // A repository nested in the open one, which the Git extension did not open: the outer
      // repository knows nothing about its files.
      return { kind: 'unavailable', reason: 'notOpened' };
    }
    const snapshot = this.tracked.get(pathKey(root, this.platform))?.snapshot;
    return snapshot === undefined ? { kind: 'pending' } : { kind: 'repository', snapshot };
  }

  /**
   * What to compare one file with (diff/compare, a single-file view). A dirty document that Git
   * reports as unchanged still gets its base text, so its unsaved edits show (P1-050).
   */
  async baseFor(
    file: string,
    options: LookupOptions & { readonly dirty: boolean },
  ): Promise<BaseLookup> {
    const found = await this.lookup(file, options);
    if (found.kind !== 'repository') {
      return found;
    }
    const { snapshot } = found;
    const base = snapshot.base;
    if (base === undefined) {
      return { kind: 'pending' };
    }
    if (base.status === 'problem') {
      return { kind: 'problem', problem: base.problem };
    }
    const revision = base.base.revision;
    const key = pathKey(file, this.platform);
    const change = snapshot.changes.find((entry) => pathKey(entry.file, this.platform) === key);
    if (change === undefined) {
      if (!options.dirty) {
        return { kind: 'unchanged', revision };
      }
      const read = await this.baseText(snapshot.root, revision, file);
      if (options.token?.isCancellationRequested === true) {
        return { kind: 'cancelled' };
      }
      // Not in the base at all (an ignored file): there is nothing to compare with.
      if (read === undefined) {
        return { kind: 'unchanged', revision };
      }
      return 'text' in read
        ? { kind: 'base', base: { revision, text: read.text } }
        : { kind: 'omitted', revision };
    }
    const uncertain = uncertainKind(change, base.base);
    if (change.kind === 'added' && !uncertain) {
      return { kind: 'base', base: { revision, text: null } };
    }
    const baseFile = change.baseFile ?? change.file;
    if (change.kind === 'deleted' || change.baseFile !== undefined) {
      // No working-tree file to estimate its size: an oversized blob is remembered unread.
      await this.baseSize(snapshot.root, revision, baseFile);
    }
    const read = await this.baseText(snapshot.root, revision, baseFile);
    if (options.token?.isCancellationRequested === true) {
      return { kind: 'cancelled' };
    }
    if (read === undefined && uncertain) {
      // A conflicted file that the merge base lacks: added, or gone on both sides.
      return change.kind === 'deleted'
        ? { kind: 'unchanged', revision }
        : { kind: 'base', base: { revision, text: null } };
    }
    if (read === undefined || !('text' in read)) {
      return { kind: 'omitted', revision };
    }
    return {
      kind: 'base',
      base: {
        revision,
        ...(change.baseFile !== undefined ? { file: change.baseFile } : {}),
        text: read.text,
      },
    };
  }

  /**
   * The comparison of a workspace folder for WorkspaceFiles: the bases of its changed files in
   * files, of its deleted files, and of its dirty documents that Git reports as unchanged, within
   * budget bytes of JSON (MAX_BASE_BYTES). Repositories nested in the folder contribute their own
   * changes and revisions. The bases are read in a fixed order, PARALLEL_READS at a time; once the
   * budget is spent, the remaining changed files are listed in omittedBases without being read,
   * and so are those whose working-tree size already exceeds what is left or the engine's limit.
   * The files of a nested repository without a resolved base, or of one the Git extension did not
   * open, are in omittedBases as well: whether they changed is unknown.
   */
  async comparison(
    folder: string,
    files: readonly string[],
    dirty: readonly string[],
    options: LookupOptions & { readonly budget?: number } = {},
  ): Promise<ComparisonLookup> {
    const found = await this.lookup(folder, options);
    if (found.kind !== 'repository') {
      return found;
    }
    const primary = found.snapshot;
    if (primary.base === undefined) {
      return { kind: 'pending' };
    }
    if (primary.base.status === 'problem') {
      return { kind: 'problem', problem: primary.base.problem };
    }
    const key = (file: string) => pathKey(file, this.platform);
    const spelled = new Map(files.map((file) => [key(file), file]));
    const snapshots = this.state().repositories.filter(
      (snapshot) =>
        snapshot.base?.status === 'resolved' &&
        (snapshot === primary || this.below(folder, snapshot.root)),
    );
    const jobs: BaseJob[] = [];
    const covered = new Set<string>();
    // A deleted file counts when the folder would analyze it, also below build or venv only when
    // that directory is still a package.
    const packages = packageDirectories(files, this.platform);
    for (const snapshot of snapshots) {
      if (snapshot.base?.status !== 'resolved') {
        continue;
      }
      const revision = snapshot.base.base.revision;
      for (const change of snapshot.changes) {
        let file = spelled.get(key(change.file));
        if (change.kind === 'deleted') {
          const respelled = this.respell(change.file, folder);
          if (file !== undefined || !isAnalyzedFile(folder, respelled, this.platform, packages)) {
            continue;
          }
          file = respelled;
        } else if (file === undefined) {
          // Not analyzed: outside the folder, excluded or beyond the file cap.
          continue;
        }
        covered.add(key(file));
        jobs.push({
          file,
          root: snapshot.root,
          revision,
          change,
          ...(uncertainKind(change, snapshot.base.base) ? { uncertain: true as const } : {}),
        });
      }
    }
    for (const document of dirty) {
      const file = spelled.get(key(document));
      if (file === undefined || covered.has(key(file))) {
        continue;
      }
      const owner = snapshots
        .filter((snapshot) => this.below(snapshot.root, file))
        .sort((a, b) => b.root.length - a.root.length)[0];
      if (owner?.base?.status === 'resolved') {
        covered.add(key(file));
        jobs.push({ file, root: owner.root, revision: owner.base.base.revision });
      }
    }
    const unknown = await this.filesWithoutBase(primary, files);
    const read = await this.readBases(jobs, options.budget ?? MAX_BASE_BYTES, options.token);
    if (read === undefined || options.token?.isCancellationRequested === true) {
      return { kind: 'cancelled' };
    }
    const omitted = [...read.omitted, ...unknown].slice(0, MAX_FILES_PER_ROOT);
    return {
      kind: 'compared',
      comparison: {
        baseRevision: primary.base.base.revision,
        bases: read.bases,
        ...(omitted.length > 0 ? { omittedBases: omitted } : {}),
      },
    };
  }

  /**
   * A git: URI that opens a file at a revision read-only, e.g. the base version of a ghost node
   * (Range.revision); undefined while Git is not acquired.
   */
  toGitUri(uri: Uri, revision: string): Uri | undefined {
    return this.api?.toGitUri(uri, revision);
  }

  /** Refresh Changes: recomputes every snapshot now, and asks Git again when it was unavailable. */
  refresh(): void {
    this.start();
    if (this.status === 'unavailable') {
      void this.acquire();
    }
    for (const tracked of this.tracked.values()) {
      // A main branch may have appeared or moved: resolve the merge base again.
      tracked.resolved = undefined;
      this.schedule(tracked, 0);
    }
  }

  /** A configuration change; hearback.diff.* recompute every repository's base. */
  configurationChanged(affects: (setting: string) => boolean): void {
    if (!CHANGE_SETTINGS.some(affects)) {
      return;
    }
    for (const tracked of this.tracked.values()) {
      this.schedule(tracked, this.debounceMs);
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.availability?.dispose();
    this.detach();
    for (const waiter of [...this.waiters]) {
      waiter.finish(false);
    }
    this.emitter.dispose();
  }

  private separator(): string {
    return this.platform === 'win32' ? '\\' : '/';
  }

  /** Whether path lies strictly below root, compared like pathKey. */
  private below(root: string, path: string): boolean {
    const prefix = pathKey(root, this.platform);
    return pathKey(path, this.platform).startsWith(
      prefix.endsWith(this.separator()) ? prefix : prefix + this.separator(),
    );
  }

  /**
   * Whether path lies in a repository nested below root that the Git extension did not open: a
   * directory between them, or path itself, holds a .git entry. known caches the answers per
   * directory within one call.
   */
  private async inUnopenedRepository(
    root: string,
    path: string,
    known = new Map<string, Promise<boolean>>(),
  ): Promise<boolean> {
    const api = this.platform === 'win32' ? win32 : posix;
    for (let directory = path; this.below(root, directory); directory = api.dirname(directory)) {
      const key = pathKey(directory, this.platform);
      let answer = known.get(key);
      if (answer === undefined) {
        answer = this.ports.git.hasGitEntry(directory).catch(() => false);
        known.set(key, answer);
      }
      if (await answer) {
        return true;
      }
    }
    return false;
  }

  /**
   * The files whose change status is unknown: they lie in a repository nested in the primary one
   * whose base is not resolved (no snapshot yet, no HEAD, a base problem), or in one that the Git
   * extension did not open.
   */
  private async filesWithoutBase(
    primary: RepositorySnapshot,
    files: readonly string[],
  ): Promise<string[]> {
    const repositories = [...this.tracked.values()].sort((a, b) => b.root.length - a.root.length);
    const known = new Map<string, Promise<boolean>>();
    const unknown = await Promise.all(
      files.map(async (file) => {
        const owner = repositories.find((tracked) => this.below(tracked.root, file));
        if (owner === undefined) {
          return false;
        }
        if (
          pathKey(owner.root, this.platform) !== pathKey(primary.root, this.platform) &&
          owner.snapshot?.base?.status !== 'resolved'
        ) {
          return true;
        }
        const api = this.platform === 'win32' ? win32 : posix;
        return this.inUnopenedRepository(owner.root, api.dirname(file), known);
      }),
    );
    return files.filter((_, index) => unknown[index] === true);
  }

  /**
   * file with the folder's spelling of its prefix, where the file system ignores case (and, on
   * macOS, Unicode normalization: both are compared precomposed).
   */
  private respell(file: string, folder: string): string {
    const form = (path: string) => (this.platform === 'darwin' ? path.normalize('NFC') : path);
    const [formed, prefix] = [form(file), form(folder)];
    return pathKey(formed.slice(0, prefix.length), this.platform) === pathKey(prefix, this.platform)
      ? folder + formed.slice(prefix.length)
      : file;
  }

  /**
   * The bases of jobs, in their order, within budget bytes of JSON; undefined when the token was
   * cancelled. A job gets its FileBase, or goes to the omitted files (changed files whose base
   * was not read, is unreadable or does not fit), or drops out (a dirty document whose file the
   * base lacks, such as an ignored file: there is nothing to compare with). A conflict against
   * the merge base is read even when it looks added: the base text decides its kind.
   *
   * The budget is spent once a text does not fit what is left (a text takes at most a few MiB as
   * JSON, so little is left then); from there on nothing is read. Before reading, a file whose
   * working-tree size exceeds the engine's limit or what is left is skipped.
   */
  private async readBases(
    jobs: readonly BaseJob[],
    budget: number,
    token: CancellationToken | undefined,
  ): Promise<{ readonly bases: FileBase[]; readonly omitted: string[] } | undefined> {
    const outcomes: (FileBase | 'omitted' | 'dropped')[] = [];
    const base = (job: BaseJob, text: string | null): FileBase => {
      const baseFile = job.change?.baseFile;
      return {
        file: job.file,
        base: {
          revision: job.revision,
          ...(baseFile !== undefined ? { file: baseFile } : {}),
          text,
        },
      };
    };
    const scan: Scan = { stored: 0 };
    let remaining = budget;
    let spent = remaining <= 0;
    const end = Math.min(jobs.length, MAX_FILES_PER_ROOT);
    const pending = jobs.slice(0, end).map((job, index) => ({ job, index }));
    let next = 0;
    while (next < pending.length) {
      if (token?.isCancellationRequested === true) {
        return undefined;
      }
      const chunk: { readonly job: BaseJob; readonly index: number }[] = [];
      while (next < pending.length && chunk.length < PARALLEL_READS) {
        const entry = pending[next++];
        if (entry === undefined) {
          break;
        }
        if (entry.job.change?.kind === 'added' && entry.job.uncertain !== true) {
          outcomes[entry.index] = base(entry.job, null);
        } else if (spent) {
          // Listed without reading.
          outcomes[entry.index] = 'omitted';
        } else {
          chunk.push(entry);
        }
      }
      if (chunk.length === 0) {
        continue;
      }
      // The working-tree size estimates the base's; a deleted or renamed file asks Git for the
      // size of its blob instead, so that a base too large for the engine is never read.
      const sizes = await Promise.all(
        chunk.map(({ job }) =>
          job.change?.kind === 'deleted' || job.change?.baseFile !== undefined
            ? this.baseSize(job.root, job.revision, job.change.baseFile ?? job.change.file)
            : this.sizeOf(job.file),
        ),
      );
      let planned = 0;
      const reads = chunk.filter(({ index }, position) => {
        const estimate = sizes[position] ?? 0;
        if (estimate > ENGINE_FILE_LIMIT || planned + estimate > remaining) {
          outcomes[index] = 'omitted';
          return false;
        }
        planned += estimate;
        return true;
      });
      const texts = await Promise.all(
        reads.map(({ job }) =>
          this.baseText(
            job.root,
            job.revision,
            job.change?.baseFile ?? job.change?.file ?? job.file,
            scan,
          ),
        ),
      );
      reads.forEach(({ job, index }, position) => {
        const read = texts[position];
        if (read === undefined && job.uncertain === true) {
          // A conflicted file that the merge base lacks: added, or gone on both sides.
          outcomes[index] = job.change?.kind === 'deleted' ? 'dropped' : base(job, null);
        } else if (read === undefined) {
          outcomes[index] = job.change === undefined ? 'dropped' : 'omitted';
        } else if (!('text' in read)) {
          // Above the engine's limit: it could not use it.
          outcomes[index] = 'omitted';
        } else {
          const bytes = jsonStringBytes(read.text);
          if (spent || bytes > remaining) {
            outcomes[index] = 'omitted';
            spent = true;
          } else {
            remaining -= bytes;
            outcomes[index] = base(job, read.text);
          }
        }
      });
    }
    const bases: FileBase[] = [];
    const omitted: string[] = [];
    jobs.forEach((job, index) => {
      const outcome = index < end ? outcomes[index] : 'omitted';
      if (outcome === 'omitted') {
        omitted.push(job.file);
      } else if (outcome !== undefined && outcome !== 'dropped') {
        bases.push(outcome);
      }
    });
    return { bases, omitted: omitted.slice(0, MAX_FILES_PER_ROOT) };
  }

  private baseText(root: string, revision: string, file: string, scan?: Scan): Promise<BaseText> {
    const tracked = this.tracked.get(pathKey(root, this.platform));
    if (tracked === undefined) {
      return Promise.resolve(undefined);
    }
    return this.texts.read(
      this.textKey(root, revision, file),
      () => tracked.repository.show(revision, file),
      `${file} at ${revision.slice(0, 12)}`,
      scan,
    );
  }

  /** The size of a file's blob at revision (getObjectDetails), remembered; undefined if unknown. */
  private baseSize(root: string, revision: string, file: string): Promise<number | undefined> {
    const tracked = this.tracked.get(pathKey(root, this.platform));
    if (tracked === undefined) {
      return Promise.resolve(undefined);
    }
    return this.texts.size(this.textKey(root, revision, file), async () => {
      const details = await tracked.repository.getObjectDetails(revision, file);
      return details.size;
    });
  }

  private textKey(root: string, revision: string, file: string): string {
    const relative = repositoryPath(root, file, this.platform) ?? file;
    return `${revision}:${pathKey(relative, this.platform)}`;
  }

  private acquire(): Promise<void> {
    this.acquireRequests++;
    if (this.acquiring !== undefined) {
      return this.acquiring;
    }
    this.acquiring = (async () => {
      for (;;) {
        const requests = this.acquireRequests;
        if (this.api === undefined) {
          this.setStatus('acquiring');
        }
        let result: GitAcquisition;
        try {
          result = await this.ports.git.acquire();
        } catch (error) {
          this.log.warn(`Git could not be acquired: ${errorMessage(error)}`);
          result = { kind: 'unavailable', reason: 'extensionDisabled' };
        }
        if (this.disposed) {
          return;
        }
        this.apply(result);
        if (this.acquireRequests === requests) {
          return;
        }
      }
    })().finally(() => {
      this.acquiring = undefined;
      this.settle();
    });
    return this.acquiring;
  }

  private apply(result: GitAcquisition): void {
    if (result.kind === 'unavailable') {
      if (this.status !== 'unavailable' || this.reason !== result.reason) {
        this.log.info(`Change detection is unavailable: ${result.reason}`);
      }
      this.detach();
      this.reason = result.reason;
      this.setStatus('unavailable');
      return;
    }
    if (this.api !== undefined) {
      // Already following this Git extension; getAPI returns a new wrapper of the same model.
      return;
    }
    this.reason = undefined;
    this.attach(result.api);
  }

  private attach(api: GitApi): void {
    this.api = api;
    this.apiSubscriptions = [
      api.onDidOpenRepository((repository) => {
        // Before initialization the initial scan lists the repositories itself. The repository
        // shows up, and onDidChange fires, once its first snapshot is computed.
        if (this.status === 'ready') {
          this.track(repository);
        }
      }),
      api.onDidCloseRepository((repository) => {
        this.untrack(repository);
      }),
      api.onDidChangeState((state) => {
        if (state === 'initialized') {
          this.initialized();
        }
      }),
    ];
    if (api.state === 'initialized') {
      this.initialized();
    } else {
      this.setStatus('initializing');
    }
  }

  private initialized(): void {
    const api = this.api;
    if (api === undefined || this.status === 'ready') {
      return;
    }
    this.status = 'ready';
    for (const repository of api.repositories) {
      this.track(repository);
    }
    this.changed();
  }

  private detach(): void {
    for (const subscription of this.apiSubscriptions) {
      subscription.dispose();
    }
    this.apiSubscriptions = [];
    for (const tracked of this.tracked.values()) {
      this.forget(tracked);
    }
    this.tracked.clear();
    this.api = undefined;
  }

  private track(repository: GitRepository): void {
    const root = repository.rootUri.fsPath;
    const key = pathKey(root, this.platform);
    if (this.tracked.has(key)) {
      return;
    }
    const tracked: Tracked = {
      key,
      root,
      repository,
      subscription: undefined,
      snapshot: undefined,
      timer: undefined,
      computing: false,
      requests: 0,
      resolved: undefined,
    };
    tracked.subscription = repository.state.onDidChange(() => {
      this.schedule(tracked, this.debounceMs);
    });
    this.tracked.set(key, tracked);
    this.schedule(tracked, 0);
  }

  private untrack(repository: GitRepository): void {
    const key = pathKey(repository.rootUri.fsPath, this.platform);
    const tracked = this.tracked.get(key);
    if (tracked === undefined) {
      return;
    }
    this.tracked.delete(key);
    this.forget(tracked);
    this.changed();
  }

  private forget(tracked: Tracked): void {
    if (tracked.timer !== undefined) {
      clearTimeout(tracked.timer);
      tracked.timer = undefined;
    }
    tracked.subscription?.dispose();
    tracked.subscription = undefined;
  }

  private schedule(tracked: Tracked, delay: number): void {
    if (this.disposed || this.tracked.get(tracked.key) !== tracked) {
      return;
    }
    if (tracked.timer !== undefined) {
      clearTimeout(tracked.timer);
    }
    tracked.timer = setTimeout(() => {
      tracked.timer = undefined;
      void this.compute(tracked);
    }, delay);
  }

  private async compute(tracked: Tracked): Promise<void> {
    tracked.requests++;
    if (tracked.computing) {
      return;
    }
    tracked.computing = true;
    let changed = false;
    try {
      for (;;) {
        const requests = tracked.requests;
        let snapshot: RepositorySnapshot;
        try {
          snapshot = await this.snapshotOf(tracked);
        } catch (error) {
          this.log.warn(`The changes of ${tracked.root} cannot be read: ${errorMessage(error)}`);
          // Keep the last snapshot; without one the repository stays pending.
          snapshot = tracked.snapshot ?? {
            root: tracked.root,
            settings: this.ports.settings(tracked.root),
            changes: [],
          };
        }
        if (this.disposed || this.tracked.get(tracked.key) !== tracked) {
          return;
        }
        if (tracked.requests !== requests) {
          // Git changed again meanwhile: this snapshot may be stale already.
          continue;
        }
        if (!sameSnapshot(tracked.snapshot, snapshot)) {
          tracked.snapshot = snapshot;
          changed = true;
          this.log.debug(
            `Changes of ${tracked.root}: ${String(snapshot.changes.length)} Python files against ${describeBase(snapshot)}`,
          );
        }
        break;
      }
    } finally {
      tracked.computing = false;
    }
    if (changed) {
      this.emitter.fire();
    }
    this.settle();
  }

  private async snapshotOf(tracked: Tracked): Promise<RepositorySnapshot> {
    const { repository, root } = tracked;
    const settings = this.ports.settings(root);
    const { state } = repository;
    const head = state.HEAD;
    if (head === undefined) {
      return { root, settings, changes: [] };
    }
    // HEAD and the groups of one git status, read together before the first await, so that the
    // commits' changes and the working tree's describe the same HEAD.
    const groups: StatusGroups = {
      indexChanges: [...state.indexChanges],
      workingTreeChanges: [...state.workingTreeChanges],
      untrackedChanges: [...state.untrackedChanges],
      mergeChanges: [...state.mergeChanges],
    };
    const base = await this.baseOf(tracked, head, settings);
    if (base.status !== 'resolved') {
      return { root, settings, head: headState(head), base, changes: [] };
    }
    const changes =
      base.base.kind === 'HEAD'
        ? changesSinceHead(root, groups, this.platform)
        : changesSinceCommit(
            root,
            await this.commitsSince(tracked, base.base.revision, head.commit ?? 'HEAD'),
            groups,
            this.platform,
          );
    return { root, settings, head: headState(head), base, changes };
  }

  /**
   * The commits' changes from the merge base to HEAD: diffBetween(revision, commit), the commit
   * of the HEAD that the groups belong to, cached until either changes. diffBetween runs a
   * tree-to-tree git diff, which never rewrites .git/index (D07); a failure rejects, and the
   * snapshot keeps its last state.
   */
  private async commitsSince(
    tracked: Tracked,
    revision: string,
    commit: string,
  ): Promise<readonly ChangeEntry[]> {
    const key = JSON.stringify([revision, commit]);
    if (tracked.commits?.key === key) {
      return tracked.commits.diff;
    }
    const diff = await tracked.repository.diffBetween(revision, commit);
    tracked.commits = { key, diff };
    await this.warnAboutCopies(tracked);
    return diff;
  }

  /**
   * Logs once per merge base and HEAD commit when the repository's diff.renames makes git report
   * copies, which diffBetween leaves out (hidesCopies()): a file copied since the merge base then
   * shows no change against it. getConfig reads the repository's own configuration only (git
   * config --local), so a global diff.renames goes unnoticed (ADR 016).
   */
  private async warnAboutCopies(tracked: Tracked): Promise<void> {
    let renames: string;
    try {
      renames = await tracked.repository.getConfig('diff.renames');
    } catch {
      return;
    }
    if (hidesCopies(renames)) {
      this.log.warn(
        `diff.renames is '${renames.trim()}' in ${tracked.root}: Git leaves out the files copied ` +
          'since the merge base, so they show no change against it.',
      );
    }
  }

  /**
   * The diff base of a repository. HEAD needs no git call; a merge base is resolved once per HEAD
   * (commit and branch) and settings, so later git status runs only diff against it. A main
   * branch that moves or appears without a change of HEAD is picked up on refresh().
   */
  private async baseOf(
    tracked: Tracked,
    head: NonNullable<GitRepository['state']['HEAD']>,
    settings: ChangeSettings,
  ): Promise<BaseResolution> {
    if (settings.base === 'HEAD') {
      return resolveBase(tracked.repository, head, settings);
    }
    const key = JSON.stringify([head.commit ?? '', head.name ?? '', settings.mainBranch]);
    if (tracked.resolved?.key === key) {
      return tracked.resolved.resolution;
    }
    const resolution = await resolveBase(tracked.repository, head, settings);
    tracked.resolved = { key, resolution };
    return resolution;
  }

  private setStatus(status: TrackerStatus): void {
    if (this.status === status) {
      return;
    }
    this.status = status;
    this.changed();
  }

  private changed(): void {
    this.emitter.fire();
    this.settle();
  }

  /** Starts tracking if needed and waits until condition holds; false on timeout or cancel. */
  private wait(
    condition: () => boolean,
    waitMs: number,
    token: CancellationToken | undefined,
  ): Promise<boolean> {
    if (this.disposed || token?.isCancellationRequested === true) {
      return Promise.resolve(false);
    }
    this.start();
    if (condition()) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const waiter: Waiter = {
        condition,
        finish: (met) => {
          clearTimeout(timer);
          cancellation?.dispose();
          this.waiters.delete(waiter);
          resolve(met);
        },
      };
      const timer = setTimeout(() => {
        waiter.finish(false);
      }, waitMs);
      const cancellation = token?.onCancellationRequested(() => {
        waiter.finish(false);
      });
      this.waiters.add(waiter);
    });
  }

  /** Git gave its answer: unavailable, or every repository has a snapshot (maybe one old). */
  private answerable(): boolean {
    if (this.status === 'unavailable') {
      return true;
    }
    if (this.status !== 'ready') {
      return false;
    }
    for (const tracked of this.tracked.values()) {
      if (tracked.snapshot === undefined) {
        return false;
      }
    }
    return true;
  }

  /** Every snapshot is up to date: no change event waits, nothing is being computed. */
  private isSettled(): boolean {
    if (!this.answerable()) {
      return false;
    }
    for (const tracked of this.tracked.values()) {
      if (tracked.computing || tracked.timer !== undefined) {
        return false;
      }
    }
    return true;
  }

  private settle(): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.condition()) {
        waiter.finish(true);
      }
    }
  }
}
