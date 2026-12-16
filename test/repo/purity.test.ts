// The host keeps its logic in modules that never load `vscode`, so that Vitest runs them without
// VS Code; thin adapters connect them to the editor (CLAUDE.md, ADR 001, P1-012). A module is pure
// when no runtime import reaches `vscode`, directly or through the modules it imports; type-only
// imports are erased and do not count. Both lists are exact: a new module goes into one of them,
// and a module that stops or starts reaching `vscode` moves.
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readText, repoRoot } from './helpers';
import { importsOf, resolveRelative, sourceModules } from './moduleImports';

/** Packages that load VS Code's API when imported. */
const VSCODE_PACKAGES = new Set(['vscode', '@vscode/python-extension']);

/** The logic: modules that never reach `vscode` at runtime. */
const PURE = [
  'src/changes/baseResolver.ts',
  'src/changes/baseUnavailableArgs.ts',
  'src/changes/changeSet.ts',
  'src/changes/changeTracker.ts',
  'src/changes/gitAvailability.ts',
  'src/changes/gitConstants.ts',
  'src/changes/testState.ts',
  'src/engine/analysis/analysisClient.ts',
  'src/engine/analysis/failureState.ts',
  'src/engine/analysis/fileSet.ts',
  'src/engine/analysis/requests.ts',
  'src/engine/analysis/rulesFile.ts',
  'src/engine/analysis/scheduler.ts',
  'src/engine/analysis/workspaceIndexer.ts',
  'src/engine/engineConnection.ts',
  'src/engine/interpreter/pathSearch.ts',
  'src/engine/interpreter/policy.ts',
  'src/engine/interpreter/probe.ts',
  'src/engine/interpreter/resolve.ts',
  'src/engine/interpreter/types.ts',
  'src/engine/protocol.ts',
  'src/engine/restartPolicy.ts',
  'src/engine/settings.ts',
  'src/engine/stderrLog.ts',
  'src/shared/generated/engineProtocol.ts',
  'src/shared/generated/graph.ts',
  'src/shared/localized.ts',
  'src/shared/pathKey.ts',
  'src/shared/text.ts',
  'src/shared/webviewProtocol.ts',
  'src/util/log.ts',
  'src/views/callHierarchyCompare.ts',
  'src/views/callHierarchyMerge.ts',
  'src/views/changesTreeModel.ts',
  'src/views/columnChoice.ts',
  'src/views/editorSync.ts',
  'src/views/exportPolicy.ts',
  'src/views/graphController.ts',
  'src/views/graphPanelState.ts',
  'src/views/graphSession.ts',
  'src/views/hostDiagnostics.ts',
  'src/views/navigation.ts',
  'src/views/pythonDefinitions.ts',
  'src/views/targets.ts',
  'src/views/webviewHtml.ts',
];

/** The adapters: modules that reach `vscode`, kept thin. */
const ADAPTERS = [
  // Reaches vscode.l10n through src/views/diagnosticText.ts.
  'src/changes/changeText.ts',
  'src/changes/gitAccess.ts',
  'src/engine/analysis/editorAdapters.ts',
  'src/engine/commands.ts',
  'src/engine/engineService.ts',
  'src/engine/failureUi.ts',
  'src/engine/interpreter/sources.ts',
  'src/engine/messages.ts',
  'src/engine/selectInterpreter.ts',
  'src/extension.ts',
  'src/testing/testCommands.ts',
  'src/views/callHierarchyCommands.ts',
  'src/views/changesTree.ts',
  'src/views/codeLens.ts',
  'src/views/commands.ts',
  'src/views/diagnosticText.ts',
  'src/views/exportFile.ts',
  'src/views/graphPanel.ts',
  'src/views/sideEffectRuleText.ts',
];

/** Modules that the ADRs, docs/architecture.md and the plan call vscode-free. */
const NAMED_PURE = [
  // ADR 012: the vscode-free host scheduler and the request layer.
  'src/engine/analysis/scheduler.ts',
  'src/engine/analysis/analysisClient.ts',
  // ADR 016 and docs/architecture.md: the change tracker behind the Git adapter.
  'src/changes/changeTracker.ts',
  'src/changes/baseResolver.ts',
  'src/changes/changeSet.ts',
  // ADR 017: the panel controller, the language-server comparison and the Changes tree's model.
  'src/views/graphController.ts',
  'src/views/callHierarchyCompare.ts',
  'src/views/callHierarchyMerge.ts',
  'src/views/changesTreeModel.ts',
  // ADR 004 and ADR 011: interpreter resolution and its policy.
  'src/engine/interpreter/resolve.ts',
  'src/engine/interpreter/policy.ts',
  // ADR 005: the engine connection.
  'src/engine/engineConnection.ts',
];

const MODULES = sourceModules('src');

/**
 * For each module, the shortest chain of runtime imports that reaches `vscode` (the module first,
 * the package last), or undefined when there is none.
 */
function vscodeChains(): Map<string, string[] | undefined> {
  const imports = new Map<string, string[]>();
  const direct = new Map<string, string>();
  for (const module of MODULES) {
    const targets: string[] = [];
    for (const { specifier, runtime } of importsOf(module)) {
      if (!runtime) {
        continue;
      }
      if (VSCODE_PACKAGES.has(specifier)) {
        direct.set(module, specifier);
      }
      const target = resolveRelative(module, specifier);
      if (target !== undefined && MODULES.includes(target)) {
        targets.push(target);
      }
    }
    imports.set(module, targets);
  }
  const chains = new Map<string, string[] | undefined>();
  for (const module of MODULES) {
    // Breadth first, so the chain in a failure message is the shortest one.
    const previous = new Map<string, string>();
    const queue = [module];
    let found: string | undefined;
    for (let index = 0; index < queue.length && found === undefined; index++) {
      const current = queue[index] ?? '';
      if (direct.has(current)) {
        found = current;
        break;
      }
      for (const next of imports.get(current) ?? []) {
        if (next !== module && !previous.has(next)) {
          previous.set(next, current);
          queue.push(next);
        }
      }
    }
    if (found === undefined) {
      chains.set(module, undefined);
      continue;
    }
    const chain = [found, direct.get(found) ?? 'vscode'];
    for (let step = found; step !== module;) {
      step = previous.get(step) ?? module;
      chain.unshift(step);
    }
    chains.set(module, chain);
  }
  return chains;
}

const CHAINS = vscodeChains();

describe('pure host modules (P1-012)', () => {
  it('has the folders of the Phase 1 layout', () => {
    for (const folder of [
      'src/changes',
      'src/views',
      'webview',
      'engine/hearback_engine/python_analysis',
      'engine/tests/fixtures/python',
    ]) {
      const full = path.join(repoRoot, folder);
      expect(existsSync(full) && statSync(full).isDirectory(), folder).toBe(true);
    }
  });

  it('lists every module of src/ exactly once, as pure or as an adapter', () => {
    expect([...PURE, ...ADAPTERS].sort()).toEqual(MODULES);
    expect(PURE.filter((module) => ADAPTERS.includes(module))).toEqual([]);
  });

  it('keeps the pure modules away from vscode, also through their imports', () => {
    const reaching = PURE.filter((module) => CHAINS.get(module) !== undefined).map((module) =>
      (CHAINS.get(module) ?? []).join(' -> '),
    );
    expect(reaching).toEqual([]);
  });

  it('lists as adapters only modules that reach vscode', () => {
    expect(ADAPTERS.filter((module) => CHAINS.get(module) === undefined)).toEqual([]);
  });

  it('keeps pure what the ADRs and the modules themselves call vscode-free', () => {
    const selfDeclared = MODULES.filter((module) => {
      const header = /^(?:\s*\/\/.*\n)+/.exec(readText(module))?.[0] ?? '';
      return /\bvscode-free[.,:;]/.test(header);
    });
    expect(selfDeclared.length).toBeGreaterThan(10);
    expect([...NAMED_PURE, ...selfDeclared].filter((module) => !PURE.includes(module))).toEqual([]);
  });

  it('never imports vscode in the webview, not even its types', () => {
    const offenders = [...sourceModules('webview/src'), ...sourceModules('webview/worker')].filter(
      (module) => importsOf(module).some(({ specifier }) => VSCODE_PACKAGES.has(specifier)),
    );
    expect(offenders).toEqual([]);
  });

  it('tells runtime imports from erased type imports', () => {
    // changeTracker.ts imports only the type Uri from vscode; gitAccess.ts imports the API.
    expect(importsOf('src/changes/changeTracker.ts')).toContainEqual({
      specifier: 'vscode',
      runtime: false,
    });
    expect(importsOf('src/changes/gitAccess.ts')).toContainEqual({
      specifier: 'vscode',
      runtime: true,
    });
    expect(CHAINS.get('src/changes/changeText.ts')).toEqual([
      'src/changes/changeText.ts',
      'src/views/diagnosticText.ts',
      'vscode',
    ]);
  });
});
