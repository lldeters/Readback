// Shared helpers of the webview's code tables (diagnostics.ts, unresolvedReasons.ts): each table
// maps every code of a schema enum to a function of the code's args that returns the text in the
// display language, and falls back to the engine's English text when the args do not fit.

/** One text function per code, typed by a mapping such as DiagnosticArgsByCode. */
export type Texts<ArgsByCode> = {
  readonly [Code in keyof ArgsByCode]: (args: ArgsByCode[Code]) => string;
};

/** A value the schema requires for the args' reason; without it the English text is shown. */
export function present<Value>(value: Value | undefined, name: string): Value {
  if (value === undefined) {
    throw new TypeError(`${name} is missing`);
  }
  return value;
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
  const text = table[code as keyof ArgsByCode] as (args: unknown) => string;
  try {
    return text(args ?? {});
  } catch {
    return fallback;
  }
}
