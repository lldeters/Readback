// Manifest rules from the spec: lazy activation, restricted mode, remote placement, naming.
import { Ajv2020 } from 'ajv/dist/2020';
import { describe, expect, it } from 'vitest';
import {
  CODE_LENS_SETTING,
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
import type { BaseProblem } from '../../src/changes/baseResolver';
import { CHANGES_STATES } from '../../src/views/changesTreeModel';
import { DEFINITION_KINDS, isStubFile } from '../../src/views/targets';
import { asRecord, readJson, readText } from './helpers';

const manifest = asRecord(readJson('package.json'));
const contributes = asRecord(manifest.contributes);

/**
 * The menus' check that a file is no stub file (D20): resourceExtname keeps the extension's case,
 * so the regular expression ignores it, as isStubFile() does.
 */
const NOT_STUB = '!(resourceExtname =~ /^\\.pyi$/i)';

describe('package.json', () => {
  it('activates on Python documents only, never eagerly (P1-016, spec 8, D09)', () => {
    // The contributed commands activate the extension implicitly (VS Code 1.74 and later); the
    // CodeLenses need it once a Python document opens. No serializer, so no onWebviewPanel event.
    expect(manifest.activationEvents).toEqual(['onLanguage:python']);
  });

  it('presents 0.1.0 on the marketplaces as Python only (owner decision of 2026-12-15)', () => {
    // SQL and dbt come with Phase 2, and their words with them.
    expect(manifest.description).toBe('%description%');
    expect(asRecord(readJson('package.nls.json')).description).toBe(
      'Deterministic visualizations of Python code that show what AI-written code does and what changed.',
    );
    expect(asRecord(readJson('package.nls.de.json')).description).toBe(
      'Deterministische Visualisierungen für Python-Code, die zeigen, was KI-geschriebener Code tut und was sich geändert hat.',
    );
    expect(manifest.keywords).toEqual([
      'python',
      'visualization',
      'call graph',
      'class diagram',
      'code comprehension',
      'ai',
    ]);
    expect(manifest.categories).toEqual(['Visualization', 'Data Science', 'Other']);
  });

  it('runs where the code lives', () => {
    expect(manifest.extensionKind).toEqual(['workspace']);
  });

  it('restricts the interpreter path, Jedi and the rules file in untrusted workspaces, nothing else', () => {
    const trust = asRecord(asRecord(manifest.capabilities).untrustedWorkspaces);
    expect(trust.supported).toBe('limited');
    // D08: a workspace cannot turn Jedi on for a user who turned it off. D-M3-3 (owner decision of
    // 2026-12-04, ADR 014): a repository's rules file could turn off built-in rules and hide side
    // effects of its code, so only the user's own setting applies there.
    expect(trust.restrictedConfigurations).toEqual([
      'hearback.engine.pythonPath',
      'hearback.engine.useJedi',
      'hearback.sideEffects.rulesFile',
    ]);
  });

  it('contributes only hearback.* commands in the Hearback category', () => {
    for (const command of contributes.commands as Record<string, unknown>[]) {
      expect(command.command).toMatch(/^hearback\.[a-zA-Z]+$/);
      expect(command.category).toBe('Hearback');
      expect(command.title).toMatch(/^%command\.[a-zA-Z]+\.title%$/);
    }
  });

  it('binds Ctrl+F (Cmd+F) to the graph search only while the graph panel has the focus (D14)', () => {
    // Extension keybindings outrank the workbench's Find bindings, and activeWebviewPanelId stays
    // set while the focus is in the sidebar, the panel, the auxiliary bar, an input or a terminal;
    // without the guards the binding would take Find from them.
    expect(contributes.keybindings).toEqual([
      {
        command: 'hearback.focusGraphSearch',
        key: 'ctrl+f',
        mac: 'cmd+f',
        when: "activeWebviewPanelId == 'hearback.graph' && !sideBarFocus && !panelFocus && !auxiliaryBarFocus && !inputFocus && !terminalFocus",
      },
    ]);
    // The command is hidden: not in the Command Palette.
    const commands = (contributes.commands as Record<string, unknown>[]).map(
      (command) => command.command,
    );
    expect(commands).not.toContain('hearback.focusGraphSearch');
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
    // P1-121, D16: the Visualize lenses, read live.
    expect(setting(CODE_LENS_SETTING)).toEqual({
      type: 'boolean',
      default: true,
      scope: 'window',
      order: 20,
      markdownDescription: '%config.codeLens.enabled.markdownDescription%',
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

  it('validates side-effect rules files with the shipped schema (P1-086, D15)', () => {
    expect(contributes.jsonValidation).toEqual([
      {
        fileMatch: ['hearback-rules.json', '*.hearback-rules.json'],
        url: './shared/side-effect-rules.schema.json',
      },
    ]);
    // The VSIX carries the schema and the engine's built-in rules (vsce includes what an allow
    // pattern matches).
    const ignore = readText('.vscodeignore').split(/\r?\n/);
    expect(ignore).toContain('!shared/side-effect-rules.schema.json');
    expect(ignore).toContain('!engine/hearback_engine/**/*.json');
  });

  it('ships a rules schema that editors can apply and the built-in rules match', () => {
    const schema = asRecord(readJson('shared/side-effect-rules.schema.json'));
    expect(schema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(schema.$id).toBe(
      'https://github.com/lldeters/Readback/blob/main/shared/side-effect-rules.schema.json',
    );
    // ECMA-262 patterns, as editors apply them; strict mode rejects unknown keywords. The rule's
    // anyOf requires keys that its properties define, which strictRequired cannot see.
    const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
    const validate = ajv.compile(schema);
    const builtin = readJson('engine/hearback_engine/python_analysis/side_effects.default.json');
    expect(validate(builtin), JSON.stringify(validate.errors)).toBe(true);
    const valid = {
      version: 1,
      rules: [
        {
          id: 'network.internal-client',
          category: 'network',
          calls: ['mycompany.http.send', 'mycompany.rpc.*'],
          methods: ['send'],
          receiverNames: ['client'],
          confidence: 'inferred',
          description: 'Calls the internal HTTP client.',
        },
      ],
      disable: ['output.print'],
    };
    expect(validate(valid)).toBe(true);
    const rule = valid.rules[0] ?? {};
    for (const invalid of [
      { ...valid, version: 2 },
      { ...valid, extra: true },
      { version: 1 },
      { ...valid, rules: [{ ...rule, id: 'a\n' }] },
      { ...valid, rules: [{ ...rule, calls: ['a.*.b'] }] },
      { ...valid, rules: [{ ...rule, category: 'io' }] },
      { ...valid, rules: [{ id: 'x', category: 'file', description: 'd' }] },
      {
        ...valid,
        rules: [
          { id: 'x', category: 'file', calls: ['a'], receiverNames: ['b'], description: 'd' },
        ],
      },
      { ...valid, disable: ['-x'] },
    ]) {
      expect(validate(invalid), JSON.stringify(invalid)).toBe(false);
    }
    // The categories are the graph schema's.
    const defs = asRecord(schema.$defs);
    const graphDefs = asRecord(asRecord(readJson('shared/graph-schema.json')).$defs);
    expect(asRecord(defs.Category).enum).toEqual(asRecord(graphDefs.SideEffectCategory).enum);
  });

  it('does not hard-depend on other extensions (spec 2.5)', () => {
    expect(manifest.extensionDependencies).toBeUndefined();
    expect(manifest.extensionPack).toBeUndefined();
  });

  it('uses no proposed API and supports VS Code 1.105 and later (P1-013)', () => {
    expect(manifest.enabledApiProposals).toBeUndefined();
    expect(asRecord(manifest.engines).vscode).toBe('^1.105.0');
  });

  it('contributes the Show commands and Refresh Changes with localized titles (P1-091)', () => {
    const commands = (contributes.commands as Record<string, unknown>[]).map(
      (command) => command.command,
    );
    expect(commands).toEqual([
      'hearback.showEngineStatus',
      'hearback.selectInterpreter',
      'hearback.restartEngine',
      'hearback.showLog',
      'hearback.openGraphView',
      'hearback.showClassAnatomy',
      'hearback.showCallGraph',
      'hearback.showControlFlow',
      'hearback.showModuleGraph',
      'hearback.refreshChanges',
    ]);
    for (const locale of ['', '.de']) {
      const nls = asRecord(readJson(`package.nls${locale}.json`));
      for (const key of [
        'command.showClassAnatomy.title',
        'command.showCallGraph.title',
        'command.showControlFlow.title',
        'command.showModuleGraph.title',
        'command.refreshChanges.title',
        'submenu.context.label',
      ]) {
        expect(nls[key], `${key} in package.nls${locale}.json`).toMatch(/\S/);
      }
    }
  });

  it('contributes no hidden command: no hearback._test.*, no keybinding or CodeLens command (P1-015, D19)', () => {
    const commands = (contributes.commands as Record<string, unknown>[]).map((command) =>
      String(command.command),
    );
    expect(commands.filter((command) => command.includes('_test'))).toEqual([]);
    // The hidden commands the extension registers; none of them may be contributed.
    const sources = [
      'src/testing/testCommands.ts',
      'src/views/graphPanel.ts',
      'src/views/codeLens.ts',
      'src/views/changesTree.ts',
    ].map(readText);
    const hidden = sources.flatMap((source) =>
      [
        ...source.matchAll(
          /'(hearback\.(?:_test\.[A-Za-z]+|focusGraphSearch|visualize|openChangedSymbol))'/g,
        ),
      ].map((match) => match[1] ?? ''),
    );
    expect(hidden).toEqual(
      expect.arrayContaining([
        'hearback._test.graphPanelState',
        'hearback._test.lastGraph',
        'hearback._test.showDocument',
        'hearback._test.webviewAction',
        'hearback._test.resetRestartPolicy',
        'hearback._test.restartEngine',
        'hearback._test.changesTree',
        'hearback._test.compareWithLanguageServer',
        'hearback.focusGraphSearch',
        'hearback.visualize',
        'hearback.openChangedSymbol',
      ]),
    );
    for (const command of hidden) {
      expect(commands, command).not.toContain(command);
    }
  });

  it('puts the views into a Hearback submenu of the editor and the Explorer (P1-092)', () => {
    expect(contributes.submenus).toEqual([
      { id: 'hearback.context', label: '%submenu.context.label%' },
    ]);
    const menus = asRecord(contributes.menus);
    // Not on stub files (D20): VS Code gives them the language python, whatever the extension's
    // case, while resourceExtname keeps it. && binds before ||; test/integration/manifest.test.ts
    // shows that VS Code parses the negated group.
    expect(menus['editor/context']).toEqual([
      {
        submenu: 'hearback.context',
        when: `editorLangId == python && resourceScheme == file && ${NOT_STUB}`,
        group: '1_hearback',
      },
    ]);
    expect(menus['explorer/context']).toEqual([
      {
        submenu: 'hearback.context',
        when: `resourceLangId == python && ${NOT_STUB} || explorerResourceIsFolder`,
        group: '1_hearback',
      },
    ]);
    // A Python file offers every view, a folder only its module graph.
    expect(menus['hearback.context']).toEqual([
      {
        command: 'hearback.showClassAnatomy',
        when: 'resourceLangId == python',
        group: '1_views@1',
      },
      { command: 'hearback.showCallGraph', when: 'resourceLangId == python', group: '1_views@2' },
      { command: 'hearback.showControlFlow', when: 'resourceLangId == python', group: '1_views@3' },
      { command: 'hearback.showModuleGraph', group: '1_views@4' },
    ]);
  });

  it('leaves stub files out of the menus in any case, as isStubFile() does (D20)', () => {
    const match = /=~ \/(.+)\/([a-z]*)\)$/.exec(NOT_STUB);
    const pattern = new RegExp(match?.[1] ?? '$^', match?.[2]);
    for (const extension of ['.pyi', '.PYI', '.Pyi', '.py', '.PY', '.pyw', '.pyix', '']) {
      expect(pattern.test(extension), extension).toBe(isStubFile(`/work/client${extension}`));
    }
    expect(pattern.test('.PYI')).toBe(true);
  });

  it('offers the Show commands in the Command Palette only where they apply', () => {
    // A stub file's editor keeps them, and they say why they show nothing (D20): the palette's
    // resource keys follow the focused part, so a .pyi selected in the Explorer would hide them
    // from the Python file in the editor.
    const palette = "editorLangId == python || activeWebviewPanelId == 'hearback.graph'";
    expect(asRecord(contributes.menus).commandPalette).toEqual([
      { command: 'hearback.showClassAnatomy', when: palette },
      { command: 'hearback.showCallGraph', when: palette },
      { command: 'hearback.showControlFlow', when: palette },
      { command: 'hearback.showModuleGraph', when: `${palette} || workspaceFolderCount > 0` },
    ]);
  });

  it('contributes the Hearback container with the Changes view and its icon (P1-093)', () => {
    expect(contributes.viewsContainers).toEqual({
      activitybar: [
        {
          id: 'hearback',
          title: '%viewsContainer.hearback.title%',
          icon: 'media/hearback-activitybar.svg',
        },
      ],
    });
    expect(contributes.views).toEqual({
      hearback: [
        {
          id: 'hearback.changes',
          name: '%view.changes.name%',
          icon: 'media/hearback-activitybar.svg',
          contextualTitle: '%view.changes.contextualTitle%',
        },
      ],
    });
    for (const locale of ['', '.de']) {
      const nls = asRecord(readJson(`package.nls${locale}.json`));
      for (const key of [
        'viewsContainer.hearback.title',
        'view.changes.name',
        'view.changes.contextualTitle',
      ]) {
        expect(nls[key], `${key} in package.nls${locale}.json`).toMatch(/\S/);
      }
    }
    // A 24 x 24 SVG that the VSIX carries (vsce includes what an allow pattern matches).
    const icon = readText('media/hearback-activitybar.svg');
    expect(icon).toMatch(/^<svg [^>]*viewBox="0 0 24 24"/);
    expect(icon).not.toMatch(/<script|<image|href=/i);
    expect(readText('.vscodeignore').split(/\r?\n/)).toContain('!media/hearback-activitybar.svg');
  });

  it('explains every empty state of the Changes view with welcome content (D17)', () => {
    const welcome = contributes.viewsWelcome as Record<string, unknown>[];
    const problems: Record<BaseProblem['kind'], true> = {
      noCommit: true,
      invalidMainBranch: true,
      mainBranchNotFound: true,
      noMainBranch: true,
    };
    const expected = [
      ...CHANGES_STATES.filter((state) => state !== 'changes' && state !== 'baseNotFound').map(
        (state) => ({ key: state, when: `hearback.changes.state == ${state}` }),
      ),
      ...Object.keys(problems).map((problem) => ({
        key: problem,
        when: `hearback.changes.state == baseNotFound && hearback.changes.baseProblem == ${problem}`,
      })),
    ];
    expect(new Set(welcome.map((entry) => entry.when))).toEqual(
      new Set(expected.map((entry) => entry.when)),
    );
    // Commands the welcome content may run: VS Code's own, read-only or settings, and Refresh.
    const allowed = new Set([
      'workbench.trust.manage',
      'workbench.extensions.search',
      'workbench.action.openSettings',
      'workbench.view.scm',
      'hearback.refreshChanges',
    ]);
    for (const { key, when } of expected) {
      const entry = welcome.find((candidate) => candidate.when === when);
      expect(entry, when).toMatchObject({
        view: 'hearback.changes',
        contents: `%welcome.changes.${key}%`,
      });
      for (const locale of ['', '.de']) {
        const nls = asRecord(readJson(`package.nls${locale}.json`));
        const value = nls[`welcome.changes.${key}`];
        const text = typeof value === 'string' ? value : '';
        expect(text, `welcome.changes.${key} in package.nls${locale}.json`).toMatch(/\S/);
        for (const match of text.matchAll(/\]\(command:([\w.]+)/g)) {
          expect(allowed.has(match[1] ?? ''), `${key}: ${match[1] ?? ''}`).toBe(true);
        }
      }
    }
  });

  it('puts Refresh into the view title and the Show commands on changed symbols', () => {
    const menus = asRecord(contributes.menus);
    expect(menus['view/title']).toEqual([
      { command: 'hearback.refreshChanges', when: 'view == hearback.changes', group: 'navigation' },
    ]);
    // The function views only on the kinds they can show (DEFINITION_KINDS in targets.ts): a
    // module's or a class's call graph would always be empty.
    const symbol = 'view == hearback.changes && viewItem =~ /^hearback\\.symbol\\./';
    const calls =
      'view == hearback.changes && viewItem =~ /^hearback\\.symbol\\.(function|method)\\./';
    const flow =
      'view == hearback.changes && viewItem =~ /^hearback\\.symbol\\.(function|method|property)\\./';
    expect(menus['view/item/context']).toEqual([
      { command: 'hearback.showClassAnatomy', when: symbol, group: '1_views@1' },
      { command: 'hearback.showCallGraph', when: calls, group: '1_views@2' },
      { command: 'hearback.showControlFlow', when: flow, group: '1_views@3' },
      { command: 'hearback.showModuleGraph', when: symbol, group: '1_views@4' },
    ]);
    const kinds = (when: string) =>
      ['module', 'class', 'function', 'method', 'property'].filter((kind) =>
        new RegExp(/\/(.*)\//.exec(when)?.[1] ?? '$^').test(`hearback.symbol.${kind}.modified`),
      );
    expect(kinds(calls)).toEqual([...DEFINITION_KINDS.callGraph]);
    expect(kinds(flow)).toEqual([...DEFINITION_KINDS.controlFlow]);
    expect(kinds(symbol)).toHaveLength(5);
    const refresh = (contributes.commands as Record<string, unknown>[]).find(
      (command) => command.command === 'hearback.refreshChanges',
    );
    expect(refresh?.icon).toBe('$(refresh)');
    // No badge on the container (D17): nothing in the manifest sets one, and the view sets none.
    expect(readText('src/views/changesTree.ts')).not.toMatch(/\.badge\s*=/);
  });

  it('lets every menu entry name a contributed command or a declared submenu', () => {
    const commands = new Set(
      (contributes.commands as Record<string, unknown>[]).map((command) => command.command),
    );
    const submenus = new Set(
      (contributes.submenus as Record<string, unknown>[]).map((submenu) => submenu.id),
    );
    for (const [menu, entries] of Object.entries(asRecord(contributes.menus))) {
      for (const entry of entries as Record<string, unknown>[]) {
        if (entry.submenu !== undefined) {
          expect(menu, 'the Command Palette has no submenus').not.toBe('commandPalette');
          expect(submenus.has(entry.submenu), JSON.stringify(entry.submenu)).toBe(true);
        } else {
          expect(commands.has(entry.command), `${menu}: ${JSON.stringify(entry.command)}`).toBe(
            true,
          );
        }
      }
    }
  });
});
