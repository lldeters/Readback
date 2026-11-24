// The diff base and the changed Python files of every open Git repository (spec 5.4, D07,
// P1-048, P1-050). Git is acquired lazily, on the first start() (the Changes view or a view
// request), never in activate(). A repository is followed only once the Git API is initialized,
// and gets its first snapshot once Git reports a HEAD. After that, every change event of the
// repository recomputes its snapshot 500 ms after the last one, and onDidChange fires only when
// a snapshot differs. Base texts come from Repository.show and are cached by (revision, path).
// vscode-free: Git comes in through GitSource (gitAccess.ts), the settings through a callback
// that reads them per repository root.
import type { Uri } from 'vscode';
import { Emitter, type Event } from 'vscode-jsonrpc/node';
import {
  isAnalyzedFile,
  MAX_BASE_BYTES,
  MAX_FILES_PER_ROOT,
  packageDirectories,
  pathKey,
  utf8Length,
  type Comparison,
} from '../engine/analysis/fileSet';
import { CHANGE_SETTINGS, type ChangeSettings } from '../engine/settings';
import type { BaseVersion, FileBase } from '../shared/generated/engineProtocol';
import type { GitUnavailableReason } from '../shared/generated/graph';
import { errorMessage, safeLogger, type Logger } from '../util/log';
import { resolveBase, type BaseProblem, type BaseResolution } from './baseResolver';
import { changesSinceCommit, changesSinceHead, repositoryPath, type FileChange } from './changeSet';
import type { GitAcquisition, GitApi, GitRepository, GitSource } from './gitAccess';
import { pathUnavailableReason, type ExtensionUnavailableReason } from './gitAvailability';

/** Time between a repository's last change event and its new snapshot. */
export const SNAPSHOT_DEBOUNCE_MS = 500;
/** Base texts kept in memory. */
export const BASE_CACHE_BYTES = 32 * 1024 * 1024;
/** How long lookups wait for Git to settle before they answer 'pending'. */
export const READY_WAIT_MS = 5_000;
/** Base texts read at the same time (Repository.show runs one git process each). */
const PARALLEL_READS = 8;

export interface ChangeTrackerPorts {
  readonly git: GitSource;
  /** hearback.diff.* for a repository root (resource-scoped settings). */
  readonly settings: (root: string) => ChangeSettings;
  readonly log: Logger;
  readonly platform?: NodeJS.Platform;
  readonly debounceMs?: number;
  readonly cacheBytes?: number;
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
  | { readonly kind: 'pending' };

type NoBase =
  | { readonly kind: 'problem'; readonly problem: BaseProblem }
  | { readonly kind: 'unavailable'; readonly reason: GitUnavailableReason }
  | { readonly kind: 'pending' };

/** What a single-file request compares its source file with. */
export type BaseLookup =
  /** BaseVersion.text is null for an added file. */
  | { readonly kind: 'base'; readonly base: BaseVersion }
  /** The file equals its base: no base text is needed (WorkspaceFiles.baseRevision). */
  | { readonly kind: 'unchanged'; readonly revision: string }
  /** The base text could not be read: no change status (changes-partial). */
  | { readonly kind: 'omitted'; readonly revision: string }
  | NoBase;

/** What a workspace-wide request compares a folder with. */
export type ComparisonLookup =
  { readonly kind: 'compared'; readonly comparison: Comparison } | NoBase;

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
}

/** Base texts by (revision, path): the text of a revision never changes. Least recent go first. */
class BaseTexts {
  private readonly entries = new Map<string, { readonly text: string; readonly bytes: number }>();
  private readonly reading = new Map<string, Promise<string | undefined>>();
  private bytes = 0;

  constructor(
    private readonly budget: number,
    private readonly log: Logger,
  ) {}

  read(key: string, show: () => Promise<string>, what: string): Promise<string | undefined> {
    const cached = this.entries.get(key);
    if (cached !== undefined) {
      this.entries.delete(key);
      this.entries.set(key, cached);
      return Promise.resolve(cached.text);
    }
    let pending = this.reading.get(key);
    if (pending === undefined) {
      pending = show()
        .then(
          (text) => {
            this.store(key, text);
            return text;
          },
          (error: unknown) => {
            this.log.debug(`The base version of ${what} cannot be read: ${errorMessage(error)}`);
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

  private store(key: string, text: string): void {
    const bytes = utf8Length(text);
    if (bytes > this.budget) {
      return;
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

async function mapLimited<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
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
  private readonly waiters = new Set<(settled: boolean) => void>();
  private readonly texts: BaseTexts;
  private disposed = false;

  constructor(private readonly ports: ChangeTrackerPorts) {
    this.log = safeLogger(ports.log);
    this.platform = ports.platform ?? process.platform;
    this.debounceMs = ports.debounceMs ?? SNAPSHOT_DEBOUNCE_MS;
    this.texts = new BaseTexts(ports.cacheBytes ?? BASE_CACHE_BYTES, this.log);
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
   * up-to-date snapshot; false when waitMs ran out first.
   */
  ready(waitMs = READY_WAIT_MS): Promise<boolean> {
    if (this.disposed) {
      return Promise.resolve(false);
    }
    this.start();
    if (this.isSettled()) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const finish = (settled: boolean) => {
        clearTimeout(timer);
        this.waiters.delete(finish);
        resolve(settled);
      };
      const timer = setTimeout(() => {
        finish(false);
      }, waitMs);
      this.waiters.add(finish);
    });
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
  async lookup(file: string, waitMs?: number): Promise<RepositoryLookup> {
    await this.ready(waitMs);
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
    const snapshot = this.tracked.get(pathKey(repository.rootUri.fsPath, this.platform))?.snapshot;
    return snapshot === undefined ? { kind: 'pending' } : { kind: 'repository', snapshot };
  }

  /**
   * What to compare one file with (diff/compare, a single-file view). A dirty document that Git
   * reports as unchanged still gets its base text, so its unsaved edits show (P1-050).
   */
  async baseFor(
    file: string,
    options: { readonly dirty: boolean; readonly waitMs?: number },
  ): Promise<BaseLookup> {
    const found = await this.lookup(file, options.waitMs);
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
      const text = await this.baseText(snapshot.root, revision, file);
      // Not in the base at all (an ignored file): there is nothing to compare with.
      return text === undefined
        ? { kind: 'unchanged', revision }
        : { kind: 'base', base: { revision, text } };
    }
    if (change.kind === 'added') {
      return { kind: 'base', base: { revision, text: null } };
    }
    const text = await this.baseText(snapshot.root, revision, change.baseFile ?? change.file);
    if (text === undefined) {
      return { kind: 'omitted', revision };
    }
    return {
      kind: 'base',
      base: {
        revision,
        ...(change.baseFile !== undefined ? { file: change.baseFile } : {}),
        text,
      },
    };
  }

  /**
   * The comparison of a workspace folder for WorkspaceFiles: the bases of its changed files in
   * files, of its deleted files, and of its dirty documents that Git reports as unchanged, within
   * MAX_BASE_BYTES. Repositories nested in the folder contribute their own changes and revisions.
   */
  async comparison(
    folder: string,
    files: readonly string[],
    dirty: readonly string[],
    options: { readonly waitMs?: number; readonly budget?: number } = {},
  ): Promise<ComparisonLookup> {
    const found = await this.lookup(folder, options.waitMs);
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
    const inside = (root: string, file: string) => {
      const prefix = key(root);
      const candidate = key(file);
      return candidate.startsWith(
        prefix.endsWith(this.separator()) ? prefix : prefix + this.separator(),
      );
    };
    const snapshots = this.state().repositories.filter(
      (snapshot) =>
        snapshot.base?.status === 'resolved' &&
        (snapshot === primary || inside(folder, snapshot.root)),
    );
    interface Job {
      readonly file: string;
      readonly root: string;
      readonly revision: string;
      readonly change?: FileChange;
    }
    const jobs: Job[] = [];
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
        jobs.push({ file, root: snapshot.root, revision, change });
      }
    }
    for (const document of dirty) {
      const file = spelled.get(key(document));
      if (file === undefined || covered.has(key(file))) {
        continue;
      }
      const owner = snapshots
        .filter((snapshot) => inside(snapshot.root, file))
        .sort((a, b) => b.root.length - a.root.length)[0];
      if (owner?.base?.status === 'resolved') {
        covered.add(key(file));
        jobs.push({ file, root: owner.root, revision: owner.base.base.revision });
      }
    }
    const texts = await mapLimited(jobs.slice(0, MAX_FILES_PER_ROOT), PARALLEL_READS, (job) =>
      job.change?.kind === 'added'
        ? Promise.resolve(null)
        : this.baseText(
            job.root,
            job.revision,
            job.change?.baseFile ?? job.change?.file ?? job.file,
          ),
    );
    const bases: FileBase[] = [];
    const omittedBases: string[] = [];
    let budget = options.budget ?? MAX_BASE_BYTES;
    jobs.forEach((job, index) => {
      const text = index < texts.length ? texts[index] : undefined;
      if (text === undefined) {
        // A changed file without a readable base gets no status; a dirty file Git reports as
        // unchanged but cannot show is not in the base at all (an ignored file).
        if (job.change !== undefined || index >= texts.length) {
          omittedBases.push(job.file);
        }
        return;
      }
      const bytes = text === null ? 0 : utf8Length(text);
      if (bytes > budget) {
        omittedBases.push(job.file);
        return;
      }
      budget -= bytes;
      const baseFile = job.change?.baseFile;
      bases.push({
        file: job.file,
        base: {
          revision: job.revision,
          ...(baseFile !== undefined ? { file: baseFile } : {}),
          text,
        },
      });
    });
    return {
      kind: 'compared',
      comparison: {
        baseRevision: primary.base.base.revision,
        bases,
        ...(omittedBases.length > 0 ? { omittedBases } : {}),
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
    for (const finish of [...this.waiters]) {
      finish(false);
    }
    this.emitter.dispose();
  }

  private separator(): string {
    return this.platform === 'win32' ? '\\' : '/';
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

  private baseText(root: string, revision: string, file: string): Promise<string | undefined> {
    const tracked = this.tracked.get(pathKey(root, this.platform));
    if (tracked === undefined) {
      return Promise.resolve(undefined);
    }
    const relative = repositoryPath(root, file, this.platform) ?? file;
    return this.texts.read(
      `${revision}:${pathKey(relative, this.platform)}`,
      () => tracked.repository.show(revision, file),
      `${file} at ${revision.slice(0, 12)}`,
    );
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
    const head = repository.state.HEAD;
    if (head === undefined) {
      return { root, settings, changes: [] };
    }
    const base = await resolveBase(repository, head, settings);
    if (base.status !== 'resolved') {
      return { root, settings, head: headState(head), base, changes: [] };
    }
    const changes =
      base.base.kind === 'HEAD'
        ? changesSinceHead(root, repository.state, this.platform)
        : changesSinceCommit(
            root,
            await repository.diffWith(base.base.revision),
            repository.state,
            this.platform,
          );
    return { root, settings, head: headState(head), base, changes };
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

  private isSettled(): boolean {
    if (this.status === 'unavailable') {
      return true;
    }
    if (this.status !== 'ready') {
      return false;
    }
    for (const tracked of this.tracked.values()) {
      if (tracked.snapshot === undefined || tracked.computing || tracked.timer !== undefined) {
        return false;
      }
    }
    return true;
  }

  private settle(): void {
    if (this.waiters.size === 0 || !this.isSettled()) {
      return;
    }
    for (const finish of [...this.waiters]) {
      finish(true);
    }
  }
}
