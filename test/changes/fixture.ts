// Helpers of the 'changes' label's WP26 suites: the fixture repository's description
// (HEARBACK_GIT_FIXTURE, written by scripts/git-fixture.mjs), the change tracker's snapshot of it,
// the scenario's working-tree edits and their removal, git as the fixture runs it, and the change
// marks of an exported SVG. Not a test file: esbuild bundles it into the suites that import it.
import * as assert from 'node:assert';
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { command, waitFor } from '../integration/helpers';

export interface ScenarioDescription {
  /** A folder outside the work tree with the edited files at their repository-relative paths. */
  readonly directory: string;
  /** Committed files the edits change. */
  readonly modified: readonly string[];
  /** Files the edits add. */
  readonly untracked: readonly string[];
}

export interface Fixture {
  readonly root: string;
  readonly head: string;
  readonly branch: string;
  readonly files: readonly string[];
  readonly mainBranch: string;
  readonly mergeBase: string;
  readonly scenario: ScenarioDescription;
  readonly git: { readonly options: readonly string[]; readonly env: Record<string, string> };
}

export interface FileChange {
  readonly path: string;
  readonly kind: string;
  readonly basePath?: string;
}

export interface Snapshot {
  readonly root: string;
  readonly head?: { readonly name?: string; readonly commit?: string };
  readonly base?: {
    readonly status: string;
    readonly base?: {
      readonly kind?: string;
      readonly revision?: string;
      readonly mainBranch?: string;
      readonly source?: string;
    };
    readonly problem?: { readonly kind: string };
  };
  readonly changes: readonly FileChange[];
}

export interface TrackerState {
  readonly status: string;
  readonly repositories: readonly Snapshot[];
}

export const TRACKER_STATE = 'hearback._test.changeTrackerState';
export const CHANGES_TREE = 'hearback._test.changesTree';
export const CHANGES_CONTAINER = 'workbench.view.extension.hearback';

/** The fixture repository's description; every WP26 field is required here. */
export function fixture(): Fixture {
  const description = process.env.HEARBACK_GIT_FIXTURE;
  assert.ok(description, 'HEARBACK_GIT_FIXTURE is not set; run this label through vscode-test');
  const parsed = JSON.parse(description) as Partial<Fixture>;
  assert.ok(
    parsed.scenario !== undefined &&
      parsed.git !== undefined &&
      parsed.mainBranch !== undefined &&
      parsed.mergeBase !== undefined,
    'the fixture repository has no scenario (scripts/git-fixture.mjs)',
  );
  return parsed as Fixture;
}

/** Git and VS Code may spell a path differently where the file system ignores case. */
export function samePath(a: string, b: string): boolean {
  const fold = process.platform === 'win32' || process.platform === 'darwin';
  return fold ? a.toLowerCase() === b.toLowerCase() : a === b;
}

/** The changes as '<path> <kind>' lines, renames with their base path. */
export function summary(snapshot: Snapshot): string[] {
  return snapshot.changes.map(({ path: relative, kind, basePath }) =>
    basePath === undefined ? `${relative} ${kind}` : `${relative} ${kind} from ${basePath}`,
  );
}

/** The tracker's snapshot of the repository once accept() holds for it. */
export async function trackerSnapshot(
  root: string,
  accept: (snapshot: Snapshot) => boolean,
  description: string,
  timeoutMs = 60_000,
): Promise<Snapshot> {
  let last: Snapshot | undefined;
  try {
    return await waitFor(
      async () => {
        const state = await command<TrackerState>(TRACKER_STATE, { start: true });
        last = state.repositories.find((candidate) => samePath(candidate.root, root));
        return last !== undefined && accept(last) ? last : undefined;
      },
      timeoutMs,
      description,
    );
  } catch (error) {
    throw new Error(`${String(error)}; last: ${JSON.stringify(last)}`, { cause: error });
  }
}

/** git status after an edit on disk: the Git extension waits for window focus otherwise. */
export async function refreshGit(root: string): Promise<void> {
  await vscode.commands.executeCommand('git.refresh', vscode.Uri.file(root));
}

/** The settings of the hearback section; tests write them only to ConfigurationTarget.Global. */
export function settings(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('hearback');
}

/** The default diff base again, once the tracker took it (another suite may run next). */
export async function backToHead(root: string): Promise<void> {
  await settings().update('diff.base', undefined, vscode.ConfigurationTarget.Global);
  await trackerSnapshot(
    root,
    (snapshot) => snapshot.base?.base?.kind === 'HEAD',
    'the snapshot against HEAD again',
  );
}

/**
 * Runs git in the fixture repository as scripts/git-fixture.mjs does: its -c options, its
 * hermetic configuration and fixed identity, no inherited GIT_* variable. Only the tests run git;
 * Hearback never does.
 */
export function fixtureGit(repository: Fixture, ...args: string[]): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)),
  );
  return execFileSync('git', [...repository.git.options, ...args], {
    cwd: repository.root,
    env: { ...env, ...repository.git.env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** The scenario's edits in the work tree, and how to take them back. */
export interface AppliedScenario {
  /** The committed bytes of each modified file, to write back. */
  readonly originals: ReadonlyMap<string, Buffer>;
  restore(): Promise<void>;
}

/**
 * Copies the scenario's edited files into the work tree (WP26: _send changed, _log_retry deleted,
 * get reformatted, refund added, a CRLF-only file and an untracked file) and asks Git to look.
 * restore() writes the committed bytes back, removes the untracked files and asks Git again.
 */
export async function applyScenario(repository: Fixture): Promise<AppliedScenario> {
  const { root, scenario } = repository;
  const originals = new Map<string, Buffer>();
  for (const relative of scenario.modified) {
    originals.set(relative, readFileSync(path.join(root, ...relative.split('/'))));
  }
  for (const relative of [...scenario.modified, ...scenario.untracked]) {
    copyFileSync(
      path.join(scenario.directory, ...relative.split('/')),
      path.join(root, ...relative.split('/')),
    );
  }
  await refreshGit(root);
  return {
    originals,
    restore: async () => {
      for (const [relative, bytes] of originals) {
        writeFileSync(path.join(root, ...relative.split('/')), bytes);
      }
      for (const relative of scenario.untracked) {
        rmSync(path.join(root, ...relative.split('/')), { force: true });
      }
      await refreshGit(root);
    },
  };
}

/** The scenario's change list against HEAD, as summary() gives it. */
export function scenarioChanges(repository: Fixture): string[] {
  return [
    ...repository.scenario.modified.map((relative) => `${relative} modified`),
    ...repository.scenario.untracked.map((relative) => `${relative} added`),
  ].sort();
}

/** The text of a scenario file as the edit wrote it. */
export function scenarioText(repository: Fixture, relative: string): string {
  return readFileSync(path.join(repository.scenario.directory, ...relative.split('/')), 'utf8');
}

/** Whether a file exists in the work tree. */
export function inWorkTree(repository: Fixture, relative: string): boolean {
  return existsSync(path.join(repository.root, ...relative.split('/')));
}

/** The change symbols of the page (webview/src/components/ChangeMark.tsx). */
export const CHANGE_SYMBOLS = { added: '+', modified: '~', deleted: '−' } as const;

/**
 * The change marks an exported SVG draws, by symbol: the fill colours of the text elements that
 * hold nothing but a change symbol. The export paints them from the page's elements with the
 * classes change-mark and change--added, change--modified or change--deleted (displayList.ts), so
 * a symbol in the SVG is a mark the page draws, and its colour is the one its class gives it.
 */
export function svgChangeMarks(svg: string): Map<string, Set<string>> {
  const marks = new Map<string, Set<string>>();
  const symbols = Object.values(CHANGE_SYMBOLS).join('');
  const pattern = new RegExp(`<text\\b([^>]*)>([${symbols}])</text>`, 'gu');
  for (const match of svg.matchAll(pattern)) {
    const fill = /\sfill="([^"]*)"/.exec(match[1] ?? '')?.[1] ?? 'none';
    const symbol = match[2] ?? '';
    const fills = marks.get(symbol) ?? new Set<string>();
    fills.add(fill);
    marks.set(symbol, fills);
  }
  return marks;
}
