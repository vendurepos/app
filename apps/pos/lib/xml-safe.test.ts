import { expect, it } from 'vitest';
import { xmlSafe } from './xml-safe';

it('removes characters outside XML 1.0 Char and keeps whitespace and valid Unicode', () => {
  expect(xmlSafe('a\u0000\u0001\u000b\u000c\u001b\ufffeb\ud800c\udc00d')).toBe('abcd');
  expect(xmlSafe('\t\n\ré漢😀')).toBe('\t\n\ré漢😀');
});

it('cleans keys and string values in nested objects and arrays without changing non-string values or the input', () => {
  const input = { 'a\u000b': [{ note: 'Gift\u000bwrap', missing: undefined }], values: [1, true, false, null, 'a\u0000b'] };
  const result = xmlSafe(input);
  expect(result).toStrictEqual({ a: [{ note: 'Giftwrap', missing: undefined }], values: [1, true, false, null, 'ab'] });
  expect(input['a\u000b'][0].note).toBe('Gift\u000bwrap');
  expect(input.values[4]).toBe('a\u0000b');
});
