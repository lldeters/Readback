// The Python files of a workspace folder and the payload of workspace-wide requests (ADR 012):
// the file list, the text of dirty documents and the diff bases, within the limits of the protocol
// and of the 64 MiB message limit. vscode-free; editorAdapters.ts finds the candidates.
//
// A text goes to the engine only if the engine can use it: at most ENGINE_FILE_LIMIT bytes in
// UTF-8. A larger dirty document is withheld: the engine learns its size, keeps it as a workspace
// module and reports file-too-large for it, as for a saved file above the limit. The budgets count
// what is sent, the texts as JSON strings with their escapes.
import path from 'node:path';
import type {
  FileBase,
  FileOverlay,
  WithheldFile,
  WorkspaceFiles,
} from '../../shared/generated/engineProtocol';
import type { Diagnostic } from '../../shared/generated/graph';

/** Files per workspace folder (WorkspaceFiles.files); a banner tells when a folder has more. */
export const MAX_FILES_PER_ROOT = 5_000;
/** Text of dirty documents per request, as JSON. */
export const MAX_OVERLAY_BYTES = 16 * 1024 * 1024;
/** Base versions per request, as JSON; changed files beyond it are omitted (changes-partial). */
export const MAX_BASE_BYTES = 16 * 1024 * 1024;
/**
 * The largest text, in UTF-8 bytes, that the engine reads or accepts from the host
 * (MAX_FILE_BYTES in engine/hearback_engine/workspace.py); it skips larger ones as file-too-large.
 */
export const ENGINE_FILE_LIMIT = 1024 * 1024;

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
 * The bytes text takes in a JSON message: UTF-8, plus the quotes and the escapes JSON.stringify
 * writes (two bytes for '"', '\\' and the short control escapes, six for other control characters
 * and lone surrogates).
 */
export function jsonStringBytes(text: string): number {
  let bytes = 2;
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code < 0x20) {
      bytes +=
        code === 0x08 || code === 0x09 || code === 0x0a || code === 0x0c || code === 0x0d ? 2 : 6;
    } else if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index++;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

/**
 * What the engine itself reports for a text above ENGINE_FILE_LIMIT, for a dirty document the host
 * leaves out of a request that cannot withhold it: an index batch (WorkspaceBatch), or the source
 * of python/controlFlow or diff/compare, whose WorkspaceRoot has no withheld; the host sends
 * neither request for such a source (ADR 012).
 */
export function fileTooLargeDiagnostic(file: string, size: number): Diagnostic {
  return {
    severity: 'error',
    code: 'file-too-large',
    message: `The file is too large to analyze: ${String(size)} bytes, the limit is ${String(ENGINE_FILE_LIMIT)} bytes.`,
    args: { size, limit: ENGINE_FILE_LIMIT },
    file,
  };
}

export interface OverlaySelection {
  readonly overlays: FileOverlay[];
  /** Dirty documents beyond the budget: the engine reads their saved version. */
  readonly omitted: string[];
  /**
   * Dirty documents above ENGINE_FILE_LIMIT, which the engine would refuse: their text is not sent,
   * only their size in UTF-8 bytes (WorkspaceFiles.withheld).
   */
  readonly withheld: WithheldFile[];
}

/** Overlays for the dirty documents among files, within budget bytes of JSON in file order. */
export function overlaysFor(
  files: readonly string[],
  dirty: readonly DirtyDocument[],
  options: { readonly platform?: NodeJS.Platform; readonly budget?: number } = {},
): OverlaySelection {
  const platform = options.platform ?? process.platform;
  let budget = options.budget ?? MAX_OVERLAY_BYTES;
  const texts = new Map(dirty.map((document) => [pathKey(document.file, platform), document.text]));
  const overlays: FileOverlay[] = [];
  const omitted: string[] = [];
  const withheld: WithheldFile[] = [];
  for (const file of files) {
    const text = texts.get(pathKey(file, platform));
    if (text === undefined) {
      continue;
    }
    const size = utf8Length(text);
    if (size > ENGINE_FILE_LIMIT) {
      withheld.push({ file, size });
      continue;
    }
    const bytes = jsonStringBytes(text);
    if (bytes <= budget) {
      overlays.push({ file, text });
      budget -= bytes;
    } else {
      omitted.push(file);
    }
  }
  return { overlays, omitted, withheld };
}

/**
 * The bases that fit into budget bytes of JSON, in order; the others are omitted, so their files
 * get no change status and the result carries changes-partial (WorkspaceFiles.omittedBases). A
 * base above ENGINE_FILE_LIMIT is omitted without using the budget: the engine would refuse it.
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
    const text = entry.base.text;
    const usable = text === null || utf8Length(text) <= ENGINE_FILE_LIMIT;
    const bytes = text === null || !usable ? 0 : jsonStringBytes(text);
    if (usable && bytes <= budget && kept.length < maxItems) {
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
  /**
   * Changed files whose base was not read (the budget was spent), could not be read or is larger
   * than the engine accepts: no change status, changes-partial.
   */
  readonly omittedBases?: readonly string[];
}

/**
 * WorkspaceFiles for a request: the folder's files, overlays for its dirty documents and, when the
 * request compares, the bases within MAX_BASE_BYTES (ADR 012). A dirty document above
 * ENGINE_FILE_LIMIT stays in the files and is withheld: the engine would refuse its text, and its
 * saved version on disk is not what the editor shows, so the engine gets its size, keeps it as a
 * workspace module and reports file-too-large for it, as for a saved file above the limit. Its
 * base moves to omittedBases, because the engine cannot compare a text it does not have: the file
 * gets no change status, and the result carries changes-partial.
 */
export function workspaceFiles(
  fileSet: FileSet,
  dirty: readonly DirtyDocument[],
  comparison?: Comparison,
  platform: NodeJS.Platform = process.platform,
): {
  readonly workspace: WorkspaceFiles;
  readonly omittedOverlays: readonly string[];
} {
  const {
    overlays,
    omitted: omittedOverlays,
    withheld,
  } = overlaysFor(fileSet.files, dirty, { platform });
  const workspace: WorkspaceFiles = {
    root: fileSet.root,
    files: [...fileSet.files],
    ...(overlays.length > 0 ? { overlays } : {}),
    ...(withheld.length > 0 ? { withheld } : {}),
  };
  if (comparison) {
    // Spelled as in files, which the engine compares exactly.
    const spelled = new Map(withheld.map(({ file }) => [pathKey(file, platform), file]));
    const sendable: FileBase[] = [];
    const moved: string[] = [];
    for (const entry of comparison.bases) {
      const file = spelled.get(pathKey(entry.file, platform));
      if (file === undefined) {
        sendable.push(entry);
      } else {
        moved.push(file);
      }
    }
    const { bases, omitted: capped } = capBases(sendable);
    const omitted = [...(comparison.omittedBases ?? []), ...moved, ...capped].slice(
      0,
      MAX_FILES_PER_ROOT,
    );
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
