import { useCallback, useEffect, useRef, useState } from 'react';
import type { OrderHistoryRow, OrderStatus } from '@tallyui/components';
import type { OrderFilterField } from '@tallyui/core';
import { listVendureOrderDetails, type VendureOrder, type VendureOrderListOptions } from '@tallyui/connector-vendure';
import { orderFiltersQuery, type OrderFilterValue, type StoreDay } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { orderHistoryNotice, ordersUnreadableNotice, orderStateLabel, toOrderHistoryRow, type OrderHistoryNotice } from './order-history';
import { isWalkIn } from './customer-list';
import { isoOrder, toOrderStatus } from './order-detail';
import { sessionContext, type Session } from './session';
import { sessionMoneyPrecision } from './store-money';
import { tenderLabel } from './tender-label';
import { readWithTimeout } from './use-sale-settings';
import { useStableT } from './use-stable-t';

// v2's table shows 20–25 rows before "load more"; Vendure allows up to 100.
export const ORDER_PAGE_SIZE = 25;
// Wait for typing to pause so each key press is not a request.
export const ORDER_SEARCH_DEBOUNCE_MS = 300;
// These are what listVendureOrders can filter by. Payment method, store and created-via
// are unsupported, so the screen shows no pill for them.
export const VENDURE_ORDER_FILTER_FIELDS: readonly OrderFilterField[] = ['status', 'customerId', 'cashierId', 'registerId', 'dateRange'];
export const orderStatusOptions = (t: AppT): { value: string; label: string }[] => [
  'PaymentAuthorized', 'PaymentSettled', 'PartiallyShipped', 'Shipped', 'PartiallyDelivered', 'Delivered', 'Cancelled',
].map(value => ({ value, label: orderStateLabel(value, t) }));
export type OrderListQuery = { search: string; filters: OrderFilterValue };
export type OrderTableRow = {
  id: string; code: string; stateLabel: string; status: OrderStatus; placedAt: string; day: StoreDay;
  customer: string | null; cashierRef: string | null; paymentMethods: string;
  totalMinor: number; currency: string; history: OrderHistoryRow; via: 'pos' | 'online';
};

export function orderListOptions(query: OrderListQuery, timezone: string, skip: number): VendureOrderListOptions {
  const { filters, search } = query;
  const { dateRange } = orderFiltersQuery(filters, timezone);
  return { skip, take: ORDER_PAGE_SIZE,
    ...(filters.status !== undefined ? { state: [filters.status] } : {}),
    ...(filters.customerId !== undefined ? { customerId: filters.customerId } : {}),
    ...(filters.cashierId !== undefined ? { tallyCashierRef: filters.cashierId } : {}),
    ...(filters.registerId !== undefined ? { tallyRegisterId: filters.registerId } : {}),
    ...(dateRange ? { orderPlacedAt: dateRange } : {}), ...(search.trim() ? { search: search.trim() } : {}),
  };
}
export function storeDayOf(iso: string, timezone: string): StoreDay {
  return new Intl.DateTimeFormat('en-CA', { timeZone: timezone === 'device' ? undefined : timezone,
    year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso));
}
/** A payment's tender in words: the till's metadata.tender.method when set, else Vendure's payment method. */
export function paymentTenderName(payment: { method: string; metadata?: unknown }, t: AppT): string {
  const method = (payment.metadata as { tender?: { method?: unknown } } | null)?.tender?.method;
  return tenderLabel(typeof method === 'string' && method.length > 0 ? method : payment.method, t);
}
export function toOrderTableRow(order: VendureOrder, timezone: string, t: AppT): OrderTableRow {
  const placedAt = order.orderPlacedAt ?? order.updatedAt;
  const payments = (order.payments ?? []).filter(payment => !['Declined', 'Error', 'Cancelled'].includes(payment.state)).map(payment => paymentTenderName(payment, t));
  return { id: order.id, code: order.code, stateLabel: orderStateLabel(order.state, t), status: toOrderStatus(order.state),
    placedAt, day: storeDayOf(placedAt, timezone),
    customer: !order.customer || isWalkIn(order.customer) ? null : `${order.customer.firstName} ${order.customer.lastName}`.trim() || order.customer.emailAddress,
    cashierRef: order.customFields?.tallyCashierRef ?? null, paymentMethods: [...new Set(payments)].join(', '),
    totalMinor: order.totalWithTax, currency: order.currencyCode, history: toOrderHistoryRow(order, t),
    via: order.customFields?.tallyClientOrderId ? 'pos' : 'online',
  };
}
export function groupOrdersByDay(rows: readonly OrderTableRow[], today: StoreDay, t: AppT, locale: string): { day: StoreDay; label: string; rows: OrderTableRow[] }[] {
  const yesterday = new Date(`${today}T00:00:00Z`);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  const groups: { day: StoreDay; label: string; rows: OrderTableRow[] }[] = [];
  for (const row of rows) {
    if (groups.at(-1)?.day !== row.day) {
      const label = row.day === today ? t('vendurepos.order_list.today') : row.day === yesterday.toISOString().slice(0, 10) ? t('vendurepos.order_list.yesterday')
        : new Intl.DateTimeFormat(locale, { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' })
          .format(new Date(`${row.day}T00:00:00Z`));
      groups.push({ day: row.day, label, rows: [] });
    }
    groups.at(-1)!.rows.push(row);
  }
  return groups;
}
/** One page, or the notice after READ_TIMEOUT_MS or at `unmount`; never throws. */
export async function loadOrderPage(session: Session, query: OrderListQuery, timezone: string, skip: number, t: AppT, unmount = new AbortController().signal): Promise<{ orders: VendureOrder[]; totalItems: number } | { notice: OrderHistoryNotice }> {
  try {
    const { items, totalItems } = await readWithTimeout(signal => listVendureOrderDetails({ ...sessionContext(session), signal }, orderListOptions(query, timezone, skip)), unmount);
    const orders: VendureOrder[] = [];
    for (const item of items) {
      const iso = isoOrder(item, sessionMoneyPrecision(session));
      if (!iso) return { notice: ordersUnreadableNotice(t) };
      orders.push(iso);
    }
    return { orders, totalItems };
  } catch (error) { return { notice: orderHistoryNotice(error, t) }; }
}

export function useOrderList(session: Session, open: boolean, query: OrderListQuery, timezone: string, t: AppT): {
  orders: VendureOrder[]; totalItems: number; notice: OrderHistoryNotice | null; loading: boolean; hasMore: boolean; loadMore(): void; reload(): void;
} {
  const stableT = useStableT(t);
  const [orders, setOrders] = useState<VendureOrder[]>([]);
  const [totalItems, setTotalItems] = useState(0);
  const [notice, setNotice] = useState<OrderHistoryNotice | null>(null);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // The rows on screen may belong to the search before, so the next page would be added under the wrong list; Retry reads the first page again.
  const [firstFailed, setFirstFailed] = useState(false);
  const counter = useRef(0), previous = useRef<unknown[]>([]), reading = useRef(new AbortController());
  const filters = JSON.stringify(query.filters), search = query.search;
  const request = useCallback((skip: number) => {
    const id = ++counter.current;
    // Only the newest request's answer is wanted, so it ends the one before.
    reading.current.abort();
    reading.current = new AbortController();
    setLoading(true);
    void loadOrderPage(session, { search, filters: JSON.parse(filters) }, timezone, skip, stableT, reading.current.signal).then(result => {
      if (id !== counter.current) return;
      if ('orders' in result) {
        setOrders(rows => skip === 0 ? result.orders : [...rows, ...result.orders.filter(order => !rows.some(row => row.id === order.id))]);
        setTotalItems(result.totalItems);
        setNotice(null);
        if (skip === 0) setFirstFailed(false);
      } else {
        setNotice(result.notice);
        if (skip === 0) setFirstFailed(true);
      }
      setLoading(false);
    });
  }, [session, search, filters, timezone, stableT]);
  useEffect(() => {
    // Only a search-only change waits; opening, filters and reloads run immediately.
    const inputs = [open, session, filters, timezone, attempt, search];
    const debounce = search !== previous.current[5] && inputs.slice(0, 5).every((value, index) => value === previous.current[index]);
    previous.current = inputs;
    if (!open) return;
    setLoading(true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (debounce) timer = setTimeout(() => request(0), ORDER_SEARCH_DEBOUNCE_MS);
    else request(0);
    return () => { clearTimeout(timer); counter.current++; reading.current.abort(); };
  }, [open, session, filters, timezone, attempt, search, request]);
  const hasMore = !firstFailed && orders.length < totalItems;
  return { orders, totalItems, notice, loading, hasMore,
    loadMore: () => { if (open && !loading && hasMore) request(orders.length); },
    reload: () => { if (open) setAttempt(value => value + 1); },
  };
}
