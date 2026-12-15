import { expect, it } from 'vitest';
import { checkStoreMoney, sessionMoneyPrecision, StorePrecisionError } from './store-money';

const settings = { currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 0 } };

it('uses the saved session precision ahead of the currency digits', () => {
  expect(sessionMoneyPrecision({ settings, moneyPrecision: 3 })).toBe(3);
});

it.each([['EUR', 2], ['JPY', 0], ['KWD', 3]] as const)('uses %s currency digits when session precision is missing', (currency, digits) => {
  expect(sessionMoneyPrecision({ settings: { ...settings, currency } })).toBe(digits);
});

it.each([[2, 'EUR'], [0, 'JPY'], [3, 'KWD']] as const)('accepts precision %i for %s', (precision, currency) => {
  expect(checkStoreMoney(precision, currency)).toEqual({ precision, currency });
});

it.each([[2, 'JPY'], [0, 'EUR']] as const)('refuses precision %i for %s', (precision, currency) => {
  expect(() => checkStoreMoney(precision, currency)).toThrow(StorePrecisionError);
});
