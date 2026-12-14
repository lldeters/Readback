// The language-server comparison of the call graph (WP24, P1-071) in VS Code: the test registers a
// call hierarchy provider of its own, as a Python language server does, shows the call graph of
// RetryingClient.get through the engine, and compares it as the page's "Compare with language
// server" does (hearback._test.compareWithLanguageServer runs the same controller method). The
// merged document must keep the engine's edges, flag what the provider does not report and add
// what only the provider reports as inferred edges; the page shows it and the result as a banner.
// Without a provider (the integration tests run with --disable-extensions, so there is none) the
// banner says why. The fake provider's calls are made up where the fixture has no such call.
import * as assert from 'node:assert';
import * as vscode from 'vscode';
import type { Edge, GraphDocument } from '../../src/shared/generated/graph';
import type { LanguageServerComparison } from '../../src/shared/webviewProtocol';
import {
  command,
  cursorAt,
  fixtureUri,
  graphPanelState,
  lastGraph,
  serialNow,
  shownAfter,
  waitFor,
} from './helpers';

const GET = 'py:retrying_client.RetryingClient.get';
const REQUEST_WITH_RETRY = 'py:retrying_client.RetryingClient._request_with_retry';
const SEND = 'py:retrying_client.RetryingClient._send';
const LOG_RETRY = 'py:retrying_client.RetryingClient._log_retry';
const COMPARE = 'hearback._test.compareWithLanguageServer';

function range(line: number, start: number, endLine: number, end: number): vscode.Range {
  return new vscode.Range(line, start, endLine, end);
}

/** A method of the fixture as a language server names it (zero-based lines). */
function method(
  name: string,
  whole: vscode.Range,
  selection: vscode.Range,
  kind: vscode.SymbolKind = vscode.SymbolKind.Method,
) {
  return new vscode.CallHierarchyItem(kind, name, 'RetryingClient', fixtureUri(), whole, selection);
}

/**
 * A provider that confirms get → _request_with_retry → _send, does not report
 * _request_with_retry → _log_retry, and reports two calls the engine does not have:
 * _request_with_retry → call_by_name, and a call of get from the property timeout.
 */
function fakeProvider(): vscode.CallHierarchyProvider {
  const get = method('get', range(17, 4, 22, 19), range(17, 8, 17, 11));
  const request = method('_request_with_retry', range(24, 4, 30, 47), range(24, 8, 24, 27));
  const send = method('_send', range(32, 4, 33, 71), range(32, 8, 32, 13));
  const byName = method('call_by_name', range(38, 4, 39, 38), range(38, 8, 38, 20));
  const timeout = method(
    'timeout',
    range(13, 4, 15, 28),
    range(14, 8, 14, 15),
    vscode.SymbolKind.Property,
  );
  return {
    prepareCallHierarchy: (_document, position) => (get.range.contains(position) ? get : undefined),
    provideCallHierarchyOutgoingCalls: (item) => {
      switch (item.name) {
        case 'get':
          return [new vscode.CallHierarchyOutgoingCall(request, [range(20, 20, 20, 39)])];
        case '_request_with_retry':
          return [
            new vscode.CallHierarchyOutgoingCall(send, [range(27, 28, 27, 33)]),
            new vscode.CallHierarchyOutgoingCall(byName, [range(29, 16, 29, 31)]),
          ];
        default:
          return [];
      }
    },
    provideCallHierarchyIncomingCalls: (item) =>
      item.name === 'get'
        ? [new vscode.CallHierarchyIncomingCall(timeout, [range(15, 15, 15, 28)])]
        : [],
  };
}

function callEdge(document: GraphDocument, source: string, target: string): Edge | undefined {
  return document.edges.find(
    (edge) => edge.kind === 'calls' && edge.source === source && edge.target === target,
  );
}

/** Shows the call graph of RetryingClient.get through Hearback: Show Call Graph. */
async function showCallGraph(): Promise<GraphDocument> {
  await cursorAt(18, 8);
  const after = await serialNow();
  await command('hearback.showCallGraph');
  const { graph } = await shownAfter(
    after,
    (document) => document.view === 'callGraph' && document.focus === GET,
    'the call graph of RetryingClient.get',
  );
  return graph.document;
}

/** Waits until the page reports the banner of the comparison's outcome. */
async function bannerShown(key: string): Promise<void> {
  await waitFor(
    async () => ((await graphPanelState()).banners?.includes(key) === true ? true : undefined),
    30_000,
    `the page's banner ${key}`,
  );
}

suite('Language-server comparison', function () {
  this.timeout(180_000);
  let registration: vscode.Disposable | undefined;

  teardown(() => {
    registration?.dispose();
    registration = undefined;
  });

  test('a call hierarchy provider adds inferred edges and flags what it does not report (P1-071)', async () => {
    registration = vscode.languages.registerCallHierarchyProvider(
      { language: 'python', scheme: 'file' },
      fakeProvider(),
    );
    const engine = await showCallGraph();
    assert.ok(
      callEdge(engine, GET, REQUEST_WITH_RETRY),
      'the engine finds get → _request_with_retry',
    );
    const before = await serialNow();
    const result = await command<LanguageServerComparison | null>(COMPARE);
    assert.deepStrictEqual(result, {
      outcome: 'compared',
      complete: true,
      confirmed: 2,
      notReported: 1,
      resolved: 0,
      added: 2,
    });
    const { graph, state } = await shownAfter(
      before,
      (document) => document.edges.some((edge) => edge.id.startsWith('ls:calls:')),
      'the call graph merged with the language server',
    );
    const merged = graph.document;
    assert.strictEqual(graph.target?.nodeId, GET);
    const check = (source: string, target: string) =>
      (callEdge(merged, source, target)?.props as { languageServer?: string } | undefined)
        ?.languageServer;
    assert.strictEqual(check(GET, REQUEST_WITH_RETRY), 'confirmed');
    assert.strictEqual(check(REQUEST_WITH_RETRY, SEND), 'confirmed');
    assert.strictEqual(check(REQUEST_WITH_RETRY, LOG_RETRY), 'notReported');
    // What only the language server reports: inferred edges to nodes it names.
    const added = merged.edges.filter(
      (edge) =>
        (edge.props as { resolvedBy?: string } | undefined)?.resolvedBy === 'languageServer',
    );
    const label = (id: string) => merged.nodes.find((node) => node.id === id)?.label;
    assert.deepStrictEqual(
      added.map((edge) => `${label(edge.source) ?? ''} → ${label(edge.target) ?? ''}`).sort(),
      [`${label(REQUEST_WITH_RETRY) ?? ''} → call_by_name`, `timeout → ${label(GET) ?? ''}`].sort(),
    );
    for (const edge of added) {
      assert.strictEqual(edge.confidence, 'inferred');
    }
    // The engine's own edges stay as they were.
    assert.strictEqual(merged.edges.length, engine.edges.length + 2);
    assert.deepStrictEqual(state.languageServer, result);
    await bannerShown('languageServer:compared');
  });

  test('a provider that throws judges nothing, and the comparison says it is incomplete', async () => {
    // VS Code answers [] when a provider throws: get's outgoing calls come back empty although the
    // engine has its certain call of _request_with_retry, so they judge nothing.
    const provider = fakeProvider();
    registration = vscode.languages.registerCallHierarchyProvider(
      { language: 'python', scheme: 'file' },
      {
        prepareCallHierarchy: provider.prepareCallHierarchy.bind(provider),
        provideCallHierarchyIncomingCalls:
          provider.provideCallHierarchyIncomingCalls.bind(provider),
        provideCallHierarchyOutgoingCalls: () => {
          throw new Error('the language server crashed (a test provider)');
        },
      },
    );
    await showCallGraph();
    const before = await serialNow();
    const result = await command<LanguageServerComparison | null>(COMPARE);
    assert.deepStrictEqual(result, {
      outcome: 'compared',
      complete: false,
      confirmed: 0,
      notReported: 0,
      resolved: 0,
      added: 1,
    });
    const { graph } = await shownAfter(
      before,
      (document) => document.edges.some((edge) => edge.id.startsWith('ls:calls:')),
      'the call graph merged with what the provider answered',
    );
    assert.ok(
      graph.document.edges.every(
        (edge) =>
          (edge.props as { languageServer?: string } | undefined)?.languageServer !== 'notReported',
      ),
    );
    await bannerShown('languageServer:compared');
  });

  test('without a call hierarchy provider, the banner says why and the graph stays', async () => {
    await showCallGraph();
    const before = await lastGraph();
    const result = await command<LanguageServerComparison | null>(COMPARE);
    assert.strictEqual(result?.outcome, 'unavailable');
    await bannerShown('languageServer:unavailable');
    const after = await lastGraph();
    assert.strictEqual(after.serial, before.serial);
    assert.ok(after.document?.edges.every((edge) => !edge.id.startsWith('ls:')));
  });
});
