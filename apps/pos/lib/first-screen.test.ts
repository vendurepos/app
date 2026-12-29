import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const FIRST_SCREEN_FILES = ['app/_layout.tsx', 'app/demo.tsx', 'app/sign-in.tsx', 'components/later-screen.tsx', 'lib/use-app-t.ts', 'lib/icon-setting.ts'];
const app = resolve(__dirname, '..');
const packageDir = realpathSync(join(app, 'node_modules/@tallyui/components'));

function parse(path: string): ts.SourceFile {
  return ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
}

/** The names each `export { … } from '…'` of a file passes on, with the module they come from. */
function reExports(path: string): { name: string; from: string }[] {
  return parse(path).statements.flatMap((statement) => {
    if (!ts.isExportDeclaration(statement) || !statement.moduleSpecifier || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) {
      throw new Error(`${path}: only "export { … } from" belongs here, found ${statement.getText()}`);
    }
    const from = (statement.moduleSpecifier as ts.StringLiteral).text;
    return statement.exportClause.elements.map((element) => ({ name: element.name.text, from }));
  });
}

/** The value names a source file exports itself: `export function X`, `export const X` and `export { X }`. */
function ownExports(path: string): string[] {
  return parse(path).statements.flatMap((statement) => {
    if (ts.isExportDeclaration(statement)) {
      if (statement.isTypeOnly || statement.moduleSpecifier || !statement.exportClause || !ts.isNamedExports(statement.exportClause)) return [];
      return statement.exportClause.elements.filter((element) => !element.isTypeOnly).map((element) => element.name.text);
    }
    if (!ts.canHaveModifiers(statement) || !ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword)) return [];
    if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.map((declaration) => declaration.name.getText());
    return ts.isFunctionDeclaration(statement) && statement.name ? [statement.name.text] : [];
  });
}

/** Metro's order for a path without an extension: the file itself, else the folder's index. */
function sourceFile(path: string): string | undefined {
  return [`${path}.tsx`, `${path}.ts`, join(path, 'index.tsx'), join(path, 'index.ts')].find((file) => existsSync(file) && statSync(file).isFile());
}

const everywhere = reExports(join(app, 'lib/first-screen.ts'));
const web = reExports(join(app, 'lib/first-screen.web.ts'));

it('first-screen.ts and first-screen.web.ts export the same names', () => {
  expect(everywhere.length).toBeGreaterThan(0);
  expect(web.map(({ name }) => name).sort()).toEqual(everywhere.map(({ name }) => name).sort());
  expect(new Set(everywhere.map(({ from }) => from))).toEqual(new Set(['@tallyui/components']));
});

it.each(web)('$name is exported by $from in the installed package', ({ name, from }) => {
  expect(from).toMatch(/^@tallyui\/components\/src\/./);
  const file = sourceFile(join(packageDir, from.slice('@tallyui/components/'.length)));
  expect(file, from).toBeDefined();
  expect(ownExports(file!)).toContain(name);
});

it.each(FIRST_SCREEN_FILES)('%s takes no value from the whole @tallyui/components', (file) => {
  const values = parse(join(app, file)).statements.filter((statement) => ts.isImportDeclaration(statement)
    && (statement.moduleSpecifier as ts.StringLiteral).text.startsWith('@tallyui/components') && !statement.importClause?.isTypeOnly);
  expect(values.map((statement) => statement.getText())).toEqual([]);
});
