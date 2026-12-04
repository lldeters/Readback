// The host's texts of the built-in side-effect rules and detectors (P1-011). The l10n stub wraps
// each translated message in «…», so a text from the table shows the markers, and the engine's
// English description shows without them.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';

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

const { sideEffectRuleText } = await import('./sideEffectRuleText');

/** The ids of the engine's built-in rules and detectors (WP05's snapshot). */
const BUILTIN_RULE_IDS = JSON.parse(
  readFileSync(
    new URL('../../engine/tests/snapshots/rules/builtin-rule-ids.json', import.meta.url),
    'utf8',
  ),
) as string[];

describe('sideEffectRuleText', () => {
  it('has a localized text for every built-in rule and detector', () => {
    expect(BUILTIN_RULE_IDS).toHaveLength(28);
    const texts = BUILTIN_RULE_IDS.map((rule) => sideEffectRuleText(rule, 'English description'));
    for (const [index, text] of texts.entries()) {
      expect(text, BUILTIN_RULE_IDS[index]).toMatch(/^«[^«»]+»$/);
    }
    // One text per rule: no two rules share a description.
    expect(new Set(texts).size).toBe(texts.length);
  });

  it('shows the text of the rule, not the description the engine sent', () => {
    expect(sideEffectRuleText('file.open', 'Opens a file (engine).')).toBe('«Opens a file.»');
    expect(sideEffectRuleText('output.print', undefined)).toBe(
      '«Writes to standard output with print().»',
    );
  });

  it("keeps the description of a rule from the user's rules file or a newer engine", () => {
    expect(sideEffectRuleText('team.audit-log', 'Writes an audit record.')).toBe(
      'Writes an audit record.',
    );
    expect(sideEffectRuleText('team.audit-log', undefined)).toBeUndefined();
  });

  it("looks up only the table's own ids", () => {
    for (const rule of ['toString', 'constructor', '__proto__', 'hasOwnProperty', '']) {
      expect(sideEffectRuleText(rule, 'fallback'), rule).toBe('fallback');
    }
    for (const rule of [undefined, null, 42, {}, ['file.open']]) {
      expect(sideEffectRuleText(rule, 'fallback')).toBe('fallback');
    }
  });
});
