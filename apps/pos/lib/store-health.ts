import { listVendureOrders } from '@tallyui/connector-vendure';
import { formatMoney, type SyncContext } from '@tallyui/core';
import { discardedWithPayBack, isRequeueable, needsAttention, readHoldEndReason, summarizeOutboxHealth, tillPayments, type OutboxState, type PosOrder, type PosRefund } from '@tallyui/pos';
import type { AppT } from './app-strings';

export type ReadyToSell = { ready: true } | { ready: false; reason: string };

/** Store health's "Ready to sell" (CHECKLIST 10.3): a sale can be taken and kept on this device, whether or not the store answers. */
export function readyToSell(facts: { catalogueSynced: boolean; signedOut: boolean; settingsReady: boolean; ordersOpen: boolean }, t: AppT): ReadyToSell {
  if (facts.signedOut) return { ready: false, reason: t('vendurepos.store_health_status.not_ready_signed_out') };
  if (!facts.catalogueSynced) return { ready: false, reason: t('vendurepos.store_health_status.not_ready_catalogue') };
  if (!facts.settingsReady) return { ready: false, reason: t('vendurepos.store_health_status.not_ready_settings') };
  if (!facts.ordersOpen) return { ready: false, reason: t('vendurepos.store_health_status.not_ready_orders') };
  return { ready: true };
}

/** Changes waiting to send: sales plus till updates still pending in their outboxes. */
export function changesWaiting(sales: OutboxState, tillUpdates: OutboxState): number {
  const health = summarizeOutboxHealth(sales, tillUpdates);
  return health.sales.pending + health.tillUpdates.pending;
}

/** Records on this device: the sum of the counts, a count not read yet (null) as 0. */
export function recordsOnDevice(counts: readonly (number | null)[]): number {
  return counts.reduce<number>((total, count) => total + (count ?? 0), 0);
}

/** Storage used in bytes, scaled in steps of 1024. */
export function formatStorageUsed(bytes: number, t: AppT): string {
  if (bytes < 1024) return t('vendurepos.store_health_status.size_bytes', { size: bytes });
  if (bytes < 1024 ** 2) return t('vendurepos.store_health_status.size_kb', { size: Math.round(bytes / 1024) });
  if (bytes < 1024 ** 3) return t('vendurepos.store_health_status.size_mb', { size: Math.round(bytes / 1024 ** 2) });
  return t('vendurepos.store_health_status.size_gb', { size: (bytes / 1024 ** 3).toFixed(1) });
}

/** A collection's measured size: undefined while measuring (…), null when unmeasurable (—), else ≈ its storage size. */
export function formatCollectionSize(bytes: number | null | undefined, t: AppT): string {
  if (bytes === undefined) return '…';
  if (bytes === null) return '—';
  return bytes === 0 ? t('vendurepos.store_health_status.size_bytes', { size: 0 }) : t('vendurepos.store_health_status.size_about', { size: formatStorageUsed(bytes, t) });
}

/** Browser storage used for this origin, or null when its estimate is unavailable. */
export async function readStorageUsed(storage: { estimate?: () => Promise<{ usage?: number }> } | undefined): Promise<number | null> {
  if (!storage?.estimate) return null;
  try {
    const { usage } = await storage.estimate();
    return typeof usage === 'number' && Number.isFinite(usage) && usage >= 0 ? usage : null;
  } catch {
    return null;
  }
}

/** Coverage (CHECKLIST 10.3): on device ÷ on server as a whole percent, at most 100, and 100 when the store has none;
 * null when either figure is unknown. */
export function coveragePercent(onDevice: number | null, onServer: number | null): number | null {
  if (onDevice === null || onServer === null) return null;
  return onServer === 0 ? 100 : Math.min(100, Math.round(onDevice / onServer * 100));
}

export type ServerTotals = { products: number | null; variants: number | null; orders: number | null };

// Unnamed, so the demo store (lib/demo/fetch.ts) answers them as `products` and `productVariants`.
const PRODUCT_TOTAL_QUERY = 'query ($options: ProductListOptions) { products(options: $options) { totalItems } }';
const VARIANT_TOTAL_QUERY = 'query ($options: ProductVariantListOptions) { productVariants(options: $options) { totalItems } }';

/** Store health's On server column: one read each of the store's product, variant and order totals (the Orders panel's
 * `orders` list total). Each is null when its read fails: offline, refused or an unexpected answer. */
export async function readServerTotals(context: SyncContext): Promise<ServerTotals> {
  const total = (query: string, field: 'products' | 'productVariants') => fetch(`${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
    body: JSON.stringify({ query, variables: { options: { take: 1 } } }),
  }).then(async response => {
    const total = response.ok ? (await response.json())?.data?.[field]?.totalItems : undefined;
    return typeof total === 'number' ? total : null;
  }).catch(() => null);
  const orders = listVendureOrders(context, { take: 1 }).then(list => list.totalItems).catch(() => null);
  const [productTotal, variantTotal, orderTotal] = await Promise.all([total(PRODUCT_TOTAL_QUERY, 'products'), total(VARIANT_TOTAL_QUERY, 'productVariants'), orders]);
  return { products: productTotal, variants: variantTotal, orders: orderTotal };
}

export type AttentionRow = { order: PosOrder; reason: string; retry: boolean; rescue: boolean; handle: boolean };

export function adminRejected(order: Pick<PosOrder, 'syncStatus' | 'error'>): boolean {
  const data = order.error?.data;
  return order.syncStatus === 'rejected' && typeof data === 'object' && data !== null && data.platformCode === 'TALLY_ADMIN_REJECTED';
}

export function cashToHandBackMinor(order: PosOrder, refunds: readonly PosRefund[]): number {
  if (!adminRejected(order)) return 0;
  const taken = tillPayments(order.payments).filter(payment => payment.method === 'cash').reduce((sum, payment) => sum + payment.amountMinor, 0);
  const storeReturned = order.error?.data?.tillCashRefundedMinor;
  // #711: the store's count covers every till's cash refunds; a rejection from an older plugin has none, so this till's own applied refunds stand in.
  const returned = typeof storeReturned === 'number' && Number.isSafeInteger(storeReturned) && storeReturned >= 0 ? storeReturned
    : refunds.filter(refund => refund.status === 'applied' && refund.envelope.payload.clientOrderId === order.id)
      .reduce((sum, refund) => sum + (refund.result?.byMethod?.cash ?? 0), 0);
  return Math.max(0, taken - returned);
}

/** The plugin's refusal of a sale whose address moves the tax zone (5.2a): it goes again only without its address (sendWithoutAddress). */
export const canSendWithoutAddress = (order: Pick<PosOrder, 'syncStatus' | 'error'>): boolean => order.syncStatus === 'rejected' && order.error?.code === 'tax_zone_mismatch';
/** A refused sale that Retry can fix, excluding an admin rejection or an address that needs removing. */
export const canSendAgain = (order: PosOrder): boolean => order.syncStatus === 'rejected' && isRequeueable(order.error?.code) && !canSendWithoutAddress(order) && !adminRejected(order);

const FIELD_PATH = /^[A-Za-z_]\w*(\[\d+\])?(\.[A-Za-z_]\w*(\[\d+\])?)*$/;

const refusedHead = (part: string): string | undefined => part.includes(': ') ? part.slice(0, part.indexOf(': '))
  : part.includes(' must ') ? part.slice(0, part.indexOf(' must ')) : undefined;

/** An `invalid_payload` refusal's field paths, deduped, at most 3. Its message is `; `-joined items, each
 * `<path>: <reason>` or `<path> must …` (the clock refusals); nulPath's dotted indexes (`lines.0`) read as `lines[0]`.
 * Only the path is ever returned: the reason after it is the server's text. */
export function refusedFields(error: { code?: string; message?: string } | undefined): string[] {
  if (error?.code !== 'invalid_payload' || !error.message) return [];
  const paths = error.message.split('; ').map(refusedHead).filter((head): head is string => head !== undefined)
    .map(head => head.replace(/\.(\d+)(?=\.|$)/g, '[$1]'));
  return [...new Set(paths.filter(path => FIELD_PATH.test(path)))].slice(0, 3);
}

/** Distinguishes money paid back, card holds cancelled before charge, and holds released only at the till. */
export function paidBackText(order: PosOrder, t: AppT): string {
  let paid = 0, held = 0, released = 0;
  for (const leg of order.payments) {
    paid += leg.paidBackMinor ?? 0;
    if (readHoldEndReason(leg) === 'released') released += leg.holdCancelledMinor ?? 0;
    else held += leg.holdCancelledMinor ?? 0;
  }
  if (released > 0) {
    const amounts = {
      paid: String(formatMoney({ amount: paid, currency: order.currency })),
      held: String(formatMoney({ amount: held, currency: order.currency })),
      released: String(formatMoney({ amount: released, currency: order.currency })),
    };
    if (paid > 0 && held > 0) return t('vendurepos.store_health_status.discarded_all_released', amounts);
    if (paid > 0) return t('vendurepos.store_health_status.discarded_paid_back_released', amounts);
    if (held > 0) return t('vendurepos.store_health_status.discarded_held_released', amounts);
    return t('vendurepos.store_health_status.discarded_released', amounts);
  }
  const showPaid = paid > 0 || held === 0;
  const showHeld = held > 0;
  if (showPaid && showHeld) return t('vendurepos.store_health_status.discarded_both', {
    paid: String(formatMoney({ amount: paid, currency: order.currency })), held: String(formatMoney({ amount: held, currency: order.currency })),
  });
  if (showPaid) return t('vendurepos.store_health_status.discarded_paid_back', { paid: String(formatMoney({ amount: paid, currency: order.currency })) });
  return t('vendurepos.store_health_status.discarded_held', { held: String(formatMoney({ amount: held, currency: order.currency })) });
}

/** Why an order needs attention, in Store health's words from `t`; `stuck` gives a pending sale's reason. */
export function attentionReason(order: PosOrder, t: AppT, stuck?: OutboxState['stuck'], refunds: readonly PosRefund[] = []): string {
  if (discardedWithPayBack(order)) return paidBackText(order, t);
  if (adminRejected(order)) {
    const amount = cashToHandBackMinor(order, refunds);
    return amount > 0 ? t('vendurepos.store_health_status.admin_rejected_cash', { amount: String(formatMoney({ amount, currency: order.currency })) })
      : t('vendurepos.store_health_status.admin_rejected');
  }
  const entry = stuck?.orders.find((entry) => entry.commandId === order.commandId);
  if (canSendWithoutAddress(order)) return t('vendurepos.store_health_status.tax_zone');
  if (order.syncStatus === 'rejected') {
    const code = order.error?.code;
    if (!code) return t('vendurepos.store_health_status.refused');
    const fields = refusedFields(order.error);
    return fields.length ? t('vendurepos.store_health_status.refused_code_fields', { code, fields: fields.join(', ') })
      : t('vendurepos.store_health_status.refused_code', { code });
  }
  if (order.syncStatus === 'pending') return entry ? t('vendurepos.store_health_status.unreachable_reason', { reason: entry.reason }) : t('vendurepos.store_health_status.unreachable');
  return order.lateSessionId !== undefined ? t('vendurepos.store_health_status.late') : t('vendurepos.store_health_status.warning');
}

/** Store health's "needs attention" records (CHECKLIST 10.3): the orders the Orders panel counts (needsAttention), each with
 * the outbox's reason worded by `t` and the actions available on the till.
 * As in needsAttention, the connector's discountsAreTaxedRows flag tells ADR-048's T to count discounted lines. */
export function attentionRows(orders: PosOrder[], stuck: OutboxState['stuck'], t: AppT, discountsAreTaxedRows = false, refunds: readonly PosRefund[] = []): AttentionRow[] {
  return needsAttention(orders, { stuckCommandIds: stuck?.commandIds, discountsAreTaxedRows }).map(order => ({ order, reason: attentionReason(order, t, stuck, refunds), retry: canSendAgain(order), rescue: canSendWithoutAddress(order), handle: adminRejected(order) }));
}

/** Clear & re-download's confirm (CHECKLIST 10.3): how many products leave this device and download again from the store. */
export function redownloadSummary(count: number, t: AppT): string {
  if (count === 0) return t('vendurepos.store_health_status.redownload_none');
  return t('vendurepos.store_health_status.redownload_summary', { count });
}

/** Why Clear & re-download is off: mid-run, or the store has not answered (an offline till must not clear what it cannot re-download). */
export function redownloadBlocked(redownloading: boolean, serverProducts: number | null, t: AppT): string | null {
  if (redownloading) return t('vendurepos.store_health_status.redownloading');
  if (serverProducts === null) return t('vendurepos.store_health_status.redownload_offline');
  return null;
}

/** Clear & re-download's Yes asks the store again, so a till that went offline after the panel opened keeps its catalogue;
 * a Cancel while the store is checked (stillWanted false when it answers) keeps it too. */
export async function confirmRedownload(
  readTotals: () => Promise<ServerTotals>,
  onTotals: (totals: ServerTotals) => void,
  onRedownload: () => Promise<void>,
  stillWanted: () => boolean,
): Promise<'cleared' | 'refused'> {
  const totals = await readTotals();
  onTotals(totals);
  if (totals.products === null) return 'refused';
  if (!stillWanted()) return 'refused';
  await onRedownload();
  return 'cleared';
}
