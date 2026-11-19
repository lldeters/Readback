// Setting keys (contributed in package.json) and their normalization. Kept separate from the editor
// adapters so pure modules can use them without loading the Python extension facade.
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
/** The side-effect rules file, resolved relative to the workspace folder; not restricted. */
export const RULES_FILE_KEY = 'sideEffects.rulesFile';
export const RULES_FILE_SETTING = `${SETTING_SECTION}.${RULES_FILE_KEY}`;

/** The settings that shape analysis results; a change makes open views request again. */
export const ANALYSIS_SETTINGS: readonly string[] = [
  USE_JEDI_SETTING,
  MAX_NODES_SETTING,
  DEFAULT_HOPS_SETTING,
  RULES_FILE_SETTING,
];

/** Bounds of the manifest; VS Code reports values outside them but still returns them. */
export const MAX_NODES_BOUNDS = { minimum: 50, maximum: 5_000 } as const;
export const DEFAULT_HOPS_BOUNDS = { minimum: 1, maximum: 10 } as const;

export interface AnalysisSettings {
  readonly useJedi: boolean;
  readonly maxNodes: number;
  readonly defaultHops: number;
  /** The setting as written (trimmed); empty means the built-in rules only. */
  readonly rulesFile: string;
}

/** The manifest defaults. */
export const DEFAULT_ANALYSIS_SETTINGS: AnalysisSettings = Object.freeze({
  useJedi: true,
  maxNodes: 300,
  defaultHops: 2,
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
