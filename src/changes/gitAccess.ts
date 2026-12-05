// The only module that touches the built-in Git extension (spec 5.4, D07, P1-038). It acquires
// the extension lazily, when a view or the Changes view needs it, never in activate(), and without
// extensionDependencies: vscode.git declares untrustedWorkspaces.supported false, so a dependency
// would disable Hearback in Restricted Mode.
//
// The rest of src/changes sees a read-only subset of the API. GitApi and GitRepository are built
// from the types of git.d.ts, so a call outside the subset does not compile: show,
// getObjectDetails, getMergeBase, getConfig (read only), diffBetween(ref1, ref2), the state groups,
// getRepository and toGitUri.
// Never used: getBranchBase (it writes .git/config), setConfig, fetch, hashObject, status() and
// state.refs (always empty). Hearback starts no git process of its own.
//
// None of these calls writes to .git (D07, ADR 016). diffWith(ref), which the approved plan named
// for the merge base, runs `git diff --name-status <commit>` against the working tree: after files
// were touched without a change of content, git refreshes their stat information and rewrites
// .git/index under index.lock (measured with git 2.43, also with GIT_OPTIONAL_LOCKS=0). The
// tree-to-tree diffBetween(mergeBase, HEAD) never reads the working tree, and the state groups come
// from the Git extension's own git status, which runs with GIT_OPTIONAL_LOCKS=0. ChangeTracker
// composes the two (changeSet.ts) and calls diffBetween once per merge base and HEAD commit.
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import * as vscode from 'vscode';
import { CHANGE_SETTINGS } from '../engine/settings';
import { errorMessage, type Logger } from '../util/log';
import type { API, Change, GitExtension, Repository, RepositoryState } from './git';
import {
  extensionUnavailableReason,
  findGitMarker,
  type ExtensionUnavailableReason,
} from './gitAvailability';
import { GIT_API_VERSION, GIT_EXTENSION_ID } from './gitConstants';

/** HEAD, the change groups, and the event the Git extension fires after each git status. */
export type GitRepositoryState = Pick<
  RepositoryState,
  | 'HEAD'
  | 'indexChanges'
  | 'workingTreeChanges'
  | 'untrackedChanges'
  | 'mergeChanges'
  | 'onDidChange'
>;

/** The part of a repository that Hearback reads. */
export interface GitRepository {
  readonly rootUri: Repository['rootUri'];
  readonly state: GitRepositoryState;
  /** The text of a file at ref (decoded like the editor does); rejects when it does not exist. */
  show(ref: string, path: string): Promise<string>;
  /**
   * The blob of a file at ref (git ls-tree -l): its size in bytes, read before its text where the
   * working tree gives no estimate (a deleted or renamed file). Reads no working tree and writes
   * nothing; rejects when the file does not exist there.
   */
  getObjectDetails(treeish: string, path: string): Promise<{ readonly size: number }>;
  /** git merge-base; undefined when there is none or a ref does not exist. */
  getMergeBase(ref1: string, ref2: string): Promise<string | undefined>;
  /** A local configuration value, '' when it is not set. Read only. */
  getConfig(key: string): Promise<string>;
  /**
   * The files that differ between the commits ref1 and ref2 (git diff ref1...ref2, added,
   * modified, deleted and renamed): a diff between two trees that reads no working tree and
   * writes nothing. Rejects when git fails, for example on a missing object in a shallow clone.
   */
  diffBetween(ref1: string, ref2: string): Promise<Change[]>;
}

/** The part of the Git API that Hearback uses. */
export interface GitApi {
  readonly state: API['state'];
  readonly onDidChangeState: API['onDidChangeState'];
  readonly repositories: readonly GitRepository[];
  readonly onDidOpenRepository: vscode.Event<GitRepository>;
  readonly onDidCloseRepository: vscode.Event<GitRepository>;
  /** The open repository that contains path, as the Git extension decides; null for none. */
  repositoryOf(path: string): GitRepository | null;
  /** A git: URI that opens a file at ref read-only, e.g. the base version of a ghost node. */
  toGitUri: API['toGitUri'];
}

export type GitAcquisition =
  | { readonly kind: 'available'; readonly api: GitApi }
  | { readonly kind: 'unavailable'; readonly reason: ExtensionUnavailableReason };

/** How the change tracker reaches Git; VscodeGitSource below, a typed fake in the unit tests. */
export interface GitSource {
  /** Activates the Git extension if needed and returns its API, or why there is none. */
  acquire(): Promise<GitAcquisition>;
  /**
   * Fires when the answer of acquire() may have changed: workspace trust was granted, extensions
   * changed, Git was enabled or disabled.
   */
  readonly onDidChangeAvailability: vscode.Event<void>;
  /** Whether a .git lies at or above path, e.g. a repository the Git extension did not open. */
  hasGitMarker(path: string): Promise<boolean>;
  /**
   * Whether directory itself holds a .git entry (a directory, or a file for worktrees and
   * submodules), e.g. a repository nested in an open one; false for a file. Nothing is read.
   */
  hasGitEntry(directory: string): Promise<boolean>;
}

function narrow(api: API): GitApi {
  return {
    get state() {
      return api.state;
    },
    onDidChangeState: api.onDidChangeState,
    get repositories() {
      return api.repositories;
    },
    onDidOpenRepository: api.onDidOpenRepository,
    onDidCloseRepository: api.onDidCloseRepository,
    repositoryOf: (path) => api.getRepository(vscode.Uri.file(path)),
    toGitUri: (uri, ref) => api.toGitUri(uri, ref),
  };
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** GitSource over vscode.extensions; it listens for availability changes after the first use. */
export class VscodeGitSource implements GitSource, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeAvailability = this.emitter.event;
  private subscriptions: vscode.Disposable[] | undefined;
  private readonly watched = new WeakSet<GitExtension>();

  constructor(private readonly log: Logger) {}

  async acquire(): Promise<GitAcquisition> {
    this.listen();
    const trusted = vscode.workspace.isTrusted;
    // Only an explicit false turns Git off, as in the Git extension's own check.
    const gitEnabled =
      vscode.workspace.getConfiguration('git', null).get<unknown>('enabled', true) !== false;
    if (!trusted) {
      return { kind: 'unavailable', reason: 'untrusted' };
    }
    const extension = vscode.extensions.getExtension<GitExtension>(GIT_EXTENSION_ID);
    if (extension === undefined) {
      return this.unavailable({ trusted, extension: undefined, gitEnabled });
    }
    let git: GitExtension;
    try {
      git = extension.isActive ? extension.exports : await extension.activate();
    } catch (error) {
      this.log.warn(`The Git extension did not activate: ${errorMessage(error)}`);
      return this.unavailable({ trusted, extension: 'failed', gitEnabled });
    }
    this.watch(git);
    const reason = extensionUnavailableReason({
      trusted,
      extension: { enabled: git.enabled },
      gitEnabled,
    });
    if (reason !== undefined) {
      return { kind: 'unavailable', reason };
    }
    try {
      return { kind: 'available', api: narrow(git.getAPI(GIT_API_VERSION)) };
    } catch (error) {
      // getAPI throws once the extension has lost its model (enabled turned false meanwhile).
      this.log.warn(`The Git API is not available: ${errorMessage(error)}`);
      return this.unavailable({ trusted, extension: { enabled: false }, gitEnabled });
    }
  }

  hasGitMarker(path: string): Promise<boolean> {
    return findGitMarker(path, exists).then((directory) => directory !== undefined);
  }

  hasGitEntry(directory: string): Promise<boolean> {
    return exists(join(directory, '.git'));
  }

  dispose(): void {
    for (const subscription of this.subscriptions ?? []) {
      subscription.dispose();
    }
    this.subscriptions = [];
    this.emitter.dispose();
  }

  private unavailable(probe: Parameters<typeof extensionUnavailableReason>[0]): GitAcquisition {
    return { kind: 'unavailable', reason: extensionUnavailableReason(probe) ?? 'gitMissing' };
  }

  private listen(): void {
    if (this.subscriptions !== undefined) {
      return;
    }
    const changed = () => {
      this.emitter.fire();
    };
    this.subscriptions = [
      vscode.workspace.onDidGrantWorkspaceTrust(changed),
      vscode.extensions.onDidChange(changed),
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('git.enabled')) {
          changed();
        }
      }),
    ];
  }

  private watch(git: GitExtension): void {
    if (this.watched.has(git)) {
      return;
    }
    this.watched.add(git);
    this.subscriptions?.push(
      git.onDidChangeEnablement(() => {
        this.emitter.fire();
      }),
    );
  }
}

/** The change settings a tracker needs to hear about; hearback.diff.* apply without a reload. */
export function watchChangeSettings(target: {
  configurationChanged(affects: (setting: string) => boolean): void;
}): vscode.Disposable {
  return vscode.workspace.onDidChangeConfiguration((event) => {
    if (CHANGE_SETTINGS.some((setting) => event.affectsConfiguration(setting))) {
      target.configurationChanged((setting) => event.affectsConfiguration(setting));
    }
  });
}
