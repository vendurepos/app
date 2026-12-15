import { expect, it } from 'vitest';
import { checkStoreMoney, StorePrecisionError } from './store-money';

it.each([[2, 'EUR'], [0, 'JPY'], [3, 'KWD']] as const)('accepts precision %i for %s', (precision, currency) => {
  expect(checkStoreMoney(precision, currency)).toEqual({ precision, currency });
});

it.each([[2, 'JPY'], [0, 'EUR']] as const)('refuses precision %i for %s', (precision, currency) => {
  expect(() => checkStoreMoney(precision, currency)).toThrow(StorePrecisionError);
});
