// The host's descriptions of the built-in side-effect rules and detectors (P1-011, ADR 014), for the
// host views that show side effects (the sidebar, WP19). The engine sends SideEffect.rule with the
// rule's English SideEffect.description; a built-in rule's description comes from this table in
// the display language, a rule of the user's rules file keeps its own. The webview has the same
// table with the same wording (webview/src/l10n/sideEffectRules.ts); test/repo/l10nCodes.test.ts
// compares both with engine/tests/snapshots/rules/builtin-rule-ids.json and with each other.
import * as vscode from 'vscode';
import { entryOf } from '../shared/localized';

const SIDE_EFFECT_RULES: Readonly<Record<string, () => string>> = {
  'argument-mutation.parameter': () =>
    vscode.l10n.t('Changes an object that the caller passes as an argument.'),
  'database.connect': () => vscode.l10n.t('Opens a database connection.'),
  'database.execute-methods': () =>
    vscode.l10n.t('Runs a statement through a database connection, cursor or session.'),
  'database.transaction-methods': () =>
    vscode.l10n.t('Commits or rolls back a database transaction.'),
  'environment.variables': () => vscode.l10n.t('Changes the environment variables of the process.'),
  'environment.working-directory': () =>
    vscode.l10n.t('Changes the current working directory of the process.'),
  'file.open': () => vscode.l10n.t('Opens a file.'),
  'file.os-changes': () =>
    vscode.l10n.t('Creates, changes or removes files or directories through the os module.'),
  'file.path-methods': () =>
    vscode.l10n.t(
      'Reads or changes a file or directory through a path object, such as a pathlib.Path.',
    ),
  'file.shutil': () => vscode.l10n.t('Copies, moves or removes files or directories with shutil.'),
  'file.temporary': () => vscode.l10n.t('Creates a temporary file or directory.'),
  'global-state.global-assignment': () =>
    vscode.l10n.t('Assigns a module-level variable that the function declares global.'),
  'global-state.interpreter': () =>
    vscode.l10n.t(
      'Changes state of the whole interpreter, such as sys.path, sys.modules, the random seed, signal handlers or warning filters.',
    ),
  'global-state.module-mutation': () =>
    vscode.l10n.t('Changes a module-level variable or an attribute of a module.'),
  'logging.logger-methods': () => vscode.l10n.t('Writes a log record through a logger.'),
  'logging.module-functions': () =>
    vscode.l10n.t('Writes a log record through the root logger of the logging module.'),
  'logging.warnings': () => vscode.l10n.t('Issues a warning through the warnings module.'),
  'network.http-functions': () => vscode.l10n.t('Sends an HTTP request.'),
  'network.http-verbs': () => vscode.l10n.t('Sends an HTTP request through a client or session.'),
  'network.request-methods': () =>
    vscode.l10n.t('Sends a request through the request() method of a client or session.'),
  'network.sockets': () =>
    vscode.l10n.t('Opens a socket or a network connection, or looks up a host name.'),
  'output.input': () =>
    vscode.l10n.t("Writes a prompt to the console and reads the user's answer."),
  'output.pprint': () => vscode.l10n.t('Writes to standard output with pprint.'),
  'output.print': () => vscode.l10n.t('Writes to standard output with print().'),
  'output.std-streams': () =>
    vscode.l10n.t('Writes to standard output or standard error through sys.stdout or sys.stderr.'),
  'subprocess.module-functions': () =>
    vscode.l10n.t('Starts a child process through subprocess or asyncio.'),
  'subprocess.os-functions': () =>
    vscode.l10n.t('Starts, replaces or signals a process through the os module.'),
  'write.write-methods': () =>
    vscode.l10n.t(
      'Writes through the write() method of an object of unknown type, such as a file or a stream.',
    ),
};

/**
 * What a side-effect rule finds, in the display language: the built-in rule's text, else the
 * description the engine sent (a rule of the user's rules file, or a rule of a newer engine). The
 * rule id arrives unchecked, so only the table's own keys count.
 */
export function sideEffectRuleText(
  rule: unknown,
  description: string | undefined,
): string | undefined {
  let text: () => string;
  try {
    text = entryOf(SIDE_EFFECT_RULES, rule, 'rule');
  } catch {
    return description;
  }
  return text();
}
