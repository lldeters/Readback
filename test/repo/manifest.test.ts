// Manifest rules from the spec: lazy activation, restricted mode, remote placement, naming.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ANALYSIS_SETTINGS,
  DEFAULT_CHANGE_SETTINGS,
  DEFAULT_HOPS_BOUNDS,
  DEFAULT_HOPS_SETTING,
  DIFF_BASE_SETTING,
  MAIN_BRANCH_PATTERN,
  MAIN_BRANCH_SETTING,
  MAX_NODES_BOUNDS,
  MAX_NODES_SETTING,
  RULES_FILE_SETTING,
  USE_JEDI_SETTING,
} from '../../src/engine/settings';
import {
  DEFAULT_WEBVIEW_SETTINGS,
  MAX_HOPS,
  MAX_MAX_NODES,
  MIN_HOPS,
  MIN_MAX_NODES,
} from '../../src/shared/webviewProtocol';
import { asRecord, readJson } from './helpers';

const manifest = asRecord(readJson('package.json'));
const contributes = asRecord(manifest.contributes);

describe('package.json', () => {
  it('never activates eagerly (spec 8: no engine start, no * activation)', () => {
    const events = manifest.activationEvents as string[];
    for (const event of events) {
      expect(event).not.toBe('*');
      expect(event).not.toBe('onStartupFinished');
      expect(event).toMatch(/^(onCommand|onView|onLanguage|onWebviewPanel):/);
    }
  });

  it('runs where the code lives', () => {
    expect(manifest.extensionKind).toEqual(['workspace']);
  });

  it('restricts the interpreter path and Jedi in untrusted workspaces, nothing else', () => {
    const trust = asRecord(asRecord(manifest.capabilities).untrustedWorkspaces);
    expect(trust.supported).toBe('limited');
    // D08: a workspace cannot turn Jedi on for a user who turned it off. D15: the rules file is
    // read as data only and stays unrestricted.
    expect(trust.restrictedConfigurations).toEqual([
      'hearback.engine.pythonPath',
      'hearback.engine.useJedi',
    ]);
  });

  it('contributes only hearback.* commands in the Hearback category', () => {
    for (const command of contributes.commands as Record<string, unknown>[]) {
      expect(command.command).toMatch(/^hearback\.[a-zA-Z]+$/);
      expect(command.category).toBe('Hearback');
      expect(command.title).toMatch(/^%command\.[a-zA-Z]+\.title%$/);
    }
  });

  it('contributes only hearback.* settings with localized descriptions', () => {
    const properties = asRecord(asRecord(contributes.configuration).properties);
    for (const [key, value] of Object.entries(properties)) {
      expect(key).toMatch(/^hearback\./);
      expect(asRecord(value).markdownDescription).toMatch(/^%config\.[\w.]+%$/);
    }
  });

  it('contributes the Phase 1 analysis settings with their defaults, bounds and scopes', () => {
    const properties = asRecord(asRecord(contributes.configuration).properties);
    const setting = (key: string) => asRecord(properties[key]);
    // P1-118, D08: Jedi on by default, applies to the next request.
    expect(setting('hearback.engine.useJedi')).toEqual({
      type: 'boolean',
      default: true,
      scope: 'window',
      order: 2,
      markdownDescription: '%config.engine.useJedi.markdownDescription%',
    });
    // P1-122, D12: visible nodes including member rows.
    expect(setting('hearback.graph.maxNodes')).toEqual({
      type: 'integer',
      default: 300,
      minimum: 50,
      maximum: 5000,
      scope: 'window',
      order: 30,
      markdownDescription: '%config.graph.maxNodes.markdownDescription%',
    });
    // P1-123.
    expect(setting('hearback.graph.defaultHops')).toEqual({
      type: 'integer',
      default: 2,
      minimum: 1,
      maximum: 10,
      scope: 'window',
      order: 31,
      markdownDescription: '%config.graph.defaultHops.markdownDescription%',
    });
    // P1-124: relative to the workspace folder, so resource scope; empty means built-in rules only.
    expect(setting('hearback.sideEffects.rulesFile')).toEqual({
      type: 'string',
      default: '',
      scope: 'resource',
      order: 40,
      markdownDescription: '%config.sideEffects.rulesFile.markdownDescription%',
    });
    // The timeout stays the single per-request timeout (D21).
    expect(setting('hearback.engine.timeoutMs')).toMatchObject({ default: 30000, scope: 'window' });
  });

  it('keeps the bounds of the analysis settings in step with the host code', () => {
    const properties = asRecord(asRecord(contributes.configuration).properties);
    const bounds = (key: string) => {
      const { minimum, maximum } = asRecord(properties[key]);
      return { minimum, maximum };
    };
    expect(bounds('hearback.graph.maxNodes')).toEqual(MAX_NODES_BOUNDS);
    expect(bounds('hearback.graph.defaultHops')).toEqual(DEFAULT_HOPS_BOUNDS);
    for (const [key, value] of Object.entries(DEFAULT_ANALYSIS_SETTINGS)) {
      const name = {
        useJedi: USE_JEDI_SETTING,
        maxNodes: MAX_NODES_SETTING,
        defaultHops: DEFAULT_HOPS_SETTING,
        rulesFile: RULES_FILE_SETTING,
      }[key];
      expect(name, key).toBeDefined();
      expect(asRecord(properties[name ?? '']).default, key).toBe(value);
    }
  });

  it('keeps the graph settings in step with the webview protocol and the engine protocol', () => {
    const properties = asRecord(asRecord(contributes.configuration).properties);
    const setting = (key: string) => {
      const { minimum, maximum, default: initial } = asRecord(properties[key]);
      return { minimum, maximum, default: initial };
    };
    // The page's guards, the hops it requests and the host's clamps use these constants.
    expect(setting('hearback.graph.maxNodes')).toEqual({
      minimum: MIN_MAX_NODES,
      maximum: MAX_MAX_NODES,
      default: DEFAULT_WEBVIEW_SETTINGS.maxNodes,
    });
    expect(setting('hearback.graph.defaultHops')).toEqual({
      minimum: MIN_HOPS,
      maximum: MAX_HOPS,
      default: DEFAULT_WEBVIEW_SETTINGS.defaultHops,
    });
    // The engine accepts every value of the settings, and nothing beyond them.
    const defs = asRecord(asRecord(readJson('shared/engine-protocol.schema.json')).$defs);
    const bounds = (definition: string, key: string) => {
      const { minimum, maximum } = asRecord(asRecord(asRecord(defs[definition]).properties)[key]);
      return { minimum, maximum };
    };
    expect(bounds('AnalysisOptions', 'maxNodes')).toEqual({
      minimum: MIN_MAX_NODES,
      maximum: MAX_MAX_NODES,
    });
    expect(bounds('CallGraphParams', 'hops')).toEqual({ minimum: MIN_HOPS, maximum: MAX_HOPS });
  });

  it('contributes the diff base settings per resource (P1-119, P1-120)', () => {
    const properties = asRecord(asRecord(contributes.configuration).properties);
    // P1-119: HEAD or mergeBase, with localized descriptions of both values.
    expect(properties[DIFF_BASE_SETTING]).toEqual({
      type: 'string',
      enum: ['HEAD', 'mergeBase'],
      enumDescriptions: ['%config.diff.base.HEAD%', '%config.diff.base.mergeBase%'],
      default: DEFAULT_CHANGE_SETTINGS.base,
      scope: 'resource',
      order: 10,
      markdownDescription: '%config.diff.base.markdownDescription%',
    });
    // P1-120: empty detects the main branch; the pattern is the one the host code applies.
    expect(properties[MAIN_BRANCH_SETTING]).toEqual({
      type: 'string',
      default: DEFAULT_CHANGE_SETTINGS.mainBranch,
      pattern: MAIN_BRANCH_PATTERN,
      patternErrorMessage: '%config.diff.mainBranch.patternErrorMessage%',
      scope: 'resource',
      order: 11,
      markdownDescription: '%config.diff.mainBranch.markdownDescription%',
    });
    for (const locale of ['', '.de']) {
      const nls = asRecord(readJson(`package.nls${locale}.json`));
      for (const key of ['config.diff.base.HEAD', 'config.diff.base.mergeBase']) {
        expect(nls[key], `${key} in package.nls${locale}.json`).toMatch(/\S/);
      }
    }
  });

  it('accepts branch names in the main-branch pattern and rejects options and ref syntax', () => {
    const pattern = new RegExp(MAIN_BRANCH_PATTERN);
    for (const name of ['', 'main', 'origin/main', 'release/1.2', 'feature_x', 'v2.0-rc']) {
      expect(pattern.test(name), name).toBe(true);
    }
    for (const name of ['-main', '--output=x', '/main', 'main branch', 'main@{1}', 'HEAD~1']) {
      expect(pattern.test(name), name).toBe(false);
    }
    for (const name of ['main^', 'a:b', 'what?', 'fix*', 'x[1]', 'a\\b', 'grün', ' main']) {
      expect(pattern.test(name), name).toBe(false);
    }
  });

  it('does not hard-depend on other extensions (spec 2.5)', () => {
    expect(manifest.extensionDependencies).toBeUndefined();
    expect(manifest.extensionPack).toBeUndefined();
  });
});
