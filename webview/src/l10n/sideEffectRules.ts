// The webview's descriptions of the built-in side-effect rules and detectors (P1-011, ADR 014). The
// engine sends SideEffect.rule with the rule's English SideEffect.description; a built-in rule's
// description comes from this table in the display language, a rule of the user's rules file keeps
// its own. The ids are those of engine/tests/snapshots/rules/builtin-rule-ids.json, which
// test/repo/l10nCodes.test.ts compares with this table, with English and German texts for each.
import * as l10n from '@vscode/l10n';

const SIDE_EFFECT_RULES: Readonly<Record<string, () => string>> = {
  'argument-mutation.parameter': () =>
    l10n.t('Changes an object that the caller passes as an argument.'),
  'database.connect': () => l10n.t('Opens a database connection.'),
  'database.execute-methods': () =>
    l10n.t('Runs a statement through a database connection, cursor or session.'),
  'database.transaction-methods': () => l10n.t('Commits or rolls back a database transaction.'),
  'environment.variables': () => l10n.t('Changes the environment variables of the process.'),
  'environment.working-directory': () =>
    l10n.t('Changes the current working directory of the process.'),
  'file.open': () => l10n.t('Opens a file.'),
  'file.os-changes': () =>
    l10n.t('Creates, changes or removes files or directories through the os module.'),
  'file.path-methods': () =>
    l10n.t('Reads or changes a file or directory through a path object, such as a pathlib.Path.'),
  'file.shutil': () => l10n.t('Copies, moves or removes files or directories with shutil.'),
  'file.temporary': () => l10n.t('Creates a temporary file or directory.'),
  'global-state.global-assignment': () =>
    l10n.t('Assigns a module-level variable that the function declares global.'),
  'global-state.interpreter': () =>
    l10n.t(
      'Changes state of the whole interpreter, such as sys.path, sys.modules, the random seed, signal handlers or warning filters.',
    ),
  'global-state.module-mutation': () =>
    l10n.t('Changes a module-level variable or an attribute of a module.'),
  'logging.logger-methods': () => l10n.t('Writes a log record through a logger.'),
  'logging.module-functions': () =>
    l10n.t('Writes a log record through the root logger of the logging module.'),
  'logging.warnings': () => l10n.t('Issues a warning through the warnings module.'),
  'network.http-functions': () => l10n.t('Sends an HTTP request.'),
  'network.http-verbs': () => l10n.t('Sends an HTTP request through a client or session.'),
  'network.request-methods': () =>
    l10n.t('Sends a request through the request() method of a client or session.'),
  'network.sockets': () =>
    l10n.t('Opens a socket or a network connection, or looks up a host name.'),
  'output.input': () => l10n.t("Writes a prompt to the console and reads the user's answer."),
  'output.pprint': () => l10n.t('Writes to standard output with pprint.'),
  'output.print': () => l10n.t('Writes to standard output with print().'),
  'output.std-streams': () =>
    l10n.t('Writes to standard output or standard error through sys.stdout or sys.stderr.'),
  'subprocess.module-functions': () =>
    l10n.t('Starts a child process through subprocess or asyncio.'),
  'subprocess.os-functions': () =>
    l10n.t('Starts, replaces or signals a process through the os module.'),
  'write.write-methods': () =>
    l10n.t(
      'Writes through the write() method of an object of unknown type, such as a file or a stream.',
    ),
};

/**
 * What a side-effect rule finds, in the display language: the built-in rule's text, else the
 * description the engine sent (a rule of the user's rules file, or a rule of a newer engine).
 */
export function sideEffectRuleText(
  rule: unknown,
  description: string | undefined,
): string | undefined {
  return typeof rule === 'string' && Object.hasOwn(SIDE_EFFECT_RULES, rule)
    ? SIDE_EFFECT_RULES[rule]?.()
    : description;
}
