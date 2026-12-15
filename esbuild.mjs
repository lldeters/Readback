// @ts-check
// Builds the extension host bundle, the webview bundle and the layout worker bundle, and copies the
// unmodified elkjs files next to the webview bundles.
//   node esbuild.mjs                 development build (source maps)
//   node esbuild.mjs --production    minified build without source maps (used for packaging)
//   node esbuild.mjs --watch         incremental rebuilds (F5 pre-launch task)
//   node esbuild.mjs --tests         additionally bundles the VS Code integration tests into out/test
import * as esbuild from 'esbuild';
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

const args = new Set(process.argv.slice(2));
const production = args.has('--production');
const watch = args.has('--watch');
const tests = args.has('--tests');

// Oldest runtimes for engines.vscode ^1.105.0: Electron 37 = Node 22.19 / Chromium 138.
const NODE_TARGET = 'node22';
const WEBVIEW_TARGET = 'chrome138';

/**
 * Prints the lines the problem matcher in .vscode/tasks.json waits for. All bundles share one
 * counter, so "finished" only appears once every bundle is done and F5 never launches early.
 */
let activeBuilds = 0;
/** @type {import('esbuild').Plugin} */
const problemMatcher = {
  name: 'problem-matcher',
  setup(build) {
    build.onStart(() => {
      if (activeBuilds++ === 0) {
        console.log('[watch] build started');
      }
    });
    build.onEnd((result) => {
      for (const { text, location } of result.errors) {
        console.error(`✘ [ERROR] ${text}`);
        if (location) {
          console.error(`    ${location.file}:${location.line}:${location.column}:`);
        }
      }
      if (--activeBuilds === 0) {
        console.log('[watch] build finished');
      }
    });
  },
};

/**
 * Writes the esbuild metafile to out/meta/<name>.json; scripts/notices.mjs reads it to find every
 * third-party package that ends up in a bundle.
 * @param {string} name
 * @returns {import('esbuild').Plugin}
 */
const metafileWriter = (name) => ({
  name: 'metafile-writer',
  setup(build) {
    build.onEnd(async (result) => {
      if (result.metafile) {
        await mkdir('out/meta', { recursive: true });
        await writeFile(`out/meta/${name}.json`, JSON.stringify(result.metafile));
      }
    });
  },
});

/** @type {import('esbuild').BuildOptions} */
const common = {
  bundle: true,
  minify: production,
  sourcemap: production ? false : 'linked',
  sourcesContent: false,
  metafile: true,
  logLevel: watch ? 'silent' : 'info',
};

/** @type {Array<{ name: string, options: import('esbuild').BuildOptions }>} */
const builds = [
  {
    name: 'extension',
    options: {
      ...common,
      entryPoints: ['src/extension.ts'],
      outfile: 'dist/extension.js',
      platform: 'node',
      format: 'cjs',
      target: NODE_TARGET,
      external: ['vscode'],
    },
  },
  {
    name: 'webview',
    options: {
      ...common,
      entryPoints: ['webview/src/main.tsx'],
      outfile: 'dist/webview/main.js',
      platform: 'browser',
      format: 'iife',
      target: WEBVIEW_TARGET,
      jsx: 'automatic',
      define: { 'process.env.NODE_ENV': production ? '"production"' : '"development"' },
    },
  },
  {
    name: 'worker',
    options: {
      ...common,
      entryPoints: ['webview/worker/layout.worker.ts'],
      outfile: 'dist/webview/layout.worker.js',
      platform: 'browser',
      format: 'iife',
      target: WEBVIEW_TARGET,
    },
  },
];

if (tests) {
  // Loaded here, so that the test build's changes stay within this block.
  const { existsSync } = await import('node:fs');
  const { rm } = await import('node:fs/promises');
  // A fresh folder each time: the labels load every *.test.js they find there, so the bundle of a
  // renamed or deleted test would otherwise keep running.
  await rm('out/test', { recursive: true, force: true });
  // One folder per test label of .vscode-test.mjs, plus the Restricted Mode suite. esbuild rejects
  // a pattern whose folder does not exist, so folders that a later work package adds are skipped.
  const testEntries = [
    'test/integration/**/*.test.ts',
    'test/changes/**/*.test.ts',
    'test/multiroot/**/*.test.ts',
    'test/untrusted/**/*.ts',
  ].filter((pattern) => existsSync(pattern.slice(0, pattern.indexOf('/**'))));
  builds.push({
    name: 'tests',
    options: {
      ...common,
      metafile: false,
      minify: false,
      sourcemap: 'inline',
      entryPoints: testEntries,
      outbase: 'test',
      outdir: 'out/test',
      platform: 'node',
      format: 'cjs',
      target: NODE_TARGET,
      external: ['vscode', 'mocha'],
    },
  });
}

/**
 * elkjs ships as its own unmodified files, never bundled with Hearback's code (ADR 009, ADR 018):
 * the page fetches elk.bundled.js and starts the layout worker from it and layout.worker.js. The
 * copies are described in the metafile format in out/meta/elkjs.json, so that the license gate
 * (scripts/notices.mjs) lists them like a bundle.
 */
async function copyElkjs() {
  const require = createRequire(import.meta.url);
  const packageDirectory = path.dirname(require.resolve('elkjs/package.json'));
  const files = [
    { from: path.join(packageDirectory, 'lib', 'elk.bundled.js'), to: 'elk.bundled.js' },
    { from: path.join(packageDirectory, 'LICENSE.md'), to: 'LICENSE.md' },
  ];
  await mkdir('dist/webview/elkjs', { recursive: true });
  /** @type {Record<string, { bytes: number, imports: never[] }>} */
  const inputs = {};
  /** @type {Record<string, object>} */
  const outputs = {};
  for (const { from, to } of files) {
    const output = `dist/webview/elkjs/${to}`;
    await copyFile(from, output);
    const { size } = await stat(output);
    // Relative to the working directory, like the input paths esbuild writes.
    const input = path.relative(process.cwd(), from).replaceAll('\\', '/');
    inputs[input] = { bytes: size, imports: [] };
    outputs[output] = {
      imports: [],
      exports: [],
      inputs: { [input]: { bytesInOutput: size } },
      bytes: size,
    };
  }
  await mkdir('out/meta', { recursive: true });
  await writeFile('out/meta/elkjs.json', JSON.stringify({ inputs, outputs }));
}

await copyElkjs();

const withPlugins = builds.map(({ name, options }) => ({
  ...options,
  plugins: [
    ...(options.metafile ? [metafileWriter(name)] : []),
    ...(watch ? [problemMatcher] : []),
  ],
}));

if (watch) {
  const contexts = await Promise.all(withPlugins.map((options) => esbuild.context(options)));
  await Promise.all(contexts.map((context) => context.watch()));
} else {
  await Promise.all(withPlugins.map((options) => esbuild.build(options)));
}
