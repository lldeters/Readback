// The host bounds what it sends by limits that the engine enforces on its own side, and each limit
// is a constant in both languages. This test reads the engine's constants from its source and keeps
// them in step with the host's, the webview's and the protocol schema's bounds, as versions.test.ts
// does for the versions.
import { describe, expect, it } from 'vitest';
import { MAX_REQUEST_BYTES } from '../../src/engine/analysis/analysisClient';
import { ENGINE_FILE_LIMIT, MAX_FILES_PER_ROOT } from '../../src/engine/analysis/fileSet';
import { MAX_BATCH_FILES } from '../../src/engine/analysis/workspaceIndexer';
import { MAX_HOPS, MAX_MAX_NODES, MIN_HOPS, MIN_MAX_NODES } from '../../src/shared/webviewProtocol';
import {
  ENGINE_MAX_CALL_GRAPH_NODES,
  ENGINE_NODE_FACTOR as COMPARE_NODE_FACTOR,
} from '../../src/views/callHierarchyCompare';
import {
  ENGINE_CHAIN_VIEWS,
  ENGINE_EDGE_FACTOR,
  ENGINE_MAX_CHAIN_VIEW_NODES,
  ENGINE_MAX_RESULT_NODES,
  ENGINE_NODE_FACTOR,
} from '../../webview/src/layout/engineCaps';
import { asRecord, readJson, readText } from './helpers';

/**
 * An integer constant of an engine module, written as a literal or a product of literals, with
 * or without a Final annotation: `MAX_FILE_BYTES: Final = 1024 * 1024`.
 */
function engineInteger(module: string, name: string): number {
  const file = `engine/hearback_engine/${module}`;
  const match = new RegExp(
    `^${name}(?:\\s*:\\s*Final(?:\\[int\\])?)?\\s*=\\s*([^#\\n]+)`,
    'm',
  ).exec(readText(file));
  const factors = (match?.[1] ?? '').split('*').map((factor) => factor.trim());
  if (!factors.every((factor) => /^\d+(?:_\d+)*$/.test(factor))) {
    throw new Error(`${name} in ${file} is not an integer or a product of integers`);
  }
  return factors.reduce((product, factor) => product * Number(factor.replaceAll('_', '')), 1);
}

const protocolDefs = asRecord(asRecord(readJson('shared/engine-protocol.schema.json')).$defs);

function maxItems(definition: string, key: string): unknown {
  return asRecord(asRecord(asRecord(protocolDefs[definition]).properties)[key]).maxItems;
}

/**
 * Room for the JSON-RPC envelope around the params ({"jsonrpc":"2.0","id":…,"method":…,
 * "params":…}), which takes less than a hundred bytes.
 */
const ENVELOPE_BYTES = 1024;

describe('limits shared by host and engine', () => {
  it('fails on a constant it cannot read instead of comparing nothing', () => {
    expect(() => engineInteger('rpc.py', 'NOT_A_CONSTANT')).toThrow(/NOT_A_CONSTANT/);
    // A constant that is no integer product, such as a tuple of names.
    expect(() => engineInteger('validation.py', 'LOG_LEVELS')).toThrow(/LOG_LEVELS/);
  });

  it('sends only texts the engine accepts', () => {
    // The host leaves larger dirty documents and bases out instead of sending them (fileSet.ts).
    expect(ENGINE_FILE_LIMIT).toBe(engineInteger('workspace.py', 'MAX_FILE_BYTES'));
  });

  it('sends no message above the engine limit, which would stop the engine', () => {
    expect(MAX_REQUEST_BYTES + ENVELOPE_BYTES).toBeLessThanOrEqual(
      engineInteger('rpc.py', 'MAX_CONTENT_LENGTH'),
    );
  });

  it('sends at most the files per folder that the engine and the schema accept', () => {
    expect(MAX_FILES_PER_ROOT).toBe(engineInteger('validation.py', 'MAX_WORKSPACE_FILES'));
    for (const key of ['files', 'overlays', 'withheld', 'bases', 'omittedBases']) {
      expect(maxItems('WorkspaceFiles', key), key).toBe(MAX_FILES_PER_ROOT);
    }
    expect(maxItems('ModuleGraphParams', 'scopes')).toBe(MAX_FILES_PER_ROOT);
  });

  it('sends index batches within what the engine and the schema accept', () => {
    const engineBatch = engineInteger('validation.py', 'MAX_BATCH_FILES');
    expect(MAX_BATCH_FILES).toBeLessThanOrEqual(engineBatch);
    for (const key of ['files', 'overlays']) {
      expect(maxItems('WorkspaceBatch', key), key).toBe(engineBatch);
    }
  });

  it('validates the graph settings with the bounds the host clamps them to', () => {
    expect([
      engineInteger('validation.py', 'MIN_MAX_NODES'),
      engineInteger('validation.py', 'MAX_MAX_NODES'),
      engineInteger('validation.py', 'MIN_HOPS'),
      engineInteger('validation.py', 'MAX_HOPS'),
    ]).toEqual([MIN_MAX_NODES, MAX_MAX_NODES, MIN_HOPS, MAX_HOPS]);
  });

  it("assumes the engine's caps on a result in the webview", () => {
    // graph.node_cap() and truncate(), which the page's tooLarge state relies on (ADR 018).
    expect([
      engineInteger('graph.py', '_CAP_FACTOR'),
      engineInteger('graph.py', 'EDGE_FACTOR'),
      engineInteger('graph.py', 'MAX_RESULT_NODES'),
      engineInteger('graph.py', 'MAX_CHAIN_VIEW_NODES'),
    ]).toEqual([
      ENGINE_NODE_FACTOR,
      ENGINE_EDGE_FACTOR,
      ENGINE_MAX_RESULT_NODES,
      ENGINE_MAX_CHAIN_VIEW_NODES,
    ]);
    expect(ENGINE_MAX_CHAIN_VIEW_NODES).toBe(3000);
    const views = /^CHAIN_VIEWS\b[^=\n]*=\s*frozenset\(\{([^}]*)\}\)/m.exec(
      readText('engine/hearback_engine/graph.py'),
    )?.[1];
    expect(views, 'CHAIN_VIEWS in graph.py').toBeDefined();
    const names = [...(views ?? '').matchAll(/"([^"]+)"/g)].map((match) => match[1]);
    expect(names.sort()).toEqual([...ENGINE_CHAIN_VIEWS].sort());
  });

  it("keeps the language-server comparison's call graph within the engine's cap (WP24)", () => {
    expect([
      engineInteger('graph.py', '_CAP_FACTOR'),
      engineInteger('graph.py', 'MAX_CHAIN_VIEW_NODES'),
    ]).toEqual([COMPARE_NODE_FACTOR, ENGINE_MAX_CALL_GRAPH_NODES]);
    expect(ENGINE_CHAIN_VIEWS).toContain('callGraph');
  });
});
