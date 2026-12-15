// Hearback works offline and collects no telemetry (spec 8, P1-127, SECURITY.md): the extension
// host opens no connection and reports nothing, its runtime dependencies are the ones the ADRs
// name, and none of them is an HTTP client or a telemetry SDK. The engine is guarded by ruff's
// banned-api rules and the audit hook (ADR 003), the page by its Content Security Policy (ADR 008).
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { asRecord, readJson, readText } from './helpers';
import { importsOf, sourceModules } from './moduleImports';

/** Node modules and packages that open connections. */
const NETWORK_MODULES =
  /^(node:)?(http|https|http2|net|tls|dgram|dns|dns\/promises)$|^(undici|axios|node-fetch|got|ky|request|superagent|cross-fetch|ws|socket\.io-client|isomorphic-fetch)(\/|$)/;

/** Packages that report usage or errors to a service. */
const TELEMETRY_PACKAGES =
  /telemetry|applicationinsights|analytics|sentry|posthog|mixpanel|amplitude|segment|datadog|bugsnag|rollbar|newrelic|opentelemetry|honeycomb|logrocket/i;

/** Calls that reach the network, a browser or an account, or read the telemetry setting. */
const NETWORK_CALLS = new Set([
  'fetch',
  'sendBeacon',
  'openExternal',
  'asExternalUri',
  'createTelemetryLogger',
  'getSession',
]);
/** Constructors of browser connections. */
const NETWORK_CONSTRUCTORS = new Set(['XMLHttpRequest', 'WebSocket', 'EventSource']);
/** VS Code API that only telemetry or accounts need. */
const NETWORK_PROPERTIES = new Set([
  'isTelemetryEnabled',
  'onDidChangeTelemetryEnabled',
  'telemetryLevel',
  'authentication',
]);

/**
 * The documented exceptions. The page fetches its own two worker scripts from the webview's
 * resource origin and starts the layout worker from a blob URL (ADR 008, ADR 018); its Content
 * Security Policy allows no other source. workerCheck.ts calls fetch() in its browser environment
 * and through that injectable environment.
 */
const ALLOWED: readonly string[] = [
  'webview/src/workerCheck.ts: fetch()',
  'webview/src/workerCheck.ts: fetch()',
];

/** The runtime dependencies and the record that names each. None of them opens a connection. */
const RUNTIME_DEPENDENCIES: Readonly<Record<string, string>> = {
  '@vscode/l10n': 'ADR 008: the page localizes from the bundle the host passes in',
  '@vscode/python-extension': 'ADR 004: reads the interpreter the Python extension selected',
  '@xyflow/react': 'ADR 001, ADR 008: the graph canvas',
  elkjs: 'ADR 018: the layout, run in a worker',
  react: 'ADR 001, ADR 008: the webview',
  'react-dom': 'ADR 001, ADR 008: the webview',
  'vscode-jsonrpc': 'ADR 005: JSON-RPC over the engine process stdio',
};

const manifest = asRecord(readJson('package.json'));
const CODE = [
  ...sourceModules('src'),
  ...sourceModules('webview/src'),
  ...sourceModules('webview/worker'),
];

/** Each use of a network API in a module, as 'file: name()' or 'file: new Name' or 'file: .name'. */
function networkUses(file: string): string[] {
  const source = ts.createSourceFile(
    file,
    readText(file),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const uses: string[] = [];
  const nameOf = (expression: ts.Expression): string | undefined => {
    if (ts.isIdentifier(expression)) {
      return expression.text;
    }
    if (ts.isPropertyAccessExpression(expression)) {
      return expression.name.text;
    }
    if (
      ts.isElementAccessExpression(expression) &&
      ts.isStringLiteral(expression.argumentExpression)
    ) {
      return expression.argumentExpression.text;
    }
    return undefined;
  };
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = nameOf(node.expression);
      if (name !== undefined && NETWORK_CALLS.has(name)) {
        uses.push(`${file}: ${name}()`);
      }
    } else if (ts.isNewExpression(node)) {
      const name = nameOf(node.expression);
      if (name !== undefined && NETWORK_CONSTRUCTORS.has(name)) {
        uses.push(`${file}: new ${name}`);
      }
    } else if (ts.isPropertyAccessExpression(node) && NETWORK_PROPERTIES.has(node.name.text)) {
      uses.push(`${file}: .${node.name.text}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return uses;
}

describe('no network and no telemetry (P1-127)', () => {
  it('imports no network module in the extension host or the page', () => {
    const offenders = CODE.flatMap((file) =>
      importsOf(file)
        .filter(({ specifier }) => NETWORK_MODULES.test(specifier))
        .map(({ specifier }) => `${file}: ${specifier}`),
    );
    expect(offenders).toEqual([]);
  });

  it('makes no network call and reads no telemetry or account API, apart from the documented ones', () => {
    expect(CODE.flatMap(networkUses)).toEqual(ALLOWED);
  });

  it('has exactly the runtime dependencies the ADRs name', () => {
    expect(Object.keys(asRecord(manifest.dependencies)).sort()).toEqual(
      Object.keys(RUNTIME_DEPENDENCIES).sort(),
    );
  });

  it('has no telemetry package or HTTP client among its dependencies, also transitively', () => {
    const lock = asRecord(asRecord(readJson('package-lock.json')).packages);
    const names = Object.keys(lock)
      .filter((key) => key !== '')
      .map((key) => key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length));
    const declared = [
      ...Object.keys(asRecord(manifest.dependencies)),
      ...Object.keys(asRecord(manifest.devDependencies)),
    ];
    expect(declared.filter((name) => TELEMETRY_PACKAGES.test(name))).toEqual([]);
    // Runtime packages only: development tools such as vsce talk to the Marketplace by design.
    const runtime = Object.entries(lock)
      .filter(([key, entry]) => {
        const record = asRecord(entry);
        return key !== '' && record.dev !== true && record.devOptional !== true;
      })
      .map(([key]) => key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length));
    expect(runtime.length).toBeGreaterThan(Object.keys(RUNTIME_DEPENDENCIES).length);
    expect(names.length).toBeGreaterThan(runtime.length);
    expect(
      runtime.filter((name) => TELEMETRY_PACKAGES.test(name) || NETWORK_MODULES.test(name)),
    ).toEqual([]);
  });

  it('finds the uses it looks for', () => {
    expect(NETWORK_MODULES.test('node:https')).toBe(true);
    expect(NETWORK_MODULES.test('net')).toBe(true);
    expect(NETWORK_MODULES.test('node:fs')).toBe(false);
    expect(NETWORK_MODULES.test('vscode-jsonrpc/node')).toBe(false);
    expect(TELEMETRY_PACKAGES.test('@vscode/extension-telemetry')).toBe(true);
    expect(networkUses('webview/src/workerCheck.ts')).toEqual(ALLOWED);
  });
});
