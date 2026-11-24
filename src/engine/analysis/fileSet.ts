// The Python files of a workspace folder and the payload of workspace-wide requests (ADR 012):
// the file list, the text of dirty documents and the diff bases, within the limits of the protocol
// and of the 64 MiB message limit. vscode-free; editorAdapters.ts finds the candidates.
import path from 'node:path';
import type { FileBase, FileOverlay, WorkspaceFiles } from '../../shared/generated/engineProtocol';

/** Files per workspace folder (WorkspaceFiles.files); a banner tells when a folder has more. */
export const MAX_FILES_PER_ROOT = 5_000;
/** Text of dirty documents per request. */
export const MAX_OVERLAY_BYTES = 16 * 1024 * 1024;
/** Base versions per request; changed files beyond it are omitted and get changes-partial. */
export const MAX_BASE_BYTES = 16 * 1024 * 1024;

/**
 * Directories that hold environments, dependencies or caches rather than the workspace's own code,
 * skipped at any depth. Hidden directories (a leading dot: .venv, .tox, .nox, .hearback, .git and
 * the like) are skipped as well; hidden files are not.
 */
export const EXCLUDED_DIRECTORIES: readonly string[] = [
  '.venv',
  '.tox',
  '.nox',
  '.hearback',
  '__pycache__',
  'site-packages',
  'node_modules',
];

/**
 * Names that usually hold a virtual environment (venv, env, also a conda prefix) or build output
 * (build, dist). They are skipped at any depth unless they are a regular package, that is, hold an
 * __init__.py: pypa/build keeps its code in src/build/, while setuptools writes build/lib/ and a
 * virtual environment has no __init__.py. Without that knowledge, as for the files Git tracks,
 * these names skip nothing.
 */
export const EXCLUDED_UNLESS_PACKAGE: readonly string[] = ['build', 'dist', 'env', 'venv'];

const PACKAGE_INIT = '__init__.py';

function caseInsensitive(platform: NodeJS.Platform): boolean {
  return platform === 'win32' || platform === 'darwin';
}

function pathApi(platform: NodeJS.Platform): path.PlatformPath {
  return platform === 'win32' ? path.win32 : path.posix;
}

/**
 * Compares file paths the way the platform's default file system does: case-insensitively on
 * Windows and macOS, and on macOS also regardless of Unicode normalization, as APFS and HFS+ do.
 * Git on macOS reports precomposed (NFC) names (core.precomposeUnicode), while a path from the
 * editor keeps the form the file was created in, which may be decomposed (NFD).
 */
export function pathKey(file: string, platform: NodeJS.Platform = process.platform): string {
  const form = platform === 'darwin' ? file.normalize('NFC') : file;
  return caseInsensitive(platform) ? form.toLowerCase() : form;
}

/**
 * Whether a Python file below root lies outside every excluded and hidden directory. packages
 * holds the path keys (pathKey) of the directories that are packages (packageDirectories); with
 * it, a directory named in EXCLUDED_UNLESS_PACKAGE skips its files unless it is one of them.
 */
export function isAnalyzedFile(
  root: string,
  file: string,
  platform: NodeJS.Platform = process.platform,
  packages?: ReadonlySet<string>,
): boolean {
  const api = pathApi(platform);
  const fold = caseInsensitive(platform);
  const extension = api.extname(file);
  if ((fold ? extension.toLowerCase() : extension) !== '.py') {
    return false;
  }
  // Compared like pathKey, so that a root and a file spelled differently still match.
  const base = pathKey(root, platform);
  const relative = api.relative(base, pathKey(file, platform));
  if (relative === '' || relative.startsWith('..') || api.isAbsolute(relative)) {
    return false;
  }
  const excluded = new Set(EXCLUDED_DIRECTORIES);
  const unlessPackage = new Set(EXCLUDED_UNLESS_PACKAGE);
  let directory = base;
  for (const name of relative.split(api.sep).slice(0, -1)) {
    directory = api.join(directory, name);
    if (name.startsWith('.') || excluded.has(name)) {
      return false;
    }
    if (packages !== undefined && unlessPackage.has(name) && !packages.has(directory)) {
      return false;
    }
  }
  return true;
}

/** The path keys of the directories among files' parents that hold an __init__.py. */
export function packageDirectories(
  files: Iterable<string>,
  platform: NodeJS.Platform = process.platform,
): Set<string> {
  const api = pathApi(platform);
  const packages = new Set<string>();
  for (const file of files) {
    const key = pathKey(file, platform);
    // The key is lowercase where the file system ignores case.
    if (api.basename(key) === PACKAGE_INIT) {
      packages.add(api.dirname(key));
    }
  }
  return packages;
}

export interface FileSet {
  readonly root: string;
  /** Sorted, at most MAX_FILES_PER_ROOT. */
  readonly files: readonly string[];
  /** The number of analyzed files before the cap; a lower bound when searchLimited is set. */
  readonly total: number;
  /** Whether the folder has, or may have, more files than files holds; the panel shows a banner. */
  readonly capped: boolean;
  /**
   * The file search stopped at its own result limit, so files and total may miss some of the
   * folder's files (capped is set too).
   */
  readonly searchLimited?: true;
}

/** The analyzed files among candidates, e.g. the results of findFiles('**\/*.py'). */
export function selectPythonFiles(
  root: string,
  candidates: Iterable<string>,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly cap?: number;
    /** The candidates are the first results of a search that had more. */
    readonly searchLimited?: boolean;
  } = {},
): FileSet {
  const platform = options.platform ?? process.platform;
  const cap = options.cap ?? MAX_FILES_PER_ROOT;
  const unique = new Map<string, string>();
  for (const file of candidates) {
    const key = pathKey(file, platform);
    if (!unique.has(key) && isAnalyzedFile(root, file, platform)) {
      unique.set(key, file);
    }
  }
  const packages = packageDirectories(unique.values(), platform);
  const files = [...unique.values()]
    .filter((file) => isAnalyzedFile(root, file, platform, packages))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const searchLimited = options.searchLimited === true;
  return {
    root,
    files: files.slice(0, cap),
    total: files.length,
    capped: files.length > cap || searchLimited,
    ...(searchLimited ? { searchLimited: true as const } : {}),
  };
}

export interface DirtyDocument {
  /** Absolute path of the document. */
  readonly file: string;
  readonly text: string;
}

export function utf8Length(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}

/**
 * Overlays for the dirty documents among files, within budget bytes in file order. The engine
 * reads the saved version of a dirty document that no longer fits (omitted).
 */
export function overlaysFor(
  files: readonly string[],
  dirty: readonly DirtyDocument[],
  options: { readonly platform?: NodeJS.Platform; readonly budget?: number } = {},
): { readonly overlays: FileOverlay[]; readonly omitted: string[] } {
  const platform = options.platform ?? process.platform;
  let budget = options.budget ?? MAX_OVERLAY_BYTES;
  const texts = new Map(dirty.map((document) => [pathKey(document.file, platform), document.text]));
  const overlays: FileOverlay[] = [];
  const omitted: string[] = [];
  for (const file of files) {
    const text = texts.get(pathKey(file, platform));
    if (text === undefined) {
      continue;
    }
    const bytes = utf8Length(text);
    if (bytes <= budget) {
      overlays.push({ file, text });
      budget -= bytes;
    } else {
      omitted.push(file);
    }
  }
  return { overlays, omitted };
}

/**
 * The bases that fit into budget bytes, in order; the others are omitted, so their files get no
 * change status and the result carries changes-partial (WorkspaceFiles.omittedBases).
 */
export function capBases(
  bases: readonly FileBase[],
  options: { readonly budget?: number; readonly maxItems?: number } = {},
): { readonly bases: FileBase[]; readonly omitted: string[] } {
  let budget = options.budget ?? MAX_BASE_BYTES;
  const maxItems = options.maxItems ?? MAX_FILES_PER_ROOT;
  const kept: FileBase[] = [];
  const omitted: string[] = [];
  for (const entry of bases) {
    const bytes = entry.base.text === null ? 0 : utf8Length(entry.base.text);
    if (bytes <= budget && kept.length < maxItems) {
      kept.push(entry);
      budget -= bytes;
    } else if (omitted.length < maxItems) {
      omitted.push(entry.file);
    }
  }
  return { bases: kept, omitted };
}

export interface Comparison {
  /** The resolved commit SHA of the folder's diff base. */
  readonly baseRevision: string;
  /** The base versions of the changed files, deleted files included. */
  readonly bases: readonly FileBase[];
  /** Changed files whose base could not be read: no change status, changes-partial. */
  readonly omittedBases?: readonly string[];
}

/**
 * WorkspaceFiles for a request: the folder's files, overlays for its dirty documents and, when the
 * request compares, the bases within MAX_BASE_BYTES.
 */
export function workspaceFiles(
  fileSet: FileSet,
  dirty: readonly DirtyDocument[],
  comparison?: Comparison,
  platform: NodeJS.Platform = process.platform,
): { readonly workspace: WorkspaceFiles; readonly omittedOverlays: readonly string[] } {
  const { overlays, omitted: omittedOverlays } = overlaysFor(fileSet.files, dirty, { platform });
  const workspace: WorkspaceFiles = {
    root: fileSet.root,
    files: [...fileSet.files],
    ...(overlays.length > 0 ? { overlays } : {}),
  };
  if (comparison) {
    const { bases, omitted: capped } = capBases(comparison.bases);
    const omitted = [...(comparison.omittedBases ?? []), ...capped].slice(0, MAX_FILES_PER_ROOT);
    workspace.baseRevision = comparison.baseRevision;
    if (bases.length > 0) {
      workspace.bases = bases;
    }
    if (omitted.length > 0) {
      workspace.omittedBases = omitted;
    }
  }
  return { workspace, omittedOverlays };
}
