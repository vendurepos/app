import { vendureChannelCurrency, vendureMoneyPrecision, type VendureMoneyUnits } from '@tallyui/connector-vendure';
import { minorUnitDigits, type SyncContext } from '@tallyui/core';
import type { Session } from './session';
import type { SaleSettingsState } from './use-sale-settings';

export type StoreMoney = { precision: number; currency: string };

// Pre-A1a sessions have no saved precision; the guard holds every store a till reaches to its currency digits.
export function sessionMoneyPrecision(session: Pick<Session, 'moneyPrecision' | 'settings'>): number {
  return session.moneyPrecision ?? minorUnitDigits(session.settings.currency);
}

/** Ready settings supply store units unless conversion is needed but not advertised. A store_money mismatch gives no units;
 * while resolving, retrying or waiting for the plugin, only identity units from the session are safe. */
export function tillStoreUnits(session: Pick<Session, 'moneyPrecision' | 'settings'>, settings: SaleSettingsState): VendureMoneyUnits | null {
  if (settings.status === 'ready') {
    if (settings.money.precision !== minorUnitDigits(settings.money.currency) && settings.capabilities?.moneyUnits !== 'store') return null;
    return { ...settings.money, capabilities: settings.capabilities };
  }
  if (settings.status === 'store_money') return null;
  const precision = sessionMoneyPrecision(session), currency = session.settings.currency;
  return precision === minorUnitDigits(currency) ? { precision, currency, capabilities: undefined } : null;
}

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
