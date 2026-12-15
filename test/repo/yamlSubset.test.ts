// The YAML reader behind workflows.test.ts: what it reads, and what it refuses.
import { describe, expect, it } from 'vitest';
import { readYaml } from './yamlSubset';

describe('yamlSubset', () => {
  it('reads mappings, sequences, quoted and plain scalars, and comments', () => {
    expect(
      readYaml(
        [
          '# a comment',
          'name: CI # trailing',
          'on:',
          '  push:',
          '    branches: [\'**\', "main"]',
          '  pull_request:',
          'permissions: {}',
          'jobs:',
          '  build:',
          '    steps:',
          '      - uses: a/b@0123 # v1',
          '        with:',
          "          key: 'it''s # not a comment'",
          '      - run: echo "a: b"',
          '      -',
          '        name: nested',
          '    env: { A: x, B: "y" }',
          'list:',
          '- one',
          '- two',
        ].join('\n'),
      ),
    ).toEqual({
      name: 'CI',
      on: { push: { branches: ['**', 'main'] }, pull_request: null },
      permissions: {},
      jobs: {
        build: {
          steps: [
            { uses: 'a/b@0123', with: { key: "it's # not a comment" } },
            { run: 'echo "a: b"' },
            { name: 'nested' },
          ],
          env: { A: 'x', B: 'y' },
        },
      },
      list: ['one', 'two'],
    });
  });

  it('reads literal and folded block scalars', () => {
    expect(
      readYaml(
        [
          'run: |',
          '  if true; then',
          '    echo "#1"',
          '  fi',
          '',
          'if: >-',
          '  a ||',
          '  b',
          'keep: |-',
          '  x',
          'next: done',
        ].join('\n'),
      ),
    ).toEqual({
      run: 'if true; then\n  echo "#1"\nfi\n',
      if: 'a || b',
      keep: 'x',
      next: 'done',
    });
  });

  it.each([
    ['anchors', 'a: &x 1\nb: *x'],
    ['tags', 'a: !!str 1'],
    ['tabs', 'a:\n\tb: 1'],
    ['multi-line plain scalars', 'a: one\n  two'],
    ['documents', '---\na: 1'],
    ['duplicate keys', 'a: 1\na: 2'],
    ['nested flow collections', 'a: [[1]]'],
    ['stray indentation', 'a: 1\n    b: 2'],
    ['unterminated quotes', "a: 'x"],
  ])('refuses %s', (_, text) => {
    expect(() => readYaml(text)).toThrow();
  });
});
