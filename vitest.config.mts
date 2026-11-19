import { fileURLToPath } from 'node:url';
import { configDefaults, defineConfig } from 'vitest/config';

// The 'vscode' module only exists inside the extension host. Unit tests get a small stub that
// individual tests can extend with vi.mock('vscode', ...).
const vscodeStub = fileURLToPath(new URL('./test/stubs/vscode.ts', import.meta.url));

export default defineConfig({
  test: {
    projects: [
      {
        resolve: { alias: { vscode: vscodeStub } },
        test: {
          name: 'extension',
          include: ['src/**/*.test.ts'],
          environment: 'node',
        },
      },
      {
        test: {
          name: 'webview',
          include: ['webview/**/*.test.{ts,tsx}'],
          exclude: [...configDefaults.exclude, 'webview/test/perf/**'],
          environment: 'jsdom',
          setupFiles: ['webview/test/setup.ts'],
        },
      },
      {
        // The layout performance gate (npm run test:perf), not part of test:unit: it takes
        // seconds and gates only on Linux (ADR 018).
        test: {
          name: 'perf',
          include: ['webview/test/perf/**/*.perf.test.ts'],
          environment: 'node',
          testTimeout: 240_000,
        },
      },
      {
        test: {
          name: 'repo',
          include: ['test/repo/**/*.test.ts'],
          environment: 'node',
        },
      },
    ],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts', 'webview/src/**/*.{ts,tsx}', 'webview/worker/**/*.ts'],
      exclude: ['**/*.test.{ts,tsx}', 'src/shared/generated/**'],
      reporter: ['text', 'lcov'],
    },
  },
});
