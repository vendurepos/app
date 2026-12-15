import { useEffect, useMemo, useState } from 'react';
import type { OrderHistoryRow } from '@tallyui/components';
import { listVendureOrders, type VendureOrderSummary } from '@tallyui/connector-vendure';
import { orderHistoryNotice, toOrderHistoryRow, type OrderHistoryNotice } from './order-history';
import { sessionContext, type Session } from './session';
import type { AppT } from './app-strings';
import { useStableT } from './use-stable-t';

// Front desk ruling 2026-11-21: the 5 newest, no "Show all in Orders".
export const CUSTOMER_ORDERS_TAKE = 5;

/** The customer's newest orders (the connector sorts orderPlacedAt DESC, id DESC); never throws. */
export async function loadCustomerOrders(session: Session, customerId: string, t: AppT): Promise<{ orders: VendureOrderSummary[] } | { notice: OrderHistoryNotice }> {
  try {
    const { items } = await listVendureOrders(sessionContext(session), { customerId, take: CUSTOMER_ORDERS_TAKE });
    return { orders: items };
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
    void loadCustomerOrders(session, customerId, stableT).then(result => {
      if (!cancelled) setState(result);
    });
    return () => { cancelled = true; };
  }, [session, customerId, stableT]);
  const rows = useMemo(() => orders?.map(order => toOrderHistoryRow(order, t)), [orders, t]);
  return rows ? { orders: rows } : notice;
}
