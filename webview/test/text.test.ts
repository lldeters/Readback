import { afterEach, describe, expect, it } from 'vitest';
import {
  MAX_REPORTED_LENGTH,
  describeError,
  escapeBidi,
  hasBidiControl,
  relativePath,
  truncate,
} from '../src/text';
import { countText } from '../src/l10n/diagnostics';

describe('truncate', () => {
  it('keeps short text', () => {
    expect(truncate('short')).toBe('short');
    expect(truncate('x'.repeat(MAX_REPORTED_LENGTH))).toHaveLength(MAX_REPORTED_LENGTH);
  });

  it('cuts long text to the limit and marks the cut', () => {
    const result = truncate('x'.repeat(MAX_REPORTED_LENGTH + 1));
    expect(result).toHaveLength(MAX_REPORTED_LENGTH);
    expect(result.endsWith('…')).toBe(true);
  });

  it('never splits a surrogate pair', () => {
    // '😀' is two UTF-16 code units; the cut would fall between them.
    const result = truncate(`abc😀def`, 5);
    expect(result).toBe('abc…');
    expect(truncate(`ab😀def`, 5)).toBe('ab😀…');
  });
});

describe('describeError', () => {
  it('describes errors with name and message', () => {
    expect(describeError(new TypeError('x is undefined'))).toBe('TypeError: x is undefined');
    expect(describeError(new RangeError())).toBe('RangeError');
  });

  it.each([
    ['a string', 'plain', 'plain'],
    ['a number', 42, '42'],
    ['undefined', undefined, 'undefined'],
    ['a symbol', Symbol('s'), 'Symbol(s)'],
    ['a bigint', 10n, '10'],
    ['null', null, 'null'],
    ['an object', { code: 7 }, '{"code":7}'],
    ['a function', () => 1, 'Unknown error'],
  ])('describes %s', (_name, value, expected) => {
    expect(describeError(value)).toBe(expected);
  });

  it('survives values that cannot be serialized', () => {
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(describeError(cyclic)).toBe('Unknown error');
  });
});

describe('escapeBidi', () => {
  it('shows every bidirectional control character as an escape (Trojan Source)', () => {
    const label = 'if access_level != "user\u202E \u2066# Check if admin\u2069 \u2066"';
    expect(escapeBidi(label)).toBe(
      'if access_level != "user⟨U+202E⟩ ⟨U+2066⟩# Check if admin⟨U+2069⟩ ⟨U+2066⟩"',
    );
    expect(escapeBidi('\u061C\u200E\u200F\u202A\u202B\u202C\u202D\u2067\u2068')).toBe(
      '⟨U+061C⟩⟨U+200E⟩⟨U+200F⟩⟨U+202A⟩⟨U+202B⟩⟨U+202C⟩⟨U+202D⟩⟨U+2067⟩⟨U+2068⟩',
    );
    expect(escapeBidi('مرحبا x')).toBe('مرحبا x');
    expect(hasBidiControl('plain')).toBe(false);
  });
});

describe('relativePath', () => {
  it('names a file of the workspace folder relative to it', () => {
    expect(relativePath('/work/pkg/a.py', '/work')).toBe('pkg/a.py');
    expect(relativePath('/work/pkg/a.py', '/work/')).toBe('pkg/a.py');
    // Not a folder of its own name's prefix, and case matters on POSIX.
    expect(relativePath('/workshop/a.py', '/work')).toBe('/workshop/a.py');
    expect(relativePath('/Work/a.py', '/work')).toBe('/Work/a.py');
    expect(relativePath('/work', '/work')).toBe('/work');
    // No folder: the whole path.
    expect(relativePath('/tmp/a.py', '')).toBe('/tmp/a.py');
  });

  it('compares Windows paths without case and with either separator', () => {
    expect(relativePath('C:\\Work\\pkg\\a.py', 'c:\\work')).toBe('pkg\\a.py');
    expect(relativePath('c:/work/pkg/a.py', 'C:\\Work\\')).toBe('pkg/a.py');
    expect(relativePath('D:\\work\\a.py', 'C:\\work')).toBe('D:\\work\\a.py');
    expect(relativePath('\\\\server\\share\\a.py', '\\\\Server\\Share')).toBe('a.py');
  });
});

describe('countText', () => {
  afterEach(() => {
    document.documentElement.lang = '';
  });

  it("groups digits in the page's language, in English without one", () => {
    expect(countText(2_000_000)).toBe('2,000,000');
    document.documentElement.lang = 'de';
    expect(countText(2_000_000)).toBe('2.000.000');
    document.documentElement.lang = 'not a language tag';
    expect(countText(1_048_576)).toBe('1048576');
  });
});
