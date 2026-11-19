// Why Git gives no diff base (spec 5.4, P1-051): the GitUnavailableReason values, decided from
// what the editor reports. vscode-free; gitAccess.ts gathers the inputs. Views keep working
// without the overlay and explain the reason in a banner or the tree message, never in a popup.
import path from 'node:path';
import type { GitUnavailableReason } from '../shared/generated/graph';

/** Reasons that concern the Git extension as a whole. */
export type ExtensionUnavailableReason = Extract<
  GitUnavailableReason,
  'untrusted' | 'extensionDisabled' | 'gitDisabled' | 'gitMissing'
>;
/** Reasons that concern one file or folder while Git itself works. */
export type PathUnavailableReason = Extract<GitUnavailableReason, 'noRepository' | 'notOpened'>;

export interface GitExtensionProbe {
  /** workspace.isTrusted: the Git extension declares untrustedWorkspaces.supported false. */
  readonly trusted: boolean;
  /**
   * What vscode.extensions reports for vscode.git: undefined when it is disabled (or missing),
   * 'failed' when its activation threw, otherwise GitExtension.enabled.
   */
  readonly extension: undefined | 'failed' | { readonly enabled: boolean };
  /** The setting git.enabled. */
  readonly gitEnabled: boolean;
}

/**
 * Why the Git API is unavailable, or undefined when it is available. The Git extension without a
 * model (enabled false) means git.enabled is false or no Git executable was found; the setting
 * tells which.
 */
export function extensionUnavailableReason(
  probe: GitExtensionProbe,
): ExtensionUnavailableReason | undefined {
  if (!probe.trusted) {
    return 'untrusted';
  }
  if (probe.extension === undefined || probe.extension === 'failed') {
    return 'extensionDisabled';
  }
  if (!probe.extension.enabled) {
    return probe.gitEnabled ? 'gitMissing' : 'gitDisabled';
  }
  return undefined;
}

/**
 * Why a path that lies in no open repository gets no overlay: a .git at or above it means the
 * Git extension did not open that repository (a parent folder, an unsafe or a closed repository,
 * or one beyond its scan depth); otherwise the path is in no repository at all.
 */
export async function pathUnavailableReason(
  file: string,
  hasGitMarker: (file: string) => Promise<boolean>,
): Promise<PathUnavailableReason> {
  return (await hasGitMarker(file)) ? 'notOpened' : 'noRepository';
}

/**
 * The nearest directory at or above start that holds a .git entry (a directory, or a file for
 * worktrees and submodules), or undefined. Only checks for existence; nothing is read.
 */
export async function findGitMarker(
  start: string,
  exists: (candidate: string) => Promise<boolean>,
  platform: NodeJS.Platform = process.platform,
): Promise<string | undefined> {
  const api = platform === 'win32' ? path.win32 : path.posix;
  let directory = api.resolve(start);
  for (;;) {
    if (await exists(api.join(directory, '.git'))) {
      return directory;
    }
    const parent = api.dirname(directory);
    if (parent === directory) {
      return undefined;
    }
    directory = parent;
  }
}
