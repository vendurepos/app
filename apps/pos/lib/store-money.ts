import { vendureChannelCurrency, vendureMoneyPrecision } from '@tallyui/connector-vendure';
import { minorUnitDigits, type SyncContext } from '@tallyui/core';

export type StoreMoney = { precision: number; currency: string };

export class StorePrecisionError extends Error {
  name = 'StorePrecisionError';
  constructor(readonly precision: number, readonly currency: string, readonly digits: number) {
    super(`${currency} has ${digits} decimal places but the store's money precision is ${precision}`);
  }
}

// Until A1b converts the remaining money reads and writes, refuse k ≠ 0.
// Compare store precision with the channel currency's digits, never with /info.
export function checkStoreMoney(precision: number, currency: string): StoreMoney {
  const digits = minorUnitDigits(currency);
  if (precision !== digits) throw new StorePrecisionError(precision, currency, digits);
  return { precision, currency };
}

export async function readStoreMoney(context: SyncContext): Promise<StoreMoney> {
  const [precision, currency] = await Promise.all([vendureMoneyPrecision(context), vendureChannelCurrency(context)]);
  return checkStoreMoney(precision, currency);
}
