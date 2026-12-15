import { expect, it } from 'vitest';
import { checkStoreMoney, sessionMoneyPrecision, StorePrecisionError, tillStoreUnits } from './store-money';

const settings = { currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 0 } };

it('takes ready settings over the saved currency and precision', () => {
  const money = { precision: 2, currency: 'JPY' }, capabilities = { orderCreate: 4, moneyUnits: 'store' as const };
  expect(tillStoreUnits({ settings, moneyPrecision: 3 }, { status: 'ready', money, capabilities, settings })).toEqual({ ...money, capabilities });
});

it('only supplies identity units before settings are ready', () => {
  const waiting = { status: 'resolving', attempt: 1 } as const;
  expect(tillStoreUnits({ settings, moneyPrecision: 2 }, waiting)).toStrictEqual({ precision: 2, currency: 'EUR', capabilities: undefined });
  const yen = { ...settings, currency: 'JPY' };
  expect(tillStoreUnits({ settings: yen, moneyPrecision: 2 }, waiting)).toBeNull();
  expect(tillStoreUnits({ settings: yen }, waiting)).toStrictEqual({ precision: 0, currency: 'JPY', capabilities: undefined });
});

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
