// Helpers of the code tables of host and webview (src/views/diagnosticText.ts with vscode.l10n,
// webview/src/l10n/diagnostics.ts and unresolvedReasons.ts with @vscode/l10n): each table maps
// every code of a schema enum to a function of the code's args that returns the text in the
// display language, and falls back to the engine's English text when the args do not fit. The
// args arrive unchecked (engine output, which the host also passes on to the webview), so every
// text function checks each value it shows with the helpers below; a value that does not match
// the schema throws, and the English text is shown instead of a text with a gap, a placeholder or
// "[object Object]". The module imports neither vscode nor @vscode/l10n.

/** One text function per code, typed by a mapping such as DiagnosticArgsByCode. */
export type Texts<ArgsByCode> = {
  readonly [Code in keyof ArgsByCode]: (args: ArgsByCode[Code]) => string;
};

/** A string the schema requires for a placeholder. */
export function stringArg(value: unknown, name: string): string {
  if (typeof value !== 'string') {
    throw new TypeError(`${name} is not a string`);
  }
  return value;
}

/** A number the schema requires for a placeholder. */
export function numberArg(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${name} is not a number`);
  }
  return value;
}

/** A list of strings the schema requires, such as base-unavailable's candidates. */
export function stringsArg(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string')) {
    throw new TypeError(`${name} is not a list of strings`);
  }
  return value;
}

/**
 * The entry of a nested table for a key from the args (a reason, a feature, a cycle kind): only
 * the table's own keys count, so that 'toString' or 'constructor' do not reach Object.prototype.
 */
export function entryOf<Entry>(
  table: Readonly<Record<string, Entry>>,
  key: unknown,
  name: string,
): Entry {
  if (typeof key !== 'string' || !Object.hasOwn(table, key)) {
    throw new TypeError(`${name} is unknown`);
  }
  return table[key] as Entry;
}

/**
 * The text of a code: the fallback for a code the table lacks (a newer engine) and for args that
 * do not match the schema, which the host passes on unchecked.
 */
export function localized<ArgsByCode>(
  table: Texts<ArgsByCode>,
  code: unknown,
  args: unknown,
  fallback: string,
): string {
  if (typeof code !== 'string' || !Object.hasOwn(table, code)) {
    return fallback;
  }
  const text = table[code as keyof ArgsByCode] as (args: unknown) => unknown;
  try {
    const result = text(args ?? {});
    return typeof result === 'string' ? result : fallback;
  } catch {
    return fallback;
  }
}
