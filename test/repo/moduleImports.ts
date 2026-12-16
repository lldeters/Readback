// The imports of the TypeScript modules in src/ and webview/, read with the TypeScript parser, for
// the repository tests that check what a module may reach at runtime (purity.test.ts,
// noNetwork.test.ts).
import { existsSync, readdirSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { readText, repoRoot } from './helpers';

export interface ModuleImport {
  /** The specifier as written, e.g. 'vscode', 'node:fs' or '../shared/text'. */
  readonly specifier: string;
  /**
   * False for imports that TypeScript erases: `import type`, `export type … from`, and
   * `import x = require()` of a type only. verbatimModuleSyntax keeps every other import,
   * including `import { type A } from 'x'`, which becomes `import 'x'` in the bundle.
   */
  readonly runtime: boolean;
}

/** The handwritten TypeScript modules below `directory`, without tests and declaration files. */
export function sourceModules(directory: string): string[] {
  const modules: string[] = [];
  for (const entry of readdirSync(path.join(repoRoot, directory), { withFileTypes: true })) {
    const relative = `${directory}/${entry.name}`;
    if (entry.isDirectory()) {
      modules.push(...sourceModules(relative));
    } else if (
      /\.tsx?$/.test(entry.name) &&
      !/\.test\.tsx?$/.test(entry.name) &&
      !entry.name.endsWith('.d.ts')
    ) {
      modules.push(relative);
    }
  }
  return modules.sort();
}

/** Every import of a module: static, re-exports, `import x = require()`, import() and require(). */
export function importsOf(file: string): ModuleImport[] {
  const source = ts.createSourceFile(
    file,
    readText(file),
    ts.ScriptTarget.Latest,
    true,
    file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const found: ModuleImport[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      found.push({
        specifier: node.moduleSpecifier.text,
        runtime: node.importClause?.phaseModifier !== ts.SyntaxKind.TypeKeyword,
      });
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      found.push({ specifier: node.moduleSpecifier.text, runtime: !node.isTypeOnly });
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      found.push({ specifier: node.moduleReference.expression.text, runtime: !node.isTypeOnly });
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    ) {
      const [argument] = node.arguments;
      found.push({
        specifier:
          argument !== undefined && ts.isStringLiteralLike(argument) ? argument.text : '<computed>',
        runtime: true,
      });
    } else if (ts.isImportTypeNode(node)) {
      // import('x').T in a type position: erased.
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** The repository-relative module a relative specifier names, or undefined for a package. */
export function resolveRelative(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) {
    return undefined;
  }
  const base = path.posix.join(path.posix.dirname(from), specifier);
  for (const candidate of [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    `${base}.d.ts`,
    `${base}/index.ts`,
    `${base}/index.tsx`,
  ]) {
    if (/\.(tsx?|mjs|js|json)$/.test(candidate) && existsSync(path.join(repoRoot, candidate))) {
      return candidate;
    }
  }
  throw new Error(`${from}: cannot resolve ${specifier}`);
}
