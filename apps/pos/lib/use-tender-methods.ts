import type { VendureMoneyUnits } from '@tallyui/connector-vendure';
import { useMemo } from 'react';
import type { PaymentMethodDescriptor, ServerCapabilities } from '@tallyui/core';
import type { Session } from './session';
import { useInfoList } from './use-info-list';
import { parseTenderMethods } from './tender-methods';
import { useAppT } from './use-app-t';

// Device storage for the store's last good /info paymentMethods (raw JSON), one per session key, so an offline start
// shows the same tiles. Never RxDB: nothing replicates it.
export const TENDER_METHODS_KEY = 'vendurepos.tender_methods';

function listOf(json: string | null): unknown[] | undefined {
  try {
    const list: unknown = JSON.parse(json ?? 'null');
    return Array.isArray(list) ? list : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The store's Tally POS payment methods for TenderPane, or undefined for its default tiles. The result is the same array while the
 * list, order.create cap and money units are unchanged. TallyUI 5.0.0's useTender does not restart on a new `methods`
 * (tender-methods-mid-tender.test.ts pins it); the stable array is hygiene.
 */
export function useTenderMethods(session: Session, capabilities?: ServerCapabilities, units?: VendureMoneyUnits | null): PaymentMethodDescriptor[] | undefined {
  const t = useAppT();
  const json = useInfoList(session, TENDER_METHODS_KEY, 'paymentMethods', capabilities);
  const orderCreate = capabilities?.orderCreate ?? 0;
  return useMemo(() => {
    const list = listOf(json);
    return list ? parseTenderMethods({ paymentMethods: list }, orderCreate, units, t) : undefined;
  }, [json, orderCreate, units?.precision, units?.currency, units?.capabilities?.moneyUnits, t]);
}
