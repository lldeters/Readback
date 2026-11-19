// Manifest rules from the spec: lazy activation, restricted mode, remote placement, naming.
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ANALYSIS_SETTINGS,
  DEFAULT_HOPS_BOUNDS,
  DEFAULT_HOPS_SETTING,
  MAX_NODES_BOUNDS,
  MAX_NODES_SETTING,
  RULES_FILE_SETTING,
  USE_JEDI_SETTING,
} from '../../src/engine/settings';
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

  it('does not hard-depend on other extensions (spec 2.5)', () => {
    expect(manifest.extensionDependencies).toBeUndefined();
    expect(manifest.extensionPack).toBeUndefined();
  });
});
