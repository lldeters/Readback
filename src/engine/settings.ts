// Setting keys (contributed in package.json) and their normalization. Kept separate from the editor
// adapters so pure modules can use them without loading the Python extension facade.
import {
  DEFAULT_WEBVIEW_SETTINGS,
  MAX_HOPS,
  MAX_MAX_NODES,
  MIN_HOPS,
  MIN_MAX_NODES,
  type DiffBase,
} from '../shared/webviewProtocol';

// The webview contract defines the diff base once; the host uses the same type.
export type { DiffBase };

export const SETTING_SECTION = 'hearback';
export const PYTHON_PATH_KEY = 'engine.pythonPath';
export const PYTHON_PATH_SETTING = `${SETTING_SECTION}.${PYTHON_PATH_KEY}`;
export const TIMEOUT_KEY = 'engine.timeoutMs';
export const TIMEOUT_SETTING = `${SETTING_SECTION}.${TIMEOUT_KEY}`;

/** Jedi as call-graph resolution step 3; restricted in untrusted workspaces. */
export const USE_JEDI_KEY = 'engine.useJedi';
export const USE_JEDI_SETTING = `${SETTING_SECTION}.${USE_JEDI_KEY}`;
/** Visible graph nodes before the webview collapses groups, member rows included. */
export const MAX_NODES_KEY = 'graph.maxNodes';
export const MAX_NODES_SETTING = `${SETTING_SECTION}.${MAX_NODES_KEY}`;
/** Call levels the call graph follows by default. */
export const DEFAULT_HOPS_KEY = 'graph.defaultHops';
export const DEFAULT_HOPS_SETTING = `${SETTING_SECTION}.${DEFAULT_HOPS_KEY}`;
/**
 * The side-effect rules file, resolved relative to the workspace folder. Restricted in untrusted
 * workspaces: only the user's own setting applies there (D-M3-3, ADR 014).
 */
export const RULES_FILE_KEY = 'sideEffects.rulesFile';
export const RULES_FILE_SETTING = `${SETTING_SECTION}.${RULES_FILE_KEY}`;

/** What the change overlay compares with, read per repository root (spec 5.4). */
export const DIFF_BASE_KEY = 'diff.base';
export const DIFF_BASE_SETTING = `${SETTING_SECTION}.${DIFF_BASE_KEY}`;
/** The main branch of mergeBase; empty means detect it. */
export const MAIN_BRANCH_KEY = 'diff.mainBranch';
export const MAIN_BRANCH_SETTING = `${SETTING_SECTION}.${MAIN_BRANCH_KEY}`;
/**
 * The manifest pattern of hearback.diff.mainBranch. VS Code only warns about values that do not
 * match it, so src/changes/baseResolver.ts applies it too, together with git's other ref rules.
 */
export const MAIN_BRANCH_PATTERN = '^$|^[A-Za-z0-9._][A-Za-z0-9._/-]*$';

/**
 * The 'Visualize' CodeLenses (WP18, src/views/codeLens.ts). Read every time VS Code asks for
 * lenses; a change makes it ask again. It shapes no analysis result.
 */
export const CODE_LENS_KEY = 'codeLens.enabled';
export const CODE_LENS_SETTING = `${SETTING_SECTION}.${CODE_LENS_KEY}`;

/** Whether the CodeLenses show: the manifest default (true) unless the setting is false. */
export function readCodeLensEnabled(get: (key: string) => unknown): boolean {
  return get(CODE_LENS_KEY) !== false;
}

/** The settings that select the diff base; a change recomputes every repository's base. */
export const CHANGE_SETTINGS: readonly string[] = [DIFF_BASE_SETTING, MAIN_BRANCH_SETTING];

export interface ChangeSettings {
  /** HEAD: the last commit. mergeBase: the merge base of HEAD and the main branch. */
  readonly base: DiffBase;
  /** The setting as written; empty means detect the main branch. */
  readonly mainBranch: string;
}

/** The manifest defaults. */
export const DEFAULT_CHANGE_SETTINGS: ChangeSettings = Object.freeze({
  base: 'HEAD',
  mainBranch: '',
});

/**
 * The change settings from raw configuration values (`key` without the hearback. prefix): an
 * unknown base means HEAD, the default. The main branch is not trimmed, so it is validated as
 * written, like the manifest pattern does.
 */
export function readChangeSettings(get: (key: string) => unknown): ChangeSettings {
  const mainBranch = get(MAIN_BRANCH_KEY);
  return {
    base: get(DIFF_BASE_KEY) === 'mergeBase' ? 'mergeBase' : 'HEAD',
    mainBranch: typeof mainBranch === 'string' ? mainBranch : '',
  };
}

/** The settings that shape analysis results; a change makes open views request again. */
export const ANALYSIS_SETTINGS: readonly string[] = [
  USE_JEDI_SETTING,
  MAX_NODES_SETTING,
  DEFAULT_HOPS_SETTING,
  RULES_FILE_SETTING,
];

/**
 * Bounds of the manifest; VS Code reports values outside them but still returns them. They are the
 * webview protocol's limits, so every clamped value passes the page's guard of the settings
 * (test/repo/manifest.test.ts compares them with package.json).
 */
export const MAX_NODES_BOUNDS = { minimum: MIN_MAX_NODES, maximum: MAX_MAX_NODES } as const;
export const DEFAULT_HOPS_BOUNDS = { minimum: MIN_HOPS, maximum: MAX_HOPS } as const;

export interface AnalysisSettings {
  readonly useJedi: boolean;
  readonly maxNodes: number;
  readonly defaultHops: number;
  /** The setting as written (trimmed); empty means the built-in rules only. */
  readonly rulesFile: string;
}

/** The manifest defaults; the graph settings' defaults are the webview protocol's. */
export const DEFAULT_ANALYSIS_SETTINGS: AnalysisSettings = Object.freeze({
  useJedi: true,
  maxNodes: DEFAULT_WEBVIEW_SETTINGS.maxNodes,
  defaultHops: DEFAULT_WEBVIEW_SETTINGS.defaultHops,
  rulesFile: '',
});

function integerIn(
  value: unknown,
  bounds: { readonly minimum: number; readonly maximum: number },
  fallback: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(Math.max(Math.round(value), bounds.minimum), bounds.maximum);
}

/**
 * The analysis settings from raw configuration values (`key` without the hearback. prefix), with
 * the manifest's defaults for missing or mistyped values and its bounds enforced.
 */
export function readAnalysisSettings(get: (key: string) => unknown): AnalysisSettings {
  const useJedi = get(USE_JEDI_KEY);
  const rulesFile = get(RULES_FILE_KEY);
  return {
    useJedi: typeof useJedi === 'boolean' ? useJedi : DEFAULT_ANALYSIS_SETTINGS.useJedi,
    maxNodes: integerIn(get(MAX_NODES_KEY), MAX_NODES_BOUNDS, DEFAULT_ANALYSIS_SETTINGS.maxNodes),
    defaultHops: integerIn(
      get(DEFAULT_HOPS_KEY),
      DEFAULT_HOPS_BOUNDS,
      DEFAULT_ANALYSIS_SETTINGS.defaultHops,
    ),
    rulesFile: typeof rulesFile === 'string' ? rulesFile.trim() : '',
  };
}
