// What the layout worker gets from the shipped files (ADR 018): elkjs as published, and option
// values that ELK actually defines.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ViewKind } from '../../src/shared/generated/graph';
import {
  BASE_LAYOUT_OPTIONS,
  NESTED_LAYOUT_OPTIONS,
  VIEW_LAYOUT_OPTIONS,
  layoutOptionsFor,
} from '../../webview/src/graph/elk/options';
import { repoRoot } from './helpers';

const ELK_BUNDLE = path.join(repoRoot, 'node_modules', 'elkjs', 'lib', 'elk.bundled.js');

describe('ELK options', () => {
  it('use only enum values that elk.bundled.js defines', () => {
    // ELK falls back to the default for an unknown value without a warning, so a misspelled value
    // would silently change the layout. GWT keeps enum constant names as string literals.
    const source = readFileSync(ELK_BUNDLE, 'utf8');
    const views = Object.keys(VIEW_LAYOUT_OPTIONS) as ViewKind[];
    const optionSets = [
      ...views.map((view) => layoutOptionsFor(view, { boxes: 1000, ports: 0, edges: 0 })),
      { ...BASE_LAYOUT_OPTIONS, ...NESTED_LAYOUT_OPTIONS },
    ];
    const enumValues = new Set(
      optionSets.flatMap((options) =>
        Object.values(options).filter((value) => /^[A-Z][A-Z_]+$/.test(value)),
      ),
    );
    expect(enumValues.size).toBeGreaterThan(5);
    for (const value of enumValues) {
      expect(source, value).toContain(`'${value}'`);
    }
    expect(source).not.toContain("'ORTHOGONALLY'");
  });
});
