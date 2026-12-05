// The params the host builds must pass shared/engine-protocol.schema.json, which the engine's
// validators mirror: neither the fake engine nor the shape tests next to the builders would notice
// an extra key, bases without their revision or a list above its maxItems. These tests run the
// host's builders (workspaceFiles(), the workspace indexer's batches and the options the analysis
// client adds) and validate what they produce with Ajv in strict mode.
import { Ajv2020 } from 'ajv/dist/2020';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import protocolSchema from '../../../shared/engine-protocol.schema.json';
import type { GraphDocument, IndexResult } from '../../shared/generated/graph';
import { nullLogger } from '../../util/log';
import { AnalysisClient, type AnalysisConnection } from './analysisClient';
import {
  ENGINE_FILE_LIMIT,
  MAX_FILES_PER_ROOT,
  selectPythonFiles,
  workspaceFiles,
  type Comparison,
} from './fileSet';
import {
  analysisRequest,
  ClassAnatomyRequest,
  ControlFlowRequest,
  DiffCompareRequest,
  ModuleGraphRequest,
} from './requests';
import { MAX_BATCH_FILES, WorkspaceIndexer } from './workspaceIndexer';

const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
ajv.addSchema(protocolSchema);

function expectValid(definition: string, params: unknown): void {
  const validate = ajv.getSchema(`${protocolSchema.$id}#/$defs/${definition}`);
  if (!validate) {
    throw new Error(`no ${definition} in the protocol schema`);
  }
  expect(validate(params), `${definition}: ${JSON.stringify(validate.errors)}`).toBe(true);
}

const root = '/ws';
const revision = '3f2c1d9e8b7a6f5e4d3c2b1a0f9e8d7c6b5a4f3e';

describe('the host builds params that the protocol schema accepts', () => {
  it('rejects what the schema forbids, so that the checks below mean something', () => {
    const validate = ajv.getSchema(`${protocolSchema.$id}#/$defs/WorkspaceFiles`);
    expect(validate?.({ root, files: [], extra: true })).toBe(false);
    expect(validate?.({ root, files: [], bases: [] })).toBe(false);
  });

  it('builds WorkspaceFiles without and with a comparison', () => {
    const fileSet = selectPythonFiles(
      root,
      [
        '/ws/a.py',
        '/ws/big.py',
        '/ws/c.py',
        '/ws/nested/d.py',
        '/ws/pkg/__init__.py',
        '/ws/pkg/b.py',
        '/ws/über/ü.py',
      ],
      { platform: 'linux' },
    );
    const plain = workspaceFiles(fileSet, [], undefined, 'linux');
    expectValid('WorkspaceFiles', plain.workspace);
    expectValid('ModuleGraphParams', { workspace: plain.workspace });

    const dirty = [
      // Escapes, control characters and a lone surrogate, which JSON.stringify escapes.
      { file: '/ws/a.py', text: 'x = "\ud800"\n\u0001\t"\\' },
      // Above the engine's limit: withheld, and its base omitted.
      { file: '/ws/big.py', text: 'b'.repeat(ENGINE_FILE_LIMIT + 1) },
    ];
    const comparison: Comparison = {
      baseRevision: revision,
      bases: [
        { file: '/ws/a.py', base: { revision, text: 'x = 0\n' } },
        { file: '/ws/big.py', base: { revision, text: 'b = 1\n' } },
        // Deleted in the working tree, renamed, added, and one above the engine's limit.
        { file: '/ws/gone.py', base: { revision, text: 'deleted = 1\n' } },
        { file: '/ws/pkg/__init__.py', base: { revision, file: '/ws/pkg/old.py', text: '' } },
        { file: '/ws/über/ü.py', base: { revision, text: null } },
        { file: '/ws/pkg/b.py', base: { revision, text: 'q'.repeat(ENGINE_FILE_LIMIT + 1) } },
      ],
      // A changed file whose base could not be read, and one of a nested repository.
      omittedBases: ['/ws/c.py', '/ws/nested/d.py'],
    };
    const compared = workspaceFiles(fileSet, dirty, comparison, 'linux');
    expect(compared.workspace.overlays).toHaveLength(1);
    expect(compared.workspace.withheld).toEqual([
      { file: '/ws/big.py', size: ENGINE_FILE_LIMIT + 1 },
    ]);
    expect(compared.workspace.omittedBases).toContain('/ws/big.py');
    expect(compared.workspace.omittedBases).toContain('/ws/pkg/b.py');
    expectValid('WorkspaceFiles', compared.workspace);
    expectValid('ModuleGraphParams', { workspace: compared.workspace, focusFile: '/ws/a.py' });
    expectValid('CallGraphParams', {
      source: { file: '/ws/a.py', text: dirty[0]?.text },
      position: { line: 0, character: 0 },
      hops: 2,
      direction: 'both',
      workspace: compared.workspace,
    });
    expectValid('ClassAnatomyParams', {
      source: { file: '/ws/gone.py', text: null },
      base: { revision, text: 'deleted = 1\n' },
      workspace: compared.workspace,
    });
    // A comparison without any changed file still sends its revision.
    const unchanged = workspaceFiles(fileSet, [], { baseRevision: revision, bases: [] }, 'linux');
    expectValid('WorkspaceFiles', unchanged.workspace);
  });

  it('stays within the lists the schema bounds for a folder at the cap', () => {
    const candidates = Array.from(
      { length: MAX_FILES_PER_ROOT + 10 },
      (_, index) => `/ws/m${String(index)}.py`,
    );
    const fileSet = selectPythonFiles(root, candidates, { platform: 'linux' });
    expect(fileSet.capped).toBe(true);
    // Every analyzed file changed, and more omitted bases than the schema allows, for example of
    // nested repositories without a base: the host sends at most 5,000 of each.
    const bases = fileSet.files.map((file) => ({ file, base: { revision, text: 'x = 1\n' } }));
    const omittedBases = candidates.map((file) => file.replace('/ws/', '/ws/nested/'));
    const { workspace } = workspaceFiles(
      fileSet,
      [],
      { baseRevision: revision, bases, omittedBases },
      'linux',
    );
    expect(workspace.files).toHaveLength(MAX_FILES_PER_ROOT);
    expect(workspace.bases).toHaveLength(MAX_FILES_PER_ROOT);
    expect(workspace.omittedBases).toHaveLength(MAX_FILES_PER_ROOT);
    expectValid('WorkspaceFiles', workspace);
  });

  describe('through the analysis client', () => {
    let scratch: string;

    beforeEach(async () => {
      scratch = await mkdtemp(path.join(os.tmpdir(), 'hearback-params-'));
    });

    afterEach(async () => {
      await rm(scratch, { recursive: true, force: true });
    });

    /** A client whose engine records the params; the settings are out of range or invalid. */
    async function recordingClient() {
      const rules = path.join(scratch, 'rules.json');
      await writeFile(rules, '{"rules": []}');
      const settings: Record<string, unknown> = {
        'engine.useJedi': 'yes',
        'graph.maxNodes': 7,
        'graph.defaultHops': 0,
        'sideEffects.rulesFile': rules,
      };
      const sent: { method: string; params: unknown }[] = [];
      const connection: AnalysisConnection = {
        request: (type, params) => {
          sent.push({ method: type.method, params });
          const meta = { engineVersion: '0.0.1', durationMs: 0 };
          const result: IndexResult | GraphDocument =
            type.method === 'python/indexFiles'
              ? { schemaVersion: 2, root, files: 0, parsed: 0, reused: 0, diagnostics: [], meta }
              : {
                  schemaVersion: 2,
                  view: 'callGraph',
                  nodes: [],
                  edges: [],
                  diagnostics: [],
                  meta,
                };
          return Promise.resolve(result as never);
        },
      };
      const client = new AnalysisClient({
        engine: { ensureStarted: () => Promise.resolve(connection), timeoutMs: () => 1_000 },
        settings: { get: (key) => settings[key] },
        notifier: { notify: () => undefined },
        log: nullLogger,
      });
      return { client, sent };
    }

    it('sends index batches with their options as IndexFilesParams', async () => {
      const { client, sent } = await recordingClient();
      const indexer = new WorkspaceIndexer(client, analysisRequest('python/indexFiles'), {
        sizeOf: () => Promise.resolve(1024),
      });
      const files = Array.from(
        { length: 2 * MAX_BATCH_FILES + 3 },
        (_, index) => `/ws/m${String(index)}.py`,
      );
      const overlays = [
        { file: '/ws/m1.py', text: 'q = "\\u00e9"\n' },
        { file: '/ws/m2.py', text: 'b'.repeat(ENGINE_FILE_LIMIT + 1) },
      ];
      const outcome = await indexer.index({ root, files, overlays }, { userAction: false }).outcome;
      expect(outcome.status).toBe('ok');
      expect(sent.map(({ method }) => method)).toEqual([
        'python/indexFiles',
        'python/indexFiles',
        'python/indexFiles',
      ]);
      for (const { params } of sent) {
        expectValid('IndexFilesParams', params);
      }
      expect(sent[0]?.params).toMatchObject({
        options: { useJedi: true, maxNodes: 50, sideEffectRules: { text: '{"rules": []}' } },
      });
      client.dispose();
    });

    it('adds options that the schema accepts to the params of a view', async () => {
      const { client, sent } = await recordingClient();
      const fileSet = selectPythonFiles(root, ['/ws/a.py', '/ws/b.py'], { platform: 'linux' });
      const outcome = await client.request({
        type: analysisRequest('python/callGraph'),
        key: { owner: 'panel', view: 'callGraph' },
        priority: 'foreground',
        userAction: false,
        folder: root,
        prepare: () =>
          Promise.resolve(
            workspaceFiles(fileSet, [{ file: '/ws/b.py', text: 'b = 2\n' }], undefined, 'linux'),
          ),
        params: (settings, prepared) => ({
          source: { file: '/ws/a.py' },
          symbol: 'py:a.f',
          hops: settings.defaultHops,
          direction: 'outgoing' as const,
          workspace: prepared.workspace,
        }),
      }).outcome;
      expect(outcome.status).toBe('ok');
      expect(sent).toHaveLength(1);
      expectValid('CallGraphParams', sent[0]?.params);
      expect(sent[0]?.params).toMatchObject({ hops: 1, options: { maxNodes: 50 } });
      client.dispose();
    });

    it('sends python/classAnatomy params that the schema accepts', async () => {
      const { client, sent } = await recordingClient();
      const fileSet = selectPythonFiles(root, ['/ws/a.py', '/ws/b.py'], { platform: 'linux' });
      const outcome = await client.request({
        type: ClassAnatomyRequest,
        key: { owner: 'panel', view: 'classAnatomy' },
        priority: 'foreground',
        userAction: true,
        folder: root,
        prepare: () =>
          Promise.resolve(
            workspaceFiles(
              fileSet,
              [{ file: '/ws/a.py', text: 'class A:\n    pass\n' }],
              undefined,
              'linux',
            ),
          ),
        params: (_settings, prepared) => ({
          source: { file: '/ws/a.py', text: 'class A:\n    pass\n' },
          position: { line: 0, character: 6 },
          workspace: prepared.workspace,
        }),
      }).outcome;
      expect(outcome.status).toBe('ok');
      expect(sent.map(({ method }) => method)).toEqual(['python/classAnatomy']);
      expectValid('ClassAnatomyParams', sent[0]?.params);
      expect(sent[0]?.params).toMatchObject({ options: { useJedi: true, maxNodes: 50 } });
      client.dispose();
    });

    it('sends python/moduleGraph params that the schema accepts', async () => {
      const { client, sent } = await recordingClient();
      const fileSet = selectPythonFiles(root, ['/ws/a.py', '/ws/shop/b.py'], {
        platform: 'linux',
      });
      const outcome = await client.request({
        type: ModuleGraphRequest,
        key: { owner: 'panel', view: 'moduleGraph' },
        priority: 'foreground',
        userAction: true,
        folder: root,
        prepare: () =>
          Promise.resolve(
            workspaceFiles(
              fileSet,
              [{ file: '/ws/a.py', text: 'import shop.b\n' }],
              undefined,
              'linux',
            ),
          ),
        params: (_settings, prepared) => ({
          workspace: prepared.workspace,
          scopes: ['/ws/shop'],
          focusFile: '/ws/a.py',
        }),
      }).outcome;
      expect(outcome.status).toBe('ok');
      expect(sent.map(({ method }) => method)).toEqual(['python/moduleGraph']);
      expectValid('ModuleGraphParams', sent[0]?.params);
      expect(sent[0]?.params).toMatchObject({ options: { useJedi: true, maxNodes: 50 } });
      client.dispose();
    });

    it('sends ControlFlowParams for a position in a dirty document', async () => {
      const { client, sent } = await recordingClient();
      const outcome = await client.request({
        type: ControlFlowRequest,
        key: { owner: 'panel', view: 'controlFlow' },
        priority: 'foreground',
        userAction: true,
        folder: root,
        params: () => ({
          source: { file: '/ws/a.py', text: 'def f():\n    return 1\n' },
          position: { line: 1, character: 4 },
          workspace: { root },
        }),
      }).outcome;
      expect(outcome.status).toBe('ok');
      expect(sent).toHaveLength(1);
      expect(sent[0]?.method).toBe('python/controlFlow');
      expectValid('ControlFlowParams', sent[0]?.params);
      expect(sent[0]?.params).toMatchObject({ options: { maxNodes: 50 } });
      client.dispose();
    });

    // ADR 016: ControlFlowParams and DiffCompareParams have no baseRevision; for a source that Git
    // reports as unchanged (BaseLookup 'unchanged'), the host sends its own text as the base.
    it('sends an unchanged source with its own text as its base', async () => {
      const { client, sent } = await recordingClient();
      const text = 'def f():\n    return 1\n';
      const outcome = await client.request({
        type: ControlFlowRequest,
        key: { owner: 'panel', view: 'controlFlow' },
        priority: 'foreground',
        userAction: true,
        folder: root,
        params: () => ({
          source: { file: '/ws/a.py', text },
          symbol: 'py:a.f',
          base: { revision, text },
          workspace: { root },
        }),
      }).outcome;
      expect(outcome.status).toBe('ok');
      expectValid('ControlFlowParams', sent[0]?.params);
      expectValid('DiffCompareParams', {
        language: 'python',
        source: { file: '/ws/a.py', text },
        base: { revision, text },
        workspace: { root },
      });
      client.dispose();
    });

    it('sends diff/compare params with a base of a renamed file that the schema accepts', async () => {
      const { client, sent } = await recordingClient();
      const outcome = await client.request({
        type: DiffCompareRequest,
        key: { owner: 'tree', view: 'outline' },
        priority: 'background',
        userAction: false,
        folder: root,
        params: () => ({
          language: 'python' as const,
          source: { file: '/ws/a.py', text: 'def f():\n    return 1\n' },
          base: { revision, file: '/ws/old_a.py', text: 'def f():\n    return 0\n' },
          workspace: { root },
        }),
      }).outcome;
      expect(outcome.status).toBe('ok');
      expect(sent.map(({ method }) => method)).toEqual(['diff/compare']);
      expectValid('DiffCompareParams', sent[0]?.params);
      // Without a base: the outline of a file deleted in the working tree.
      expectValid('DiffCompareParams', {
        language: 'python',
        source: { file: '/ws/gone.py', text: null },
        workspace: { root },
      });
      client.dispose();
    });
  });

  it('withholds a dirty document above the engine limit in WorkspaceFiles', () => {
    const fileSet = selectPythonFiles(root, ['/ws/a.py', '/ws/big.py'], { platform: 'linux' });
    const big = 'b'.repeat(ENGINE_FILE_LIMIT + 1);
    const { workspace } = workspaceFiles(
      fileSet,
      [{ file: '/ws/big.py', text: big }],
      {
        baseRevision: revision,
        bases: [{ file: '/ws/big.py', base: { revision, text: 'b = 1\n' } }],
      },
      'linux',
    );
    expect(workspace).toEqual({
      root,
      files: ['/ws/a.py', '/ws/big.py'],
      withheld: [{ file: '/ws/big.py', size: ENGINE_FILE_LIMIT + 1 }],
      baseRevision: revision,
      omittedBases: ['/ws/big.py'],
    });
    expectValid('WorkspaceFiles', workspace);
    // A request about the withheld document sends it without its text: the engine reports
    // file-too-large for it.
    expectValid('ClassAnatomyParams', { source: { file: '/ws/big.py' }, workspace });
    expectValid('CallGraphParams', {
      source: { file: '/ws/a.py' },
      symbol: 'py:a.f',
      hops: 1,
      direction: 'incoming',
      workspace,
    });
    expectValid('ModuleGraphParams', { workspace, focusFile: '/ws/big.py' });
    const validate = ajv.getSchema(`${protocolSchema.$id}#/$defs/WithheldFile`);
    expect(validate?.({ file: '/ws/big.py', size: 0 })).toBe(false);
    expect(validate?.({ file: '/ws/big.py', size: 1.5 })).toBe(false);
    expect(validate?.({ file: '/ws/big.py', size: 2, text: big })).toBe(false);
  });
});
