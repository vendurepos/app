import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import { expect, it } from 'vitest';

const ALLOWED: { file: string; text: string; reason: string }[] = [
  { file: 'app/demo.tsx', text: 'VendurePOS', reason: 'Brand name: the link to vendurepos.com, the same in every language.' },
  { file: 'components/till-screen.tsx', text: 'v{}', reason: 'Version label prefix before the build number (v0.1.0): a convention, not a word.' },
];

const attributes = new Set(['title', 'placeholder', 'aria-label', 'accessibilityLabel', 'alt', 'accessibilityHint']);
const hits: { file: string; line: number; text: string }[] = [];

function renderedTexts(expression: ts.Expression | undefined): string[] {
  if (!expression) return [];
  if (ts.isParenthesizedExpression(expression)) return renderedTexts(expression.expression);
  if (ts.isStringLiteral(expression) || ts.isNoSubstitutionTemplateLiteral(expression)) return [expression.text];
  if (ts.isTemplateExpression(expression)) return [expression.head.text + expression.templateSpans.map(span => '{}' + span.literal.text).join('')];
  if (ts.isConditionalExpression(expression)) return [...renderedTexts(expression.whenTrue), ...renderedTexts(expression.whenFalse)];
  if (ts.isBinaryExpression(expression)) {
    const operator = expression.operatorToken.kind;
    if (operator === ts.SyntaxKind.AmpersandAmpersandToken) return renderedTexts(expression.right);
    if (operator === ts.SyntaxKind.BarBarToken || operator === ts.SyntaxKind.QuestionQuestionToken) {
      return [...renderedTexts(expression.left), ...renderedTexts(expression.right)];
    }
  }
  return [];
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
      let texts: string[] = [];
      if (ts.isJsxText(node)) {
        texts = [node.text];
      } else if (ts.isJsxExpression(node) && (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent))) {
        texts = renderedTexts(node.expression);
      } else if (ts.isJsxAttribute(node) && attributes.has(node.name.getText())) {
        const initializer = node.initializer;
        if (initializer && ts.isStringLiteral(initializer)) texts = [initializer.text];
        if (initializer && ts.isJsxExpression(initializer)) texts = renderedTexts(initializer.expression);
      }
      for (const text of texts) {
        if (!/[A-Za-z]/.test(text)) continue;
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

// 9.3bo: the JSX walk covers conditional, logical and template children; app-strings.test.ts only guards known keys.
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
