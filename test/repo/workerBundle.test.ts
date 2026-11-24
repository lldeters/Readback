// The layout worker as it ships (ADR 018, P1-097): esbuild builds it like esbuild.mjs does, and the
// page joins it with the unmodified elk.bundled.js into one blob. Neither may load anything
// (webview workers cannot, and since VS Code 1.118 such requests hang), elkjs must stay out of
// Hearback's bundles, and the joined blob must work in a worker-like scope.
import * as esbuild from 'esbuild';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ViewKind } from '../../src/shared/generated/graph';
import {
  BASE_LAYOUT_OPTIONS,
  NESTED_LAYOUT_OPTIONS,
  VIEW_LAYOUT_OPTIONS,
  layoutOptionsFor,
} from '../../webview/src/graph/elk/options';
import { repoRoot } from './helpers';

const ELK_BUNDLE = path.join(repoRoot, 'node_modules', 'elkjs', 'lib', 'elk.bundled.js');
const elkSource = readFileSync(ELK_BUNDLE, 'utf8');
// webview/src/workerCheck.ts joins the scripts with this separator (checked below).
const SEPARATOR = '\n;\n';
const FORBIDDEN = ['importScripts', 'fetch(', 'import('] as const;

interface Built {
  readonly code: string;
  readonly inputs: readonly string[];
}

/** Builds an entry point the way esbuild.mjs does, in memory. */
async function build(entry: string, production: boolean): Promise<Built> {
  const result = await esbuild.build({
    absWorkingDir: repoRoot,
    entryPoints: [entry],
    bundle: true,
    write: false,
    metafile: true,
    minify: production,
    sourcemap: false,
    platform: 'browser',
    format: 'iife',
    target: 'chrome138',
    jsx: 'automatic',
    outdir: 'out/test-bundles',
    loader: { '.css': 'empty' },
    define: { 'process.env.NODE_ENV': production ? '"production"' : '"development"' },
    logLevel: 'silent',
  });
  const output = result.outputFiles.find((file) => file.path.endsWith('.js'));
  if (output === undefined) {
    throw new Error(`esbuild produced no JavaScript for ${entry}`);
  }
  return { code: output.text, inputs: Object.keys(result.metafile.inputs) };
}

const bundles: Record<'development' | 'production', Built> = {
  development: { code: '', inputs: [] },
  production: { code: '', inputs: [] },
};

beforeAll(async () => {
  bundles.development = await build('webview/worker/layout.worker.ts', false);
  bundles.production = await build('webview/worker/layout.worker.ts', true);
}, 60_000);

describe.each(['development', 'production'] as const)('the %s worker bundle', (mode) => {
  it.each(FORBIDDEN)('never calls %s', (pattern) => {
    expect(bundles[mode].code).not.toContain(pattern);
  });

  it.each(FORBIDDEN)('joined with elk.bundled.js, never calls %s', (pattern) => {
    expect(`${elkSource}${SEPARATOR}${bundles[mode].code}`).not.toContain(pattern);
  });

  it('contains no elkjs code and no other npm package', () => {
    expect(bundles[mode].inputs.filter((input) => input.includes('node_modules'))).toEqual([]);
    expect(bundles[mode].code).not.toContain('Eclipse Public License');
  });

  it('never gives ELK a worker URL or a worker factory', () => {
    expect(bundles[mode].code).not.toMatch(/workerUrl|workerFactory/);
  });
});

describe('the webview bundle', () => {
  it('leaves elkjs out (it only ever uses its types)', async () => {
    const main = await build('webview/src/main.tsx', true);
    expect(main.inputs.some((input) => input.includes('node_modules/react'))).toBe(true);
    expect(main.inputs.filter((input) => input.includes('elkjs'))).toEqual([]);
    expect(main.code).not.toContain('org.eclipse.elk');
  }, 60_000);

  it('joins the scripts with the separator these tests use', () => {
    const workerCheck = readFileSync(
      path.join(repoRoot, 'webview', 'src', 'workerCheck.ts'),
      'utf8',
    );
    expect(workerCheck).toContain(`export const SCRIPT_SEPARATOR = '\\n;\\n';`);
  });
});

interface ViolationEvent {
  readonly violatedDirective: string;
  readonly blockedURI: string;
}

/**
 * A classic worker's global scope in a vm context: self, its message and securitypolicyviolation
 * events and postMessage.
 */
function workerScope(globals: Record<string, unknown> = {}) {
  const listeners: ((event: { data: unknown }) => void)[] = [];
  const violationListeners: ((event: ViolationEvent) => void)[] = [];
  const posted: unknown[] = [];
  const scope: Record<string, unknown> = {
    setTimeout,
    clearTimeout,
    performance,
    console,
    WorkerGlobalScope: function WorkerGlobalScope() {
      // Only its existence matters: the worker serves when it finds it.
    },
    addEventListener: (type: string, listener: (event: unknown) => void) => {
      if (type === 'message') {
        listeners.push(listener);
      } else if (type === 'securitypolicyviolation') {
        violationListeners.push(listener);
      }
    },
    postMessage: (message: unknown) => {
      posted.push(structuredClone(message));
    },
    ...globals,
  };
  scope.self = scope;
  const context = vm.createContext(scope);
  // Messages reach a worker as structured clones made in its own realm; ELK's GWT code relies on
  // that (instanceof Array), so the data is recreated inside the context.
  const parse = vm.runInContext('JSON.parse', context) as (text: string) => unknown;
  /** Dispatches like a worker: to self.onmessage and to every listener. */
  const deliver = (message: unknown): void => {
    const data = parse(JSON.stringify(message));
    const handler = scope.onmessage;
    if (typeof handler === 'function') {
      (handler as (event: { data: unknown }) => void)({ data });
    }
    for (const listener of listeners) {
      listener({ data });
    }
  };
  /** Fires a Content Security Policy violation at the scope, as a browser does in a worker. */
  const violate = (event: ViolationEvent): void => {
    for (const listener of violationListeners) {
      listener(event);
    }
  };
  return { scope, context, posted, deliver, violate };
}

async function until(condition: () => boolean, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error('timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe('the worker in a worker scope', () => {
  it('forwards the CSP violations of its scope, which the page cannot see itself', () => {
    const { context, posted, violate } = workerScope();
    vm.runInContext(`${elkSource}${SEPARATOR}${bundles.production.code}`, context);
    violate({ violatedDirective: 'script-src', blockedURI: 'eval' });
    expect(posted).toEqual([{ type: 'cspViolation', directive: 'script-src', blockedUri: 'eval' }]);
  });

  it('constructs ELK for the layered algorithm only, without worker options', () => {
    const calls: unknown[] = [];
    const { context, scope } = workerScope({
      ELK: function FakeElk(this: unknown, args: unknown) {
        calls.push(args);
        // What elk.bundled.js does inside a worker.
        scope.onmessage = () => {
          throw new Error("ELK's dispatcher must not run");
        };
      },
    });
    vm.runInContext(bundles.production.code, context);
    expect(calls).toEqual([{ algorithms: ['layered'] }]);
    expect(scope.onmessage).toBeNull();
  });

  it('serves the blob of elk.bundled.js and the worker: ping, layout, and nothing for strays', async () => {
    const { context, scope, posted, deliver } = workerScope();
    vm.runInContext(`${elkSource}${SEPARATOR}${bundles.production.code}`, context);
    expect(typeof scope.ELK).toBe('function');
    // ELK's own dispatcher was removed: stray messages neither crash the worker nor get answers.
    expect(scope.onmessage).toBeNull();
    deliver(null);
    deliver({ cmd: 'algorithms', id: 3 });
    deliver({ type: 'ping', id: 1 });
    deliver({
      type: 'layout',
      id: 2,
      graph: {
        id: 'root',
        layoutOptions: { 'elk.algorithm': 'layered' },
        children: [
          { id: 'a', width: 40, height: 20 },
          { id: 'b', width: 40, height: 20 },
        ],
        edges: [{ id: 'e', sources: ['a'], targets: ['b'] }],
      },
    });
    await until(() => posted.length >= 2);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(posted).toHaveLength(2);
    const [pong, result] = posted as [Record<string, unknown>, Record<string, unknown>];
    expect(pong).toEqual({ type: 'pong', id: 1 });
    expect(result).toMatchObject({ type: 'layoutResult', id: 2 });
    expect(JSON.stringify(result)).not.toContain('$H');
    const graph = result.graph as { children: { id: string; x: number; y: number }[] };
    expect(graph.children.map((child) => [child.id, Number.isFinite(child.x)])).toEqual([
      ['a', true],
      ['b', true],
    ]);
  }, 30_000);

  it('answers every request with a failure when elk.bundled.js is missing', async () => {
    const { context, posted, deliver } = workerScope();
    vm.runInContext(bundles.production.code, context);
    deliver({ type: 'ping', id: 1 });
    await until(() => posted.length >= 1);
    expect(posted).toEqual([
      {
        type: 'failed',
        id: 1,
        message: 'elkjs is not loaded: the worker blob lacks elk.bundled.js.',
      },
    ]);
  });
});

describe('ELK options', () => {
  it('use only enum values that elk.bundled.js defines', () => {
    // ELK falls back to the default for an unknown value without a warning, so a misspelled value
    // would silently change the layout. GWT keeps enum constant names as string literals.
    // webview/test/options.test.ts checks that every value other than ELK's default changes a
    // layout; only this check covers the spelling of the defaults, which a layout cannot tell.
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
      expect(elkSource, value).toContain(`'${value}'`);
    }
    expect(elkSource).not.toContain("'ORTHOGONALLY'");
  });
});
