// @ts-check
import js from '@eslint/js';
import prettier from 'eslint-config-prettier/flat';
import reactHooks from 'eslint-plugin-react-hooks';
import { defineConfig, globalIgnores } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const TEXT_ONLY = 'Render identifiers from analysed code as text only (spec 5.5).';
const PROPS_OF =
  'Read Node.props and Edge.props through propsOf() and edgePropsOf() (webview/src/graph/documentIndex.ts), which type them by kind.';
const NO_PROCESSES =
  'Change detection and the views start no processes: Git is read through the vscode.git API only (P1-038).';
const CHILD_PROCESS = '/^(node:)?child_process$/';
const NO_ONLY = 'Remove .only: a run narrowed to these tests still passes.';

/** Markup from analyzed code must never reach the DOM as HTML. */
const WEBVIEW_TEXT_ONLY = [
  { selector: "JSXAttribute[name.name='dangerouslySetInnerHTML']", message: TEXT_ONLY },
  { selector: 'MemberExpression[property.name=/^(innerHTML|outerHTML)$/]', message: TEXT_ONLY },
  { selector: "CallExpression[callee.property.name='insertAdjacentHTML']", message: TEXT_ONLY },
  {
    selector: "CallExpression[callee.property.name='write'][callee.object.name='document']",
    message: TEXT_ONLY,
  },
];

/**
 * No `.props`, `['props']` or `{ props }` outside documentIndex.ts, so every read of a node's or
 * edge's props goes through the kind-typed propsOf(). React's own `this.props` stays allowed.
 */
const WEBVIEW_PROPS_OF = [
  {
    selector:
      "MemberExpression[computed=false][property.name='props']:not([object.type='ThisExpression'])",
    message: PROPS_OF,
  },
  { selector: "MemberExpression[computed=true][property.value='props']", message: PROPS_OF },
  { selector: "ObjectPattern > Property[key.name='props']", message: PROPS_OF },
  { selector: "ObjectPattern > Property[key.value='props']", message: PROPS_OF },
];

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
      'no-restricted-syntax': ['error', ...WEBVIEW_TEXT_ONLY, ...WEBVIEW_PROPS_OF],
    },
  },
  {
    // The one module that reads props, typed by kind.
    files: ['webview/src/graph/documentIndex.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...WEBVIEW_TEXT_ONLY],
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: { globals: globals.node },
  },
  {
    // Vitest refuses .only on CI by itself, the VS Code runners through forbidOnly; this rule
    // catches a stray one before that, in npm run lint. Without an object it matches .only on
    // anything, so chained modifiers (it.skipIf(x).only, describe.sequential.only) and aliases too.
    files: ['**/*.test.{ts,tsx}'],
    rules: {
      'no-restricted-properties': ['error', { property: 'only', message: NO_ONLY }],
    },
  },
  prettier,
);
