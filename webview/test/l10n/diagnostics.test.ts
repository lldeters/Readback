import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../../l10n/bundle.l10n.de.json';
import type { Diagnostic, Node } from '../../../src/shared/generated/graph';
import type { NodeOfKind } from '../../src/graph/documentIndex';
import {
  diagnosticText,
  gitUnavailableReasonText,
  newerSyntaxFeatureText,
} from '../../src/l10n/diagnostics';
import { unresolvedReasonText } from '../../src/l10n/unresolvedReasons';

afterEach(() => {
  l10n.config({ contents: {} });
});

function diagnostic(code: string, args: unknown, message = 'English fallback'): Diagnostic {
  return { severity: 'warning', code, args, message } as Diagnostic;
}

function unresolved(props: unknown, reason?: string): NodeOfKind<'unresolved'> {
  return {
    id: 'unresolved:x',
    kind: 'unresolved',
    label: 'getattr(self, name)()',
    ...(reason === undefined ? {} : { reason }),
    props,
  } as Node as NodeOfKind<'unresolved'>;
}

describe('diagnosticText', () => {
  it('fills in the args of a code', () => {
    expect(diagnosticText(diagnostic('self-unused', { method: '_log_retry' }))).toBe(
      '_log_retry does not use self.',
    );
    expect(
      diagnosticText(
        diagnostic('newer-syntax', {
          feature: 'type-parameters',
          requiredVersion: '3.12',
          runningVersion: '3.10.20',
        }),
      ),
    ).toBe(
      'This file uses type parameters (PEP 695), which needs Python 3.12; the engine runs Python 3.10.20.',
    );
    expect(
      diagnosticText(diagnostic('import-cycle', { modules: 'a → b → a', count: 2, kind: 'soft' })),
    ).toBe('Import cycle of 2 modules through deferred or type-only imports: a → b → a');
  });

  it('says files for changes-partial, like the host', () => {
    expect(diagnosticText(diagnostic('changes-partial', { files: 3 }))).toBe(
      'Change information is missing for 3 files.',
    );
  });

  it('has a text per base-unavailable reason and shows the values as they come', () => {
    const long = `${'x'.repeat(79)}…`;
    expect(diagnosticText(diagnostic('base-unavailable', { reason: 'noCommit' }))).toBe(
      'Changes are not shown: the repository has no commits yet.',
    );
    expect(
      diagnosticText(diagnostic('base-unavailable', { reason: 'invalidMainBranch', value: long })),
    ).toBe(
      `Changes are not shown: "${long}" is not a valid branch name (hearback.diff.mainBranch).`,
    );
    expect(
      diagnosticText(
        diagnostic('base-unavailable', { reason: 'mainBranchNotFound', mainBranch: 'trunk' }),
      ),
    ).toContain('the main branch "trunk" was not found');
    expect(
      diagnosticText(
        diagnostic('base-unavailable', {
          reason: 'noMainBranch',
          candidates: ['origin/main', 'main'],
        }),
      ),
    ).toBe(
      'Changes are not shown: none of origin/main, main has a history in common with HEAD. Set hearback.diff.mainBranch.',
    );
    // A reason without its value: the English message.
    expect(diagnosticText(diagnostic('base-unavailable', { reason: 'noMainBranch' }))).toBe(
      'English fallback',
    );
  });

  it('has the three texts of files-capped', () => {
    expect(
      diagnosticText(diagnostic('files-capped', { root: '/w', limit: 5000, total: 7000 })),
    ).toBe('Only the first 5000 of the 7000 Python files in /w are analyzed.');
    expect(
      diagnosticText(
        diagnostic('files-capped', { root: '/w', limit: 5000, total: 6000, searchLimited: true }),
      ),
    ).toBe(
      'The folder /w holds too many files to search them all; of the 6000 Python files found, at most 5000 are analyzed.',
    );
    expect(
      diagnosticText(
        diagnostic('files-capped', { root: '/w', limit: 5000, total: 4000, searchLimited: true }),
      ),
    ).toBe(
      'The folder /w holds too many files to search them all; only the 4000 Python files found are analyzed.',
    );
  });

  it('names both symbols of symbol-replaced, without scheme and suffix, bidi controls escaped', () => {
    expect(
      diagnosticText(
        diagnostic('symbol-replaced', {
          symbol: 'py:retrying_client.RetryingClient._request_with_retry',
          shown: 'py:sub.m.A.__init__~sub/m.py',
        }),
      ),
    ).toBe(
      '"retrying_client.RetryingClient._request_with_retry" was not found; showing "sub.m.A.__init__", which is now at its place.',
    );
    expect(
      diagnosticText(diagnostic('symbol-replaced', { symbol: 'py:m.f\u202e', shown: 'py:m.g' })),
    ).toBe('"m.f⟨U+202E⟩" was not found; showing "m.g", which is now at its place.');
    expect(diagnosticText(diagnostic('symbol-replaced', { symbol: 'py:m.f' }))).toBe(
      'English fallback',
    );
  });

  it('falls back to the English message for unknown codes and unusable args', () => {
    expect(diagnosticText(diagnostic('from-a-newer-engine', {}))).toBe('English fallback');
    expect(diagnosticText(diagnostic('toString', {}))).toBe('English fallback');
    expect(diagnosticText(diagnostic('file-unreadable', { reason: 'cosmic-rays' }))).toBe(
      'English fallback',
    );
    expect(diagnosticText(diagnostic('import-cycle', null))).toBe('English fallback');
  });

  it('falls back to the English message for keys of Object.prototype in nested tables', () => {
    expect(diagnosticText(diagnostic('file-unreadable', { reason: 'toString' }))).toBe(
      'English fallback',
    );
    expect(diagnosticText(diagnostic('git-unavailable', { reason: '__proto__' }))).toBe(
      'English fallback',
    );
    expect(diagnosticText(diagnostic('base-unavailable', { reason: 'constructor' }))).toBe(
      'English fallback',
    );
    expect(
      diagnosticText(
        diagnostic('import-cycle', { kind: 'hasOwnProperty', count: 2, modules: 'a → b → a' }),
      ),
    ).toBe('English fallback');
    expect(
      diagnosticText(
        diagnostic('newer-syntax', {
          feature: 'valueOf',
          requiredVersion: '3.12',
          runningVersion: '3.10.20',
        }),
      ),
    ).toBe('English fallback');
  });

  it('falls back to the English message for missing or mistyped placeholder values', () => {
    expect(diagnosticText(diagnostic('syntax-error', {}))).toBe('English fallback');
    expect(diagnosticText(diagnostic('syntax-error', undefined))).toBe('English fallback');
    expect(diagnosticText(diagnostic('self-unused', { method: { name: 'get' } }))).toBe(
      'English fallback',
    );
    expect(diagnosticText(diagnostic('graph-truncated', { limit: '3000' }))).toBe(
      'English fallback',
    );
    expect(diagnosticText(diagnostic('graph-truncated', { limit: 3000, edges: '12000' }))).toBe(
      'English fallback',
    );
    // The edge budget of a control flow says so, rather than a node count below the setting.
    expect(diagnosticText(diagnostic('graph-truncated', { limit: 3000, edges: 12_000 }))).toBe(
      'The graph was cut off at 12000 edges, before it reached 3000 nodes.',
    );
    expect(diagnosticText(diagnostic('rules-file-invalid', { path: '/r.json', rule: 2 }))).toBe(
      'English fallback',
    );
    expect(
      diagnosticText(diagnostic('base-unavailable', { reason: 'noMainBranch', candidates: [1] })),
    ).toBe('English fallback');
    expect(diagnosticText(diagnostic('files-capped', { root: '/w', limit: 5000 }))).toBe(
      'English fallback',
    );
    // Optional args may be left out.
    expect(diagnosticText(diagnostic('symbol-not-found', {}))).toBe(
      'There is no suitable class or function at this position.',
    );
    expect(
      diagnosticText(diagnostic('rules-file-invalid', { path: '/r.json', detail: 'Bad.' })),
    ).toBe(
      'The side-effect rules file /r.json cannot be used: Bad. The built-in rules still apply.',
    );
  });

  it("localizes the engine's reasons of rules-file-invalid in place of its English detail", () => {
    const detail = "Rule 2: 'calls' is not of type 'array'.";
    expect(
      diagnosticText(
        diagnostic('rules-file-invalid', { path: '/r.json', detail, reason: 'invalidJson' }),
      ),
    ).toBe(
      'The side-effect rules file /r.json cannot be used: It is not valid JSON. The built-in rules still apply.',
    );
    expect(
      diagnosticText(
        diagnostic('rules-file-invalid', {
          path: '/r.json',
          detail,
          reason: 'schemaViolation',
          rule: 2,
        }),
      ),
    ).toBe(
      'Rule 2 of the side-effect rules file /r.json is invalid: It does not match the schema of side-effect rules files. The built-in rules still apply.',
    );
    // A reason the table lacks, or a key of Object.prototype: the English message.
    for (const reason of ['cosmicRays', 'toString', '__proto__', 7, null]) {
      expect(
        diagnosticText(diagnostic('rules-file-invalid', { path: '/r.json', detail, reason })),
        String(reason),
      ).toBe('English fallback');
    }
    l10n.config({ contents: german });
    expect(
      diagnosticText(
        diagnostic('rules-file-invalid', { path: '/r.json', detail, reason: 'duplicateRule' }),
      ),
    ).toContain(german['Its id is already the id of another rule or a built-in rule.']);
  });

  it('shows a syntax feature or a Git reason it does not know as it is', () => {
    expect(newerSyntaxFeatureText('toString' as never)).toBe('toString');
    expect(gitUnavailableReasonText('constructor' as never)).toBe('constructor');
  });

  it('translates through the l10n bundle', () => {
    l10n.config({ contents: german });
    expect(diagnosticText(diagnostic('changes-partial', { files: 2 }))).toBe(
      'Für 2 Dateien fehlen die Änderungsinformationen.',
    );
    expect(diagnosticText(diagnostic('file-unreadable', { reason: 'notRegular' }))).toBe(
      'Die Datei konnte nicht gelesen werden: sie ist keine reguläre Datei.',
    );
    expect(newerSyntaxFeatureText('except-star')).toBe(german['except* (PEP 654)']);
    expect(gitUnavailableReasonText('noRepository')).toBe(
      'die Datei liegt in keinem Git-Repository',
    );
  });
});

describe('unresolvedReasonText', () => {
  it('fills in the args of the reason code', () => {
    expect(
      unresolvedReasonText(
        unresolved({ reasonCode: 'dynamic-call', args: { function: 'getattr' } }, 'English'),
      ),
    ).toBe('The target is looked up at run time with getattr.');
    expect(
      unresolvedReasonText(
        unresolved({
          reasonCode: 'type-resolution-off',
          args: { receiver: 'c', method: 'get' },
        }),
      ),
    ).toBe('c.get() needs type-aware resolution, which is turned off (hearback.engine.useJedi).');
  });

  it('falls back to the reason, then to the label', () => {
    expect(unresolvedReasonText(unresolved({ reasonCode: 'no-such-code' }, 'English reason'))).toBe(
      'English reason',
    );
    expect(unresolvedReasonText(unresolved(undefined))).toBe('getattr(self, name)()');
    // Missing or mistyped args: the reason, never a placeholder.
    expect(unresolvedReasonText(unresolved({ reasonCode: 'dynamic-call' }, 'English reason'))).toBe(
      'English reason',
    );
    expect(
      unresolvedReasonText(
        unresolved({ reasonCode: 'dynamic-call', args: { function: 7 } }, 'English reason'),
      ),
    ).toBe('English reason');
    expect(
      unresolvedReasonText(
        unresolved({ reasonCode: 'undefined-name', args: { name: 'x', module: null } }, 'Reason'),
      ),
    ).toBe('Reason');
    expect(
      unresolvedReasonText(unresolved({ reasonCode: 'constructor', args: {} }, 'English reason')),
    ).toBe('English reason');
  });

  it('translates through the l10n bundle', () => {
    l10n.config({ contents: german });
    expect(
      unresolvedReasonText(unresolved({ reasonCode: 'computed-import' }, 'English reason')),
    ).toBe('Der Modulname wird zur Laufzeit berechnet.');
  });
});
