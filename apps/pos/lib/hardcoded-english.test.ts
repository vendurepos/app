import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const ALLOWED: { file: string; text: string; reason: string }[] = [
  { file: 'app/demo.tsx', text: 'VendurePOS', reason: 'Brand name: the link to vendurepos.com, the same in every language.' },
];

const attributes = new Set(['title', 'placeholder', 'aria-label', 'accessibilityLabel']);
const hits: { file: string; line: number; text: string }[] = [];

function literalText(expression: ts.Expression | undefined) {
  if (expression && (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression))) {
    return expression.text;
  }
}

function scan(directory: string) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = resolve(directory, entry.name);
    const file = relative(resolve(__dirname, '..'), path).split(sep).join('/');
    if (entry.isDirectory()) {
      if (entry.name !== '__fixtures__' && !file.endsWith('/lib/demo') && file !== 'lib/demo') scan(path);
      continue;
    }
    if (!/\.tsx?$/.test(file) || /(?:\.test\.tsx?|\.d\.ts)$/.test(file) || file === 'lib/app-strings.ts') continue;

    const kind = file.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, kind);
    function visit(node: ts.Node) {
      let text: string | undefined;
      if (ts.isJsxText(node)) {
        text = node.text;
      } else if (ts.isJsxExpression(node) && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
        text = literalText(node.expression);
      } else if (ts.isJsxAttribute(node) && attributes.has(node.name.getText())) {
        const initializer = node.initializer;
        if (initializer && ts.isStringLiteral(initializer)) text = initializer.text;
        if (initializer && ts.isJsxExpression(initializer)) text = literalText(initializer.expression);
      }
      if (text && /[A-Za-z]/.test(text)) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        hits.push({ file, line, text: text.trim() });
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
}

scan(resolve(__dirname, '../app'));
const components = resolve(__dirname, '../components');
if (existsSync(components)) scan(components);
scan(resolve(__dirname, '.'));

// 9.3bn: English in JSX bypasses the catalogue; app-strings.test.ts only guards keys already in it.
it('no screen writes English straight into JSX; words come from the app catalogue', () => {
  expect(hits.filter(hit => !ALLOWED.some(entry => entry.file === hit.file && entry.text === hit.text))).toEqual([]);
});

// 9.3bn: retire exceptions when their literal is no longer in the JSX.
it('every allow-list entry still matches a literal in its file', () => {
  for (const entry of ALLOWED) {
    const found = hits.some(hit => hit.file === entry.file && hit.text === entry.text);
    expect(found, `${entry.file}: ${entry.text}`).toBe(true);
  }
});
