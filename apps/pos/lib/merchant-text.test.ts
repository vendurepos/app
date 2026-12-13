import { describe, expect, it } from 'vitest';
import { MERCHANT_TEXT_MAX, merchantTextProblem } from './merchant-text';

describe('merchantTextProblem', () => {
  it('bounds text at 255 characters', () => {
    expect(MERCHANT_TEXT_MAX).toBe(255);
    expect(merchantTextProblem('a'.repeat(255))).toBeNull();
    expect(merchantTextProblem('a'.repeat(256))).toBe('too_long');
  });

  it.each(['\u0000abc', 'ab\u0000c', 'abc\u0000'])('refuses a NUL in %j', (value) => {
    expect(merchantTextProblem(value)).toBe('nul');
  });

  it('reports the length rule when the text is both too long and has a NUL', () => {
    expect(merchantTextProblem(`\u0000${'a'.repeat(255)}`)).toBe('too_long');
  });

  it.each(['', 'barcode'])('accepts %j', (value) => {
    expect(merchantTextProblem(value)).toBeNull();
  });
});
