// The webview's texts for every DiagnosticCode (D24, P1-036): the engine's codes and the host's
// own (git-unavailable, base-unavailable, files-capped, symbol-replaced), with the syntax features
// of newer-syntax and the other reason sets their args name, such as the engine's reasons of
// rules-file-invalid.
// The host keeps the same texts for its tree messages and notifications
// (src/views/diagnosticText.ts, vscode.l10n.t); both tables are typed by the schema's mappings, so
// a code or argument the schema renames or adds fails the typecheck, and
// test/repo/l10nCodes.test.ts checks the placeholders and the German bundle. The host shortens
// the values in base-unavailable's args before it sends them (one line, 80 characters), so they
// are shown as they come. Every value is checked against the schema (src/shared/localized.ts):
// args that do not fit show the English message.
import * as l10n from '@vscode/l10n';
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
} from '../../../src/shared/generated/graph';
import {
  entryOf,
  localized,
  numberArg,
  stringArg,
  stringsArg,
  type Texts,
} from '../../../src/shared/localized';
import { countIn, symbolName } from '../../../src/shared/text';
import { escapeBidi } from '../text';

/**
 * A count in the digits and grouping of the page's language (the host sets <html lang> to VS Code's
 * display language), English when the page names none.
 */
export function countText(value: number): string {
  return countIn(typeof document === 'undefined' ? '' : document.documentElement.lang, value);
}

/** The syntax features of newer-syntax; the names keep Python's keywords and the PEP numbers. */
const NEWER_SYNTAX_FEATURES: Readonly<Record<NewerSyntaxFeature, () => string>> = {
  'except-star': () => l10n.t('except* (PEP 654)'),
  'variadic-generics': () => l10n.t('variadic generics (PEP 646)'),
  'type-aliases': () => l10n.t('type aliases (PEP 695)'),
  'type-parameters': () => l10n.t('type parameters (PEP 695)'),
  'f-string-syntax': () => l10n.t('f-strings (PEP 701)'),
  'type-parameter-defaults': () => l10n.t('type parameter defaults (PEP 696)'),
  'except-without-parentheses': () => l10n.t('except without parentheses (PEP 758)'),
  'template-strings': () => l10n.t('template strings (PEP 750)'),
  'lazy-imports': () => l10n.t('lazy imports (PEP 810)'),
  'comprehension-unpacking': () => l10n.t('unpacking in comprehensions (PEP 798)'),
};

const UNREADABLE_REASONS: Readonly<Record<UnreadableReason, () => string>> = {
  notRegular: () => l10n.t('it is not a regular file'),
  notFound: () => l10n.t('it does not exist'),
  accessDenied: () => l10n.t('access was denied'),
  decodeFailed: () => l10n.t('its bytes do not match its encoding'),
  readFailed: () => l10n.t('a file system error occurred'),
};

const GIT_UNAVAILABLE_REASONS: Readonly<Record<GitUnavailableReason, () => string>> = {
  untrusted: () => l10n.t('Git does not run in Restricted Mode'),
  extensionDisabled: () => l10n.t('the Git extension is disabled'),
  gitDisabled: () => l10n.t('Git is turned off (git.enabled)'),
  gitMissing: () => l10n.t('no Git executable was found'),
  noRepository: () => l10n.t('the file is in no Git repository'),
  notOpened: () => l10n.t('its Git repository is not opened'),
};

/**
 * Why the engine rejected the contents of the side-effect rules file: the detail of
 * rules-file-invalid when its args carry a reason, in place of the engine's English detail. The
 * texts are the host's (src/views/diagnosticText.ts). The host's own problems with the file come
 * with a detail it localized already and no reason.
 */
const RULES_FILE_INVALID_REASONS: Readonly<Record<RulesFileInvalidReason, () => string>> = {
  invalidJson: () => l10n.t('It is not valid JSON.'),
  schemaViolation: () => l10n.t('It does not match the schema of side-effect rules files.'),
  duplicateRule: () => l10n.t('Its id is already the id of another rule or a built-in rule.'),
  unknownRule: () => l10n.t('Its disable list names an id that no built-in rule has.'),
};

/** Why a repository gives no diff base: the whole text of base-unavailable, one per reason. */
const BASE_UNAVAILABLE_REASONS: Readonly<
  Record<BaseUnavailableReason, (args: BaseUnavailableArgs) => string>
> = {
  noCommit: () => l10n.t('Changes are not shown: the repository has no commits yet.'),
  invalidMainBranch: ({ value }) =>
    l10n.t(
      'Changes are not shown: "{value}" is not a valid branch name (hearback.diff.mainBranch).',
      { value: stringArg(value, 'value') },
    ),
  mainBranchNotFound: ({ mainBranch }) =>
    l10n.t(
      'Changes are not shown: the main branch "{mainBranch}" was not found or has no history in common with HEAD (hearback.diff.mainBranch).',
      { mainBranch: stringArg(mainBranch, 'mainBranch') },
    ),
  noMainBranch: ({ candidates }) =>
    l10n.t(
      'Changes are not shown: none of {candidates} has a history in common with HEAD. Set hearback.diff.mainBranch.',
      { candidates: stringsArg(candidates, 'candidates').join(', ') },
    ),
};

const IMPORT_CYCLES: Readonly<
  Record<CycleKind, (args: DiagnosticArgsByCode['import-cycle']) => string>
> = {
  hard: ({ count, modules }) =>
    l10n.t('Import cycle of {count} modules: {modules}', {
      count: numberArg(count, 'count'),
      modules: stringArg(modules, 'modules'),
    }),
  soft: ({ count, modules }) =>
    l10n.t('Import cycle of {count} modules through deferred or type-only imports: {modules}', {
      count: numberArg(count, 'count'),
      modules: stringArg(modules, 'modules'),
    }),
};

const DIAGNOSTICS: Texts<DiagnosticArgsByCode> = {
  'syntax-error': ({ detail }) =>
    l10n.t('Syntax error: {detail}', { detail: stringArg(detail, 'detail') }),
  'newer-syntax': ({ feature, requiredVersion, runningVersion }) =>
    l10n.t(
      'This file uses {feature}, which needs Python {requiredVersion}; the engine runs Python {runningVersion}.',
      {
        feature: entryOf(NEWER_SYNTAX_FEATURES, feature, 'feature')(),
        requiredVersion: stringArg(requiredVersion, 'requiredVersion'),
        runningVersion: stringArg(runningVersion, 'runningVersion'),
      },
    ),
  'base-syntax-error': ({ detail }) =>
    l10n.t('The base version has a syntax error, so its changes cannot be shown: {detail}', {
      detail: stringArg(detail, 'detail'),
    }),
  'self-unused': ({ method }) =>
    l10n.t('{method} does not use self.', { method: stringArg(method, 'method') }),
  'attribute-outside-init': ({ attribute, method }) =>
    l10n.t(
      'The instance attribute {attribute} is first assigned in {method}, outside the initializer.',
      { attribute: stringArg(attribute, 'attribute'), method: stringArg(method, 'method') },
    ),
  'mro-conflict': ({ className }) =>
    l10n.t('The bases of {className} allow no consistent method resolution order.', {
      className: stringArg(className, 'className'),
    }),
  'duplicate-definition': ({ name }) =>
    l10n.t('{name} is defined more than once in the same scope.', {
      name: stringArg(name, 'name'),
    }),
  'import-cycle': (args) => entryOf(IMPORT_CYCLES, args.kind, 'kind')(args),
  'rules-file-invalid': ({ path, detail: english, reason, rule }) => {
    const detail =
      reason === undefined
        ? stringArg(english, 'detail')
        : entryOf(RULES_FILE_INVALID_REASONS, reason, 'reason')();
    return rule === undefined
      ? l10n.t(
          'The side-effect rules file {path} cannot be used: {detail} The built-in rules still apply.',
          { path: stringArg(path, 'path'), detail },
        )
      : l10n.t(
          'Rule {rule} of the side-effect rules file {path} is invalid: {detail} The built-in rules still apply.',
          { rule: numberArg(rule, 'rule'), path: stringArg(path, 'path'), detail },
        );
  },
  'graph-truncated': ({ limit, edges }) =>
    edges === undefined
      ? l10n.t('The graph was cut off at {limit} nodes.', { limit: numberArg(limit, 'limit') })
      : l10n.t('The graph was cut off at {edges} edges, before it reached {limit} nodes.', {
          edges: numberArg(edges, 'edges'),
          limit: numberArg(limit, 'limit'),
        }),
  'file-too-large': ({ size, limit }) =>
    // Byte counts in the display language's digit grouping: 2,000,000, in German 2.000.000.
    l10n.t('The file has {size} bytes, more than the limit of {limit} bytes, and was skipped.', {
      size: countText(numberArg(size, 'size')),
      limit: countText(numberArg(limit, 'limit')),
    }),
  'file-unreadable': ({ reason }) =>
    l10n.t('The file could not be read: {reason}.', {
      reason: entryOf(UNREADABLE_REASONS, reason, 'reason')(),
    }),
  'symbol-not-found': ({ symbol }) =>
    symbol === undefined
      ? l10n.t('There is no suitable class or function at this position.')
      : l10n.t('The symbol {symbol} was not found.', { symbol: stringArg(symbol, 'symbol') }),
  'jedi-unavailable': ({ detail }) =>
    l10n.t('Jedi failed, so the call graph is built without it: {detail}', {
      detail: stringArg(detail, 'detail'),
    }),
  'jedi-budget-exceeded': ({ budgetMs, skipped }) =>
    l10n.t("Jedi's time budget of {budgetMs} ms ran out; call sites left unresolved: {skipped}.", {
      budgetMs: numberArg(budgetMs, 'budgetMs'),
      skipped: numberArg(skipped, 'skipped'),
    }),
  'changes-partial': ({ files }) =>
    // Changed files whose base was left out, or files of a nested repository without a base,
    // whose status is unknown: files, like the host's text.
    l10n.t('Change information is missing for {files} files.', {
      files: numberArg(files, 'files'),
    }),
  'git-unavailable': ({ reason }) =>
    l10n.t('Change detection is unavailable: {reason}.', {
      reason: entryOf(GIT_UNAVAILABLE_REASONS, reason, 'reason')(),
    }),
  'base-unavailable': (args) => entryOf(BASE_UNAVAILABLE_REASONS, args.reason, 'reason')(args),
  'files-capped': (args) => {
    const root = stringArg(args.root, 'root');
    const limit = numberArg(args.limit, 'limit');
    const total = numberArg(args.total, 'total');
    if (args.searchLimited !== true) {
      return l10n.t('Only the first {limit} of the {total} Python files in {root} are analyzed.', {
        limit,
        total,
        root,
      });
    }
    // The search stopped at its own limit: the folder may hold more files than it found, and
    // either the found ones exceed the limit too, or every one of them is analyzed.
    return total > limit
      ? l10n.t(
          'The folder {root} holds too many files to search them all; of the {total} Python files found, at most {limit} are analyzed.',
          { root, total, limit },
        )
      : l10n.t(
          'The folder {root} holds too many files to search them all; only the {total} Python files found are analyzed.',
          { root, total },
        );
  },
  'symbol-replaced': ({ symbol, shown }) =>
    l10n.t('"{symbol}" was not found; showing "{shown}", which is now at its place.', {
      symbol: symbolName(stringArg(symbol, 'symbol')),
      shown: symbolName(stringArg(shown, 'shown')),
    }),
};

/**
 * The codes that the engine also reports for a base version, with range.revision set: their text
 * then speaks of the base version, whose changes cannot be shown, not of the open file.
 */
const BASE_VERSION_DIAGNOSTICS: Texts<Pick<DiagnosticArgsByCode, 'newer-syntax'>> = {
  'newer-syntax': ({ feature, requiredVersion, runningVersion }) =>
    l10n.t(
      'The base version uses {feature}, which needs Python {requiredVersion}; the engine runs Python {runningVersion}, so its changes cannot be shown.',
      {
        feature: entryOf(NEWER_SYNTAX_FEATURES, feature, 'feature')(),
        requiredVersion: stringArg(requiredVersion, 'requiredVersion'),
        runningVersion: stringArg(runningVersion, 'runningVersion'),
      },
    ),
};

/** The diagnostic concerns a base version's text (range.revision), not the working file. */
export function inBaseVersion(diagnostic: Pick<Diagnostic, 'range'>): boolean {
  const revision: unknown = diagnostic.range?.revision;
  return typeof revision === 'string' && revision !== '';
}

/**
 * The diagnostic in the display language; the English message when the code is unknown or its
 * args do not match the schema.
 */
export function diagnosticText(
  diagnostic: Pick<Diagnostic, 'code' | 'args' | 'message' | 'range'>,
): string {
  const table =
    inBaseVersion(diagnostic) && Object.hasOwn(BASE_VERSION_DIAGNOSTICS, diagnostic.code)
      ? BASE_VERSION_DIAGNOSTICS
      : DIAGNOSTICS;
  // Args and messages can quote analyzed code (a syntax error's detail, a symbol).
  return escapeBidi(localized(table, diagnostic.code, diagnostic.args, diagnostic.message));
}

/** The name of a syntax feature of newer-syntax, in the display language; else the feature. */
export function newerSyntaxFeatureText(feature: NewerSyntaxFeature): string {
  return Object.hasOwn(NEWER_SYNTAX_FEATURES, feature) ? NEWER_SYNTAX_FEATURES[feature]() : feature;
}

/** Why Git gives no diff base, in the display language (the banner's reason); else the reason. */
export function gitUnavailableReasonText(reason: GitUnavailableReason): string {
  return Object.hasOwn(GIT_UNAVAILABLE_REASONS, reason)
    ? GIT_UNAVAILABLE_REASONS[reason]()
    : reason;
}
