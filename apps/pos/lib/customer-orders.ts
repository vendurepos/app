import { useEffect, useMemo, useState } from 'react';
import type { OrderHistoryRow } from '@tallyui/components';
import { listVendureOrders, type VendureOrderSummary } from '@tallyui/connector-vendure';
import { isoOrder } from './order-detail';
import { orderHistoryNotice, ordersUnreadableNotice, toOrderHistoryRow, type OrderHistoryNotice } from './order-history';
import { sessionContext, type Session } from './session';
import { sessionMoneyPrecision } from './store-money';
import type { AppT } from './app-strings';
import { readWithTimeout } from './use-sale-settings';
import { useStableT } from './use-stable-t';

// Front desk ruling 2026-11-21: the 5 newest, no "Show all in Orders".
export const CUSTOMER_ORDERS_TAKE = 5;

/** The customer's newest orders (the connector sorts orderPlacedAt DESC, id DESC), or the notice after READ_TIMEOUT_MS or at `unmount`; never throws. */
export async function loadCustomerOrders(session: Session, customerId: string, t: AppT, unmount = new AbortController().signal): Promise<{ orders: VendureOrderSummary[] } | { notice: OrderHistoryNotice }> {
  try {
    const { items } = await readWithTimeout(signal => listVendureOrders({ ...sessionContext(session), signal }, { customerId, take: CUSTOMER_ORDERS_TAKE }), unmount);
    const orders: VendureOrderSummary[] = [];
    for (const item of items) {
      const iso = isoOrder(item, sessionMoneyPrecision(session));
      if (!iso) return { notice: ordersUnreadableNotice(t) };
      orders.push(iso);
    }
    return { orders };
  } catch (error) {
    return { notice: orderHistoryNotice(error, t) };
  }
}

/** The customer's orders as Orders panel rows, or the read's notice; neither until it answers. A late answer for a closed sheet or another customer is dropped. */
export function useCustomerOrders(session: Session, customerId: string | null, t: AppT): { orders?: OrderHistoryRow[]; notice?: OrderHistoryNotice } {
  const stableT = useStableT(t);
  const [{ orders, ...notice }, setState] = useState<{ orders?: VendureOrderSummary[]; notice?: OrderHistoryNotice }>({});
  useEffect(() => {
    setState({});
    if (customerId === null) return;
    let cancelled = false;
    const controller = new AbortController();
    void loadCustomerOrders(session, customerId, stableT, controller.signal).then(result => {
      if (!cancelled) setState(result);
    });
    return () => { cancelled = true; controller.abort(); };
  }, [session, customerId, stableT]);
  const rows = useMemo(() => orders?.map(order => toOrderHistoryRow(order, t)), [orders, t]);
  return rows ? { orders: rows } : notice;
}
