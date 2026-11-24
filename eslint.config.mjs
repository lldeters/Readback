// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier/flat';
import reactHooks from 'eslint-plugin-react-hooks';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const TEXT_ONLY = 'Render identifiers from analysed code as text only (spec 5.5).';
const NO_PROCESSES =
  'Change detection and the views start no processes: Git is read through the vscode.git API only (P1-038).';
const CHILD_PROCESS = '/^(node:)?child_process$/';

export default defineConfig(
  globalIgnores([
    'dist/',
    'out/',
    'coverage/',
    '.vscode-test/',
    '.vitest/',
    '.cache/',
    'engine/',
    'node_modules/',
    // Temporary git worktrees of AI coding agents.
    '.claude/worktrees/',
    // A copy of the Git extension's API types that keeps upstream's formatting.
    'src/changes/git.d.ts',
  ]),
  js.configs.recommended,
  {
    rules: {
      'no-eval': 'error',
      'no-new-func': 'error',
    },
  },
  {
    files: ['**/*.{ts,tsx,mts}'],
    extends: [tseslint.configs.strictTypeChecked, tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: {
        projectService: { allowDefaultProject: ['vitest.config.mts'] },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/restrict-template-expressions': ['error', { allowNumber: true }],
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrorsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['src/changes/**/*.ts', 'src/views/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            { name: 'child_process', message: NO_PROCESSES },
            { name: 'node:child_process', message: NO_PROCESSES },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        { selector: `ImportExpression[source.value=${CHILD_PROCESS}]`, message: NO_PROCESSES },
        {
          selector: `CallExpression[callee.name='require'][arguments.0.value=${CHILD_PROCESS}]`,
          message: NO_PROCESSES,
        },
      ],
    },
  },
  {
    files: ['webview/**/*.{ts,tsx}'],
    extends: [reactHooks.configs.flat.recommended],
    languageOptions: { globals: globals.browser },
    rules: {
      'no-restricted-syntax': [
        'error',
        { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: TEXT_ONLY },
        {
          selector: 'MemberExpression[property.name=/^(innerHTML|outerHTML)$/]',
          message: TEXT_ONLY,
        },
        {
          selector: "CallExpression[callee.property.name='insertAdjacentHTML']",
          message: TEXT_ONLY,
        },
        {
          selector: "CallExpression[callee.property.name='write'][callee.object.name='document']",
          message: TEXT_ONLY,
        },
      ],
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: { globals: globals.node },
  },
  prettier,
);
