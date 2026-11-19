// gitConstants.ts mirrors values of git.d.ts. This test reads the declarations with the TypeScript
// parser, pins every mirrored value, and checks the documented edits of the trimmed copy.
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import { GIT_API_VERSION, GIT_EXTENSION_ID, RefType, Status } from './gitConstants';

const source = ts.createSourceFile(
  'git.d.ts',
  readFileSync(new URL('./git.d.ts', import.meta.url), 'utf8'),
  ts.ScriptTarget.Latest,
  true,
);

function statementNamed<T extends ts.Statement>(
  name: string,
  guard: (statement: ts.Statement) => statement is T,
): T {
  const found = source.statements.find(
    (statement): statement is T =>
      guard(statement) &&
      'name' in statement &&
      (statement.name as ts.Identifier | undefined)?.text === name,
  );
  if (!found) {
    throw new Error(`git.d.ts declares no ${name}`);
  }
  return found;
}

/** The members of a const enum with their values, as TypeScript numbers them. */
function constEnum(name: string): [string, number][] {
  const declaration = statementNamed(name, ts.isEnumDeclaration);
  expect(declaration.modifiers?.map((modifier) => modifier.kind)).toContain(
    ts.SyntaxKind.ConstKeyword,
  );
  let next = 0;
  return declaration.members.map((member) => {
    if (member.initializer) {
      if (!ts.isNumericLiteral(member.initializer)) {
        throw new Error(`${name}.${member.name.getText(source)} is not numeric`);
      }
      next = Number(member.initializer.text);
    }
    return [member.name.getText(source), next++];
  });
}

describe('gitConstants', () => {
  it('mirrors every member of Status and RefType, in order and with its value', () => {
    expect(Object.entries(Status)).toEqual(constEnum('Status'));
    expect(Object.entries(RefType)).toEqual(constEnum('RefType'));
    expect(Object.isFrozen(Status) && Object.isFrozen(RefType)).toBe(true);
  });

  it('asks for the API version that GitExtension.getAPI declares', () => {
    const extension = statementNamed('GitExtension', ts.isInterfaceDeclaration);
    const getAPI = extension.members.find(
      (member): member is ts.MethodSignature =>
        ts.isMethodSignature(member) && member.name.getText(source) === 'getAPI',
    );
    const type = getAPI?.parameters[0]?.type;
    expect(type && ts.isLiteralTypeNode(type) ? type.literal.getText(source) : undefined).toBe(
      String(GIT_API_VERSION),
    );
    expect(GIT_EXTENSION_ID).toBe('vscode.git');
  });
});

describe('the trimmed git.d.ts', () => {
  it('imports from vscode with type-only imports and re-exports', () => {
    const fromVscode = source.statements.filter(
      (statement): statement is ts.ImportDeclaration | ts.ExportDeclaration =>
        (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
        statement.moduleSpecifier !== undefined &&
        ts.isStringLiteral(statement.moduleSpecifier) &&
        statement.moduleSpecifier.text === 'vscode',
    );
    expect(fromVscode).toHaveLength(2);
    for (const statement of fromVscode) {
      const typeOnly = ts.isImportDeclaration(statement)
        ? statement.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword
        : statement.isTypeOnly;
      expect(typeOnly, statement.getText(source)).toBe(true);
    }
  });

  it('no longer mentions SourceControlHistoryItem, which @types/vscode 1.105.0 lacks', () => {
    const code = source.statements.map((statement) => statement.getText(source)).join('\n');
    expect(code).not.toMatch(/SourceControlHistoryItem/);
  });
});
