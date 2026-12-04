// Turns errors and browser reports into short plain text for messages to the host, and makes
// text from analyzed code safe to display.

/**
 * Longest text the page sends in a report. The host rejects texts above 2000 UTF-16 code units
 * (src/shared/webviewProtocol.ts); data: URIs and stack traces can be far longer.
 */
export const MAX_REPORTED_LENGTH = 1000;

/** Shortens text to at most `max` code units, marking the cut with an ellipsis. */
export function truncate(text: string, max = MAX_REPORTED_LENGTH): string {
  if (text.length <= max) {
    return text;
  }
  let end = max - 1;
  // Never keep only the first half of a surrogate pair.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return `${text.slice(0, end)}…`;
}

/** A one-line description of a thrown value. */
export function describeError(error: unknown): string {
  if (error instanceof Error) {
    return error.message === '' ? error.name : `${error.name}: ${error.message}`;
  }
  switch (typeof error) {
    case 'string':
      return error;
    case 'number':
    case 'boolean':
    case 'bigint':
    case 'symbol':
    case 'undefined':
      return String(error);
    default:
      return describeObject(error);
  }
}

function describeObject(value: unknown): string {
  try {
    // Typed as string, but undefined for functions and for objects whose toJSON returns nothing.
    const json: unknown = JSON.stringify(value);
    return typeof json === 'string' ? json : 'Unknown error';
  } catch {
    // Cyclic or otherwise unserializable.
    return 'Unknown error';
  }
}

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
