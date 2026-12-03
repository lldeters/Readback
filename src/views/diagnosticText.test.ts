// Every code of the engine has a localized host text (D24). The l10n stub wraps each translated
// message in «…», so text outside the markers would be hard-coded English; the args must appear in
// the text, not as raw placeholders.
import { describe, expect, it, vi } from 'vitest';
import type { RulesFileProblem } from '../engine/analysis/rulesFile';
import type {
  DiagnosticArgsByCode,
  DiagnosticCode,
  GitUnavailableReason,
  NewerSyntaxFeature,
  UnreadableReason,
  UnresolvedArgsByCode,
  UnresolvedReasonCode,
} from '../shared/generated/graph';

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

const {
  diagnosticText,
  gitUnavailableReasonText,
  newerSyntaxFeatureText,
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
        const codes = ['except-star', 'hard', 'notRegular', 'untrusted'];
        if (typeof value === 'string' && !codes.includes(value)) {
          expect(text, code).toContain(value);
        }
      }
    }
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
    expect(diagnosticText({ code: 'not-a-code' as DiagnosticCode, message: 'Fallback.' })).toBe(
      'Fallback.',
    );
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
