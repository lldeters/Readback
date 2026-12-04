import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  definitionAt,
  scanPythonDefinitions,
  type PythonDefinition,
  type PythonDefinitionKind,
} from './pythonDefinitions';

// The engine's symbols for the scanner fixtures, pinned by engine/tests/test_scanner_expectations.py
// (pytest --snapshot-update writes them).
const FIXTURES = fileURLToPath(
  new URL('../../engine/tests/fixtures/python/scanner/', import.meta.url),
);
const EXPECTATIONS = fileURLToPath(
  new URL('../../engine/tests/snapshots/scanner/', import.meta.url),
);

interface Expectations {
  readonly module: string;
  readonly definitions: readonly {
    readonly id: string;
    readonly kind: string;
    readonly name: string;
    readonly qualname: string;
    readonly range: unknown;
    readonly selectionRange: unknown;
  }[];
}

const names = readdirSync(EXPECTATIONS)
  .filter((file) => file.endsWith('.json'))
  .map((file) => file.slice(0, -'.json'.length))
  .sort();

function fixture(name: string): string {
  return readFileSync(`${FIXTURES}${name}.py`, 'utf8');
}

function expectations(name: string): Expectations {
  return JSON.parse(readFileSync(`${EXPECTATIONS}${name}.json`, 'utf8')) as Expectations;
}

/** The scanner's output in the form of the pinned expectations. */
function asEngine(module: string, definitions: readonly PythonDefinition[]) {
  return definitions.map((definition) => ({
    id: `py:${module}.${definition.localId}`,
    kind: definition.kind,
    name: definition.name,
    qualname: definition.qualname,
    range: definition.range,
    selectionRange: definition.selectionRange,
  }));
}

/** Kind, local id, the range's start (the CodeLens line) and the name's start, per definition. */
function outline(text: string): string[] {
  return scanPythonDefinitions(text).map(({ kind, localId, range, selectionRange }) =>
    [
      kind,
      localId,
      `${String(range.start.line)}:${String(range.start.character)}`,
      `${String(selectionRange.start.line)}:${String(selectionRange.start.character)}`,
    ].join(' '),
  );
}

function lines(...text: string[]): string {
  return text.join('\n');
}

describe('scanPythonDefinitions against the engine', () => {
  it('has expectations for every fixture', () => {
    const fixtures = readdirSync(FIXTURES)
      .filter((file) => file.endsWith('.py'))
      .map((file) => file.slice(0, -'.py'.length))
      .sort();
    expect(names).toEqual(fixtures);
    expect(names.length).toBeGreaterThan(0);
  });

  it.each(names)('matches the engine on %s', (name) => {
    const expected = expectations(name);
    expect(asEngine(expected.module, scanPythonDefinitions(fixture(name)))).toEqual(
      expected.definitions,
    );
  });

  it.each(names)('keeps the positions with CRLF, CR and a byte order mark in %s', (name) => {
    const text = fixture(name);
    const expected = scanPythonDefinitions(text);
    expect(scanPythonDefinitions(text.replaceAll('\n', '\r\n'))).toEqual(expected);
    expect(scanPythonDefinitions(text.replaceAll('\n', '\r'))).toEqual(expected);
    expect(scanPythonDefinitions(`\uFEFF${text}`)).toEqual(expected);
  });
});

describe('scanPythonDefinitions', () => {
  it('gives a def inside a string or a comment no entry', () => {
    const text = lines(
      '"""Module docstring.',
      'def in_docstring():',
      '    pass',
      '"""',
      "TEMPLATE = '''",
      'class InTemplate:',
      "'''",
      '# def in_comment():',
      'RAW = r"""',
      '\\"""',
      'def in_raw_string(): pass',
      '"""',
      'FORMATTED = f"""{TEMPLATE}',
      'def in_fstring(): {TEMPLATE!r:>{10}}',
      '"""',
      'ONE_LINE = "def in_one_line(): pass"',
      'def real():',
      '    return f"{\'def\'} {{class Escaped}}"',
    );
    expect(outline(text)).toEqual(['function real 16:0 16:4']);
  });

  it('nests definitions by scope, conditional ones in the enclosing scope', () => {
    const text = lines(
      'class Outer:',
      '    if FLAG:',
      '        def method(self):',
      '            def nested():',
      '                class Local:',
      '                    def deep(self): pass',
      '            return nested',
      '    else:',
      '        def method(self): pass',
      '    try:',
      '        class Inner: pass',
      '    finally:',
      '        pass',
      'for item in items:',
      '    def looped(): pass',
      'async def fetch(): pass',
    );
    expect(outline(text)).toEqual([
      'class Outer 0:0 0:6',
      'method Outer.method#1 2:8 2:12',
      'function Outer.method#1.nested 3:12 3:16',
      'class Outer.method#1.nested.Local 4:16 4:22',
      'method Outer.method#1.nested.Local.deep 5:20 5:24',
      'method Outer.method 8:8 8:12',
      'class Outer.Inner 10:8 10:14',
      'function looped 14:4 14:8',
      'function fetch 15:0 15:10',
    ]);
    const method = scanPythonDefinitions(text)[1];
    expect(method?.qualname).toBe('Outer.method');
    expect(method?.range).toEqual({
      start: { line: 2, character: 8 },
      end: { line: 6, character: 25 },
    });
  });

  it('starts a decorated definition at its first decorator and selects its name', () => {
    const text = lines(
      'class Service:',
      '    @staticmethod',
      '    # a comment between the decorators',
      '    @functools.lru_cache(',
      '        maxsize=None,',
      '    )',
      '    def lookup(key):',
      '        return key',
    );
    expect(scanPythonDefinitions(text)[1]).toEqual({
      kind: 'method',
      name: 'lookup',
      qualname: 'Service.lookup',
      localId: 'Service.lookup',
      range: { start: { line: 1, character: 4 }, end: { line: 7, character: 18 } },
      selectionRange: { start: { line: 6, character: 8 }, end: { line: 6, character: 14 } },
    });
  });

  it('folds overloads and property accessors, through import aliases too', () => {
    const text = lines(
      'import typing as t',
      'from functools import cached_property as cached',
      'class Price:',
      '    @t.overload',
      '    def scale(self, factor: int) -> int: ...',
      '    @t.overload',
      '    def scale(self, factor: float) -> float: ...',
      '    def scale(self, factor): return factor',
      '    @property',
      '    def euros(self): return 1',
      '    @euros.setter',
      '    def euros(self, value): pass',
      '    @cached',
      '    def total(self): return 2',
    );
    expect(outline(text)).toEqual([
      'class Price 2:0 2:6',
      'method Price.scale 3:4 7:8',
      'property Price.euros 8:4 9:8',
      'property Price.total 12:4 13:8',
    ]);
    expect(scanPythonDefinitions(text)[2]?.range.end).toEqual({ line: 11, character: 32 });
  });

  it('numbers the earlier definitions of a name, as the engine ids them', () => {
    const text = lines(
      'def helper(): pass',
      'def helper():',
      '    def inner(): pass',
      'class helper: pass',
    );
    expect(scanPythonDefinitions(text).map((definition) => definition.localId)).toEqual([
      'helper#1',
      'helper#2',
      'helper#2.inner',
      'helper',
    ]);
  });

  it('normalizes Unicode identifiers and counts UTF-16 code units', () => {
    const text = lines(
      'def größe(): pass',
      'x = "😀"',
      'def \u{1d41f}\u{1d428}\u{1d428}(): return "😀"',
      'def \uFB01x(): pass', // the ligature fi
    );
    const definitions = scanPythonDefinitions(text);
    expect(definitions.map((definition) => [definition.name, definition.localId])).toEqual([
      ['größe', 'größe'],
      ['foo', 'foo'],
      ['fix', 'fix'],
    ]);
    expect(definitions[1]?.selectionRange).toEqual({
      start: { line: 2, character: 4 },
      end: { line: 2, character: 10 },
    });
    expect(definitions[1]?.range.end).toEqual({ line: 2, character: 25 });
    expect(definitions[2]?.selectionRange.end).toEqual({ line: 3, character: 6 });
  });

  it('keeps the definitions below an unfinished line while the user types', () => {
    const text = lines(
      'def first(',
      '    value = compute(',
      'def second(): pass',
      'TEXT = "unterminated',
      'class Third:',
      '    label = f"{value',
      '    def method(self): pass',
    );
    expect(scanPythonDefinitions(text).map((definition) => definition.localId)).toEqual([
      'first',
      'second',
      'Third',
      'Third.method',
    ]);
  });

  it('reads f-strings nested as deep as Python accepts them', () => {
    // 149 f-strings in one another and a plain string in the last: Python rejects one more.
    let nested = "'''\ndef in_string(): pass\n'''";
    for (let level = 0; level < 149; level++) {
      nested = `f"{${nested}}"`;
    }
    const text = lines('def outer():', `    return ${nested}`, 'def after(): pass');
    expect(scanPythonDefinitions(text).map(({ localId, range }) => [localId, range.end])).toEqual([
      ['outer', { line: 3, character: 301 }],
      ['after', { line: 4, character: 17 }],
    ]);
  });

  it('stays fast when replacement fields are left open', () => {
    const text = `${'f"{'.repeat(40_000)}\n${'x\n'.repeat(40_000)}def after(): pass\n`;
    const started = performance.now();
    expect(scanPythonDefinitions(text).map((definition) => definition.localId)).toEqual(['after']);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it('anchors a decorator in many parentheses at its expression far below the @', () => {
    // 199 parentheses around a tuple that starts 25 lines further down: the engine's range
    // starts at the tuple, as the decorator's own position is too far above it.
    const text = `class Service:\n    @${'('.repeat(199)}${'\n'.repeat(25)}(x, y)${')'.repeat(199)}\n    def handle(self): pass\n`;
    expect(scanPythonDefinitions(text)[1]?.range).toEqual({
      start: { line: 26, character: 0 },
      end: { line: 27, character: 26 },
    });
  });

  it('reads a decorator in many parentheses in time linear in its tokens', () => {
    const decorated = (levels: number) =>
      `@${'('.repeat(levels)}${'x,'.repeat(200_000)}${')'.repeat(levels)}\ndef handle(): pass\n`;
    const fastest = (text: string) =>
      Math.min(
        ...[0, 1, 2].map(() => {
          const started = performance.now();
          expect(scanPythonDefinitions(text)).toHaveLength(1);
          return performance.now() - started;
        }),
      );
    const flat = fastest(decorated(1));
    expect(fastest(decorated(199))).toBeLessThan(2.5 * flat + 25);
  });

  it('finds nothing in a text without definitions', () => {
    expect(scanPythonDefinitions('')).toEqual([]);
    expect(scanPythonDefinitions('\uFEFF')).toEqual([]);
    expect(scanPythonDefinitions('f = lambda: 1\nvalues = [y for y in range(3)]\n')).toEqual([]);
  });

  it('never throws on mutated fixtures', () => {
    const texts = names.map(fixture);
    const pieces = ['(', ')', '{', '}', '"', "'", '"""', '\\', '\n', '\r', '#', '@', 'def ', 'f"{'];
    let seed = 7;
    const random = (limit: number): number => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * limit);
    };
    for (let round = 0; round < 300; round++) {
      let text = texts[random(texts.length)] ?? '';
      for (let edit = 0; edit < 4; edit++) {
        const at = random(text.length + 1);
        const insert = random(2) === 0 ? (pieces[random(pieces.length)] ?? '') : '';
        text = text.slice(0, at) + insert + text.slice(insert === '' ? at + 1 + random(20) : at);
      }
      for (const { range, selectionRange } of scanPythonDefinitions(text)) {
        expect(range.start.line).toBeLessThanOrEqual(selectionRange.start.line);
        expect(selectionRange.end.line).toBeLessThanOrEqual(range.end.line);
      }
    }
  });

  it('handles deep nesting and long decorator chains without recursion', () => {
    const nested = Array.from(
      { length: 100 },
      (_, depth) => `${' '.repeat(depth)}def level${String(depth)}():`,
    );
    const definitions = scanPythonDefinitions(`${nested.join('\n')}\n${' '.repeat(100)}pass\n`);
    expect(definitions).toHaveLength(100);
    expect(definitions.at(-1)?.qualname.split('.')).toHaveLength(100);
    const decorated = scanPythonDefinitions(`${'@decorator\n'.repeat(20_000)}def f(): pass\n`);
    expect(decorated).toHaveLength(1);
    expect(decorated[0]?.range.start).toEqual({ line: 0, character: 0 });
  });

  it('handles 200,000 definitions in one scope', () => {
    const definitions = scanPythonDefinitions('def a():0\n'.repeat(200_000));
    expect(definitions).toHaveLength(200_000);
    expect(definitions[0]?.localId).toBe('a#1');
    expect(definitions.at(-1)?.localId).toBe('a');
    expect(definitions.at(-1)?.range.end).toEqual({ line: 199_999, character: 9 });
  });
});

describe('definitionAt', () => {
  const definitions = scanPythonDefinitions(
    lines(
      'class Price:',
      '    @property',
      '    def euros(self):',
      '        def helper():',
      '            return 1',
      '        return helper()',
      '',
      'def module_level(): pass',
    ),
  );
  const at = (line: number, character: number, kinds?: readonly PythonDefinitionKind[]) =>
    definitionAt(definitions, { line, character }, kinds && new Set(kinds))?.localId;

  it('picks the innermost definition, decorator lines included', () => {
    expect(at(4, 12)).toBe('Price.euros.helper');
    expect(at(1, 4)).toBe('Price.euros');
    expect(at(1, 0)).toBe('Price');
    expect(at(6, 0)).toBeUndefined();
    expect(at(7, 24)).toBe('module_level');
  });

  it('filters by kind', () => {
    expect(at(4, 12, ['class'])).toBe('Price');
    expect(at(4, 12, ['property', 'method'])).toBe('Price.euros');
    expect(at(7, 0, ['class'])).toBeUndefined();
  });
});
