// Every code of the engine has a localized host text (D24). The l10n stub wraps each translated
// message in «…», so text outside the markers would be hard-coded English; the args must appear in
// the text, not as raw placeholders.
import { describe, expect, it, vi } from 'vitest';
import type { RulesFileProblem } from '../engine/analysis/rulesFile';
import type {
  BaseUnavailableArgs,
  DiagnosticArgsByCode,
  DiagnosticCode,
  GitUnavailableReason,
  NewerSyntaxFeature,
  RulesFileInvalidReason,
  UnreadableReason,
  UnresolvedArgsByCode,
  UnresolvedReasonCode,
} from '../shared/generated/graph';
import { symbolName } from '../shared/text';

vi.mock('vscode', async () => {
  const stub = await vi.importActual<typeof import('../../test/stubs/vscode')>('vscode');
  return {
    ...stub,
    l10n: {
      ...stub.l10n,
      t: (message: string, ...args: unknown[]) => `«${stub.l10n.t(message, ...args)}»`,
    },
  };
});

const vscode = await import('vscode');
const {
  baseUnavailableText,
  diagnosticMessage,
  diagnosticText,
  gitUnavailableReasonText,
  newerSyntaxFeatureText,
  rulesFileInvalidReasonText,
  rulesFileProblemText,
  unreadableReasonText,
  unresolvedReasonText,
} = await import('./diagnosticText');

/** One example per code; the mapped types make the lists complete at compile time. */
const DIAGNOSTIC_ARGS: { readonly [C in DiagnosticCode]: DiagnosticArgsByCode[C] } = {
  'syntax-error': { detail: "expected ':'" },
  'newer-syntax': { feature: 'except-star', requiredVersion: '3.11', runningVersion: '3.10.20' },
  'base-syntax-error': { detail: 'invalid syntax' },
  'self-unused': { method: '_log_retry' },
  'attribute-outside-init': { attribute: '_cache', method: 'get' },
  'mro-conflict': { className: 'Broken' },
  'duplicate-definition': { name: 'helper' },
  'import-cycle': { modules: 'a → b → a', count: 2, kind: 'hard' },
  'rules-file-invalid': { path: '/ws/rules.json', detail: 'It is not a regular file.' },
  'graph-truncated': { limit: 3000 },
  'file-too-large': { size: 2_000_000, limit: 1_048_576 },
  'file-unreadable': { reason: 'notRegular' },
  'symbol-not-found': { symbol: 'py:shop.Client.get' },
  'jedi-unavailable': { detail: 'RecursionError' },
  'jedi-budget-exceeded': { budgetMs: 1500, skipped: 7 },
  'changes-partial': { files: 3 },
  'git-unavailable': { reason: 'untrusted' },
  'base-unavailable': { reason: 'mainBranchNotFound', mainBranch: 'trunk' },
  'files-capped': { root: '/ws', limit: 5000, total: 7200 },
  'symbol-replaced': { symbol: 'py:shop.Client.get', shown: 'py:shop.Client.put' },
};

const UNRESOLVED_ARGS: { readonly [C in UnresolvedReasonCode]: UnresolvedArgsByCode[C] } = {
  'dynamic-call': { function: 'getattr' },
  'subscript-call': {},
  'local-value': { name: 'handler' },
  'unknown-receiver-type': { receiver: 'self.session', method: 'request' },
  'type-resolution-off': { receiver: 'c', method: 'get' },
  'type-resolution-skipped': { receiver: 'c', method: 'get' },
  'external-base': { base: 'requests.Session', name: 'send' },
  'never-assigned': { attribute: 'timeout' },
  'undefined-name': { name: 'retry', module: 'shop.util' },
  'computed-import': {},
  'module-not-found': { module: '.missing' },
  'module-unavailable': { module: 'shop.big', name: 'helper' },
  'computed-class': {},
};

/** Each feature once: the record type makes the list complete at compile time. */
const NEWER_SYNTAX: readonly NewerSyntaxFeature[] = Object.keys({
  'except-star': true,
  'variadic-generics': true,
  'type-aliases': true,
  'type-parameters': true,
  'f-string-syntax': true,
  'type-parameter-defaults': true,
  'except-without-parentheses': true,
  'template-strings': true,
  'lazy-imports': true,
  'comprehension-unpacking': true,
} satisfies Record<NewerSyntaxFeature, true>) as NewerSyntaxFeature[];
/** One example per reason of base-unavailable, with the value that the reason takes. */
const BASE_UNAVAILABLE: readonly BaseUnavailableArgs[] = [
  { reason: 'noCommit' },
  { reason: 'invalidMainBranch', value: '-x' },
  { reason: 'mainBranchNotFound', mainBranch: 'trunk' },
  { reason: 'noMainBranch', candidates: ['main', 'master'] },
];
const UNREADABLE: readonly UnreadableReason[] = [
  'notRegular',
  'notFound',
  'accessDenied',
  'decodeFailed',
  'readFailed',
];
const GIT_UNAVAILABLE: readonly GitUnavailableReason[] = [
  'untrusted',
  'extensionDisabled',
  'gitDisabled',
  'gitMissing',
  'noRepository',
  'notOpened',
];

function expectLocalized(text: string): void {
  expect(text.startsWith('«') && text.endsWith('»'), text).toBe(true);
  // Every placeholder was filled in.
  expect(text, text).not.toMatch(/\{\w+\}/);
}

describe('diagnosticText', () => {
  it('localizes every diagnostic code with its args', () => {
    for (const [code, args] of Object.entries(DIAGNOSTIC_ARGS)) {
      const text = diagnosticText({ code: code as DiagnosticCode, args, message: 'English' });
      expectLocalized(text);
      for (const value of Object.values(args)) {
        // Enum args are localized, not shown as they are.
        const codes = ['except-star', 'hard', 'notRegular', 'untrusted', 'mainBranchNotFound'];
        if (typeof value === 'string' && !codes.includes(value)) {
          // symbol-replaced names its symbols by their dotted names.
          expect(text, code).toContain(code === 'symbol-replaced' ? symbolName(value) : value);
        }
      }
    }
  });

  // ADR 016: the engine reports a base version that needs a newer Python with range.revision.
  it('speaks of the base version when newer syntax is in the base', () => {
    const args: DiagnosticArgsByCode['newer-syntax'] = {
      feature: 'type-aliases',
      requiredVersion: '3.12',
      runningVersion: '3.10.20',
    };
    const range = {
      file: '/ws/m.py',
      start: { line: 0, character: 0 },
      end: { line: 0, character: 4 },
    };
    expect(
      diagnosticText({
        code: 'newer-syntax',
        args,
        message: '',
        range: { ...range, revision: '3f2c1d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e' },
      }),
    ).toBe(
      '«The base version uses «type aliases (PEP 695)», which needs Python 3.12; the engine runs Python 3.10.20, so its changes cannot be shown.»',
    );
    expect(diagnosticText({ code: 'newer-syntax', args, message: '', range })).toBe(
      '«This file uses «type aliases (PEP 695)», which needs Python 3.12; the engine runs Python 3.10.20.»',
    );
  });

  it('localizes the enum args too', () => {
    expect(
      diagnosticText({ code: 'file-unreadable', args: { reason: 'notFound' }, message: '' }),
    ).toBe('«The file could not be read: «it does not exist».»');
    expect(
      diagnosticText({ code: 'git-unavailable', args: { reason: 'gitMissing' }, message: '' }),
    ).toBe('«Change detection is unavailable: «no Git executable was found».»');
    expect(
      diagnosticText({
        code: 'newer-syntax',
        args: { feature: 'except-star', requiredVersion: '3.11', runningVersion: '3.10.20' },
        message: '',
      }),
    ).toBe(
      '«This file uses «except* (PEP 654)», which needs Python 3.11; the engine runs Python 3.10.20.»',
    );
    for (const kind of ['hard', 'soft'] as const) {
      expectLocalized(
        diagnosticText({
          code: 'import-cycle',
          args: { modules: 'a → b → a', count: 2, kind },
          message: '',
        }),
      );
    }
    for (const feature of NEWER_SYNTAX) {
      expectLocalized(newerSyntaxFeatureText(feature));
    }
    for (const reason of UNREADABLE) {
      expectLocalized(unreadableReasonText(reason));
    }
    for (const reason of GIT_UNAVAILABLE) {
      expectLocalized(gitUnavailableReasonText(reason));
    }
    for (const args of BASE_UNAVAILABLE) {
      const text = baseUnavailableText(args);
      expectLocalized(text);
      expect(diagnosticText({ code: 'base-unavailable', args, message: '' })).toBe(text);
    }
    expect(baseUnavailableText({ reason: 'noMainBranch', candidates: ['main', 'master'] })).toBe(
      '«Changes are not shown: none of main, master has a history in common with HEAD. Set hearback.diff.mainBranch.»',
    );
  });

  it('says when the file search was cut off', () => {
    const capped = { root: '/ws', limit: 5000, total: 7200 };
    expect(diagnosticText({ code: 'files-capped', args: capped, message: '' })).toBe(
      '«Only the first 5000 of the 7200 Python files in /ws are analyzed.»',
    );
    // The search stopped at its own limit, and it found more files than the host analyzes.
    const searchLimited = { ...capped, searchLimited: true };
    expect(diagnosticText({ code: 'files-capped', args: searchLimited, message: '' })).toBe(
      '«The folder /ws holds too many files to search them all; of the 7200 Python files found, at most 5000 are analyzed.»',
    );
    // It stopped, but every file it found is analyzed: the rest may lie beyond the search.
    for (const total of [4000, 5000]) {
      expect(
        diagnosticText({ code: 'files-capped', args: { ...searchLimited, total }, message: '' }),
      ).toBe(
        `«The folder /ws holds too many files to search them all; only the ${String(total)} Python files found are analyzed.»`,
      );
    }
  });

  it('names both symbols of symbol-replaced by their dotted names', () => {
    const args = { symbol: 'py:shop.Client.get~shop.py', shown: 'py:shop.Client.put~shop.py' };
    expect(diagnosticText({ code: 'symbol-replaced', args, message: '' })).toBe(
      '«"shop.Client.get" was not found; showing "shop.Client.put", which is now at its place.»',
    );
    // Both are required.
    expect(
      diagnosticText({ code: 'symbol-replaced', args: { symbol: 'py:a.f' }, message: 'English' }),
    ).toBe('English');
  });

  it('has texts for the optional args', () => {
    expectLocalized(diagnosticText({ code: 'symbol-not-found', message: 'English' }));
    expectLocalized(
      diagnosticText({
        code: 'rules-file-invalid',
        args: { path: '/ws/rules.json', detail: 'Unknown key.', rule: 2 },
        message: 'English',
      }),
    );
    expectLocalized(
      unresolvedReasonText({ reasonCode: 'undefined-name', args: { name: 'x' } }, ''),
    );
  });

  it('falls back to the English message for args that do not match the schema', () => {
    expect(
      diagnosticText({
        code: 'file-unreadable',
        args: { reason: 'exploded' } as never,
        message: 'The file could not be read.',
      }),
    ).toBe('The file could not be read.');
    // An English name instead of a code, as engines before NewerSyntaxFeature sent.
    expect(
      diagnosticText({
        code: 'newer-syntax',
        args: {
          feature: 'except* (PEP 654)' as NewerSyntaxFeature,
          requiredVersion: '3.11',
          runningVersion: '3.10.20',
        },
        message: 'This file uses except* (PEP 654).',
      }),
    ).toBe('This file uses except* (PEP 654).');
    // A reason without its value.
    expect(
      diagnosticText({
        code: 'base-unavailable',
        args: { reason: 'mainBranchNotFound' },
        message: 'The main branch was not found.',
      }),
    ).toBe('The main branch was not found.');
    expect(diagnosticText({ code: 'not-a-code' as DiagnosticCode, message: 'Fallback.' })).toBe(
      'Fallback.',
    );
  });

  it('falls back to the English message for keys of Object.prototype', () => {
    const fallback = (code: string, args: unknown): string =>
      diagnosticText({ code: code as DiagnosticCode, args: args as never, message: 'English' });
    // As codes: Object.prototype's functions would return "[object Object]" or a boolean.
    for (const code of ['toString', 'constructor', 'hasOwnProperty', '__proto__']) {
      expect(fallback(code, {}), code).toBe('English');
    }
    // As keys of the nested tables.
    for (const key of ['toString', 'constructor', '__proto__', 'valueOf']) {
      expect(fallback('file-unreadable', { reason: key }), key).toBe('English');
      expect(fallback('git-unavailable', { reason: key }), key).toBe('English');
      expect(fallback('base-unavailable', { reason: key }), key).toBe('English');
      expect(fallback('import-cycle', { kind: key, count: 2, modules: 'a → b → a' }), key).toBe(
        'English',
      );
      const versions = { requiredVersion: '3.12', runningVersion: '3.10.20' };
      expect(fallback('newer-syntax', { feature: key, ...versions }), key).toBe('English');
      expect(fallback('rules-file-invalid', { path: '/r.json', detail: 'Bad.', reason: key })).toBe(
        'English',
      );
    }
    for (const reasonCode of ['toString', 'constructor', '__proto__']) {
      expect(
        unresolvedReasonText({ reasonCode: reasonCode as UnresolvedReasonCode }, 'English reason'),
      ).toBe('English reason');
    }
  });

  it('falls back to the English message for missing or mistyped placeholder values', () => {
    const fallback = (code: string, args: unknown): string =>
      diagnosticText({ code: code as DiagnosticCode, args: args as never, message: 'English' });
    expect(fallback('syntax-error', {})).toBe('English');
    expect(fallback('syntax-error', undefined)).toBe('English');
    expect(fallback('syntax-error', null)).toBe('English');
    expect(fallback('self-unused', { method: { name: 'get' } })).toBe('English');
    expect(fallback('graph-truncated', { limit: '3000' })).toBe('English');
    expect(fallback('graph-truncated', { limit: 3000, edges: '12000' })).toBe('English');
    expect(fallback('graph-truncated', { limit: 3000, edges: 12_000 })).toBe(
      '«The graph was cut off at 12000 edges, before it reached 3000 nodes.»',
    );
    expect(fallback('file-too-large', { size: Number.NaN, limit: 1_048_576 })).toBe('English');
    expect(fallback('import-cycle', { kind: 'hard', count: 2 })).toBe('English');
    expect(fallback('rules-file-invalid', { path: '/r.json', rule: 2 })).toBe('English');
    expect(fallback('rules-file-invalid', { path: '/r.json', detail: 'Bad.', rule: '2' })).toBe(
      'English',
    );
    expect(fallback('base-unavailable', { reason: 'noMainBranch', candidates: [1] })).toBe(
      'English',
    );
    expect(fallback('base-unavailable', { reason: 'invalidMainBranch', value: 7 })).toBe('English');
    expect(fallback('files-capped', { root: '/ws', limit: 5000 })).toBe('English');
    expect(fallback('symbol-not-found', { symbol: 42 })).toBe('English');
    // Optional args may be left out.
    expectLocalized(fallback('symbol-not-found', {}));
    expectLocalized(fallback('rules-file-invalid', { path: '/r.json', detail: 'Bad.' }));
    // Missing or mistyped args of unresolved reasons: the English reason, never a placeholder.
    expect(unresolvedReasonText({ reasonCode: 'dynamic-call' }, 'English reason')).toBe(
      'English reason',
    );
    expect(
      unresolvedReasonText({ reasonCode: 'dynamic-call', args: { function: 7 } }, 'English reason'),
    ).toBe('English reason');
    expect(
      unresolvedReasonText(
        { reasonCode: 'undefined-name', args: { name: 'x', module: null } },
        'English reason',
      ),
    ).toBe('English reason');
  });

  it("shows byte counts in the display language's digits, as the webview does", () => {
    const tooLarge = {
      code: 'file-too-large',
      args: { size: 2_000_000, limit: 1_048_576 },
    } as const;
    const env = vscode.env as { language: string };
    try {
      expect(diagnosticText({ ...tooLarge, message: '' })).toBe(
        '«The file has 2,000,000 bytes, more than the limit of 1,048,576 bytes, and was skipped.»',
      );
      env.language = 'de';
      expect(diagnosticText({ ...tooLarge, message: '' })).toBe(
        '«The file has 2.000.000 bytes, more than the limit of 1.048.576 bytes, and was skipped.»',
      );
      // A language tag that Intl does not accept: the plain digits.
      env.language = 'not a language';
      expect(diagnosticText({ ...tooLarge, message: '' })).toBe(
        '«The file has 2000000 bytes, more than the limit of 1048576 bytes, and was skipped.»',
      );
    } finally {
      env.language = 'en';
    }
  });

  it('escapes bidirectional controls, as the webview does', () => {
    expect(
      diagnosticText({ code: 'self-unused', args: { method: 'get\u202Eevil' }, message: '' }),
    ).toBe('«get⟨U+202E⟩evil does not use self.»');
    expect(diagnosticText({ code: 'self-unused', args: {}, message: 'English\u2066' })).toBe(
      'English⟨U+2066⟩',
    );
  });

  it('shows a reason or feature that its table lacks as it is', () => {
    expect(newerSyntaxFeatureText('toString' as NewerSyntaxFeature)).toBe('toString');
    expect(unreadableReasonText('constructor' as UnreadableReason)).toBe('constructor');
    expect(gitUnavailableReasonText('__proto__' as GitUnavailableReason)).toBe('__proto__');
    expect(rulesFileInvalidReasonText('valueOf' as RulesFileInvalidReason)).toBe('valueOf');
    expect(() => baseUnavailableText({ reason: 'toString' } as never)).toThrow(TypeError);
  });
});

describe('rulesFileProblemText', () => {
  it('localizes every problem the host finds with the rules file', () => {
    const problems: readonly RulesFileProblem[] = [
      { reason: 'notFound' },
      { reason: 'notRegular' },
      { reason: 'tooLarge', limit: 1_048_576 },
      { reason: 'notUtf8' },
      { reason: 'accessDenied' },
      { reason: 'needsFolder' },
      { reason: 'restricted' },
      { reason: 'readFailed', code: 'EIO' },
      { reason: 'readFailed' },
    ];
    for (const problem of problems) {
      expectLocalized(rulesFileProblemText(problem));
    }
    expect(rulesFileProblemText({ reason: 'tooLarge', limit: 1_048_576 })).toBe(
      '«It is larger than 1048576 bytes.»',
    );
    expect(rulesFileProblemText({ reason: 'readFailed', code: 'EIO' })).toBe(
      '«The file could not be read (EIO).»',
    );
  });
});

describe('rulesFileInvalidReasonText', () => {
  const reasons: readonly RulesFileInvalidReason[] = Object.keys({
    invalidJson: true,
    schemaViolation: true,
    duplicateRule: true,
    unknownRule: true,
  } satisfies Record<RulesFileInvalidReason, true>) as RulesFileInvalidReason[];

  it('localizes every reason the engine gives for an invalid rules file', () => {
    for (const reason of reasons) {
      expectLocalized(rulesFileInvalidReasonText(reason));
    }
  });

  it('shows the localized reason instead of the English detail', () => {
    const english = 'rules[2].category must be one of output, logging, file.';
    for (const reason of reasons) {
      for (const rule of [undefined, 2]) {
        const text = diagnosticText({
          code: 'rules-file-invalid',
          args: {
            path: '/ws/rules.json',
            detail: english,
            reason,
            ...(rule === undefined ? {} : { rule }),
          },
          message: 'English',
        });
        expectLocalized(text);
        expect(text).toContain(rulesFileInvalidReasonText(reason));
        expect(text).not.toContain(english);
      }
    }
    // Without a reason, as from the host, the detail is shown as it is.
    expect(
      diagnosticText({
        code: 'rules-file-invalid',
        args: { path: '/ws/rules.json', detail: 'Die Datei existiert nicht.' },
        message: 'English',
      }),
    ).toContain('Die Datei existiert nicht.');
  });
});

describe('unresolvedReasonText', () => {
  it('localizes every reason code with its args', () => {
    for (const [reasonCode, args] of Object.entries(UNRESOLVED_ARGS)) {
      const text = unresolvedReasonText(
        { reasonCode: reasonCode as UnresolvedReasonCode, args },
        'English',
      );
      expectLocalized(text);
      for (const value of Object.values(args)) {
        expect(text, reasonCode).toContain(String(value));
      }
    }
  });

  it('falls back to the English reason for an unknown code', () => {
    expect(
      unresolvedReasonText({ reasonCode: 'new-reason' as UnresolvedReasonCode }, 'English reason'),
    ).toBe('English reason');
  });
});

describe('diagnosticMessage', () => {
  const tooLarge = {
    code: 'file-too-large',
    args: { size: 2_000_000, limit: 1_048_576 },
    message: 'English',
  } as const;
  const text =
    '«The file has 2,000,000 bytes, more than the limit of 1,048,576 bytes, and was skipped.»';

  it('names the file relative to its workspace folder, as the banners do', () => {
    expect(diagnosticMessage({ ...tooLarge, file: '/ws/pkg/big.py' }, { root: '/ws' })).toBe(
      `«pkg/big.py: ${text}»`,
    );
    // The file of a diagnostic with a range is the range's.
    const range = {
      file: '/ws/pkg/a.py',
      start: { line: 0, character: 0 },
      end: { line: 0, character: 1 },
    };
    expect(
      diagnosticMessage(
        { code: 'syntax-error', args: { detail: 'invalid syntax' }, message: '', range },
        { root: '/ws/', shownFile: '/ws/app.py' },
      ),
    ).toBe('«pkg/a.py: «Syntax error: invalid syntax»»');
    // Outside the folder, or without one, the whole path.
    expect(diagnosticMessage({ ...tooLarge, file: '/other/big.py' }, { root: '/ws' })).toBe(
      `«/other/big.py: ${text}»`,
    );
    expect(diagnosticMessage({ ...tooLarge, file: '/ws/big.py' }, { root: '' })).toBe(
      `«/ws/big.py: ${text}»`,
    );
    // Windows paths compare without case and separators, and keep the file's own separators.
    expect(
      diagnosticMessage({ ...tooLarge, file: 'c:\\WS\\pkg\\big.py' }, { root: 'C:\\ws' }),
    ).toBe(`«pkg\\big.py: ${text}»`);
  });

  it('leaves out the file the view was opened for, and a file a diagnostic does not name', () => {
    expect(
      diagnosticMessage(
        { ...tooLarge, file: '/ws/app.py' },
        { root: '/ws', shownFile: '/ws/app.py' },
      ),
    ).toBe(text);
    expect(
      diagnosticMessage(
        { code: 'changes-partial', args: { files: 3 }, message: '' },
        { root: '/ws', shownFile: '/ws/app.py' },
      ),
    ).toBe('«Change information is missing for 3 files.»');
    // A file that is not a string is no file.
    expect(diagnosticMessage({ ...tooLarge, file: 7 as never }, { root: '/ws' })).toBe(text);
  });

  it("escapes bidirectional controls in the file's path", () => {
    expect(diagnosticMessage({ ...tooLarge, file: '/ws/a\u202Eyp.py' }, { root: '/ws' })).toBe(
      `«a⟨U+202E⟩yp.py: ${text}»`,
    );
  });
});
