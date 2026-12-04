// The built-in side-effect rules in the display language (P1-011); test/repo/l10nCodes.test.ts
// checks that the table covers every built-in rule id with English and German texts.
import * as l10n from '@vscode/l10n';
import { afterEach, describe, expect, it } from 'vitest';
import german from '../../../l10n/bundle.l10n.de.json';
import { badgeDescription } from '../../src/components/Badge';
import { sideEffectRuleText } from '../../src/l10n/sideEffectRules';

afterEach(() => {
  l10n.config({ contents: {} });
});

describe('sideEffectRuleText', () => {
  it('describes a built-in rule in the display language, a user rule by its description', () => {
    expect(sideEffectRuleText('output.print', 'English')).toBe(
      'Writes to standard output with print().',
    );
    expect(sideEffectRuleText('team.metrics', 'Sends metrics.')).toBe('Sends metrics.');
    for (const hostile of ['toString', 'constructor', '__proto__', 42]) {
      expect(sideEffectRuleText(hostile, 'Fallback.')).toBe('Fallback.');
    }
    l10n.config({ contents: german });
    expect(sideEffectRuleText('output.print', 'English')).toBe(
      'Schreibt mit print() in die Standardausgabe.',
    );
  });

  it('gives a side-effect badge without a detail the rule text', () => {
    l10n.config({ contents: german });
    const text = badgeDescription({
      kind: 'effect',
      category: 'network',
      confidence: 'certain',
      effects: [
        {
          category: 'network',
          rule: 'network.http-functions',
          description: 'Sends an HTTP request.',
          confidence: 'certain',
          evidence: [],
        },
      ],
    });
    expect(text).toContain('Sendet eine HTTP-Anfrage.');
  });
});
