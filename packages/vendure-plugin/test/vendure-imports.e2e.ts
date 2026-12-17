import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';
import { TallyShopHistoryEntryResolver } from '../src/api/shop-api';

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

it("(i2) the Shop history lookup passes an entity class, so Vendure's entity access control applies (app#1105)", async () => {
  class FakeHistoryEntry {}
  const metadataNames: string[] = [];
  const targets: unknown[] = [];
  const fakeConnection = {
    rawConnection: {
      getMetadata(name: string) {
        metadataNames.push(name);
        return { target: FakeHistoryEntry };
      },
    },
    getRepository(_ctx: unknown, target: unknown) {
      targets.push(target);
      return { findOne: async () => null };
    },
  };
  const resolver = new TallyShopHistoryEntryResolver(fakeConnection as never);
  const entry = { id: 1, type: 'ORDER_CUSTOMER_UPDATED', data: { note: 'Customer changed' } };
  await resolver.data({} as never, entry);

  expect(targets).toHaveLength(1);
  expect(metadataNames).toEqual(['OrderHistoryEntry']);
  expect(targets[0]).toBe(FakeHistoryEntry);
  expect(typeof targets[0]).toBe('function');
});
