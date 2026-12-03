// The definitions of a Python file without the engine: its classes, functions, methods and
// properties, with qualified names and ranges, for the Quick Picks of the Show commands and the
// CodeLenses (P1-089, D10, D22, D23). vscode-free.
//
// The engine's symbols (engine/hearback_engine/python_analysis/symbols.py, ADR 013) are the
// reference: pythonDefinitions.test.ts compares the scanner with the symbols that
// engine/tests/test_scanner_expectations.py pins for the fixtures in
// engine/tests/fixtures/python/scanner/. Like the engine, the scanner
// - nests definitions by scope: one inside if, try, with, for, while or match belongs to the
//   enclosing class or function, and qualified names leave out <locals>;
// - folds @overload stubs into the implementation after them, and @property (also
//   functools.cached_property and abc.abstractproperty) with its .setter, .getter and .deleter
//   accessors into one property; decorators count through the module-level imports, so
//   @t.overload after 'import typing as t' folds;
// - numbers the earlier definitions of a name in one scope #1, #2 and so on, as the engine's ids;
// - starts a definition at the '@' of its first decorator, ends it with its last statement, and
//   selects its name as written; qualified names are NFKC-normalized, as Python normalizes
//   identifiers;
// - counts zero-based lines, split at CRLF, CR and LF only, and UTF-16 columns after a leading
//   byte order mark.
//
// It reads Python's lexical structure, not its grammar. A tokenizer follows strings (raw, bytes,
// triple-quoted, and f-strings and t-strings with replacement fields nested as PEP 701 allows),
// comments, brackets and backslash continuations across lines; the logical lines it finds are
// told apart by their first tokens, and their indentation gives the nesting.
//
// Where Python rejects a file, the engine has no definitions, while the scanner keeps going so
// that CodeLenses stay in place while the user types: a single-quoted string ends with its line,
// and brackets or a replacement field left open end at the next line that starts with def,
// async def or class. Two differences remain on files that Python accepts: a relative import
// that the engine cannot resolve (in a top-level module, or beyond the top-level package) still
// binds its names here, so @property after 'from . import property' makes a method where the
// engine falls back to the builtin and makes a property; and identifiers follow the Unicode
// tables of the JavaScript engine, not those of the interpreter.
//
// Time and memory grow linearly with the text, broken or hostile text included, and nothing
// recurses deeper than Python's limit of 200 nested brackets. Only the qualified names and local
// ids, which repeat the names of the enclosing scopes, can reach a total length of the nesting
// depth times the length of the text (Python accepts 99 nested definitions; broken text can nest
// deeper). The scanner sets no size limit of its own: its callers decide which texts to scan and
// how much of a name to show.
import type { NodeKind, Position } from '../shared/generated/graph';

/** The kinds of definitions, as the engine's symbols have them. */
export type PythonDefinitionKind = Extract<NodeKind, 'class' | 'function' | 'method' | 'property'>;

/** A span of a text: zero-based lines and UTF-16 code unit columns, the end exclusive. */
export interface TextSpan {
  readonly start: Position;
  readonly end: Position;
}

/** A definition, or several folded into one: overload stubs, or the accessors of a property. */
export interface PythonDefinition {
  /** 'function' for module-level and nested functions, 'method' for functions in a class body. */
  readonly kind: PythonDefinitionKind;
  /** The name as Python normalizes it (NFKC). */
  readonly name: string;
  /** The dotted names from the module down, without <locals>: Price.ranked.weight. */
  readonly qualname: string;
  /**
   * The engine's node id without its module, which is py:<module>.<localId>: the qualname, with
   * #1, #2 and so on after each earlier definition of a name in one scope.
   */
  readonly localId: string;
  /**
   * From the '@' of the first decorator, or the first keyword, to the end of the last statement:
   * the engine's Node.range. The CodeLens sits on its first line.
   */
  readonly range: TextSpan;
  /**
   * The name as written: the engine's Node.selectionRange, of the implementation of an
   * overloaded function and of the getter of a property. Its start is the position that analysis
   * requests send to target the definition.
   */
  readonly selectionRange: TextSpan;
}

/** The definitions of a Python text in the engine's order: each one followed by those in it. */
export function scanPythonDefinitions(text: string): PythonDefinition[] {
  const body = text.startsWith(BOM) ? text.slice(1) : text;
  const scanner = new Scanner(body.split(LINE_BREAK));
  const root = scanner.run();
  return new SymbolBuilder(scanner.imports).build(root);
}

/**
 * The innermost definition whose range contains a position (both ends included), among kinds if
 * given: the one that starts last, and of those the shortest, as the engine's
 * SymbolTable.innermost() picks it. A cursor on a decorator line finds its definition (D22).
 */
export function definitionAt(
  definitions: readonly PythonDefinition[],
  where: Position,
  kinds?: ReadonlySet<PythonDefinitionKind>,
): PythonDefinition | undefined {
  let best: PythonDefinition | undefined;
  for (const definition of definitions) {
    const { start, end } = definition.range;
    if (
      (kinds !== undefined && !kinds.has(definition.kind)) ||
      before(where, start) ||
      before(end, where)
    ) {
      continue;
    }
    if (
      best === undefined ||
      before(best.range.start, start) ||
      (!before(start, best.range.start) && before(end, best.range.end))
    ) {
      best = definition;
    }
  }
  return best;
}

const BOM = '\uFEFF';
// Python's tokenizer and VS Code end lines here only; form feed, U+2028 and the like do not.
const LINE_BREAK = /\r\n|\r|\n/;
const NAME = /[\p{XID_Start}_]\p{XID_Continue}*/uy;
const NUMBER = /\.?\d[\w.]*/y;
const NON_ASCII = /[\u0080-\uffff]/;
// A def, async def or class at the start of a line, which can never stand inside brackets or a
// replacement field: when it does, they were left open.
const DEFINITION_LINE = /^[ \t\f]*(?:async[ \t\f]+)?(?:def|class)[ \t\f]+[\p{XID_Start}_]/u;
// What can end the text of a string, or start or end a replacement field in it.
const PLAIN_DOUBLE = /["\\]/g;
const PLAIN_SINGLE = /['\\]/g;
const FORMATTED_DOUBLE = /["\\{}]/g;
const FORMATTED_SINGLE = /['\\{}]/g;

// Lines above a decorator expression that the engine searches for its '@' (_DECORATOR_LOOKBACK
// in symbols.py): a parenthesized decorator whose expression starts further below the '@' starts
// at its expression there.
const DECORATOR_LOOKBACK = 20;
// Python rejects brackets nested deeper (MAXLEVEL of its tokenizer); deeper decorators are no
// dotted names here.
const MAX_NESTING = 200;
// Python rejects 150 f-strings or t-strings nested in one another (MAXFSTRINGLEVEL of its
// tokenizer), so 149 of them and a plain string in the last one are the deepest strings it
// accepts. A quote nested deeper is broken text, which the scanner reads as code, so that the
// strings open at a time stay bounded.
const MAX_STRING_NESTING = 150;
const TAB_SIZE = 8;

const TAB = 0x09;
const FORM_FEED = 0x0c;
const SPACE = 0x20;
const QUOTE = 0x22;
const HASH = 0x23;
const APOSTROPHE = 0x27;
const LEFT_PAREN = 0x28;
const RIGHT_PAREN = 0x29;
const DOT = 0x2e;
const COLON = 0x3a;
const AT = 0x40;
const LETTER_N = 0x4e;
const LEFT_BRACKET = 0x5b;
const BACKSLASH = 0x5c;
const RIGHT_BRACKET = 0x5d;
const UNDERSCORE = 0x5f;
const LEFT_BRACE = 0x7b;
const RIGHT_BRACE = 0x7d;

const STRING_PREFIX: Readonly<Record<string, number>> = { b: 1, u: 2, r: 4, f: 8, t: 16 };
const RAW = 4;
const FORMATTED = 8 | 16;

// Python's hard keywords: never a name of a definition, nor part of a dotted decorator name.
const KEYWORDS: ReadonlySet<string> = new Set([
  'False',
  'None',
  'True',
  'and',
  'as',
  'assert',
  'async',
  'await',
  'break',
  'class',
  'continue',
  'def',
  'del',
  'elif',
  'else',
  'except',
  'finally',
  'for',
  'from',
  'global',
  'if',
  'import',
  'in',
  'is',
  'lambda',
  'nonlocal',
  'not',
  'or',
  'pass',
  'raise',
  'return',
  'try',
  'while',
  'with',
  'yield',
]);

// The decorators that fold or make a property, by their canonical names (symbols.py).
const OVERLOAD_DECORATORS: ReadonlySet<string> = new Set([
  'typing.overload',
  'typing_extensions.overload',
]);
const PROPERTY_DECORATORS: ReadonlySet<string> = new Set([
  'builtins.property',
  'functools.cached_property',
  'abc.abstractproperty',
]);

type Accessor = 'get' | 'set' | 'delete';

function accessorOf(attribute: string): Accessor | undefined {
  switch (attribute) {
    case 'getter':
      return 'get';
    case 'setter':
      return 'set';
    case 'deleter':
      return 'delete';
    default:
      return undefined;
  }
}

/** A name as Python's parser normalizes identifiers (NFKC). */
function normalized(name: string): string {
  return NON_ASCII.test(name) ? name.normalize('NFKC') : name;
}

function position(line: number, character: number): Position {
  return { line, character };
}

function before(first: Position, second: Position): boolean {
  return (
    first.line < second.line || (first.line === second.line && first.character < second.character)
  );
}

function isNameStart(code: number): boolean {
  return (
    (code >= 0x61 && code <= 0x7a) ||
    (code >= 0x41 && code <= 0x5a) ||
    code === UNDERSCORE ||
    code >= 0x80
  );
}

function isDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

/** The prefix flags of a string, or undefined when the name is no string prefix. */
function prefixFlags(name: string): number | undefined {
  let flags = 0;
  for (const letter of name.toLowerCase()) {
    const flag = STRING_PREFIX[letter];
    // Python's tokenizer takes each of b, u, r, f and t at most once before a quote.
    if (flag === undefined || (flags & flag) !== 0) {
      return undefined;
    }
    flags |= flag;
  }
  return flags;
}

/** Where the indentation of a line ends. */
function indentationEnd(line: string): number {
  let index = 0;
  for (; index < line.length; index++) {
    const code = line.charCodeAt(index);
    if (code !== SPACE && code !== TAB && code !== FORM_FEED) {
      break;
    }
  }
  return index;
}

/**
 * The width of an indentation as Python's tokenizer counts it, from the width carried over from
 * the lines before: tabs to multiples of 8, and a form feed starts again from 0.
 */
function indentationWidth(line: string, end: number, carried: number): number {
  let width = carried;
  for (let index = 0; index < end; index++) {
    const code = line.charCodeAt(index);
    if (code === TAB) {
      width = (Math.floor(width / TAB_SIZE) + 1) * TAB_SIZE;
    } else if (code === FORM_FEED) {
      width = 0;
    } else {
      width++;
    }
  }
  return width;
}

/** Whether a line has a keyword at index, not followed by more of a name. */
function keywordAt(line: string, index: number, keyword: string): boolean {
  if (!line.startsWith(keyword, index)) {
    return false;
  }
  const next = line.charCodeAt(index + keyword.length);
  return Number.isNaN(next) || (!isNameStart(next) && !isDigit(next));
}

// --- Tokens -------------------------------------------------------------------------------------

interface Token {
  readonly type: 'name' | 'number' | 'string' | 'op';
  /** The name or the operator character; empty for numbers and strings. */
  readonly text: string;
  /** The bracket depth before the token. */
  readonly depth: number;
  readonly line: number;
  readonly character: number;
  readonly endLine: number;
  readonly endCharacter: number;
}

function isName(token: Token | undefined, text: string): boolean {
  return token?.type === 'name' && token.text === text;
}

function isOp(token: Token | undefined, text: string): boolean {
  return token?.type === 'op' && token.text === text;
}

function start(token: Token): Position {
  return position(token.line, token.character);
}

// --- Scanning ------------------------------------------------------------------------------------

interface StringFrame {
  readonly type: 'string';
  readonly quote: number;
  readonly triple: boolean;
  readonly raw: boolean;
  /** An f-string or a t-string, with replacement fields. */
  readonly formatted: boolean;
  /** Where the string starts, its prefix included. */
  readonly line: number;
  readonly character: number;
  /** The strings open, this one included: 1 in code, one more in each replacement field. */
  readonly nesting: number;
  /** The line that ends with a backslash inside the string, or -1. */
  continued: number;
}

/** A replacement field of an f-string or a t-string: code up to its closing brace. */
interface FieldFrame {
  readonly type: 'field';
  readonly string: StringFrame;
  /** Brackets open inside the field. */
  depth: number;
}

/** The format specification of a replacement field, after its colon. */
interface SpecFrame {
  readonly type: 'spec';
  readonly string: StringFrame;
  /** The line that ends with a backslash inside the specification, or -1. */
  continued: number;
}

type Frame = StringFrame | FieldFrame | SpecFrame;

interface LogicalLine {
  /** The indentation width of its first line. */
  readonly indent: number;
  /** Its tokens, collected where they matter: decorators, definitions, module-level imports. */
  readonly tokens: Token[] | undefined;
}

/** One def or class statement, as the scanner reads it. */
interface RawDefinition {
  readonly isClass: boolean;
  /** NFKC-normalized. */
  readonly name: string;
  /** The dotted names of its decorators as written (NFKC); undefined for other expressions. */
  readonly decorators: readonly (string | undefined)[];
  readonly start: Position;
  readonly selection: TextSpan;
  readonly indent: number;
  /** Its place in source order. */
  readonly order: number;
  readonly children: RawDefinition[];
  /** The end of its last statement, once a line at its indentation or less starts. */
  end: Position;
}

interface Decorator {
  /** Where a definition with this first decorator starts. */
  readonly anchor: Position;
  /** decorator_name() of symbols.py: the dotted name, of the function for a call. */
  readonly name: string | undefined;
}

/** A name that a module-level import binds. */
type Binding =
  | { readonly kind: 'import'; readonly bound: string }
  | { readonly kind: 'from'; readonly module: string; readonly member: string }
  | { readonly kind: 'relative'; readonly member: string };

class Scanner {
  /** The first module-level binding of each name, as ImportTable.canonical() takes it. */
  readonly imports = new Map<string, Binding>();
  private readonly root: RawDefinition = {
    isClass: false,
    name: '',
    decorators: [],
    start: position(0, 0),
    selection: { start: position(0, 0), end: position(0, 0) },
    indent: -1,
    order: -1,
    children: [],
    end: position(0, 0),
  };
  /** The definitions whose bodies are still open, innermost last. */
  private readonly open: RawDefinition[] = [];
  private decorators: Decorator[] = [];
  private stack: Frame[] = [];
  /** Brackets open outside strings. */
  private depth = 0;
  /** The current line ends with a backslash outside strings and comments. */
  private continued = false;
  /**
   * The indentation carried over lines that hold nothing but a backslash before a statement:
   * Python counts the indentation on, and the column of the first such backslash decides unless
   * it is 0.
   */
  private carried: { readonly width: number; readonly backslash: number } | undefined;
  private logical: LogicalLine | undefined;
  /**
   * The end of the last token so far, comments left out: where the statement before the next
   * logical line ends. A trailing semicolon counts, as CPython ends a def or class statement with
   * the last token of its body.
   */
  private lastLine = 0;
  private lastCharacter = 0;
  private order = 0;

  constructor(private readonly lines: readonly string[]) {}

  run(): RawDefinition {
    this.lines.forEach((line, index) => {
      this.scanLine(line, index);
    });
    this.endLogicalLine();
    this.closeDefinitions(-1);
    return this.root;
  }

  private scanLine(line: string, index: number): void {
    const open = this.stack.length > 0 || this.depth > 0;
    let fresh = !open && !this.continued;
    if (open && this.inCode() && DEFINITION_LINE.test(line)) {
      // Brackets or a replacement field left open above, which Python rejects: start over, so
      // that the definitions below stay visible while the user types. A line continued with a
      // backslash alone does not count: 'def' may follow 'async' that way.
      this.endLogicalLine();
      this.stack = [];
      this.depth = 0;
      this.continued = false;
      fresh = true;
    }
    let at = 0;
    if (fresh) {
      at = indentationEnd(line);
      if (at === line.length || line.charCodeAt(at) === HASH) {
        this.carried = undefined;
        return; // a blank line or a comment
      }
      const width = indentationWidth(line, at, this.carried?.width ?? 0);
      const backslash =
        this.carried === undefined || this.carried.backslash === 0 ? width : this.carried.backslash;
      if (at === line.length - 1 && line.charCodeAt(at) === BACKSLASH) {
        this.carried = { width, backslash };
        return; // the indentation goes on in the next line
      }
      this.carried = undefined;
      this.beginLogicalLine(line, at, backslash);
    }
    this.continued = false;
    while (at < line.length) {
      at =
        this.stack.length === 0 ? this.scanCode(line, index, at) : this.scanFrame(line, index, at);
    }
    this.endPhysicalLine(line, index);
  }

  private inCode(): boolean {
    const top = this.stack.at(-1);
    return top === undefined || top.type === 'field';
  }

  private endPhysicalLine(line: string, index: number): void {
    // A single-quoted string ends with its line unless a backslash continues it; Python rejects
    // it otherwise. Replacement fields and triple-quoted strings go on.
    for (;;) {
      const top = this.stack.at(-1);
      if (top === undefined || top.type === 'field' || top.continued === index) {
        break;
      }
      if ((top.type === 'string' ? top : top.string).triple) {
        break;
      }
      if (top.type === 'spec') {
        this.stack.length -= 2; // the specification and its field
        continue;
      }
      this.closeString(index, line.length);
    }
    if (this.stack.length === 0 && this.depth === 0 && !this.continued) {
      this.endLogicalLine();
    }
  }

  /** One token of code outside strings, or the blanks before it; returns where the next starts. */
  private scanCode(line: string, index: number, at: number): number {
    const code = line.charCodeAt(at);
    switch (code) {
      case SPACE:
      case TAB:
      case FORM_FEED:
        return at + 1;
      case HASH:
        return line.length;
      case BACKSLASH:
        if (at === line.length - 1) {
          this.continued = true;
        }
        return at + 1;
      case QUOTE:
      case APOSTROPHE:
        return this.openString(line, index, at, at, 0, undefined);
      case LEFT_PAREN:
      case LEFT_BRACKET:
      case LEFT_BRACE:
        this.token('op', line.charAt(at), index, at, index, at + 1);
        this.depth++;
        return at + 1;
      case RIGHT_PAREN:
      case RIGHT_BRACKET:
      case RIGHT_BRACE:
        this.token('op', line.charAt(at), index, at, index, at + 1);
        this.depth = Math.max(0, this.depth - 1);
        return at + 1;
    }
    if (isNameStart(code)) {
      NAME.lastIndex = at;
      const name = NAME.exec(line);
      if (name !== null) {
        const end = at + name[0].length;
        const next = line.charCodeAt(end);
        if (next === QUOTE || next === APOSTROPHE) {
          const flags = prefixFlags(name[0]);
          if (flags !== undefined) {
            return this.openString(line, index, at, end, flags, undefined);
          }
        }
        this.token('name', name[0], index, at, index, end);
        return end;
      }
    }
    if (isDigit(code) || (code === DOT && isDigit(line.charCodeAt(at + 1)))) {
      NUMBER.lastIndex = at;
      const end = at + (NUMBER.exec(line)?.[0].length ?? 1);
      this.token('number', '', index, at, index, end);
      return end;
    }
    // An operator, or a character that Python rejects; a surrogate pair stays whole.
    const width = code >= 0xd800 && code <= 0xdbff && at + 1 < line.length ? 2 : 1;
    this.token('op', line.slice(at, at + width), index, at, index, at + width);
    return at + width;
  }

  /** Inside the string, replacement field or format specification on top of the stack. */
  private scanFrame(line: string, index: number, at: number): number {
    const frame = this.stack.at(-1);
    if (frame === undefined) {
      return line.length;
    }
    if (frame.type === 'field') {
      return this.scanField(frame, line, index, at);
    }
    const string = frame.type === 'string' ? frame : frame.string;
    const double = string.quote === QUOTE;
    const pattern =
      frame.type === 'spec' || string.formatted
        ? double
          ? FORMATTED_DOUBLE
          : FORMATTED_SINGLE
        : double
          ? PLAIN_DOUBLE
          : PLAIN_SINGLE;
    pattern.lastIndex = at;
    const found = pattern.exec(line);
    if (found === null) {
      return line.length;
    }
    const special = found.index;
    switch (line.charCodeAt(special)) {
      case BACKSLASH: {
        if (special === line.length - 1) {
          frame.continued = index;
          return line.length;
        }
        const next = line.charCodeAt(special + 1);
        if (string.formatted && (next === LEFT_BRACE || next === RIGHT_BRACE)) {
          return special + 1; // a backslash does not escape a brace
        }
        if (
          string.formatted &&
          !string.raw &&
          next === LETTER_N &&
          line.charCodeAt(special + 2) === LEFT_BRACE
        ) {
          // A named escape (\N{BULLET}), whose braces are no replacement field.
          const close = line.indexOf('}', special + 3);
          return close < 0 ? line.length : close + 1;
        }
        return special + 2;
      }
      case LEFT_BRACE:
        if (frame.type === 'string' && line.charCodeAt(special + 1) === LEFT_BRACE) {
          return special + 2;
        }
        this.stack.push({ type: 'field', string, depth: 0 });
        return special + 1;
      case RIGHT_BRACE:
        if (frame.type === 'spec') {
          this.stack.length -= 2; // the specification and its field end
          return special + 1;
        }
        return line.charCodeAt(special + 1) === RIGHT_BRACE ? special + 2 : special + 1;
      default: {
        // The quote character.
        const quote = string.quote;
        if (
          string.triple &&
          (line.charCodeAt(special + 1) !== quote || line.charCodeAt(special + 2) !== quote)
        ) {
          return special + 1;
        }
        if (frame.type === 'spec') {
          this.stack.length -= 2; // a replacement field left open ends with its string
        }
        const end = special + (string.triple ? 3 : 1);
        this.closeString(index, end);
        return end;
      }
    }
  }

  /** Code inside a replacement field, up to its closing brace or the colon of a format spec. */
  private scanField(frame: FieldFrame, line: string, index: number, at: number): number {
    const code = line.charCodeAt(at);
    switch (code) {
      case HASH:
        return line.length;
      case QUOTE:
      case APOSTROPHE:
        return this.openString(line, index, at, at, 0, frame.string);
      case LEFT_PAREN:
      case LEFT_BRACKET:
      case LEFT_BRACE:
        frame.depth++;
        return at + 1;
      case RIGHT_PAREN:
      case RIGHT_BRACKET:
        frame.depth = Math.max(0, frame.depth - 1);
        return at + 1;
      case RIGHT_BRACE:
        if (frame.depth > 0) {
          frame.depth--;
        } else {
          this.stack.pop();
        }
        return at + 1;
      case COLON:
        if (frame.depth === 0) {
          this.stack.push({ type: 'spec', string: frame.string, continued: -1 });
        }
        return at + 1;
    }
    if (isNameStart(code)) {
      NAME.lastIndex = at;
      const name = NAME.exec(line);
      if (name !== null) {
        const end = at + name[0].length;
        const next = line.charCodeAt(end);
        if (next === QUOTE || next === APOSTROPHE) {
          const flags = prefixFlags(name[0]);
          if (flags !== undefined) {
            return this.openString(line, index, at, end, flags, frame.string);
          }
        }
        return end;
      }
    }
    return at + 1;
  }

  /** A string starts at a quote, in code or in a replacement field of the enclosing string. */
  private openString(
    line: string,
    index: number,
    at: number,
    quoteAt: number,
    flags: number,
    enclosing: StringFrame | undefined,
  ): number {
    const nesting = (enclosing?.nesting ?? 0) + 1;
    if (nesting > MAX_STRING_NESTING) {
      return quoteAt + 1; // broken text: the quote stays code
    }
    const quote = line.charCodeAt(quoteAt);
    const triple = line.charCodeAt(quoteAt + 1) === quote && line.charCodeAt(quoteAt + 2) === quote;
    this.stack.push({
      type: 'string',
      quote,
      triple,
      raw: (flags & RAW) !== 0,
      formatted: (flags & FORMATTED) !== 0,
      line: index,
      character: at,
      nesting,
      continued: -1,
    });
    return quoteAt + (triple ? 3 : 1);
  }

  private closeString(index: number, end: number): void {
    const frame = this.stack.pop();
    if (frame?.type === 'string' && this.stack.length === 0) {
      this.token('string', '', frame.line, frame.character, index, end);
    }
  }

  private token(
    type: Token['type'],
    text: string,
    line: number,
    character: number,
    endLine: number,
    endCharacter: number,
  ): void {
    this.lastLine = endLine;
    this.lastCharacter = endCharacter;
    this.logical?.tokens?.push({
      type,
      text,
      depth: this.depth,
      line,
      character,
      endLine,
      endCharacter,
    });
  }

  // --- Logical lines ----------------------------------------------------------------------------

  private beginLogicalLine(line: string, at: number, indent: number): void {
    this.closeDefinitions(indent);
    const collect =
      this.open.length === 0 ||
      line.charCodeAt(at) === AT ||
      keywordAt(line, at, 'def') ||
      keywordAt(line, at, 'class') ||
      keywordAt(line, at, 'async');
    this.logical = { indent, tokens: collect ? [] : undefined };
  }

  private endLogicalLine(): void {
    const logical = this.logical;
    this.logical = undefined;
    if (logical === undefined) {
      return;
    }
    const tokens = logical.tokens ?? [];
    const first = tokens[0];
    if (first !== undefined && isOp(first, '@')) {
      this.decorators.push(decorator(tokens));
      return;
    }
    const decorators = this.decorators;
    this.decorators = [];
    if (this.define(logical.indent, tokens, decorators)) {
      return;
    }
    if (this.open.length === 0 && first !== undefined) {
      collectImports(tokens, this.imports);
    }
  }

  /** A def, async def or class statement starts a definition. */
  private define(indent: number, tokens: readonly Token[], decorators: Decorator[]): boolean {
    const offset = isName(tokens[0], 'async') ? 1 : 0;
    const keyword = tokens[offset];
    const name = tokens[offset + 1];
    const head = tokens[0];
    if (
      head === undefined ||
      name?.type !== 'name' ||
      KEYWORDS.has(name.text) ||
      !(offset === 1 ? isName(keyword, 'def') : isName(keyword, 'def') || isName(keyword, 'class'))
    ) {
      return false;
    }
    const definition: RawDefinition = {
      isClass: isName(keyword, 'class'),
      name: normalized(name.text),
      decorators: decorators.map((decorator) => decorator.name),
      start: decorators[0]?.anchor ?? start(head),
      selection: { start: start(name), end: position(name.endLine, name.endCharacter) },
      indent,
      order: this.order++,
      children: [],
      end: position(name.endLine, name.endCharacter),
    };
    (this.open.at(-1) ?? this.root).children.push(definition);
    this.open.push(definition);
    return true;
  }

  /** A line at an indentation ends the bodies of the definitions at it or deeper. */
  private closeDefinitions(indent: number): void {
    let top = this.open.at(-1);
    while (top !== undefined && top.indent >= indent) {
      top.end = position(this.lastLine, this.lastCharacter);
      this.open.pop();
      top = this.open.at(-1);
    }
  }
}

// --- Decorators ---------------------------------------------------------------------------------

/** A decorator line: '@' and its expression. */
function decorator(tokens: readonly Token[]): Decorator {
  const at = tokens[0];
  const parser = new ExpressionParser(tokens);
  const expression = parser.expressionStart(1, tokens.length);
  const anchor =
    at === undefined
      ? position(0, 0)
      : expression !== undefined && expression.line - at.line >= DECORATOR_LOOKBACK
        ? start(expression)
        : start(at);
  return { anchor, name: parser.decoratorName(1, tokens.length) };
}

type Value =
  | { readonly kind: 'dotted'; readonly name: string }
  | { readonly kind: 'call'; readonly callee: string | undefined }
  | { readonly kind: 'other' };

const OTHER: Value = { kind: 'other' };

/** Reads the shape of a decorator expression, as far as decorator_name() needs it. */
class ExpressionParser {
  /** The index of the bracket that closes the one at each index, or -1. */
  private readonly closing: Int32Array;
  /**
   * 1 at the index of a bracket that directly holds a comma outside lambda parameters, or a
   * for: then parentheses there hold a tuple or a generator.
   */
  private readonly separated: Uint8Array;

  constructor(private readonly tokens: readonly Token[]) {
    this.closing = new Int32Array(tokens.length).fill(-1);
    this.separated = new Uint8Array(tokens.length);
    // The open brackets, innermost last, each with its lambdas whose parameters, separated by
    // commas too, have not ended with a colon yet. One pass, so that a decorator in many
    // parentheses costs its tokens once, not once per parenthesis.
    const open: { readonly index: number; parameters: number }[] = [];
    tokens.forEach((token, index) => {
      if (isOp(token, '(') || isOp(token, '[') || isOp(token, '{')) {
        open.push({ index, parameters: 0 });
        return;
      }
      if (isOp(token, ')') || isOp(token, ']') || isOp(token, '}')) {
        const opening = open.pop();
        if (opening !== undefined) {
          this.closing[opening.index] = index;
        }
        return;
      }
      const inner = open.at(-1);
      if (inner === undefined || this.separated[inner.index] === 1) {
        return;
      }
      if (isName(token, 'lambda')) {
        inner.parameters++;
      } else if (isOp(token, ':') && inner.parameters > 0 && !isOp(tokens[index + 1], '=')) {
        inner.parameters--;
      } else if (isName(token, 'for') || (isOp(token, ',') && inner.parameters === 0)) {
        this.separated[inner.index] = 1;
      }
    });
  }

  /** The dotted name of a name or attribute chain, or of the function of a call. */
  decoratorName(from: number, to: number): string | undefined {
    const parsed = this.primary(from, to, 0);
    if (parsed?.next !== to) {
      return undefined;
    }
    const { value } = parsed;
    return value.kind === 'dotted' ? value.name : value.kind === 'call' ? value.callee : undefined;
  }

  /**
   * The first token of the expression's ast node: parentheses around the whole expression make
   * no node, unless they hold a tuple or a generator.
   */
  expressionStart(from: number, to: number): Token | undefined {
    let first = from;
    let last = to;
    for (let level = 0; level < MAX_NESTING; level++) {
      if (!isOp(this.tokens[first], '(') || this.closing[first] !== last - 1) {
        break;
      }
      if (!this.isGroup(first + 1, last - 1)) {
        break;
      }
      first++;
      last--;
    }
    return this.tokens[first];
  }

  /**
   * Whether parentheses hold one expression, which keeps its own position, rather than a tuple
   * or a generator, whose node starts at the parenthesis.
   */
  private isGroup(from: number, to: number): boolean {
    if (from >= to) {
      return false; // ()
    }
    if (isName(this.tokens[from], 'yield')) {
      return true; // (yield a, b) yields a tuple
    }
    return this.separated[from - 1] !== 1;
  }

  private primary(
    from: number,
    to: number,
    nesting: number,
  ): { value: Value; next: number } | undefined {
    const first = this.tokens[from];
    if (first === undefined || from >= to || nesting > MAX_NESTING) {
      return undefined;
    }
    let value: Value = OTHER;
    let next = from + 1;
    if (first.type === 'name' && !KEYWORDS.has(first.text)) {
      value = { kind: 'dotted', name: normalized(first.text) };
    } else if (isOp(first, '(') || isOp(first, '[') || isOp(first, '{')) {
      const close = this.closing[from] ?? -1;
      if (close < 0 || close >= to) {
        return undefined;
      }
      if (isOp(first, '(')) {
        value = this.group(from + 1, close, nesting + 1);
      }
      next = close + 1;
    }
    while (next < to) {
      const token = this.tokens[next];
      const attribute = this.tokens[next + 1];
      if (isOp(token, '.') && next + 1 < to && attribute?.type === 'name') {
        value =
          value.kind === 'dotted'
            ? { kind: 'dotted', name: `${value.name}.${normalized(attribute.text)}` }
            : OTHER;
        next += 2;
      } else if (isOp(token, '(') || isOp(token, '[')) {
        const close = this.closing[next] ?? -1;
        if (close < 0 || close >= to) {
          return undefined;
        }
        value = isOp(token, '(')
          ? { kind: 'call', callee: value.kind === 'dotted' ? value.name : undefined }
          : OTHER;
        next = close + 1;
      } else {
        break;
      }
    }
    return { value, next };
  }

  /** The value of parentheses: the expression in them, or a tuple, a generator or more. */
  private group(from: number, to: number, nesting: number): Value {
    const inner = this.primary(from, to, nesting);
    return inner?.next === to ? inner.value : OTHER;
  }
}

// --- Imports ------------------------------------------------------------------------------------

/** The bindings of the import statements in a module-level logical line. */
function collectImports(tokens: readonly Token[], imports: Map<string, Binding>): void {
  for (let index = 0; index < tokens.length; index++) {
    // A statement starts the line, or follows a semicolon or the colon of a compound statement.
    const previous = tokens[index - 1];
    if (
      previous !== undefined &&
      !(previous.depth === 0 && (isOp(previous, ';') || isOp(previous, ':')))
    ) {
      continue;
    }
    let at = index;
    if (
      isName(tokens[at], 'lazy') &&
      (isName(tokens[at + 1], 'import') || isName(tokens[at + 1], 'from'))
    ) {
      at++; // PEP 810
    }
    if (isName(tokens[at], 'import')) {
      importNames(tokens, at + 1, imports);
    } else if (isName(tokens[at], 'from')) {
      importFrom(tokens, at + 1, imports);
    }
  }
}

function bind(imports: Map<string, Binding>, name: string, binding: Binding): void {
  if (!imports.has(name)) {
    imports.set(name, binding);
  }
}

/** A dotted name of NAME tokens and where it ends. */
function dottedName(tokens: readonly Token[], from: number): [string | undefined, number] {
  const first = tokens[from];
  if (first?.type !== 'name') {
    return [undefined, from];
  }
  const parts = [normalized(first.text)];
  let next = from + 1;
  for (let part = tokens[next + 1]; isOp(tokens[next], '.') && part?.type === 'name';) {
    parts.push(normalized(part.text));
    next += 2;
    part = tokens[next + 1];
  }
  return [parts.join('.'), next];
}

/** import a.b, c as d */
function importNames(tokens: readonly Token[], from: number, imports: Map<string, Binding>): void {
  for (let index = from; ; index++) {
    const [module, next] = dottedName(tokens, index);
    if (module === undefined) {
      return;
    }
    index = next;
    const alias = tokens[index + 1];
    const top = module.split('.', 1)[0] ?? module;
    if (isName(tokens[index], 'as') && alias?.type === 'name') {
      bind(imports, normalized(alias.text), { kind: 'import', bound: module });
      index += 2;
    } else {
      bind(imports, top, { kind: 'import', bound: top });
    }
    if (!isOp(tokens[index], ',')) {
      return;
    }
  }
}

/** from a.b import c, d as e; from . import f; from x import (g, h,) */
function importFrom(tokens: readonly Token[], from: number, imports: Map<string, Binding>): void {
  let index = from;
  let level = 0;
  while (isOp(tokens[index], '.')) {
    level++;
    index++;
  }
  const [module, next] = isName(tokens[index], 'import')
    ? [undefined, index]
    : dottedName(tokens, index);
  index = next;
  if (!isName(tokens[index], 'import') || (level === 0 && module === undefined)) {
    return;
  }
  index++;
  if (isOp(tokens[index], '(')) {
    index++;
  }
  for (;;) {
    const member = tokens[index];
    if (member?.type !== 'name') {
      return; // '*' binds no name of its own, ')' ends the list
    }
    const name = normalized(member.text);
    const alias = tokens[index + 2];
    let local = name;
    index++;
    if (isName(tokens[index], 'as') && alias?.type === 'name') {
      local = normalized(alias.text);
      index += 2;
    }
    bind(
      imports,
      local,
      level > 0 || module === undefined
        ? { kind: 'relative', member: name }
        : { kind: 'from', module, member: name },
    );
    if (!isOp(tokens[index], ',')) {
      return;
    }
    index++;
  }
}

// --- Symbols ------------------------------------------------------------------------------------

interface SymbolDraft {
  readonly kind: PythonDefinitionKind | 'module';
  readonly name: string;
  readonly qualname: string;
  localId: string;
  /** The definition: of an overloaded function its implementation, of a property its getter. */
  node: RawDefinition;
  /** The canonical names of the decorators of node. */
  decorators: readonly string[];
  readonly overloads: RawDefinition[];
  readonly accessors: Map<Accessor, RawDefinition>;
  readonly children: SymbolDraft[];
  range: TextSpan;
}

/** Folds, names and numbers the definitions scope by scope, as symbols.py does. */
class SymbolBuilder {
  constructor(private readonly imports: ReadonlyMap<string, Binding>) {}

  build(root: RawDefinition): PythonDefinition[] {
    const module: SymbolDraft = {
      kind: 'module',
      name: '',
      qualname: '',
      localId: '',
      node: root,
      decorators: [],
      overloads: [],
      accessors: new Map(),
      children: [],
      range: root.selection,
    };
    const definitions: PythonDefinition[] = [];
    const pending = [module];
    for (let symbol = pending.pop(); symbol !== undefined; symbol = pending.pop()) {
      if (symbol.kind !== 'module') {
        definitions.push({
          kind: symbol.kind,
          name: symbol.name,
          qualname: symbol.qualname,
          localId: symbol.localId,
          range: symbol.range,
          selectionRange: symbol.node.selection,
        });
      }
      this.scope(symbol);
      // One push per child: spreading a scope's children into the arguments of one call would
      // overflow the stack from about 125,000 definitions on.
      for (let index = symbol.children.length - 1; index >= 0; index--) {
        const child = symbol.children[index];
        if (child !== undefined) {
          pending.push(child);
        }
      }
    }
    return definitions;
  }

  /** The symbols defined in the parts of parent (_Builder._scope() in symbols.py). */
  private scope(parent: SymbolDraft): void {
    const inClass = parent.kind === 'class';
    const groups = new Map<string, SymbolDraft[]>();
    for (const enclosing of this.parts(parent)) {
      for (const definition of enclosing.children) {
        const same = groups.get(definition.name);
        const live = same?.at(-1);
        if (live !== undefined && !definition.isClass && this.fold(live, definition)) {
          continue;
        }
        const symbol = this.symbol(parent, definition, inClass);
        if (same === undefined) {
          groups.set(definition.name, [symbol]);
        } else {
          same.push(symbol);
        }
        parent.children.push(symbol);
      }
    }
    for (const [name, symbols] of groups) {
      symbols.forEach((symbol, index) => {
        // The last definition is live at run time and keeps the plain id.
        const own = index === symbols.length - 1 ? name : `${name}#${index + 1}`;
        symbol.localId = parent.localId === '' ? own : `${parent.localId}.${own}`;
      });
    }
    // A folded symbol spans all its parts.
    for (const symbol of parent.children) {
      let { start: first, end: last } = symbol.node;
      for (const part of this.parts(symbol)) {
        first = before(part.start, first) ? part.start : first;
        last = before(last, part.end) ? part.end : last;
      }
      symbol.range = { start: first, end: last };
    }
  }

  private symbol(parent: SymbolDraft, definition: RawDefinition, inClass: boolean): SymbolDraft {
    const decorators = this.canonical(definition);
    const kind = definition.isClass
      ? 'class'
      : !inClass
        ? 'function'
        : decorators.some((name) => PROPERTY_DECORATORS.has(name))
          ? 'property'
          : 'method';
    const symbol: SymbolDraft = {
      kind,
      name: definition.name,
      qualname: parent.qualname === '' ? definition.name : `${parent.qualname}.${definition.name}`,
      localId: '',
      node: definition,
      decorators,
      overloads: [],
      accessors: new Map(),
      children: [],
      range: definition.selection,
    };
    if (kind === 'property') {
      symbol.accessors.set('get', definition);
    }
    return symbol;
  }

  /**
   * Folds a definition into live, the latest of its name in the scope: an accessor into a
   * property, or the next overload stub or the implementation into the stubs before it.
   */
  private fold(live: SymbolDraft, definition: RawDefinition): boolean {
    if (live.kind === 'property') {
      for (const decorator of definition.decorators) {
        const dot = decorator?.lastIndexOf('.') ?? -1;
        const accessor = decorator === undefined ? undefined : accessorOf(decorator.slice(dot + 1));
        if (accessor !== undefined && decorator?.slice(0, Math.max(dot, 0)) === definition.name) {
          live.accessors.set(accessor, definition);
          return true;
        }
      }
      return false;
    }
    if (
      (live.kind === 'function' || live.kind === 'method') &&
      live.decorators.some((name) => OVERLOAD_DECORATORS.has(name))
    ) {
      live.overloads.push(live.node);
      live.node = definition;
      live.decorators = this.canonical(definition);
      return true;
    }
    return false;
  }

  /** The definitions folded into a symbol, in source order (Symbol.nodes). */
  private parts(symbol: SymbolDraft): RawDefinition[] {
    if (symbol.kind === 'property') {
      const parts = new Set([symbol.node, ...symbol.accessors.values()]);
      return [...parts].sort((first, second) => first.order - second.order);
    }
    return [...symbol.overloads, symbol.node];
  }

  private canonical(definition: RawDefinition): string[] {
    return definition.decorators
      .filter((name) => name !== undefined)
      .map((name) => this.canonicalName(name));
  }

  /**
   * A dotted name through the module-level imports, as ImportTable.canonical() resolves it:
   * overload becomes typing.overload after 'from typing import overload'. Of the builtins only
   * property matters here.
   */
  private canonicalName(name: string): string {
    const dot = name.indexOf('.');
    const first = dot < 0 ? name : name.slice(0, dot);
    const rest = dot < 0 ? '' : name.slice(dot);
    const binding = this.imports.get(first);
    switch (binding?.kind) {
      case undefined:
        return name === 'property' ? 'builtins.property' : name;
      case 'import':
        return `${binding.bound}${rest}`;
      case 'from':
        return `${binding.module}.${binding.member}${rest}`;
      case 'relative':
        return `.${binding.member}${rest}`; // a module of the workspace's own package
    }
  }
}
