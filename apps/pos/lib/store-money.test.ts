import { vendureChannelCurrency, vendureMoneyPrecision } from '@tallyui/connector-vendure';
import { minorUnitDigits } from '@tallyui/core';
import { expect, it, vi } from 'vitest';
import { checkStoreMoney, readStoreMoney, sessionMoneyPrecision, StorePrecisionError, tillStoreUnits } from './store-money';

vi.mock('@tallyui/connector-vendure', async (importActual) => ({
  ...await importActual<typeof import('@tallyui/connector-vendure')>(), vendureChannelCurrency: vi.fn(), vendureMoneyPrecision: vi.fn(),
}));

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

it.each([
  [2, 'EUR', undefined, 'accepts'],
  [0, 'JPY', undefined, 'accepts'],
  [2, 'JPY', { moneyUnits: 'store', register: 6 }, 'accepts'],
  [2, 'JPY', { moneyUnits: 'store', register: 7 }, 'accepts'],
  [2, 'JPY', { moneyUnits: 'store', register: 5 }, 'refuses'],
  [2, 'JPY', { moneyUnits: 'store' }, 'refuses'],
  [2, 'JPY', { register: 6 }, 'refuses'],
  [2, 'JPY', undefined, 'refuses'],
  [3, 'EUR', { register: 6 }, 'refuses'],
  [0, 'EUR', undefined, 'refuses'],
] as const)('precision %i for %s with capabilities %j: %s', (precision, currency, capabilities, verdict) => {
  const money = { precision, currency };
  if (verdict === 'accepts') return expect(checkStoreMoney(money, capabilities)).toBe(money);
  expect(() => checkStoreMoney(money, capabilities)).toThrow(StorePrecisionError);
  expect(() => checkStoreMoney(money, capabilities)).toThrow(new StorePrecisionError(precision, currency, minorUnitDigits(currency)).message);
});

it('reads a precision-2 JPY store without refusing it', async () => {
  vi.mocked(vendureMoneyPrecision).mockResolvedValue(2);
  vi.mocked(vendureChannelCurrency).mockResolvedValue('JPY');
  const context = { connectorId: 'vendure', baseUrl: 'https://shop.example.com', headers: {} };
  await expect(readStoreMoney(context)).resolves.toEqual({ precision: 2, currency: 'JPY' });
  expect(vendureMoneyPrecision).toHaveBeenCalledExactlyOnceWith(context);
  expect(vendureChannelCurrency).toHaveBeenCalledExactlyOnceWith(context);
});
