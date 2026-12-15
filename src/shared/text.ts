// Text helpers that the host and the webview share: making text from analyzed code safe to
// display, a symbol id's name, the file a diagnostic names relative to its workspace folder, and
// counts in the display language's digits. Neither vscode nor the DOM: the host passes
// vscode.env.language, the page its <html lang>.

/**
 * The bidirectional control characters: the Arabic letter mark, the left-to-right and
 * right-to-left marks, the embeddings and overrides, and the isolates. In a string literal or a
 * comment they reorder how a label reads (Trojan Source, CVE-2021-42574).
 */
const BIDI_CONTROLS = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const HAS_BIDI_CONTROL = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/;

/** Whether `text` holds a bidirectional control character. */
export function hasBidiControl(text: string): boolean {
  return HAS_BIDI_CONTROL.test(text);
}

/**
 * `text` with every bidirectional control character as a visible escape (⟨U+202E⟩), as VS Code's
 * editor highlights them, so a label of analyzed code reads in the order of its source.
 */
export function escapeBidi(text: string): string {
  return text.replace(
    BIDI_CONTROLS,
    (character) =>
      `⟨U+${(character.codePointAt(0) ?? 0).toString(16).toUpperCase().padStart(4, '0')}⟩`,
  );
}

/**
 * A notification's text with names from the workspace in it (a file name, an engine's error
 * message, a setting's value): bidi controls escaped, and every '](' broken with a zero-width
 * space. VS Code renders '[label](command:…)', '(https://…)' and '(file:…)' in an extension's
 * notification as a link that runs the command with its arguments when clicked, so a file named
 * '[Fix it](command:…).py' would otherwise put a link that seems to come from Hearback into it.
 * Modal dialogs and the status bar render no links.
 */
export function notificationText(text: string): string {
  return escapeBidi(text).replaceAll('](', ']\u200B(');
}

/**
 * A symbol id's dotted name for a message: without its scheme ('py:') and without the suffix that
 * keeps a file or a kind apart (ADR 013: '~<path>', '~<kind>'). py:shop.Special.run~shop.py reads
 * shop.Special.run. Identifiers contain no '~'.
 */
export function symbolName(id: string): string {
  const plain = id.split('~', 1)[0] ?? id;
  return plain.startsWith('py:') ? plain.slice('py:'.length) : plain;
}

/** Windows paths: a drive letter or a UNC prefix. */
const WINDOWS_PATH = /^(?:[a-zA-Z]:[\\/]|\\\\)/;

/**
 * A file's path relative to the workspace folder `root`, with the file's own separators, or the
 * whole path when the file lies outside it (or `root` is empty: no folder). Windows paths compare
 * without regard to case and separators, as their file systems do.
 */
export function relativePath(file: string, root: string): string {
  const folder = root.replace(/[\\/]+$/, '');
  if (root === '' || file.length <= folder.length + 1) {
    return file;
  }
  const windows = WINDOWS_PATH.test(root);
  const head = file.slice(0, folder.length);
  const separator = file.charAt(folder.length);
  const inside = windows
    ? head.replaceAll('\\', '/').toLowerCase() === folder.replaceAll('\\', '/').toLowerCase() &&
      (separator === '/' || separator === '\\')
    : head === folder && separator === '/';
  return inside ? file.slice(folder.length + 1) : file;
}

/**
 * A count in the digits and grouping of a language (2,000,000; in German 2.000.000), English for
 * an empty language and the plain digits for a tag that Intl does not accept.
 */
export function countIn(language: string, value: number): string {
  try {
    return new Intl.NumberFormat(language === '' ? 'en' : language).format(value);
  } catch {
    return String(value);
  }
}

/**
 * The file a diagnostic concerns: Diagnostic.file for a whole file, else its range's file; checked,
 * since diagnostics come from the engine unchecked.
 */
export function diagnosticFile(diagnostic: {
  readonly file?: unknown;
  readonly range?: unknown;
}): string | undefined {
  if (typeof diagnostic.file === 'string' && diagnostic.file !== '') {
    return diagnostic.file;
  }
  const range = diagnostic.range;
  const file: unknown =
    typeof range === 'object' && range !== null
      ? (range as { readonly file?: unknown }).file
      : undefined;
  return typeof file === 'string' && file !== '' ? file : undefined;
}
