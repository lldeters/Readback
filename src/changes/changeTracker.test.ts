// The change tracker against a typed fake of the Git API (the GitApi and GitRepository subsets of
// git.d.ts), with fake timers for the 500 ms debounce. EventEmitter and Uri come from the vscode
// stub; the tracker itself never loads vscode.
import { EventEmitter, Uri } from 'vscode';
import { CancellationTokenSource } from 'vscode-jsonrpc/node';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { nullLogger } from '../util/log';
import { DEFAULT_CHANGE_SETTINGS, type ChangeSettings } from '../engine/settings';
import {
  ChangeTracker,
  FAILED_READ_MS,
  LOOKUP_WAIT_MS,
  SNAPSHOT_DEBOUNCE_MS,
  type ChangeTrackerPorts,
} from './changeTracker';
import type { APIState, Branch, Change, Status as GitStatus } from './git';
import type {
  GitAcquisition,
  GitApi,
  GitRepository,
  GitRepositoryState,
  GitSource,
} from './gitAccess';
import { RefType, Status } from './gitConstants';

const SHA = '1'.repeat(40);
const MERGE_BASE = '2'.repeat(40);

function change(status: GitStatus, file: string, original?: string): Change {
  const uri = Uri.file(file);
  return {
    uri,
    originalUri: original === undefined ? uri : Uri.file(original),
    renameUri: original === undefined ? undefined : uri,
    status,
  };
}

class FakeState implements GitRepositoryState {
  HEAD: Branch | undefined;
  indexChanges: Change[] = [];
  workingTreeChanges: Change[] = [];
  untrackedChanges: Change[] = [];
  mergeChanges: Change[] = [];
  readonly events = new EventEmitter<void>();
  readonly onDidChange = this.events.event;
}

class FakeRepository implements GitRepository {
  readonly rootUri: Uri;
  readonly state = new FakeState();
  /** Texts by `${ref}:${absolute path}`. */
  readonly texts = new Map<string, string>();
  readonly mergeBases = new Map<string, string>();
  readonly config = new Map<string, string>();
  diff: Change[] = [];
  readonly calls: string[] = [];

  constructor(readonly root: string) {
    this.rootUri = Uri.file(root);
  }

  /** Sets HEAD and reports a git status run, as the Git extension does after an operation. */
  head(commit: string | undefined, name = 'main'): void {
    this.state.HEAD = { type: RefType.Head, name, ...(commit ? { commit } : {}) };
  }

  changed(): void {
    this.state.events.fire();
  }

  show(ref: string, path: string): Promise<string> {
    this.calls.push(`show ${ref.slice(0, 7)} ${path}`);
    const text = this.texts.get(`${ref}:${path}`);
    return text === undefined
      ? Promise.reject(new Error('Could not show object.'))
      : Promise.resolve(text);
  }

  getObjectDetails(ref: string, path: string): Promise<{ readonly size: number }> {
    this.calls.push(`details ${ref.slice(0, 7)} ${path}`);
    const text = this.texts.get(`${ref}:${path}`);
    return text === undefined
      ? Promise.reject(new Error('Could not find object.'))
      : Promise.resolve({ size: Buffer.byteLength(text, 'utf8') });
  }

  getMergeBase(ref1: string, ref2: string): Promise<string | undefined> {
    this.calls.push(`merge-base ${ref1.slice(0, 7)} ${ref2}`);
    return Promise.resolve(this.mergeBases.get(ref2));
  }

  getConfig(key: string): Promise<string> {
    this.calls.push(`config ${key}`);
    return Promise.resolve(this.config.get(key) ?? '');
  }

  diffBetween(ref1: string, ref2: string): Promise<Change[]> {
    this.calls.push(`diffBetween ${ref1.slice(0, 7)} ${ref2.slice(0, 7)}`);
    return Promise.resolve(this.diff);
  }
}

class FakeApi implements GitApi {
  state: APIState = 'initialized';
  readonly stateEvents = new EventEmitter<APIState>();
  readonly onDidChangeState = this.stateEvents.event;
  repositories: FakeRepository[] = [];
  readonly opened = new EventEmitter<GitRepository>();
  readonly onDidOpenRepository = this.opened.event;
  readonly closed = new EventEmitter<GitRepository>();
  readonly onDidCloseRepository = this.closed.event;

  repositoryOf(path: string): GitRepository | null {
    const inside = this.repositories.filter(
      (repository) => path === repository.root || path.startsWith(`${repository.root}/`),
    );
    return inside.sort((a, b) => b.root.length - a.root.length)[0] ?? null;
  }

  toGitUri(uri: Uri, ref: string): Uri {
    return Uri.file(`${uri.fsPath}@${ref}`);
  }

  open(repository: FakeRepository): void {
    this.repositories.push(repository);
    this.opened.fire(repository);
  }

  close(repository: FakeRepository): void {
    this.repositories = this.repositories.filter((candidate) => candidate !== repository);
    this.closed.fire(repository);
  }

  initialize(): void {
    this.state = 'initialized';
    this.stateEvents.fire('initialized');
  }
}

class FakeSource implements GitSource {
  result: GitAcquisition;
  acquired = 0;
  /** Directories that hold a .git the Git extension did not open. */
  readonly markers: string[] = [];
  readonly availability = new EventEmitter<void>();
  readonly onDidChangeAvailability = this.availability.event;

  constructor(readonly api = new FakeApi()) {
    this.result = { kind: 'available', api };
  }

  acquire(): Promise<GitAcquisition> {
    this.acquired++;
    return Promise.resolve(this.result);
  }

  hasGitMarker(path: string): Promise<boolean> {
    return Promise.resolve(this.markers.some((marker) => path.startsWith(`${marker}/`)));
  }

  hasGitEntry(directory: string): Promise<boolean> {
    return Promise.resolve(this.markers.includes(directory));
  }
}

interface Setup {
  readonly source: FakeSource;
  readonly api: FakeApi;
  readonly tracker: ChangeTracker;
  readonly settings: Map<string, ChangeSettings>;
  /** How often onDidChange fired. */
  readonly events: () => number;
}

const trackers: ChangeTracker[] = [];

function setup(
  options: { repositories?: FakeRepository[]; ports?: Partial<ChangeTrackerPorts> } = {},
): Setup {
  const source = new FakeSource();
  source.api.repositories = options.repositories ?? [];
  const settings = new Map<string, ChangeSettings>();
  const tracker = new ChangeTracker({
    git: source,
    settings: (root) => settings.get(root) ?? DEFAULT_CHANGE_SETTINGS,
    log: nullLogger,
    platform: 'linux',
    ...options.ports,
  });
  trackers.push(tracker);
  let count = 0;
  tracker.onDidChange(() => {
    count++;
  });
  return { source, api: source.api, tracker, settings, events: () => count };
}

/** Lets timers and promises run until the tracker has settled (or the debounce has passed). */
async function settle(tracker: ChangeTracker): Promise<boolean> {
  const ready = tracker.ready();
  await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
  return ready;
}

/** A repository with HEAD at commit; null for one whose HEAD Git has not reported yet. */
function repository(root = '/repo', commit: string | null = SHA): FakeRepository {
  const repo = new FakeRepository(root);
  if (commit !== null) {
    repo.head(commit);
  }
  return repo;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const tracker of trackers.splice(0)) {
    tracker.dispose();
  }
  vi.useRealTimers();
});

describe('acquiring Git', () => {
  it('touches Git only once it is started', async () => {
    const { source, tracker } = setup({ repositories: [repository()] });
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
    expect(source.acquired).toBe(0);
    expect(tracker.state()).toEqual({ status: 'idle', repositories: [] });
    tracker.start();
    tracker.start();
    await expect(settle(tracker)).resolves.toBe(true);
    expect(source.acquired).toBe(1);
    expect(tracker.state().status).toBe('ready');
  });

  it('reports why Git is unavailable and retries when availability changes', async () => {
    const repo = repository();
    const { source, tracker } = setup({ repositories: [repo] });
    source.result = { kind: 'unavailable', reason: 'gitDisabled' };
    await expect(settle(tracker)).resolves.toBe(true);
    expect(tracker.state()).toEqual({
      status: 'unavailable',
      reason: 'gitDisabled',
      repositories: [],
    });
    await expect(tracker.lookup('/repo/a.py')).resolves.toEqual({
      kind: 'unavailable',
      reason: 'gitDisabled',
    });
    // E.g. git.enabled turned on: the Git extension fires onDidChangeEnablement.
    source.result = { kind: 'available', api: source.api };
    source.availability.fire();
    await settle(tracker);
    expect(tracker.state()).toMatchObject({ status: 'ready', repositories: [{ root: '/repo' }] });
  });

  it('keeps following the API it has when a later check still finds Git', async () => {
    const { source, tracker } = setup({ repositories: [repository()] });
    await settle(tracker);
    const events = tracker.state();
    source.availability.fire();
    await settle(tracker);
    expect(source.acquired).toBe(2);
    expect(tracker.state()).toEqual(events);
  });

  it('follows repositories only after the initial scan', async () => {
    const early = repository('/early');
    const { api, tracker } = setup();
    api.state = 'uninitialized';
    tracker.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.state().status).toBe('initializing');
    api.open(early);
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
    expect(tracker.state().repositories).toEqual([]);
    api.initialize();
    await settle(tracker);
    expect(tracker.state().repositories.map(({ root }) => root)).toEqual(['/early']);
  });
});

describe('snapshots', () => {
  it('waits for a HEAD that arrives after the repository opened', async () => {
    const repo = repository('/repo', null);
    repo.state.workingTreeChanges = [change(Status.MODIFIED, '/repo/a.py')];
    const { tracker, events } = setup({ repositories: [repo] });
    await settle(tracker);
    expect(tracker.state().repositories).toEqual([
      { root: '/repo', settings: DEFAULT_CHANGE_SETTINGS, changes: [] },
    ]);
    await expect(tracker.baseFor('/repo/a.py', { dirty: false })).resolves.toEqual({
      kind: 'pending',
    });
    const before = events();
    repo.head(SHA);
    repo.changed();
    await settle(tracker);
    expect(events()).toBe(before + 1);
    expect(tracker.state().repositories).toEqual([
      {
        root: '/repo',
        settings: DEFAULT_CHANGE_SETTINGS,
        head: { name: 'main', commit: SHA },
        base: { status: 'resolved', base: { kind: 'HEAD', revision: SHA } },
        changes: [{ file: '/repo/a.py', path: 'a.py', kind: 'modified' }],
      },
    ]);
  });

  it('skips change events that change nothing', async () => {
    const repo = repository();
    const { tracker, events } = setup({ repositories: [repo] });
    await settle(tracker);
    const before = events();
    repo.changed();
    await settle(tracker);
    repo.changed();
    await settle(tracker);
    expect(events()).toBe(before);
  });

  it('debounces change events by 500 ms per repository', async () => {
    const repo = repository();
    const { tracker, events } = setup({ repositories: [repo] });
    await settle(tracker);
    const before = events();
    repo.state.workingTreeChanges = [change(Status.MODIFIED, '/repo/b.py')];
    for (let index = 0; index < 5; index++) {
      repo.changed();
      await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS - 100);
    }
    expect(events()).toBe(before);
    expect(tracker.state().repositories[0]?.changes).toEqual([]);
    await vi.advanceTimersByTimeAsync(100);
    expect(events()).toBe(before + 1);
    expect(tracker.state().repositories[0]?.changes).toEqual([
      { file: '/repo/b.py', path: 'b.py', kind: 'modified' },
    ]);
  });

  it('compares with the merge base: the commits’ changes plus the working tree', async () => {
    const repo = repository();
    repo.mergeBases.set('main', MERGE_BASE);
    repo.diff = [change(Status.MODIFIED, '/repo/branch_only.py')];
    repo.state.untrackedChanges = [change(Status.UNTRACKED, '/repo/new.py')];
    const { tracker, settings } = setup({ repositories: [repo] });
    settings.set('/repo', { base: 'mergeBase', mainBranch: 'main' });
    await settle(tracker);
    expect(tracker.state().repositories[0]).toMatchObject({
      base: {
        status: 'resolved',
        base: { kind: 'mergeBase', revision: MERGE_BASE, mainBranch: 'main', source: 'setting' },
      },
      changes: [
        { path: 'branch_only.py', kind: 'modified' },
        { path: 'new.py', kind: 'added' },
      ],
    });
    // A diff between two commits, never one with the working tree (D07).
    expect(repo.calls).toContain(`diffBetween ${MERGE_BASE.slice(0, 7)} ${SHA.slice(0, 7)}`);
    expect(repo.calls.some((call) => call.startsWith('diffWith'))).toBe(false);
  });

  it('reads the commits’ changes once per merge base and HEAD commit', async () => {
    const repo = repository();
    repo.mergeBases.set('main', MERGE_BASE);
    repo.diff = [change(Status.MODIFIED, '/repo/branch_only.py')];
    const { tracker, settings } = setup({ repositories: [repo] });
    settings.set('/repo', { base: 'mergeBase', mainBranch: 'main' });
    await settle(tracker);
    const diffs = () => repo.calls.filter((call) => call.startsWith('diffBetween'));
    expect(diffs()).toHaveLength(1);
    // A git status after an edit: the working tree's changes join the cached commits' changes.
    repo.state.workingTreeChanges = [change(Status.MODIFIED, '/repo/edited.py')];
    repo.changed();
    await settle(tracker);
    expect(diffs()).toHaveLength(1);
    expect(tracker.state().repositories[0]?.changes.map(({ path }) => path)).toEqual([
      'branch_only.py',
      'edited.py',
    ]);
    // A commit: HEAD moves, so the commits' changes are read again for the new HEAD.
    const next = '3'.repeat(40);
    repo.head(next);
    repo.state.workingTreeChanges = [];
    repo.diff = [
      change(Status.MODIFIED, '/repo/branch_only.py'),
      change(Status.MODIFIED, '/repo/edited.py'),
    ];
    repo.changed();
    await settle(tracker);
    expect(diffs()).toEqual([
      `diffBetween ${MERGE_BASE.slice(0, 7)} ${SHA.slice(0, 7)}`,
      `diffBetween ${MERGE_BASE.slice(0, 7)} ${next.slice(0, 7)}`,
    ]);
    expect(tracker.state().repositories[0]?.changes.map(({ path }) => path)).toEqual([
      'branch_only.py',
      'edited.py',
    ]);
  });

  it('resolves the merge base once per HEAD and settings, again on refresh', async () => {
    const repo = repository();
    repo.mergeBases.set('origin/HEAD', MERGE_BASE);
    const { tracker, settings } = setup({ repositories: [repo] });
    settings.set('/repo', { base: 'mergeBase', mainBranch: '' });
    await settle(tracker);
    const count = (prefix: string) => repo.calls.filter((call) => call.startsWith(prefix)).length;
    // config branch.<HEAD>.vscode-merge-base for the base, config diff.renames for the commits.
    expect([count('config branch'), count('merge-base'), count('diffBetween')]).toEqual([1, 1, 1]);
    expect(count('config diff.renames')).toBe(1);
    // Every git status recomputes the changes, but neither the base nor the commits' changes.
    for (let index = 0; index < 3; index++) {
      repo.state.workingTreeChanges = [change(Status.MODIFIED, `/repo/m${String(index)}.py`)];
      repo.changed();
      await settle(tracker);
    }
    expect([count('config branch'), count('merge-base'), count('diffBetween')]).toEqual([1, 1, 1]);
    expect(count('config diff.renames')).toBe(1);
    expect(tracker.state().repositories[0]?.changes.map(({ path }) => path)).toEqual(['m2.py']);
    // A commit moves HEAD: the base is resolved again.
    repo.head('3'.repeat(40));
    repo.changed();
    await settle(tracker);
    expect([count('config branch'), count('merge-base')]).toEqual([2, 2]);
    tracker.refresh();
    await settle(tracker);
    expect([count('config branch'), count('merge-base')]).toEqual([3, 3]);
  });

  it('keeps a base problem until HEAD, the settings or a refresh change it', async () => {
    const repo = repository();
    const { tracker, settings } = setup({ repositories: [repo] });
    settings.set('/repo', { base: 'mergeBase', mainBranch: 'trunk' });
    await settle(tracker);
    const lookups = () => repo.calls.filter((call) => call.startsWith('merge-base')).length;
    expect(lookups()).toBe(1);
    repo.changed();
    await settle(tracker);
    expect(lookups()).toBe(1);
    // The branch appears, e.g. after a fetch; Refresh Changes picks it up.
    repo.mergeBases.set('trunk', MERGE_BASE);
    tracker.refresh();
    await settle(tracker);
    expect(lookups()).toBe(2);
    expect(tracker.state().repositories[0]?.base).toEqual({
      status: 'resolved',
      base: { kind: 'mergeBase', revision: MERGE_BASE, mainBranch: 'trunk', source: 'setting' },
    });
  });

  it('recomputes when hearback.diff changes, without a reload (P1-039)', async () => {
    const repo = repository();
    repo.mergeBases.set('main', MERGE_BASE);
    repo.diff = [change(Status.MODIFIED, '/repo/branch_only.py')];
    const { tracker, settings, events } = setup({ repositories: [repo] });
    await settle(tracker);
    expect(tracker.state().repositories[0]?.changes).toEqual([]);
    const before = events();
    settings.set('/repo', { base: 'mergeBase', mainBranch: '' });
    tracker.configurationChanged((setting) => setting === 'hearback.engine.useJedi');
    await settle(tracker);
    expect(events()).toBe(before);
    tracker.configurationChanged((setting) => setting === 'hearback.diff.base');
    await settle(tracker);
    expect(events()).toBe(before + 1);
    expect(tracker.state().repositories[0]?.changes.map(({ path }) => path)).toEqual([
      'branch_only.py',
    ]);
  });

  it('keeps the base problem and no changes when the main branch is missing', async () => {
    const repo = repository();
    repo.diff = [change(Status.MODIFIED, '/repo/a.py')];
    const { tracker, settings } = setup({ repositories: [repo] });
    settings.set('/repo', { base: 'mergeBase', mainBranch: 'trunk' });
    await settle(tracker);
    expect(tracker.state().repositories[0]).toMatchObject({
      base: { status: 'problem', problem: { kind: 'mainBranchNotFound', mainBranch: 'trunk' } },
      changes: [],
    });
    await expect(tracker.baseFor('/repo/a.py', { dirty: false })).resolves.toEqual({
      kind: 'problem',
      problem: { kind: 'mainBranchNotFound', mainBranch: 'trunk' },
    });
  });

  it('follows repositories that open and close later, each with its own base (P1-048)', async () => {
    const first = repository('/first');
    const { api, tracker, events } = setup({ repositories: [first] });
    await settle(tracker);
    const second = repository('/second', '3'.repeat(40));
    second.state.untrackedChanges = [change(Status.UNTRACKED, '/second/b.py')];
    api.open(second);
    await settle(tracker);
    expect(
      tracker
        .state()
        .repositories.map(({ root, base, changes }) => [
          root,
          base?.status === 'resolved' ? base.base.revision : undefined,
          changes.length,
        ]),
    ).toEqual([
      ['/first', SHA, 0],
      ['/second', '3'.repeat(40), 1],
    ]);
    const before = events();
    api.close(second);
    expect(events()).toBe(before + 1);
    expect(tracker.state().repositories.map(({ root }) => root)).toEqual(['/first']);
  });

  it('logs that copies are left out when diff.renames reports them', async () => {
    const repo = repository();
    repo.mergeBases.set('main', MERGE_BASE);
    repo.diff = [change(Status.MODIFIED, '/repo/a.py')];
    repo.config.set('diff.renames', 'copies');
    const warnings: string[] = [];
    const { tracker, settings } = setup({
      repositories: [repo],
      ports: { log: { ...nullLogger, warn: (message) => warnings.push(message) } },
    });
    settings.set('/repo', { base: 'mergeBase', mainBranch: 'main' });
    await settle(tracker);
    expect(warnings).toEqual([
      "diff.renames is 'copies' in /repo: Git leaves out the files copied since the merge base, " +
        'so they show no change against it.',
    ]);
    expect(tracker.state().repositories[0]?.changes.map(({ path }) => path)).toEqual(['a.py']);
    // Once per merge base and HEAD commit: a git status reads the cached commits' changes.
    repo.changed();
    await settle(tracker);
    expect(warnings).toHaveLength(1);
    // Against HEAD the commits play no part.
    settings.set('/repo', { base: 'HEAD', mainBranch: '' });
    tracker.refresh();
    await settle(tracker);
    expect(warnings).toHaveLength(1);
  });

  it('keeps the last snapshot when Git fails and tries again on the next change', async () => {
    const repo = repository();
    repo.mergeBases.set('main', MERGE_BASE);
    repo.diff = [change(Status.MODIFIED, '/repo/a.py')];
    const { tracker, settings } = setup({ repositories: [repo] });
    settings.set('/repo', { base: 'mergeBase', mainBranch: 'main' });
    await settle(tracker);
    // diffBetween rejects, for example on a missing object in a shallow clone.
    const failing = vi.spyOn(repo, 'diffBetween').mockRejectedValueOnce(new Error('git failed'));
    repo.head('3'.repeat(40));
    repo.changed();
    await settle(tracker);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(tracker.state().repositories[0]?.changes.map(({ path }) => path)).toEqual(['a.py']);
    // The next change tries again.
    repo.diff = [change(Status.MODIFIED, '/repo/b.py')];
    repo.changed();
    await settle(tracker);
    expect(failing).toHaveBeenCalledTimes(2);
    expect(tracker.state().repositories[0]?.changes.map(({ path }) => path)).toEqual(['b.py']);
  });

  it('recomputes at once on refresh, and asks for Git again when it was unavailable', async () => {
    const repo = repository();
    const { source, tracker } = setup({ repositories: [repo] });
    source.result = { kind: 'unavailable', reason: 'gitMissing' };
    await settle(tracker);
    source.result = { kind: 'available', api: source.api };
    tracker.refresh();
    await settle(tracker);
    expect(tracker.state().status).toBe('ready');
    repo.state.untrackedChanges = [change(Status.UNTRACKED, '/repo/c.py')];
    tracker.refresh();
    await vi.advanceTimersByTimeAsync(0);
    expect(tracker.state().repositories[0]?.changes.map(({ path }) => path)).toEqual(['c.py']);
  });

  it('stops after dispose', async () => {
    const repo = repository();
    const { tracker, events } = setup({ repositories: [repo] });
    await settle(tracker);
    const before = events();
    tracker.dispose();
    repo.state.untrackedChanges = [change(Status.UNTRACKED, '/repo/c.py')];
    repo.changed();
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
    expect(events()).toBe(before);
    await expect(tracker.ready()).resolves.toBe(false);
  });
});

describe('lookup', () => {
  it('tells a path in no repository from one in a repository Git did not open', async () => {
    const { source, tracker } = setup({ repositories: [repository()] });
    source.markers.push('/parent');
    await settle(tracker);
    await expect(tracker.lookup('/repo/pkg/a.py')).resolves.toMatchObject({
      kind: 'repository',
      snapshot: { root: '/repo' },
    });
    await expect(tracker.lookup('/parent/child/a.py')).resolves.toEqual({
      kind: 'unavailable',
      reason: 'notOpened',
    });
    await expect(tracker.lookup('/tmp/a.py')).resolves.toEqual({
      kind: 'unavailable',
      reason: 'noRepository',
    });
  });

  it('answers pending when Git does not settle in time', async () => {
    const { api, tracker } = setup();
    api.state = 'uninitialized';
    const lookup = tracker.lookup('/repo/a.py', { waitMs: 3_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    await expect(lookup).resolves.toEqual({ kind: 'pending' });
    // A view request waits one second by default.
    const view = tracker.baseFor('/repo/a.py', { dirty: false });
    let answered = false;
    void view.then(() => {
      answered = true;
    });
    await vi.advanceTimersByTimeAsync(LOOKUP_WAIT_MS - 1);
    expect(answered).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(view).resolves.toEqual({ kind: 'pending' });
  });

  it('answers from the last snapshot while a newer one is computed', async () => {
    const repo = repository();
    repo.state.workingTreeChanges = [change(Status.MODIFIED, '/repo/a.py')];
    repo.texts.set(`${SHA}:/repo/a.py`, '# a\n');
    const { tracker, events } = setup({ repositories: [repo] });
    await settle(tracker);
    // A git status ran, e.g. after a save: the snapshot is recomputed 500 ms later.
    repo.state.workingTreeChanges = [];
    repo.changed();
    const before = events();
    await expect(tracker.baseFor('/repo/a.py', { dirty: false })).resolves.toEqual({
      kind: 'base',
      base: { revision: SHA, text: '# a\n' },
    });
    // The newer snapshot fires onDidChange, so views ask again.
    await vi.advanceTimersByTimeAsync(SNAPSHOT_DEBOUNCE_MS);
    expect(events()).toBe(before + 1);
    await expect(tracker.baseFor('/repo/a.py', { dirty: false })).resolves.toEqual({
      kind: 'unchanged',
      revision: SHA,
    });
  });
});

describe('baseFor', () => {
  async function tracked(): Promise<{ repo: FakeRepository; tracker: ChangeTracker }> {
    const repo = repository();
    repo.state.indexChanges = [
      change(Status.INDEX_RENAMED, '/repo/new_name.py', '/repo/old_name.py'),
    ];
    repo.state.workingTreeChanges = [
      change(Status.MODIFIED, '/repo/modified.py'),
      change(Status.DELETED, '/repo/deleted.py'),
      change(Status.UNTRACKED, '/repo/added.py'),
      change(Status.MODIFIED, '/repo/unreadable.py'),
    ];
    for (const name of ['modified', 'deleted', 'old_name', 'clean']) {
      repo.texts.set(`${SHA}:/repo/${name}.py`, `# ${name} at HEAD\n`);
    }
    const { tracker } = setup({ repositories: [repo] });
    await settle(tracker);
    return { repo, tracker };
  }

  it('gives each kind of change its base version (P1-049)', async () => {
    const { tracker } = await tracked();
    const base = (file: string) => tracker.baseFor(file, { dirty: false });
    await expect(base('/repo/modified.py')).resolves.toEqual({
      kind: 'base',
      base: { revision: SHA, text: '# modified at HEAD\n' },
    });
    await expect(base('/repo/deleted.py')).resolves.toEqual({
      kind: 'base',
      base: { revision: SHA, text: '# deleted at HEAD\n' },
    });
    await expect(base('/repo/new_name.py')).resolves.toEqual({
      kind: 'base',
      base: { revision: SHA, file: '/repo/old_name.py', text: '# old_name at HEAD\n' },
    });
    await expect(base('/repo/added.py')).resolves.toEqual({
      kind: 'base',
      base: { revision: SHA, text: null },
    });
    await expect(base('/repo/unreadable.py')).resolves.toEqual({ kind: 'omitted', revision: SHA });
  });

  it('sends the base of an unsaved document that Git reports as unchanged (P1-050)', async () => {
    const { tracker } = await tracked();
    await expect(tracker.baseFor('/repo/clean.py', { dirty: false })).resolves.toEqual({
      kind: 'unchanged',
      revision: SHA,
    });
    await expect(tracker.baseFor('/repo/clean.py', { dirty: true })).resolves.toEqual({
      kind: 'base',
      base: { revision: SHA, text: '# clean at HEAD\n' },
    });
    // An ignored file is not in the base: nothing to compare with.
    await expect(tracker.baseFor('/repo/ignored.py', { dirty: true })).resolves.toEqual({
      kind: 'unchanged',
      revision: SHA,
    });
  });

  it('caches base texts by revision and path', async () => {
    const { repo, tracker } = await tracked();
    await tracker.baseFor('/repo/modified.py', { dirty: false });
    await Promise.all([
      tracker.baseFor('/repo/modified.py', { dirty: false }),
      tracker.baseFor('/repo/modified.py', { dirty: true }),
    ]);
    expect(repo.calls.filter((call) => call.startsWith('show'))).toEqual([
      `show ${SHA.slice(0, 7)} /repo/modified.py`,
    ]);
  });

  it('drops the least recently used texts beyond its budget', async () => {
    const repo = repository();
    repo.state.workingTreeChanges = [
      change(Status.MODIFIED, '/repo/a.py'),
      change(Status.MODIFIED, '/repo/b.py'),
    ];
    repo.texts.set(`${SHA}:/repo/a.py`, 'a'.repeat(60));
    repo.texts.set(`${SHA}:/repo/b.py`, 'b'.repeat(60));
    const { tracker } = setup({ repositories: [repo], ports: { cacheBytes: 100 } });
    await settle(tracker);
    for (const file of ['/repo/a.py', '/repo/b.py', '/repo/b.py', '/repo/a.py']) {
      await tracker.baseFor(file, { dirty: false });
    }
    expect(repo.calls.filter((call) => call.startsWith('show')).length).toBe(3);
  });
});

describe('comparison', () => {
  async function workspace() {
    const repo = repository();
    repo.state.workingTreeChanges = [
      change(Status.MODIFIED, '/repo/src/changed.py'),
      change(Status.DELETED, '/repo/src/removed.py'),
      change(Status.UNTRACKED, '/repo/src/added.py'),
      change(Status.MODIFIED, '/repo/build/generated.py'),
      // Deleted build output is no ghost: build/ is no package of the folder.
      change(Status.DELETED, '/repo/build/stale.py'),
      change(Status.MODIFIED, '/repo/excluded.py'),
    ];
    for (const name of [
      'src/changed',
      'src/removed',
      'src/clean',
      'build/generated',
      'build/stale',
      'excluded',
    ]) {
      repo.texts.set(`${SHA}:/repo/${name}.py`, `# ${name}\n`);
    }
    const nested = repository('/repo/vendor/lib', '4'.repeat(40));
    nested.state.workingTreeChanges = [change(Status.MODIFIED, '/repo/vendor/lib/util.py')];
    nested.texts.set(`${'4'.repeat(40)}:/repo/vendor/lib/util.py`, '# util\n');
    const setupResult = setup({ repositories: [repo, nested] });
    await settle(setupResult.tracker);
    return { ...setupResult, repo };
  }

  const files = [
    '/repo/src/added.py',
    '/repo/src/changed.py',
    '/repo/src/clean.py',
    '/repo/vendor/lib/util.py',
  ];

  it('gives the bases of the changed, deleted and dirty files of the folder', async () => {
    const { tracker } = await workspace();
    await expect(tracker.comparison('/repo', files, ['/repo/src/clean.py'])).resolves.toEqual({
      kind: 'compared',
      comparison: {
        baseRevision: SHA,
        bases: [
          { file: '/repo/src/added.py', base: { revision: SHA, text: null } },
          { file: '/repo/src/changed.py', base: { revision: SHA, text: '# src/changed\n' } },
          { file: '/repo/src/removed.py', base: { revision: SHA, text: '# src/removed\n' } },
          // A repository nested in the folder brings its own revision.
          {
            file: '/repo/vendor/lib/util.py',
            base: { revision: '4'.repeat(40), text: '# util\n' },
          },
          // The unsaved document Git reports as unchanged.
          { file: '/repo/src/clean.py', base: { revision: SHA, text: '# src/clean\n' } },
        ],
      },
    });
  });

  it('lists the changed files beyond the budget as omitted', async () => {
    const { tracker } = await workspace();
    const result = await tracker.comparison('/repo', files, [], { budget: 20 });
    expect(result).toMatchObject({
      kind: 'compared',
      comparison: { omittedBases: ['/repo/src/removed.py', '/repo/vendor/lib/util.py'] },
    });
  });

  it('compares a folder inside the repository with the repository base', async () => {
    const { tracker } = await workspace();
    const result = await tracker.comparison('/repo/src', ['/repo/src/changed.py'], []);
    expect(result).toEqual({
      kind: 'compared',
      comparison: {
        baseRevision: SHA,
        bases: [
          { file: '/repo/src/changed.py', base: { revision: SHA, text: '# src/changed\n' } },
          { file: '/repo/src/removed.py', base: { revision: SHA, text: '# src/removed\n' } },
        ],
      },
    });
  });

  it("matches Git's precomposed names with the editor's decomposed ones on macOS", async () => {
    const repo = repository('/repo');
    const composed = '/repo/Caf\u00e9.py';
    // The editor's spelling: another case, and a decomposed é.
    const decomposed = '/repo/cafe\u0301.py';
    repo.state.workingTreeChanges = [
      change(Status.MODIFIED, composed),
      change(Status.DELETED, '/repo/gel\u00f6scht.py'),
    ];
    repo.texts.set(`${SHA}:${composed}`, '# caf\u00e9\n');
    repo.texts.set(`${SHA}:/repo/gel\u00f6scht.py`, '# deleted\n');
    const { tracker } = setup({ repositories: [repo], ports: { platform: 'darwin' } });
    await settle(tracker);
    const base = { revision: SHA, text: '# caf\u00e9\n' };
    await expect(tracker.baseFor(decomposed, { dirty: false })).resolves.toEqual({
      kind: 'base',
      base,
    });
    await expect(tracker.comparison('/repo', [decomposed], [])).resolves.toEqual({
      kind: 'compared',
      comparison: {
        baseRevision: SHA,
        bases: [
          { file: decomposed, base },
          { file: '/repo/gel\u00f6scht.py', base: { revision: SHA, text: '# deleted\n' } },
        ],
      },
    });
  });

  it('gives no comparison for a folder outside every repository', async () => {
    const { tracker } = await workspace();
    await expect(tracker.comparison('/elsewhere', ['/elsewhere/a.py'], [])).resolves.toEqual({
      kind: 'unavailable',
      reason: 'noRepository',
    });
  });
});

describe('conflicts against the merge base', () => {
  async function merging(conflicts: readonly [GitStatus, string][], inBase: readonly string[]) {
    const repo = repository();
    repo.mergeBases.set('main', MERGE_BASE);
    repo.state.mergeChanges = conflicts.map(([status, file]) => change(status, file));
    for (const file of inBase) {
      repo.texts.set(`${MERGE_BASE}:${file}`, `# ${file}\n`);
    }
    const { tracker, settings } = setup({ repositories: [repo] });
    settings.set('/repo', { base: 'mergeBase', mainBranch: 'main' });
    await settle(tracker);
    return tracker;
  }

  it('compares a file added by them, which the merge base lacks, as added', async () => {
    const tracker = await merging([[Status.ADDED_BY_THEM, '/repo/theirs.py']], []);
    expect(tracker.state().repositories[0]?.changes).toEqual([
      { file: '/repo/theirs.py', path: 'theirs.py', kind: 'added', conflict: true },
    ]);
    await expect(tracker.baseFor('/repo/theirs.py', { dirty: false })).resolves.toEqual({
      kind: 'base',
      base: { revision: MERGE_BASE, text: null },
    });
  });

  it('lets the merge base decide what a conflict is', async () => {
    const tracker = await merging(
      [
        // A rebase onto main, which deleted the file: the merge base (main) lacks it.
        [Status.DELETED_BY_US, '/repo/rebased.py'],
        // A merge of main, which deleted it: the merge base has it.
        [Status.DELETED_BY_US, '/repo/merged.py'],
        // Added on our side after the merge base, or not: the base decides.
        [Status.ADDED_BY_US, '/repo/ours.py'],
        [Status.BOTH_DELETED, '/repo/both_gone.py'],
        [Status.BOTH_DELETED, '/repo/never.py'],
      ],
      ['/repo/merged.py', '/repo/ours.py', '/repo/both_gone.py'],
    );
    const base = (file: string) => tracker.baseFor(file, { dirty: false });
    await expect(base('/repo/rebased.py')).resolves.toEqual({
      kind: 'base',
      base: { revision: MERGE_BASE, text: null },
    });
    await expect(base('/repo/merged.py')).resolves.toEqual({
      kind: 'base',
      base: { revision: MERGE_BASE, text: '# /repo/merged.py\n' },
    });
    await expect(base('/repo/ours.py')).resolves.toEqual({
      kind: 'base',
      base: { revision: MERGE_BASE, text: '# /repo/ours.py\n' },
    });
    await expect(
      tracker.comparison('/repo', ['/repo/merged.py', '/repo/ours.py', '/repo/rebased.py'], []),
    ).resolves.toEqual({
      kind: 'compared',
      comparison: {
        baseRevision: MERGE_BASE,
        bases: [
          // Gone on both sides but in the base: a ghost. never.py is in neither: nothing.
          {
            file: '/repo/both_gone.py',
            base: { revision: MERGE_BASE, text: '# /repo/both_gone.py\n' },
          },
          { file: '/repo/merged.py', base: { revision: MERGE_BASE, text: '# /repo/merged.py\n' } },
          { file: '/repo/ours.py', base: { revision: MERGE_BASE, text: '# /repo/ours.py\n' } },
          { file: '/repo/rebased.py', base: { revision: MERGE_BASE, text: null } },
        ],
      },
    });
  });

  it('keeps a conflict against HEAD exact, without reading the base of an added file', async () => {
    const repo = repository();
    repo.state.mergeChanges = [change(Status.ADDED_BY_THEM, '/repo/theirs.py')];
    const { tracker } = setup({ repositories: [repo] });
    await settle(tracker);
    await expect(tracker.baseFor('/repo/theirs.py', { dirty: false })).resolves.toEqual({
      kind: 'base',
      base: { revision: SHA, text: null },
    });
    expect(repo.calls.filter((call) => call.startsWith('show'))).toEqual([]);
  });
});

describe('comparison with nested repositories', () => {
  const NESTED = '5'.repeat(40);

  async function nested(
    prepare: (inner: FakeRepository, settings: Map<string, ChangeSettings>) => void,
  ) {
    const outer = repository();
    outer.state.workingTreeChanges = [change(Status.MODIFIED, '/repo/a.py')];
    outer.texts.set(`${SHA}:/repo/a.py`, '# a\n');
    const inner = repository('/repo/lib', NESTED);
    inner.state.workingTreeChanges = [change(Status.MODIFIED, '/repo/lib/util.py')];
    inner.texts.set(`${NESTED}:/repo/lib/util.py`, '# util\n');
    const result = setup({ repositories: [outer, inner] });
    prepare(inner, result.settings);
    await settle(result.tracker);
    return result;
  }

  const files = ['/repo/a.py', '/repo/lib/clean.py', '/repo/lib/util.py'];

  it('gives no status to the files of a nested repository without a resolved base', async () => {
    const { tracker } = await nested((_, settings) => {
      // The nested repository compares with a main branch that does not exist there.
      settings.set('/repo/lib', { base: 'mergeBase', mainBranch: 'trunk' });
    });
    await expect(tracker.comparison('/repo', files, [])).resolves.toEqual({
      kind: 'compared',
      comparison: {
        baseRevision: SHA,
        bases: [{ file: '/repo/a.py', base: { revision: SHA, text: '# a\n' } }],
        omittedBases: ['/repo/lib/clean.py', '/repo/lib/util.py'],
      },
    });
  });

  it('gives no status to the files of a nested repository still waiting for HEAD', async () => {
    const { tracker } = await nested((inner) => {
      inner.state.HEAD = undefined;
    });
    await expect(tracker.comparison('/repo', files, [])).resolves.toMatchObject({
      kind: 'compared',
      comparison: { omittedBases: ['/repo/lib/clean.py', '/repo/lib/util.py'] },
    });
  });

  it('compares the files of a nested repository with its own base', async () => {
    const { tracker } = await nested(() => undefined);
    await expect(tracker.comparison('/repo', files, [])).resolves.toEqual({
      kind: 'compared',
      comparison: {
        baseRevision: SHA,
        bases: [
          { file: '/repo/a.py', base: { revision: SHA, text: '# a\n' } },
          { file: '/repo/lib/util.py', base: { revision: NESTED, text: '# util\n' } },
        ],
      },
    });
  });

  it('gives no status to the files of a nested repository the Git extension did not open', async () => {
    const outer = repository();
    const { source, tracker } = setup({ repositories: [outer] });
    source.markers.push('/repo/vendor/other');
    await settle(tracker);
    const inside = '/repo/vendor/other/pkg/mod.py';
    await expect(
      tracker.comparison('/repo', ['/repo/a.py', '/repo/vendor/x.py', inside], []),
    ).resolves.toEqual({
      kind: 'compared',
      comparison: { baseRevision: SHA, bases: [], omittedBases: [inside] },
    });
    // A single-file view of such a file shows why it has no change status.
    await expect(tracker.baseFor(inside, { dirty: true })).resolves.toEqual({
      kind: 'unavailable',
      reason: 'notOpened',
    });
    await expect(tracker.comparison('/repo/vendor/other', [inside], [])).resolves.toEqual({
      kind: 'unavailable',
      reason: 'notOpened',
    });
  });
});

describe('comparison within its budget', () => {
  const MiB = 1024 * 1024;

  /** A repository with count modified files whose bases take bytes each. */
  function changedFiles(count: number, bytes: number, prefix = 'm') {
    const repo = repository();
    const files: string[] = [];
    for (let index = 0; index < count; index++) {
      const file = `/repo/${prefix}${String(index).padStart(3, '0')}.py`;
      files.push(file);
      repo.state.workingTreeChanges.push(change(Status.MODIFIED, file));
      repo.texts.set(`${SHA}:${file}`, 'x'.repeat(bytes));
    }
    const shows = () => repo.calls.filter((call) => call.startsWith('show')).length;
    return { repo, files, shows };
  }

  it('stops reading once the budget is spent and lists the rest unread', async () => {
    const { repo, files, shows } = changedFiles(100, MiB);
    const { tracker } = setup({ repositories: [repo] });
    await settle(tracker);
    const result = await tracker.comparison('/repo', files, [], { budget: 16 * MiB });
    // As JSON a base takes 1 MiB + 2 bytes: 15 fit, the 16th does not, and nothing more is read.
    expect(result).toMatchObject({ kind: 'compared' });
    if (result.kind === 'compared') {
      expect(result.comparison.bases.map(({ file }) => file)).toEqual(files.slice(0, 15));
      expect(result.comparison.omittedBases).toEqual(files.slice(15));
    }
    expect(shows()).toBe(16);
  });

  it('keeps a second comparison of the same files in the cache', async () => {
    const { repo, files, shows } = changedFiles(40, MiB);
    const { tracker } = setup({ repositories: [repo] });
    await settle(tracker);
    const first = await tracker.comparison('/repo', files, []);
    const read = shows();
    expect(read).toBe(16);
    await expect(tracker.comparison('/repo', files, [])).resolves.toEqual(first);
    expect(shows()).toBe(read);
  });

  it('does not let a scan larger than the cache evict its own texts', async () => {
    const { repo, files, shows } = changedFiles(10, 10);
    const { tracker } = setup({ repositories: [repo], ports: { cacheBytes: 50 } });
    await settle(tracker);
    await tracker.comparison('/repo', files, []);
    expect(shows()).toBe(10);
    await tracker.comparison('/repo', files, []);
    // The first five stayed cached; a plain LRU would have kept the last five, then missed all.
    expect(shows()).toBe(15);
    await tracker.comparison('/repo', files, []);
    expect(shows()).toBe(20);
  });

  it('skips bases by the working-tree size without reading them', async () => {
    const { repo, files, shows } = changedFiles(4, 100);
    const sizes = new Map([
      [files[0], 100],
      [files[1], MiB + 1],
      [files[2], 5_000],
      [files[3], 100],
    ]);
    const { tracker } = setup({
      repositories: [repo],
      ports: { sizeOf: (file) => Promise.resolve(sizes.get(file)) },
    });
    await settle(tracker);
    const result = await tracker.comparison('/repo', files, [], { budget: 1_000 });
    expect(result).toMatchObject({
      kind: 'compared',
      comparison: {
        bases: [{ file: files[0] }, { file: files[3] }],
        // Above the engine's limit, and more than the budget left.
        omittedBases: [files[1], files[2]],
      },
    });
    expect(shows()).toBe(2);
  });

  it('omits a base above the engine limit without using the budget', async () => {
    const repo = repository();
    repo.state.workingTreeChanges = [
      change(Status.DELETED, '/repo/a_huge.py'),
      change(Status.DELETED, '/repo/b_small.py'),
    ];
    repo.texts.set(`${SHA}:/repo/a_huge.py`, 'h'.repeat(MiB + 1));
    repo.texts.set(`${SHA}:/repo/b_small.py`, 'small');
    const { tracker } = setup({ repositories: [repo] });
    await settle(tracker);
    await expect(tracker.comparison('/repo', [], [], { budget: 100 })).resolves.toEqual({
      kind: 'compared',
      comparison: {
        baseRevision: SHA,
        bases: [{ file: '/repo/b_small.py', base: { revision: SHA, text: 'small' } }],
        omittedBases: ['/repo/a_huge.py'],
      },
    });
    // Its size is remembered: it is not read again, and a single-file request omits it too.
    await expect(tracker.baseFor('/repo/a_huge.py', { dirty: false })).resolves.toEqual({
      kind: 'omitted',
      revision: SHA,
    });
    // A deleted file has no working-tree size: Git tells the blob's size, and the text of an
    // oversized blob is never read (show() buffers the whole blob in the extension host).
    expect(repo.calls.filter((call) => call.includes('a_huge'))).toEqual([
      `details ${SHA.slice(0, 7)} /repo/a_huge.py`,
    ]);
  });

  it('asks a renamed file for the size of its base blob, and reads a small one', async () => {
    const repo = repository();
    repo.state.indexChanges = [
      change(Status.INDEX_RENAMED, '/repo/new_huge.py', '/repo/old_huge.py'),
      change(Status.INDEX_RENAMED, '/repo/new_small.py', '/repo/old_small.py'),
    ];
    repo.texts.set(`${SHA}:/repo/old_huge.py`, 'h'.repeat(MiB + 1));
    repo.texts.set(`${SHA}:/repo/old_small.py`, 'small');
    const { tracker } = setup({
      repositories: [repo],
      ports: { sizeOf: () => Promise.resolve(5) },
    });
    await settle(tracker);
    const files = ['/repo/new_huge.py', '/repo/new_small.py'];
    await expect(tracker.comparison('/repo', files, [], { budget: 100 })).resolves.toMatchObject({
      kind: 'compared',
      comparison: {
        bases: [
          { file: '/repo/new_small.py', base: { file: '/repo/old_small.py', text: 'small' } },
        ],
        omittedBases: ['/repo/new_huge.py'],
      },
    });
    expect(repo.calls.filter((call) => call.startsWith('show'))).toEqual([
      `show ${SHA.slice(0, 7)} /repo/old_small.py`,
    ]);
  });

  it('does not read a base that failed again for FAILED_READ_MS', async () => {
    vi.useFakeTimers();
    try {
      const repo = repository();
      repo.state.workingTreeChanges = [change(Status.MODIFIED, '/repo/a.py')];
      const { tracker } = setup({
        repositories: [repo],
        ports: { sizeOf: () => Promise.resolve(5) },
      });
      await settle(tracker);
      const failing = vi.spyOn(repo, 'show').mockRejectedValue(new Error('cannot decode'));
      const omitted = { kind: 'compared', comparison: { bases: [], omittedBases: ['/repo/a.py'] } };
      await expect(tracker.comparison('/repo', ['/repo/a.py'], [])).resolves.toMatchObject(omitted);
      await expect(tracker.comparison('/repo', ['/repo/a.py'], [])).resolves.toMatchObject(omitted);
      expect(failing).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(FAILED_READ_MS);
      await tracker.comparison('/repo', ['/repo/a.py'], []);
      expect(failing).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops between two reads when the request is cancelled', async () => {
    const { repo, files, shows } = changedFiles(20, 10);
    const source = new CancellationTokenSource();
    const show = repo.show.bind(repo);
    vi.spyOn(repo, 'show').mockImplementation((ref, path) => {
      source.cancel();
      return show(ref, path);
    });
    const { tracker } = setup({ repositories: [repo] });
    await settle(tracker);
    await expect(tracker.comparison('/repo', files, [], { token: source.token })).resolves.toEqual({
      kind: 'cancelled',
    });
    // The first chunk was under way; nothing after it was read.
    expect(shows()).toBe(8);
    await expect(
      tracker.baseFor(files[0] ?? '', { dirty: false, token: source.token }),
    ).resolves.toEqual({ kind: 'cancelled' });
  });

  it('ends the wait for Git when the request is cancelled', async () => {
    const { api, tracker } = setup();
    api.state = 'uninitialized';
    const source = new CancellationTokenSource();
    const lookup = tracker.lookup('/repo/a.py', { token: source.token });
    await vi.advanceTimersByTimeAsync(100);
    source.cancel();
    await expect(lookup).resolves.toEqual({ kind: 'cancelled' });
  });
});

describe('status', () => {
  it('stays initializing while availability is checked again', async () => {
    const { api, source, tracker } = setup();
    api.state = 'uninitialized';
    tracker.start();
    await vi.advanceTimersByTimeAsync(0);
    source.availability.fire();
    await vi.advanceTimersByTimeAsync(0);
    expect(source.acquired).toBe(2);
    expect(tracker.state().status).toBe('initializing');
    api.initialize();
    await settle(tracker);
    expect(tracker.state().status).toBe('ready');
  });
});

describe('toGitUri', () => {
  it('opens base versions through the Git API once Git is acquired', async () => {
    const { tracker } = setup({ repositories: [repository()] });
    const uri = Uri.file('/repo/gone.py');
    expect(tracker.toGitUri(uri, SHA)).toBeUndefined();
    await settle(tracker);
    expect(tracker.toGitUri(uri, SHA)?.fsPath).toBe(`/repo/gone.py@${SHA}`);
  });
});
