// The engine sends codes with English fallbacks; host and webview localize them through Record<…>
// tables (D24, P1-011). This test reads the tables from the source with the TypeScript parser and
// checks that each covers exactly its enum from shared/graph-schema.json, that every placeholder
// is an arg of its code and is filled in, and that every text is in the English bundle with a
// German translation. The tables must call l10n.t with literals, which l10n:export requires anyway.
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { asRecord, placeholders, readJson, readText } from './helpers';

const defs = asRecord(asRecord(readJson('shared/graph-schema.json')).$defs);

function enumOf(name: string): string[] {
  return [...(asRecord(defs[name]).enum as string[])].sort();
}

function propertiesOf(name: string): string[] {
  return Object.keys(asRecord(asRecord(defs[name]).properties ?? {})).sort();
}

/** The arg names of each code, from a mapping such as DiagnosticArgsByCode. */
function argsByCode(mapping: string): (code: string) => string[] {
  const properties = asRecord(asRecord(defs[mapping]).properties);
  return (code) => {
    const reference = asRecord(properties[code]).$ref as string;
    return propertiesOf(reference.replace('#/$defs/', ''));
  };
}

interface Table {
  readonly file: string;
  readonly variable: string;
  readonly codes: readonly string[];
  readonly args: (code: string) => readonly string[];
  /** Entries whose texts live in another table of the same file. */
  readonly delegates?: Readonly<Record<string, string>>;
}

const HOST = 'src/views/diagnosticText.ts';
const HOST_SIDE_EFFECT_RULES = 'src/views/sideEffectRuleText.ts';
const WEBVIEW_SIDE_EFFECT_RULES = 'webview/src/l10n/sideEffectRules.ts';
/** The ids of the built-in side-effect rules and detectors (WP05's snapshot). */
const BUILTIN_RULE_IDS = [
  ...(readJson('engine/tests/snapshots/rules/builtin-rule-ids.json') as string[]),
].sort();
const WEBVIEW_DIAGNOSTICS = 'webview/src/l10n/diagnostics.ts';
const WEBVIEW_UNRESOLVED = 'webview/src/l10n/unresolvedReasons.ts';
const WEBVIEW_FACTS = 'webview/src/l10n/facts.ts';
const WEBVIEW_ARIA = 'webview/src/graph/aria.ts';
const WEBVIEW_LANGUAGE_SERVER = 'webview/src/graph/languageServer.ts';
const noArgs = (): readonly string[] => [];
const HOST_RULES_FILE_PROBLEMS = [
  'accessDenied',
  'needsFolder',
  'notFound',
  'notRegular',
  'notUtf8',
  'readFailed',
  'restricted',
  'tooLarge',
];

const TABLES: readonly Table[] = [
  {
    file: HOST,
    variable: 'DIAGNOSTICS',
    codes: enumOf('DiagnosticCode'),
    args: argsByCode('DiagnosticArgsByCode'),
    delegates: { 'import-cycle': 'IMPORT_CYCLES', 'base-unavailable': 'BASE_UNAVAILABLE_REASONS' },
  },
  {
    file: HOST,
    variable: 'UNRESOLVED_REASONS',
    codes: enumOf('UnresolvedReasonCode'),
    args: argsByCode('UnresolvedArgsByCode'),
  },
  {
    file: HOST,
    variable: 'IMPORT_CYCLES',
    codes: enumOf('CycleKind'),
    args: () => propertiesOf('ImportCycleArgs'),
  },
  {
    file: HOST,
    variable: 'BASE_UNAVAILABLE_REASONS',
    codes: enumOf('BaseUnavailableReason'),
    args: () => propertiesOf('BaseUnavailableArgs'),
  },
  {
    file: HOST,
    variable: 'NEWER_SYNTAX_FEATURES',
    codes: enumOf('NewerSyntaxFeature'),
    args: noArgs,
  },
  { file: HOST, variable: 'UNREADABLE_REASONS', codes: enumOf('UnreadableReason'), args: noArgs },
  {
    file: HOST,
    variable: 'GIT_UNAVAILABLE_REASONS',
    codes: enumOf('GitUnavailableReason'),
    args: noArgs,
  },
  {
    // The problems the host finds with hearback.sideEffects.rulesFile (RulesFileProblem in
    // src/engine/analysis/rulesFile.ts, not a schema enum): the detail of rules-file-invalid.
    file: HOST,
    variable: 'RULES_FILE_PROBLEMS',
    codes: HOST_RULES_FILE_PROBLEMS,
    args: (code) => ({ tooLarge: ['limit'], readFailed: ['code'] })[code] ?? [],
  },
  {
    // The problems the engine finds in the rules file's contents: args.reason of
    // rules-file-invalid, which replaces the English detail.
    file: HOST,
    variable: 'RULES_FILE_INVALID_REASONS',
    codes: enumOf('RulesFileInvalidReason'),
    args: noArgs,
  },
  // The webview's tables (D24): the same codes through l10n.t of @vscode/l10n.
  {
    file: WEBVIEW_DIAGNOSTICS,
    variable: 'DIAGNOSTICS',
    codes: enumOf('DiagnosticCode'),
    args: argsByCode('DiagnosticArgsByCode'),
    delegates: { 'import-cycle': 'IMPORT_CYCLES', 'base-unavailable': 'BASE_UNAVAILABLE_REASONS' },
  },
  {
    file: WEBVIEW_DIAGNOSTICS,
    variable: 'IMPORT_CYCLES',
    codes: enumOf('CycleKind'),
    args: () => propertiesOf('ImportCycleArgs'),
  },
  {
    file: WEBVIEW_DIAGNOSTICS,
    variable: 'BASE_UNAVAILABLE_REASONS',
    codes: enumOf('BaseUnavailableReason'),
    args: () => propertiesOf('BaseUnavailableArgs'),
  },
  {
    file: WEBVIEW_DIAGNOSTICS,
    variable: 'NEWER_SYNTAX_FEATURES',
    codes: enumOf('NewerSyntaxFeature'),
    args: noArgs,
  },
  {
    file: WEBVIEW_DIAGNOSTICS,
    variable: 'UNREADABLE_REASONS',
    codes: enumOf('UnreadableReason'),
    args: noArgs,
  },
  {
    file: WEBVIEW_DIAGNOSTICS,
    variable: 'GIT_UNAVAILABLE_REASONS',
    codes: enumOf('GitUnavailableReason'),
    args: noArgs,
  },
  {
    file: WEBVIEW_DIAGNOSTICS,
    variable: 'RULES_FILE_INVALID_REASONS',
    codes: enumOf('RulesFileInvalidReason'),
    args: noArgs,
  },
  {
    file: WEBVIEW_UNRESOLVED,
    variable: 'UNRESOLVED_REASONS',
    codes: enumOf('UnresolvedReasonCode'),
    args: argsByCode('UnresolvedArgsByCode'),
  },
  // The facts of class cards and the state matrix (WP21).
  {
    file: WEBVIEW_FACTS,
    variable: 'SIDE_EFFECT_CATEGORIES',
    codes: enumOf('SideEffectCategory'),
    args: noArgs,
  },
  {
    file: WEBVIEW_FACTS,
    variable: 'FACT_CONFIDENCES',
    codes: enumOf('FactConfidence'),
    args: noArgs,
  },
  { file: WEBVIEW_FACTS, variable: 'ACCESSOR_KINDS', codes: enumOf('AccessorKind'), args: noArgs },
  { file: WEBVIEW_FACTS, variable: 'METHOD_GROUPS', codes: enumOf('MethodGroup'), args: noArgs },
  { file: WEBVIEW_FACTS, variable: 'STATE_ACCESSES', codes: enumOf('StateAccess'), args: noArgs },
  // The names of the edge kinds on the toggles (WP21).
  { file: WEBVIEW_ARIA, variable: 'EDGE_KINDS', codes: enumOf('EdgeKind'), args: noArgs },
  // The module graph (WP22): external groups, import flags and cycles in aria labels, cycle marks
  // and the legend. The cycle texts fill in the cycle's number, ImportCycle.index + 1.
  {
    file: WEBVIEW_ARIA,
    variable: 'EXTERNAL_GROUPS',
    codes: enumOf('ExternalGroup'),
    args: noArgs,
  },
  { file: WEBVIEW_ARIA, variable: 'IMPORT_FLAGS', codes: enumOf('ImportFlag'), args: noArgs },
  { file: WEBVIEW_ARIA, variable: 'CYCLE_KINDS', codes: enumOf('CycleKind'), args: noArgs },
  {
    file: WEBVIEW_ARIA,
    variable: 'CYCLE_TITLES',
    codes: enumOf('CycleKind'),
    args: () => ['number'],
  },
  {
    file: WEBVIEW_ARIA,
    variable: 'CYCLE_MEMBERSHIPS',
    codes: enumOf('CycleKind'),
    args: () => ['number'],
  },
  // Resolution steps 3 and 4 on the call graph's edges (WP24): CallEdgeProps.resolvedBy and
  // CallEdgeProps.languageServer.
  {
    file: WEBVIEW_LANGUAGE_SERVER,
    variable: 'RESOLVED_BY',
    codes: enumOf('ResolvedBy'),
    args: noArgs,
  },
  {
    file: WEBVIEW_LANGUAGE_SERVER,
    variable: 'LANGUAGE_SERVER_CHECKS',
    codes: enumOf('LanguageServerCheck'),
    args: noArgs,
  },
  // The built-in side-effect rules and detectors, on both sides (P1-011).
  {
    file: HOST_SIDE_EFFECT_RULES,
    variable: 'SIDE_EFFECT_RULES',
    codes: BUILTIN_RULE_IDS,
    args: noArgs,
  },
  {
    file: WEBVIEW_SIDE_EFFECT_RULES,
    variable: 'SIDE_EFFECT_RULES',
    codes: BUILTIN_RULE_IDS,
    args: noArgs,
  },
];

interface Message {
  readonly text: string;
  /** The keys of the named-args object, if one is passed. */
  readonly named: readonly string[];
}

interface Entry {
  readonly code: string;
  readonly messages: readonly Message[];
  readonly identifiers: ReadonlySet<string>;
}

function propertyName(name: ts.PropertyName): string {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name)) {
    return name.text;
  }
  throw new Error(`unexpected property name ${name.getText()}`);
}

function isL10nCall(node: ts.CallExpression): boolean {
  const callee = node.expression.getText();
  return callee === 'vscode.l10n.t' || callee === 'l10n.t';
}

/** The entries of the object literal assigned to `variable`, with their l10n.t calls. */
function readTable(file: string, variable: string): Entry[] {
  const source = ts.createSourceFile(file, readText(file), ts.ScriptTarget.Latest, true);
  let initializer: ts.Expression | undefined;
  const find = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.name.getText() === variable) {
      initializer = node.initializer;
    }
    ts.forEachChild(node, find);
  };
  find(source);
  if (!initializer || !ts.isObjectLiteralExpression(initializer)) {
    throw new Error(`${file}: ${variable} is not an object literal`);
  }
  return initializer.properties.map((property) => {
    if (!ts.isPropertyAssignment(property)) {
      throw new Error(`${file}: ${variable} has an entry that is not a property assignment`);
    }
    const messages: Message[] = [];
    const identifiers = new Set<string>();
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node)) {
        identifiers.add(node.text);
      }
      if (ts.isCallExpression(node) && isL10nCall(node)) {
        const [text, named] = node.arguments;
        if (!text || !ts.isStringLiteral(text)) {
          throw new Error(`${file}: ${node.getText()} does not pass a string literal`);
        }
        messages.push({
          text: text.text,
          named:
            named && ts.isObjectLiteralExpression(named)
              ? named.properties.map((entry) => {
                  if (!entry.name) {
                    throw new Error(`${file}: spread in ${node.getText()}`);
                  }
                  return propertyName(entry.name);
                })
              : [],
        });
      }
      ts.forEachChild(node, visit);
    };
    visit(property.initializer);
    return { code: propertyName(property.name), messages, identifiers };
  });
}

const english = asRecord(readJson('l10n/bundle.l10n.json'));
const german = asRecord(readJson('l10n/bundle.l10n.de.json'));

describe('the reasons of rules-file-invalid', () => {
  it('keep the problems of reading the file apart from those of its contents', () => {
    // Both sets end up in the detail of one diagnostic code, so a reason must name one problem.
    const engine = enumOf('RulesFileInvalidReason');
    expect(engine.filter((reason) => HOST_RULES_FILE_PROBLEMS.includes(reason))).toEqual([]);
    for (const reason of [...engine, ...HOST_RULES_FILE_PROBLEMS]) {
      expect(reason).toMatch(/^[a-z][A-Za-z0-9]*$/);
    }
  });
});

describe('the texts of the built-in side-effect rules', () => {
  it('read the same on the host and in the webview', () => {
    const texts = (file: string) =>
      Object.fromEntries(
        readTable(file, 'SIDE_EFFECT_RULES').map((entry) => [
          entry.code,
          entry.messages.map((message) => message.text),
        ]),
      );
    const host = texts(HOST_SIDE_EFFECT_RULES);
    expect(Object.keys(host).sort()).toEqual(BUILTIN_RULE_IDS);
    expect(host).toEqual(texts(WEBVIEW_SIDE_EFFECT_RULES));
  });
});

describe('localization tables of engine codes', () => {
  for (const table of TABLES) {
    describe(`${table.file} ${table.variable}`, () => {
      const entries = readTable(table.file, table.variable);

      it('covers exactly the codes of the schema', () => {
        expect(entries.map((entry) => entry.code).sort()).toEqual(table.codes);
      });

      it('has a text for every code, or hands it to another table', () => {
        for (const entry of entries) {
          const delegate = table.delegates?.[entry.code];
          if (delegate) {
            expect(entry.identifiers.has(delegate), entry.code).toBe(true);
          } else {
            expect(entry.messages.length, entry.code).toBeGreaterThan(0);
          }
        }
      });

      it('fills in exactly its placeholders, all of them args of the code', () => {
        for (const entry of entries) {
          const allowed = table.args(entry.code);
          for (const message of entry.messages) {
            const used = [...new Set(placeholders(message.text))].sort();
            expect(used, message.text).toEqual([...message.named].sort());
            for (const name of used) {
              expect(allowed, `${entry.code}: {${name}}`).toContain(name);
            }
          }
        }
      });

      it('is exported in English and translated to German', () => {
        for (const entry of entries) {
          for (const { text } of entry.messages) {
            expect(english[text], text).toBe(text);
            const translation = german[text];
            expect(typeof translation === 'string' && translation.trim() !== '', text).toBe(true);
            expect(placeholders(String(translation)), text).toEqual(placeholders(text));
          }
        }
      });
    });
  }
});
