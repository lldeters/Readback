// A reader for the YAML that the GitHub workflows use, so that workflows.test.ts can check their
// structure without a YAML dependency: block mappings and sequences, plain and quoted scalars,
// literal and folded block scalars, one-line flow sequences and flow mappings, and comments.
// Everything else (anchors, aliases, tags, multi-line plain or quoted scalars, several
// documents) throws, so that a workflow cannot slip past the checks in a form they do not read.
// Scalars stay strings; an empty value is null.

export type YamlValue = string | null | YamlValue[] | { [key: string]: YamlValue };

class YamlSubsetError extends Error {}

interface Line {
  readonly number: number;
  readonly indent: number;
  /** The text after the indentation, without a trailing comment. */
  readonly text: string;
  /** The text after the indentation, as written (for block scalars). */
  readonly raw: string;
}

/** The text without a comment: '#' at the start or after a space, outside quotes. */
function withoutComment(text: string): string {
  let quote: string | undefined;
  for (let index = 0; index < text.length; index++) {
    const char = text[index];
    if (quote !== undefined) {
      if (char === quote) {
        quote = undefined;
      }
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === '#' && (index === 0 || /\s/.test(text[index - 1] ?? ''))) {
      return text.slice(0, index).trimEnd();
    }
  }
  return text.trimEnd();
}

function unquote(text: string, line: number): string {
  if (text.startsWith("'")) {
    if (!/^'(?:[^']|'')*'$/.test(text)) {
      throw new YamlSubsetError(`line ${String(line)}: unterminated single-quoted scalar`);
    }
    return text.slice(1, -1).replaceAll("''", "'");
  }
  if (text.startsWith('"')) {
    if (!/^"(?:[^"\\]|\\.)*"$/.test(text)) {
      throw new YamlSubsetError(`line ${String(line)}: unterminated double-quoted scalar`);
    }
    return JSON.parse(text) as string;
  }
  return text;
}

/** Splits a flow collection's inside at top-level commas. */
function splitFlow(inside: string): string[] {
  const parts: string[] = [];
  let quote: string | undefined;
  let start = 0;
  for (let index = 0; index < inside.length; index++) {
    const char = inside[index];
    if (quote !== undefined) {
      quote = char === quote ? undefined : quote;
    } else if (char === "'" || char === '"') {
      quote = char;
    } else if (char === ',') {
      parts.push(inside.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(inside.slice(start).trim());
  return parts.filter((part) => part !== '');
}

function scalar(text: string, line: number): YamlValue {
  if (text === '' || text === '~' || text === 'null') {
    return null;
  }
  if (/^[&*!%@`|>]/.test(text)) {
    throw new YamlSubsetError(`line ${String(line)}: unsupported value ${text}`);
  }
  if (text.startsWith('[')) {
    if (!text.endsWith(']') || /[[\]{}]/.test(text.slice(1, -1))) {
      throw new YamlSubsetError(`line ${String(line)}: only one-line flat flow sequences`);
    }
    return splitFlow(text.slice(1, -1)).map((item) => scalar(item, line));
  }
  if (text.startsWith('{')) {
    if (!text.endsWith('}') || /[[\]{}]/.test(text.slice(1, -1))) {
      throw new YamlSubsetError(`line ${String(line)}: only one-line flat flow mappings`);
    }
    const mapping: Record<string, YamlValue> = {};
    for (const entry of splitFlow(text.slice(1, -1))) {
      const match = /^([^:]+):\s*(.*)$/.exec(entry);
      if (!match) {
        throw new YamlSubsetError(`line ${String(line)}: cannot read ${entry}`);
      }
      mapping[unquote((match[1] ?? '').trim(), line)] = scalar((match[2] ?? '').trim(), line);
    }
    return mapping;
  }
  return unquote(text, line);
}

const KEY =
  /^(?:'((?:[^']|'')*)'|"((?:[^"\\]|\\.)*)"|([^\s'"#\-[{][^:#]*?|-[^\s:#][^:#]*?))\s*:(?:\s+(.*))?$/;

class Reader {
  private readonly lines: Line[];
  private position = 0;

  constructor(text: string) {
    if (text.includes('\t')) {
      const line = text.slice(0, text.indexOf('\t')).split('\n').length;
      throw new YamlSubsetError(`line ${String(line)}: tabs are not supported`);
    }
    this.lines = text.split(/\r?\n/).map((raw, index) => {
      const indent = raw.length - raw.trimStart().length;
      return {
        number: index + 1,
        indent,
        raw: raw.slice(indent),
        text: withoutComment(raw.slice(indent)),
      };
    });
  }

  read(): YamlValue {
    this.skipBlank();
    const first = this.lines[this.position];
    if (first === undefined) {
      return null;
    }
    if (first.text === '---' || first.text.startsWith('--- ')) {
      throw new YamlSubsetError(`line ${String(first.number)}: document markers are not supported`);
    }
    const value = this.block(first.indent);
    this.skipBlank();
    const rest = this.lines[this.position];
    if (rest !== undefined) {
      throw new YamlSubsetError(`line ${String(rest.number)}: unexpected indentation`);
    }
    return value;
  }

  private skipBlank(): void {
    while (this.lines[this.position]?.text === '') {
      this.position++;
    }
  }

  private block(indent: number): YamlValue {
    this.skipBlank();
    const line = this.lines[this.position];
    if (line === undefined || line.indent < indent) {
      return null;
    }
    return line.text === '-' || line.text.startsWith('- ')
      ? this.sequence(line.indent)
      : this.mapping(line.indent);
  }

  private sequence(indent: number): YamlValue[] {
    const items: YamlValue[] = [];
    for (;;) {
      this.skipBlank();
      const line = this.lines[this.position];
      if (line?.indent !== indent || !/^-(\s|$)/.test(line.text)) {
        if (line !== undefined && line.indent > indent) {
          throw new YamlSubsetError(`line ${String(line.number)}: unexpected indentation`);
        }
        return items;
      }
      const rest = line.text.slice(1).trimStart();
      const offset = line.text.length - rest.length;
      if (rest === '') {
        this.position++;
        items.push(this.block(indent + 1));
      } else if (KEY.test(rest)) {
        // A mapping that starts on the item's line: read it as if the dash were a space.
        this.lines[this.position] = {
          number: line.number,
          indent: indent + offset,
          text: rest,
          raw: line.raw.slice(offset),
        };
        items.push(this.mapping(indent + offset));
      } else {
        this.position++;
        items.push(this.value(rest, line, indent));
      }
    }
  }

  private mapping(indent: number): Record<string, YamlValue> {
    const mapping: Record<string, YamlValue> = {};
    for (;;) {
      this.skipBlank();
      const line = this.lines[this.position];
      if (line === undefined || line.indent < indent) {
        return mapping;
      }
      if (line.indent > indent) {
        throw new YamlSubsetError(`line ${String(line.number)}: unexpected indentation`);
      }
      if (/^-(\s|$)/.test(line.text)) {
        return mapping;
      }
      const match = KEY.exec(line.text);
      if (!match) {
        throw new YamlSubsetError(`line ${String(line.number)}: expected "key: value"`);
      }
      const key =
        match[1] !== undefined
          ? match[1].replaceAll("''", "'")
          : match[2] !== undefined
            ? (JSON.parse(`"${match[2]}"`) as string)
            : (match[3] ?? '').trim();
      if (Object.hasOwn(mapping, key)) {
        throw new YamlSubsetError(`line ${String(line.number)}: duplicate key ${key}`);
      }
      this.position++;
      const rest = (match[4] ?? '').trim();
      if (rest === '') {
        this.skipBlank();
        const next = this.lines[this.position];
        const nested =
          next !== undefined &&
          (next.indent > indent || (next.indent === indent && /^-(\s|$)/.test(next.text)));
        mapping[key] = nested ? this.block(next.indent) : null;
      } else {
        mapping[key] = this.value(rest, line, indent);
      }
    }
  }

  /** A value written after "key:" or "- ", block scalars included. */
  private value(text: string, line: Line, indent: number): YamlValue {
    const header = /^([|>])([+-]?)$/.exec(text);
    if (!header) {
      const next = this.lines[this.position];
      if (next !== undefined && next.text !== '' && next.indent > indent) {
        throw new YamlSubsetError(
          `line ${String(next.number)}: multi-line plain or quoted scalars are not supported`,
        );
      }
      return scalar(text, line.number);
    }
    const body: Line[] = [];
    while (this.position < this.lines.length) {
      const next = this.lines[this.position];
      if (next === undefined || (next.raw !== '' && next.indent <= indent)) {
        break;
      }
      body.push(next);
      this.position++;
    }
    while (body.length > 0 && body.at(-1)?.raw === '') {
      body.pop();
    }
    const content = body.filter((part) => part.raw !== '');
    const blockIndent = Math.min(...content.map((part) => part.indent));
    const texts = body.map((part) =>
      part.raw === '' ? '' : ' '.repeat(part.indent - blockIndent) + part.raw,
    );
    const joined =
      header[1] === '|'
        ? texts.join('\n')
        : texts.reduce(
            (all, part) => (all === '' ? part : part === '' ? `${all}\n` : `${all} ${part}`),
            '',
          );
    return header[2] === '-' ? joined : `${joined}\n`;
  }
}

/** Reads a workflow file; throws on YAML outside the subset. */
export function readYaml(text: string): YamlValue {
  return new Reader(text).read();
}

export function isMapping(value: YamlValue | undefined): value is Record<string, YamlValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
