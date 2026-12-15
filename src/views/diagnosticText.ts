// Localized texts for the diagnostic and unresolved-reason codes, for tree messages and
// notifications on the host: the engine's codes and the host's own (git-unavailable,
// base-unavailable, files-capped and symbol-replaced). The webview keeps its own tables (@vscode/l10n). Every table
// is typed by the schema's mappings, so a code or argument that the schema renames or adds fails
// the typecheck; test/repo/l10nCodes.test.ts checks the placeholders and the German bundle. The
// args come from the engine unchecked, so every text function checks each value it shows and
// looks up nested tables by their own keys only (src/shared/localized.ts): args that do not fit
// show the English message, never "[object Object]", a placeholder or a value of another type.
// The texts follow the webview's (webview/src/l10n/diagnostics.ts): byte counts in the display
// language's digits, bidirectional controls escaped, and the file a diagnostic names relative to
// its workspace folder (diagnosticMessage(), like the page's banners).
import * as vscode from 'vscode';
import type { RulesFileProblem, RulesFileProblemReason } from '../engine/analysis/rulesFile';
import type {
  BaseUnavailableArgs,
  BaseUnavailableReason,
  CycleKind,
  Diagnostic,
  DiagnosticArgsByCode,
  GitUnavailableReason,
  NewerSyntaxFeature,
  RulesFileInvalidReason,
  UnreadableReason,
  UnresolvedArgsByCode,
  UnresolvedProps,
} from '../shared/generated/graph';
import {
  entryOf,
  localized,
  numberArg,
  stringArg,
  stringsArg,
  type Texts,
} from '../shared/localized';
import { countIn, diagnosticFile, escapeBidi, relativePath, symbolName } from '../shared/text';

/** A count in the digits and grouping of VS Code's display language: 2,000,000, in German 2.000.000. */
function countText(value: number): string {
  return countIn(vscode.env.language, value);
}

/** The syntax features of newer-syntax; the names keep Python's keywords and the PEP numbers. */
const NEWER_SYNTAX_FEATURES: Readonly<Record<NewerSyntaxFeature, () => string>> = {
  'except-star': () => vscode.l10n.t('except* (PEP 654)'),
  'variadic-generics': () => vscode.l10n.t('variadic generics (PEP 646)'),
  'type-aliases': () => vscode.l10n.t('type aliases (PEP 695)'),
  'type-parameters': () => vscode.l10n.t('type parameters (PEP 695)'),
  'f-string-syntax': () => vscode.l10n.t('f-strings (PEP 701)'),
  'type-parameter-defaults': () => vscode.l10n.t('type parameter defaults (PEP 696)'),
  'except-without-parentheses': () => vscode.l10n.t('except without parentheses (PEP 758)'),
  'template-strings': () => vscode.l10n.t('template strings (PEP 750)'),
  'lazy-imports': () => vscode.l10n.t('lazy imports (PEP 810)'),
  'comprehension-unpacking': () => vscode.l10n.t('unpacking in comprehensions (PEP 798)'),
};

const UNREADABLE_REASONS: Readonly<Record<UnreadableReason, () => string>> = {
  notRegular: () => vscode.l10n.t('it is not a regular file'),
  notFound: () => vscode.l10n.t('it does not exist'),
  accessDenied: () => vscode.l10n.t('access was denied'),
  decodeFailed: () => vscode.l10n.t('its bytes do not match its encoding'),
  readFailed: () => vscode.l10n.t('a file system error occurred'),
};

const GIT_UNAVAILABLE_REASONS: Readonly<Record<GitUnavailableReason, () => string>> = {
  untrusted: () => vscode.l10n.t('Git does not run in Restricted Mode'),
  extensionDisabled: () => vscode.l10n.t('the Git extension is disabled'),
  gitDisabled: () => vscode.l10n.t('Git is turned off (git.enabled)'),
  gitMissing: () => vscode.l10n.t('no Git executable was found'),
  noRepository: () => vscode.l10n.t('the file is in no Git repository'),
  notOpened: () => vscode.l10n.t('its Git repository is not opened'),
};

/**
 * Why the host could not use the side-effect rules file: the detail of its rules-file-invalid
 * diagnostic, a sentence that the diagnostic's own text embeds.
 */
const RULES_FILE_PROBLEMS: {
  readonly [Reason in RulesFileProblemReason]: (
    problem: Extract<RulesFileProblem, { readonly reason: Reason }>,
  ) => string;
} = {
  notFound: () => vscode.l10n.t('The file does not exist.'),
  notRegular: () => vscode.l10n.t('It is not a regular file.'),
  tooLarge: ({ limit }) => vscode.l10n.t('It is larger than {limit} bytes.', { limit }),
  notUtf8: () => vscode.l10n.t('It is not valid UTF-8.'),
  accessDenied: () => vscode.l10n.t('Access to the file was denied.'),
  needsFolder: () => vscode.l10n.t('A relative path needs a workspace folder.'),
  restricted: () =>
    vscode.l10n.t(
      'In Restricted Mode, a rules file inside the workspace or given as a relative path is ignored.',
    ),
  readFailed: ({ code }) =>
    code === undefined
      ? vscode.l10n.t('The file could not be read.')
      : vscode.l10n.t('The file could not be read ({code}).', { code }),
};

/**
 * Why the engine rejected the contents of the side-effect rules file (RulesFileInvalidReason): the
 * detail of its rules-file-invalid diagnostic, a sentence in the style of RULES_FILE_PROBLEMS. The
 * two sets of reasons are disjoint (test/repo/l10nCodes.test.ts); the engine's English detail,
 * which says where in the file the problem lies, stays for the log and the fallback.
 */
const RULES_FILE_INVALID_REASONS: Readonly<Record<RulesFileInvalidReason, () => string>> = {
  invalidJson: () => vscode.l10n.t('It is not valid JSON.'),
  schemaViolation: () => vscode.l10n.t('It does not match the schema of side-effect rules files.'),
  duplicateRule: () =>
    vscode.l10n.t('Its id is already the id of another rule or a built-in rule.'),
  unknownRule: () => vscode.l10n.t('Its disable list names an id that no built-in rule has.'),
};

/**
 * Why a repository gives no diff base: the whole text of base-unavailable, which the Changes tree
 * and the banners show too (src/changes/changeText.ts). The args' values are already shortened.
 */
const BASE_UNAVAILABLE_REASONS: Readonly<
  Record<BaseUnavailableReason, (args: BaseUnavailableArgs) => string>
> = {
  noCommit: () => vscode.l10n.t('Changes are not shown: the repository has no commits yet.'),
  invalidMainBranch: ({ value }) =>
    vscode.l10n.t(
      'Changes are not shown: "{value}" is not a valid branch name (hearback.diff.mainBranch).',
      { value: stringArg(value, 'value') },
    ),
  mainBranchNotFound: ({ mainBranch }) =>
    vscode.l10n.t(
      'Changes are not shown: the main branch "{mainBranch}" was not found or has no history in common with HEAD (hearback.diff.mainBranch).',
      { mainBranch: stringArg(mainBranch, 'mainBranch') },
    ),
  noMainBranch: ({ candidates }) =>
    vscode.l10n.t(
      'Changes are not shown: none of {candidates} has a history in common with HEAD. Set hearback.diff.mainBranch.',
      { candidates: stringsArg(candidates, 'candidates').join(', ') },
    ),
};

const IMPORT_CYCLES: Readonly<
  Record<CycleKind, (args: DiagnosticArgsByCode['import-cycle']) => string>
> = {
  hard: ({ count, modules }) =>
    vscode.l10n.t('Import cycle of {count} modules: {modules}', {
      count: numberArg(count, 'count'),
      modules: stringArg(modules, 'modules'),
    }),
  soft: ({ count, modules }) =>
    vscode.l10n.t(
      'Import cycle of {count} modules through deferred or type-only imports: {modules}',
      { count: numberArg(count, 'count'), modules: stringArg(modules, 'modules') },
    ),
};

const DIAGNOSTICS: Texts<DiagnosticArgsByCode> = {
  'syntax-error': ({ detail }) =>
    vscode.l10n.t('Syntax error: {detail}', { detail: stringArg(detail, 'detail') }),
  'newer-syntax': ({ feature, requiredVersion, runningVersion }) =>
    vscode.l10n.t(
      'This file uses {feature}, which needs Python {requiredVersion}; the engine runs Python {runningVersion}.',
      {
        feature: entryOf(NEWER_SYNTAX_FEATURES, feature, 'feature')(),
        requiredVersion: stringArg(requiredVersion, 'requiredVersion'),
        runningVersion: stringArg(runningVersion, 'runningVersion'),
      },
    ),
  'base-syntax-error': ({ detail }) =>
    vscode.l10n.t('The base version has a syntax error, so its changes cannot be shown: {detail}', {
      detail: stringArg(detail, 'detail'),
    }),
  'self-unused': ({ method }) =>
    vscode.l10n.t('{method} does not use self.', { method: stringArg(method, 'method') }),
  'attribute-outside-init': ({ attribute, method }) =>
    vscode.l10n.t(
      'The instance attribute {attribute} is first assigned in {method}, outside the initializer.',
      { attribute: stringArg(attribute, 'attribute'), method: stringArg(method, 'method') },
    ),
  'mro-conflict': ({ className }) =>
    vscode.l10n.t('The bases of {className} allow no consistent method resolution order.', {
      className: stringArg(className, 'className'),
    }),
  'duplicate-definition': ({ name }) =>
    vscode.l10n.t('{name} is defined more than once in the same scope.', {
      name: stringArg(name, 'name'),
    }),
  'import-cycle': (args) => entryOf(IMPORT_CYCLES, args.kind, 'kind')(args),
  'rules-file-invalid': ({ path, detail: english, reason, rule }) => {
    // The engine's reasons are localized here; the host's own problems come with a localized
    // detail and no reason.
    const detail =
      reason === undefined
        ? stringArg(english, 'detail')
        : entryOf(RULES_FILE_INVALID_REASONS, reason, 'reason')();
    return rule === undefined
      ? vscode.l10n.t(
          'The side-effect rules file {path} cannot be used: {detail} The built-in rules still apply.',
          { path: stringArg(path, 'path'), detail },
        )
      : vscode.l10n.t(
          'Rule {rule} of the side-effect rules file {path} is invalid: {detail} The built-in rules still apply.',
          { rule: numberArg(rule, 'rule'), path: stringArg(path, 'path'), detail },
        );
  },
  'graph-truncated': ({ limit, edges }) =>
    edges === undefined
      ? vscode.l10n.t('The graph was cut off at {limit} nodes.', {
          limit: numberArg(limit, 'limit'),
        })
      : vscode.l10n.t('The graph was cut off at {edges} edges, before it reached {limit} nodes.', {
          edges: numberArg(edges, 'edges'),
          limit: numberArg(limit, 'limit'),
        }),
  'file-too-large': ({ size, limit }) =>
    vscode.l10n.t(
      'The file has {size} bytes, more than the limit of {limit} bytes, and was skipped.',
      { size: countText(numberArg(size, 'size')), limit: countText(numberArg(limit, 'limit')) },
    ),
  'file-unreadable': ({ reason }) =>
    vscode.l10n.t('The file could not be read: {reason}.', {
      reason: entryOf(UNREADABLE_REASONS, reason, 'reason')(),
    }),
  'symbol-not-found': ({ symbol }) =>
    symbol === undefined
      ? vscode.l10n.t('There is no suitable class or function at this position.')
      : vscode.l10n.t('The symbol {symbol} was not found.', {
          symbol: stringArg(symbol, 'symbol'),
        }),
  'jedi-unavailable': ({ detail }) =>
    vscode.l10n.t('Jedi failed, so the call graph is built without it: {detail}', {
      detail: stringArg(detail, 'detail'),
    }),
  'jedi-budget-exceeded': ({ budgetMs, skipped }) =>
    vscode.l10n.t(
      "Jedi's time budget of {budgetMs} ms ran out; call sites left unresolved: {skipped}.",
      { budgetMs: numberArg(budgetMs, 'budgetMs'), skipped: numberArg(skipped, 'skipped') },
    ),
  'changes-partial': ({ files }) =>
    // The files are changed files whose base was left out, or files of a nested repository
    // without a base, whose status is unknown.
    vscode.l10n.t('Change information is missing for {files} files.', {
      files: numberArg(files, 'files'),
    }),
  'git-unavailable': ({ reason }) =>
    vscode.l10n.t('Change detection is unavailable: {reason}.', {
      reason: entryOf(GIT_UNAVAILABLE_REASONS, reason, 'reason')(),
    }),
  'base-unavailable': (args) => entryOf(BASE_UNAVAILABLE_REASONS, args.reason, 'reason')(args),
  'files-capped': (args) => {
    const root = stringArg(args.root, 'root');
    const limit = numberArg(args.limit, 'limit');
    const total = numberArg(args.total, 'total');
    if (args.searchLimited !== true) {
      return vscode.l10n.t(
        'Only the first {limit} of the {total} Python files in {root} are analyzed.',
        { limit, total, root },
      );
    }
    // The search stopped at its own limit: the folder may hold more files than it found, and
    // either the found ones exceed the limit too, or every one of them is analyzed.
    return total > limit
      ? vscode.l10n.t(
          'The folder {root} holds too many files to search them all; of the {total} Python files found, at most {limit} are analyzed.',
          { root, total, limit },
        )
      : vscode.l10n.t(
          'The folder {root} holds too many files to search them all; only the {total} Python files found are analyzed.',
          { root, total },
        );
  },
  'symbol-replaced': ({ symbol, shown }) =>
    vscode.l10n.t('"{symbol}" was not found; showing "{shown}", which is now at its place.', {
      symbol: symbolName(stringArg(symbol, 'symbol')),
      shown: symbolName(stringArg(shown, 'shown')),
    }),
};

const UNRESOLVED_REASONS: Texts<UnresolvedArgsByCode> = {
  'dynamic-call': ({ function: lookup }) =>
    vscode.l10n.t('The target is looked up at run time with {function}.', {
      function: stringArg(lookup, 'function'),
    }),
  'subscript-call': () => vscode.l10n.t('The target is the result of a subscript.'),
  'local-value': ({ name }) =>
    vscode.l10n.t('The target is the local value {name}, which is only known at run time.', {
      name: stringArg(name, 'name'),
    }),
  'unknown-receiver-type': ({ receiver, method }) =>
    vscode.l10n.t('The type of {receiver} is unknown, so {method}() cannot be resolved.', {
      receiver: stringArg(receiver, 'receiver'),
      method: stringArg(method, 'method'),
    }),
  'type-resolution-off': ({ receiver, method }) =>
    vscode.l10n.t(
      '{receiver}.{method}() needs type-aware resolution, which is turned off (hearback.engine.useJedi).',
      { receiver: stringArg(receiver, 'receiver'), method: stringArg(method, 'method') },
    ),
  'type-resolution-skipped': ({ receiver, method }) =>
    vscode.l10n.t('Type-aware resolution did not examine {receiver}.{method}().', {
      receiver: stringArg(receiver, 'receiver'),
      method: stringArg(method, 'method'),
    }),
  'external-base': ({ base, name }) =>
    vscode.l10n.t('The lookup of {name} reached the base class {base} outside the workspace.', {
      base: stringArg(base, 'base'),
      name: stringArg(name, 'name'),
    }),
  'never-assigned': ({ attribute }) =>
    vscode.l10n.t('The attribute {attribute} is never assigned in the class hierarchy.', {
      attribute: stringArg(attribute, 'attribute'),
    }),
  'undefined-name': ({ name, module }) =>
    module === undefined
      ? vscode.l10n.t('No scope, import or builtin defines {name}.', {
          name: stringArg(name, 'name'),
        })
      : vscode.l10n.t('The module {module} does not define {name}.', {
          module: stringArg(module, 'module'),
          name: stringArg(name, 'name'),
        }),
  'computed-import': () => vscode.l10n.t('The module name is computed at run time.'),
  'module-not-found': ({ module }) =>
    vscode.l10n.t('No workspace file provides the module {module}.', {
      module: stringArg(module, 'module'),
    }),
  'module-unavailable': ({ module, name }) =>
    vscode.l10n.t(
      'The module {module} could not be read or parsed, so {name} cannot be resolved.',
      { module: stringArg(module, 'module'), name: stringArg(name, 'name') },
    ),
  'computed-class': () => vscode.l10n.t('The class depends on a value computed at run time.'),
};

/** The text of a key of a nested table, in the display language; the key for a key it lacks. */
function entryText<Key extends string>(
  table: Readonly<Record<Key, () => string>>,
  key: Key,
): string {
  return Object.hasOwn(table, key) ? table[key]() : key;
}

/**
 * The codes that the engine also reports for a base version, with range.revision set: their text
 * then speaks of the base version, whose changes cannot be shown, not of the open file (as the
 * webview's diagnosticText() does).
 */
const BASE_VERSION_DIAGNOSTICS: Texts<Pick<DiagnosticArgsByCode, 'newer-syntax'>> = {
  'newer-syntax': ({ feature, requiredVersion, runningVersion }) =>
    vscode.l10n.t(
      'The base version uses {feature}, which needs Python {requiredVersion}; the engine runs Python {runningVersion}, so its changes cannot be shown.',
      {
        feature: entryOf(NEWER_SYNTAX_FEATURES, feature, 'feature')(),
        requiredVersion: stringArg(requiredVersion, 'requiredVersion'),
        runningVersion: stringArg(runningVersion, 'runningVersion'),
      },
    ),
};

/**
 * The diagnostic in the display language, its bidirectional controls escaped; the English message
 * when its args are unusable.
 */
export function diagnosticText(
  diagnostic: Pick<Diagnostic, 'code' | 'args' | 'message' | 'range'>,
): string {
  const revision: unknown = diagnostic.range?.revision;
  const table =
    typeof revision === 'string' &&
    revision !== '' &&
    Object.hasOwn(BASE_VERSION_DIAGNOSTICS, diagnostic.code)
      ? BASE_VERSION_DIAGNOSTICS
      : DIAGNOSTICS;
  return escapeBidi(localized(table, diagnostic.code, diagnostic.args, diagnostic.message));
}

/** Where a diagnostic is shown: in a tree message or a notification about a view. */
export interface DiagnosticPlace {
  /** The workspace folder of the view's file (ViewTarget.root); empty outside every folder. */
  readonly root: string;
  /** The file the view was opened for, whose diagnostics need no file name. */
  readonly shownFile?: string | undefined;
}

/**
 * The diagnostic for a tree message or a notification: diagnosticText(), after the file it
 * concerns (Diagnostic.file, else range.file) relative to the workspace folder, its bidirectional
 * controls escaped, unless that is the file the view was opened for, as the page's banners name
 * it (webview/src/components/Banner.tsx).
 */
export function diagnosticMessage(
  diagnostic: Pick<Diagnostic, 'code' | 'args' | 'message' | 'file' | 'range'>,
  place: DiagnosticPlace,
): string {
  const text = diagnosticText(diagnostic);
  const file = diagnosticFile(diagnostic);
  return file === undefined || file === place.shownFile
    ? text
    : vscode.l10n.t('{file}: {message}', {
        file: escapeBidi(relativePath(file, place.root)),
        message: text,
      });
}

/** Why an unresolved node could not be resolved, in the display language. */
export function unresolvedReasonText(
  props: Pick<UnresolvedProps, 'reasonCode' | 'args'>,
  fallback: string,
): string {
  return localized(UNRESOLVED_REASONS, props.reasonCode, props.args, fallback);
}

/** The name of a syntax feature of newer-syntax, in the display language; else the feature. */
export function newerSyntaxFeatureText(feature: NewerSyntaxFeature): string {
  return entryText(NEWER_SYNTAX_FEATURES, feature);
}

/** Why a file could not be read, in the display language; else the reason. */
export function unreadableReasonText(reason: UnreadableReason): string {
  return entryText(UNREADABLE_REASONS, reason);
}

/** Why Git gives no diff base, in the display language; else the reason. */
export function gitUnavailableReasonText(reason: GitUnavailableReason): string {
  return entryText(GIT_UNAVAILABLE_REASONS, reason);
}

/**
 * Why a repository gives no diff base, in the display language: the text of base-unavailable.
 * Throws for an unknown reason and for args without the value of their reason, where
 * diagnosticText() shows the message.
 */
export function baseUnavailableText(args: BaseUnavailableArgs): string {
  return entryOf(BASE_UNAVAILABLE_REASONS, args.reason, 'reason')(args);
}

/** Why the engine rejected the rules file's contents, in the display language; else the reason. */
export function rulesFileInvalidReasonText(reason: RulesFileInvalidReason): string {
  return entryText(RULES_FILE_INVALID_REASONS, reason);
}

/** The detail of a rules-file problem the host found, in the display language. */
export function rulesFileProblemText(problem: RulesFileProblem): string {
  return (RULES_FILE_PROBLEMS[problem.reason] as (problem: RulesFileProblem) => string)(problem);
}
