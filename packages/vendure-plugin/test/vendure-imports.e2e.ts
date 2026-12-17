import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

it("(i1) the plugin imports nothing at runtime from Vendure's dist paths (#1077)", () => {
  const src = join(__dirname, '../src');
  const violations: string[] = [];
  let scanned = 0;
  for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
    if (!/\.tsx?$/.test(file) || /^vendored[\\/]/.test(file)) continue;
    const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const source = ts.createSourceFile(file, readFileSync(join(src, file), 'utf8'), ts.ScriptTarget.Latest, false, kind);
    scanned++;
    function visit(node: ts.Node) {
      let target: ts.Node | undefined;
      if (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) target = node.moduleSpecifier;
      if (ts.isExportDeclaration(node) && !node.isTypeOnly) target = node.moduleSpecifier;
      if (ts.isImportEqualsDeclaration(node) && !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) {
        target = node.moduleReference.expression;
      }
      if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) target = node.arguments[0];
      if (target && ts.isStringLiteralLike(target) && /^@vendure\/(?:core\/dist|common\/lib)(?:\/|$)/.test(target.text)) {
        const { line } = source.getLineAndCharacterOfPosition(target.getStart(source));
        violations.push(`${file}:${line + 1}: ${target.text}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(scanned).toBeGreaterThan(10);
  expect(violations).toEqual([]);
});
