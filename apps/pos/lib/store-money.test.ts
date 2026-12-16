import { expect, it } from 'vitest';
import { checkStoreMoney, sessionMoneyPrecision, StorePrecisionError, tillStoreUnits } from './store-money';

const settings = { currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 0 } };

it('takes ready settings over the saved currency and precision', () => {
  const money = { precision: 2, currency: 'JPY' }, capabilities = { orderCreate: 4, moneyUnits: 'store' as const };
  expect(tillStoreUnits({ settings, moneyPrecision: 3 }, { status: 'ready', money, capabilities, settings })).toEqual({ ...money, capabilities });
});

it('requires advertised store units only when the ready store needs conversion', () => {
  const session = { settings, moneyPrecision: 2 }, capabilities = { orderCreate: 4 };
  const ready = { status: 'ready', settings, capabilities } as const;
  expect(tillStoreUnits(session, { ...ready, money: { precision: 2, currency: 'JPY' } })).toBeNull();
  const money = { precision: 2, currency: 'EUR' };
  expect(tillStoreUnits(session, { ...ready, money })).toStrictEqual({ ...money, capabilities });
});

it('refuses identity units during a store money mismatch, with or without the live money', () => {
  const session = { settings, moneyPrecision: 2 };
  const changed = { status: 'store_money', reason: 'changed', attempt: 1 } as const;
  expect(tillStoreUnits(session, changed)).toBeNull();
  expect(tillStoreUnits(session, { ...changed, money: { precision: 2, currency: 'JPY' } })).toBeNull();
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
