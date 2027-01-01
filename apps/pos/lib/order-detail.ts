import { useEffect, useState } from 'react';
import type { OrderCustomerProps, OrderHistoryRow, OrderStatus } from '@tallyui/components';
import { getVendureOrder, toVendureStoreOrder, vendureOrderToIso, VendureRegisterPrecisionError, type VendureOrder, type VendureOrderSummary } from '@tallyui/connector-vendure';
import { formatMoney, type ServerCapabilities } from '@tallyui/core';
import type { PosOrder } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { isWalkIn } from './customer-list';
import { orderHistoryNotice, orderStateLabel, type OrderHistoryNotice } from './order-history';
import { paymentTenderName, storeDayOf } from './order-list';
import { useRefundSends } from './refund-sends';
import { registerLabel, type ListedRegister } from './register-choice';
import { sessionContext, type Session } from './session';
import { fetchTillDiscounts, TALLY_DISCOUNT_SKU, type TillOrder } from './till-refund';
import { readWithTimeout } from './use-sale-settings';
import { useStableT } from './use-stable-t';

/** The order with its money in ISO minor units for display, or null when the store's precision or a figure cannot be converted (never raw figures). */
export function isoOrder<T extends VendureOrderSummary | VendureOrder>(order: T, moneyPrecision: number): T | null {
  try {
    return vendureOrderToIso(order, moneyPrecision);
  } catch (error) {
    if (error instanceof VendureRegisterPrecisionError) return null;
    throw error;
  }
}

/** The order sheet's form: any order it can't convert shows the unreadable notice instead of crashing the route (#1061); the lists keep isoOrder, whose rethrow lands in their load error. */
export function readableIsoOrder<T extends VendureOrderSummary | VendureOrder>(order: T, moneyPrecision: number): T | null {
  try {
    return isoOrder(order, moneyPrecision);
  } catch {
    return null;
  }
}

/** The order sheet's customer line: the customer's name, or the guest label without one or for the plugin's walk-in. */
export function orderCustomerName(order: Pick<VendureOrder, 'customer'>, t: AppT): string {
  if (!order.customer || isWalkIn(order.customer)) return t('vendurepos.order_detail.guest');
  return `${order.customer.firstName} ${order.customer.lastName}`.trim() || order.customer.emailAddress;
}

/** The order sheet's Customer section, or null for a guest or the plugin's walk-in without an address; the walk-in's internal email never shows. */
export function orderCustomer(order: VendureOrder): OrderCustomerProps['order'] | null {
  // Only who and where is read: the mapper throws without a placed date and converts all money, so it gets a date, zero totals and empty lists.
  const { customer, billingAddress, shippingAddress } = toVendureStoreOrder({
    ...order, customer: isWalkIn(order.customer) ? null : order.customer, orderPlacedAt: order.orderPlacedAt ?? order.updatedAt,
    total: 0, totalWithTax: 0, lines: [], surcharges: [], shippingLines: [], discounts: [], taxSummary: [], payments: [],
  }, false);
  return customer || billingAddress || shippingAddress ? { customer, billingAddress, shippingAddress } : null;
}

/** The order sheet's second header line, v2's "Today · 14:31 · …": day · time · cashier, then the register only when the store lists more than one. */
export function orderHeaderMeta(order: Pick<VendureOrder, 'orderPlacedAt' | 'updatedAt' | 'customFields'>,
  { timezone, now, registers, t, locale }: { timezone: string; now: Date; registers: readonly Pick<ListedRegister, 'id' | 'lastDeviceName'>[]; t: AppT; locale: string }): string {
  const instant = order.customFields?.tallySaleAt ?? order.orderPlacedAt ?? order.updatedAt;
  const tz = timezone === 'device' ? undefined : timezone;
  const day = storeDayOf(instant, timezone), today = storeDayOf(now.toISOString(), timezone);
  const yesterday = new Date(`${today}T00:00:00Z`);
  yesterday.setUTCDate(yesterday.getUTCDate() - 1);
  const label = day === today ? t('vendurepos.order_detail.today') : day === yesterday.toISOString().slice(0, 10) ? t('vendurepos.order_detail.yesterday')
    : new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: tz }).format(new Date(instant));
  const parts = [label, new Date(instant).toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', timeZone: tz }), order.customFields?.tallyCashierRef?.trim()].filter(Boolean);
  const id = order.customFields?.tallyRegisterId;
  if (registers.length > 1 && id) parts.push(registerLabel(registers.find(register => register.id === id) ?? { id, lastDeviceName: null }, t));
  return parts.join(' · ');
}

export type OpenOrderRow = PosOrder | Pick<OrderHistoryRow, 'id'>;

/** The Vendure id to read for a row, or the note shown instead when the store has no order for it yet. */
export function orderDetailTarget(row: OpenOrderRow, t: AppT): { orderId: string } | { note: string } {
  if ('syncStatus' in row) {
    // The plugin sets serverRefs.orderId to the Vendure order's id when it applies the sale.
    return row.syncStatus === 'applied' && row.serverRefs?.orderId ? { orderId: row.serverRefs.orderId } : { note: t('vendurepos.order_detail.not_synced') };
  }
  return { orderId: row.id };
}

const COMPLETED_STATES = new Set(['PaymentSettled', 'PartiallyShipped', 'Shipped', 'PartiallyDelivered', 'Delivered']);
const PENDING_STATES = new Set(['ArrangingPayment', 'PaymentAuthorized']);

/** Vendure's order state as OrderDetail's badge. */
export function toOrderStatus(state: string): OrderStatus {
  if (state === 'Cancelled') return 'cancelled';
  if (COMPLETED_STATES.has(state)) return 'completed';
  if (PENDING_STATES.has(state)) return 'pending';
  return 'processing';
}

export type OrderDetailView = {
  orderNumber: string; status: OrderStatus; lineItems: { name: string; quantity: number; total: string }[];
  subtotal: string; tax: string; total: string;
  payments: { id: string; text: string; refunds: { id: string; text: string }[] }[];
  paymentTotals: { total: string; paid: string; refunded: string | null; remaining: string };
  state: string; fulfilments: { id: string; text: string }[];
};

/** #598: a Pending refund was ordered at the card processor but has not settled yet. */
export function refundStateLabel(state: string, t: AppT): string {
  return state === 'Pending' ? t('vendurepos.order_detail.refund_in_progress') : orderStateLabel(state, t);
}

/**
 * The order's own figures as text; the only arithmetic is tax = totalWithTax - total.
 * Items lists the lines, then each surcharge (the till's discount, fees, rounding), then each shipping line.
 * The plugin prices every till shipping charge through its own "In-store collection" method, so use the recorded name.
 * Subtotal is Vendure's subTotalWithTax: the lines and surcharges, not shipping.
 * Paid counts Settled and Authorized payments; Refunded counts Settled and Pending refunds (a Pending one is shown as In progress). Remaining is totalWithTax - Paid, never below 0:
 * Vendure keeps totalWithTax after a refund, so a refund never makes money due again.
 * State is Vendure's order state in words ("● Shipped"); fulfilments are listed only for an order the till did not create.
 */
export function orderDetailView(order: VendureOrder, t: AppT): OrderDetailView {
  const money = (amount: number) => formatMoney({ amount, currency: order.currencyCode }) ?? '';
  const payments = order.payments ?? [];
  let shippingName: unknown;
  const recorded = order.customFields?.tallyShipping;
  if (order.shippingLines.length === 1 && recorded) {
    try { shippingName = JSON.parse(recorded)?.name; } catch { /* Use the method's name. */ }
  }
  const paid = payments.filter(p => p.state === 'Settled' || p.state === 'Authorized').reduce((sum, p) => sum + p.amount, 0);
  const refunded = payments.flatMap(p => p.refunds).filter(r => r.state === 'Settled' || r.state === 'Pending').reduce((sum, r) => sum + r.total, 0);
  return {
    orderNumber: order.code,
    status: toOrderStatus(order.state),
    lineItems: [
      ...order.lines.map(line => ({
        name: line.customFields?.tallyCustomName || line.productVariant.name,
        quantity: line.quantity,
        total: money(line.proratedLinePriceWithTax),
      })),
      ...order.surcharges.map(surcharge => ({ name: surcharge.description, quantity: 1, total: money(surcharge.priceWithTax) })),
      ...order.shippingLines.map(shippingLine => ({
        name: typeof shippingName === 'string' && shippingName || shippingLine.shippingMethod.name, quantity: 1, total: money(shippingLine.discountedPriceWithTax),
      })),
    ],
    subtotal: money(order.subTotalWithTax),
    tax: money(order.totalWithTax - order.total),
    total: money(order.totalWithTax),
    payments: payments.map(payment => ({
      id: payment.id,
      text: `${paymentTenderName(payment, t)} ${money(payment.amount)} · ${orderStateLabel(payment.state, t)}`,
      refunds: payment.refunds.map(refund => ({ id: refund.id, text: t('vendurepos.order_detail.refunded', { amount: money(refund.total), state: refundStateLabel(refund.state, t) }) })),
    })),
    paymentTotals: {
      total: money(order.totalWithTax), paid: money(paid), refunded: refunded > 0 ? money(refunded) : null,
      remaining: money(Math.max(0, order.totalWithTax - paid)),
    },
    state: `● ${orderStateLabel(order.state, t)}`,
    // The till fulfils its own sales at create (order.create), so only an order from elsewhere, e.g. the storefront, lists its fulfilments (Front desk ruling, 2026-11-21).
    fulfilments: order.customFields?.tallyClientOrderId ? [] : (order.fulfillments ?? []).map(f => ({
      id: f.id,
      text: `${f.method} · ${orderStateLabel(f.state, t)}${f.trackingCode.trim() ? ` · ${t('vendurepos.order_detail.tracking', { code: f.trackingCode })}` : ''}`,
    })),
  };
}

/** Errors as OrderHistoryNotice: 401/403 as orderHistoryNotice says them, anything else the failed text with a retry. */
export function orderDetailNotice(error: unknown, t: AppT): OrderHistoryNotice {
  const notice = orderHistoryNotice(error, t);
  return notice.retry ? { text: t('vendurepos.order_detail.failed'), retry: true } : notice;
}

export function useOrderDetail(session: Session, orderId: string | null, t: AppT, capabilities?: ServerCapabilities): {
  order: TillOrder | null; stale: boolean; notice: OrderHistoryNotice | null; loading: boolean; revision: number; reload(): void;
} {
  const stableT = useStableT(t);
  const [order, setOrder] = useState<TillOrder | null>(null);
  const [notice, setNotice] = useState<OrderHistoryNotice | null>(null);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  // The answer, not the object: a new read of the same capabilities must not read the order again.
  const refundItemsLeft = capabilities?.refundItemsLeft;
  // Kept outside this sheet: a refund goes on when its sheet closes, so a sheet opened again must know of it (#1471).
  const { open, changed } = useRefundSends(session.url, orderId);
  // What the order on screen was read with; a read that fails leaves it.
  const [readWith, setReadWith] = useState({ refundItemsLeft, attempt, changed });
  // Another order or store never shows the previous figures; a reload and another answer keep them (stale), or a refund on its way would lose its sheet.
  useEffect(() => {
    setOrder(null);
    setNotice(null);
  }, [session, orderId]);
  useEffect(() => {
    if (orderId === null) return;
    const t = stableT;
    const unmount = new AbortController();
    setLoading(true);
    const context = sessionContext(session);
    // BUG 3: only an order with a till discount reads its surcharge ids, which a refund needs; the demo posts none.
    void readWithTimeout(signal => getVendureOrder({ ...context, signal, capabilities }, orderId, { refundItemsLeft: true }).then(async (found): Promise<TillOrder | null> =>
      found?.surcharges.some(item => item.sku === TALLY_DISCOUNT_SKU)
        ? { ...found, tallyDiscounts: await fetchTillDiscounts({ ...context, signal }, found.id) } : found), unmount.signal).then(found => {
      if (unmount.signal.aborted) return;
      setOrder(found);
      setReadWith({ refundItemsLeft, attempt, changed });
      setNotice(found ? null : { text: t('vendurepos.order_detail.gone'), retry: false });
      setLoading(false);
    }, (error: unknown) => {
      if (unmount.signal.aborted) return;
      setNotice(orderDetailNotice(error, t));
      setLoading(false);
    });
    return () => unmount.abort();
  }, [session, orderId, attempt, stableT, refundItemsLeft, changed]);
  const stale = order !== null && (open > 0 || readWith.refundItemsLeft !== refundItemsLeft || readWith.attempt !== attempt || readWith.changed !== changed);
  const unchecked = order !== null && notice?.retry && readWith.changed !== changed;
  return { order, stale, notice: unchecked ? { text: t('vendurepos.order_detail.refund_unchecked'), retry: true } : notice, loading, revision: attempt, reload: () => setAttempt(value => value + 1) };
}
