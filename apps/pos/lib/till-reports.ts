import type { SalesFilters, SalesOption } from '@tallyui/components';
import type { ProductTraits } from '@tallyui/core';
import {
  comparisonRange, daysOf, inRange, presetRange, reportOrderFromPosOrder, reportRefundFromPosRefund, saleFigures, salesFigures,
  type LineJoin, type PosOrder, type PosRefund, type ReportOrder, type SalesFigures, type StoreDay,
} from '@tallyui/pos';
import type { StoreSales } from './store-sales';
import type { AppT } from './app-strings';
import type { CollectionImage } from './collection-categories';

// The labels are the Orders panel's sync words.
export function reportStatusOptions(t: AppT): SalesOption[] {
  return [
    { value: 'all', label: t('vendurepos.till_reports.status_all') },
    { value: 'applied', label: t('vendurepos.till_reports.status_applied') },
    { value: 'pending', label: t('vendurepos.till_reports.status_pending') },
  ];
}

export function initialSalesFilters(now: Date, timezone: string): SalesFilters {
  return { preset: 'today', range: presetRange('today', now, timezone), compare: 'previous', status: 'all', cashierId: null, registerId: null };
}

export function reportOptions(orders: readonly PosOrder[]): { cashierOptions: SalesOption[]; registerOptions: SalesOption[] } {
  const cashiers = new Set<string>();
  const registers = new Set<string>();
  for (const order of orders) {
    if (order.syncStatus === 'rejected') continue;
    if (order.cashierRef) cashiers.add(order.cashierRef);
    if (order.registerId) registers.add(order.registerId);
  }
  return {
    cashierOptions: [...cashiers].sort().map((value) => ({ value, label: value })),
    registerOptions: [...registers].sort().map((value) => ({ value, label: value })),
  };
}

/** Adds non-empty cashier ids in reportOptions order, returning the original options when nothing is added. */
export function withCashierOptions(options: SalesOption[], ids: readonly (string | null | undefined)[]): SalesOption[] {
  const values = new Set(options.map(({ value }) => value));
  const originalSize = values.size;
  for (const id of ids) if (id) values.add(id);
  if (values.size === originalSize) return options;
  return [...values].sort().map((value) => ({ value, label: value }));
}

/** Remembers non-empty ids from unfiltered v5 answers, none before v5; null keeps the previous list. */
export function unfilteredStoreCashiers(store: StoreSales, cashierId: string | null): string[] | null {
  if (store.status !== 'ok' || cashierId) return null;
  return store.cashiers === true ? store.figures.cashiers.map((row) => row.key).filter(Boolean) : [];
}

/** A sold variant's category is the first of its product's collections, in the catalogue document's order (`traits.getCategories(product)`, private ones included as today), that holds the variant.
 * When none does, the join falls back to the product's first collection, as today. That covers a variant in no collection, a line with no `variantId`, and a collections read that has not landed, failed, or carried no variant ids.
 * The store counts a variant in each of its collections, while the till names one. For a variant in no collection the store counts none; the till keeps the first-collection fallback (desk 2026-12-03). */
export function catalogueJoin<Doc>(products: readonly Doc[], traits: ProductTraits<Doc>, collections: readonly CollectionImage[] | null): LineJoin {
  const memberships = new Map<string, Set<string>>();
  for (const collection of collections ?? []) for (const variant of collection.productVariants?.items ?? []) {
    const key = String(variant.id), ids = memberships.get(key) ?? new Set<string>();
    memberships.set(key, ids.add(String(collection.id)));
  }
  const categories = new Map(products.map(product => [traits.getId(product), traits.getCategories?.(product)]));
  const rows = new Map<string, ReturnType<LineJoin>>();
  for (const product of products) {
    const category = categories.get(traits.getId(product))?.[0];
    const brand = traits.getBrands?.(product)[0];
    if (category || brand) rows.set(traits.getId(product), {
      ...(category && { category: { id: category.id, name: category.name } }),
      ...(brand && { brand: { id: brand.id, name: brand.name } }),
    });
  }
  return ({ productId, variantId }) => {
    if (productId === undefined) return undefined;
    const ids = variantId === undefined ? undefined : memberships.get(String(variantId));
    const category = ids && categories.get(productId)?.find(({ id }) => ids.has(String(id)));
    return category ? { ...rows.get(productId), category: { id: category.id, name: category.name } } : rows.get(productId);
  };
}

/** Names a cashier as the cashier filter does, as TallyUI's `SalesRoom` default does, except that an empty id
 * names nobody; the cards key rows by `cashierId`, so this changes nothing shown. */
export function cashierNameOf(options: SalesOption[]): (id: string) => string | undefined {
  return (id) => id ? options.find((option) => option.value === id)?.label : undefined;
}

/** The store view's cashier names: a store cashier may never have sold on this till, so an id the filter does not list
 * names itself (it is the till's identity, an email or a device name); `''` stays unnamed, so TallyUI shows "Unknown". */
export function storeCashierNameOf(name: (id: string) => string | undefined): (id: string) => string | undefined {
  return (id) => id ? name(id) ?? id : undefined;
}

// Leave out every rejected order, including replaced orders, before applying TallyUI's register rule.
export function keptTillOrders(orders: readonly PosOrder[], filters: SalesFilters): PosOrder[] {
  return orders.filter((order) => order.syncStatus !== 'rejected'
    && saleFigures(order).counts
    && (filters.status === 'all' || order.syncStatus === filters.status)
    && (!filters.cashierId || order.cashierRef === filters.cashierId)
    && (!filters.registerId || order.registerId === filters.registerId));
}

export function isOneDay(filters: SalesFilters): boolean {
  return filters.preset === 'today' || filters.preset === 'yesterday' || (filters.preset === 'custom' && filters.range.from === filters.range.to);
}

// The by-hour counterpart of the daily series' gross, from the same orders' totalMinor.
export function hourlyGross(orders: readonly ReportOrder[], day: StoreDay, timezone: string): number[] {
  const hours = Array<number>(24).fill(0);
  const hour = new Intl.DateTimeFormat('en-GB', { timeZone: timezone === 'device' ? undefined : timezone, hour: '2-digit', hourCycle: 'h23' });
  for (const order of orders) {
    if (inRange(order.at, { from: day, to: day }, timezone)) hours[Number(hour.format(new Date(order.at)))] += order.totalMinor;
  }
  return hours;
}

export function tillHourly({ orders, filters, timezone }: {
  orders: readonly PosOrder[]; filters: SalesFilters; timezone: string;
}): { hours: number[]; compareHours: number[] } | null {
  if (!isOneDay(filters)) return null;
  const kept = keptTillOrders(orders, filters).map((order) => reportOrderFromPosOrder(order));
  const compare = comparisonRange(filters.range, filters.compare, filters.preset === 'custom' ? undefined : filters.preset);
  return { hours: hourlyGross(kept, filters.range.from, timezone), compareHours: hourlyGross(kept, compare.from, timezone) };
}

export function compareLabel(filters: SalesFilters, t: AppT, locale: string): string {
  const days = filters.preset === 'custom' ? daysOf(filters.range).length : 0;
  if (filters.preset === 'thisWeek' || filters.preset === 'lastWeek' || (days > 1 && days <= 7)) return t('vendurepos.till_reports.compare_week');
  if (filters.preset === 'thisMonth' || filters.preset === 'lastMonth' || days > 7) return t('vendurepos.till_reports.compare_month');
  if (filters.compare === 'previous') return t('vendurepos.till_reports.compare_yesterday');
  const weekday = new Intl.DateTimeFormat(locale, { weekday: 'long', timeZone: 'UTC' }).format(new Date(`${filters.range.from}T00:00:00Z`));
  return t('vendurepos.till_reports.compare_weekday', { weekday });
}

/** A Reports day-axis label ("14 Dec", "Dec 14") for a store day, in the device date locale (#897). */
export function dayAxisLabel(day: string, locale: string): string {
  return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(`${day}T00:00:00Z`));
}

export function refundTimeOfDay(at: string, timezone: string, locale: string): string {
  return new Date(at).toLocaleTimeString(locale, {
    hour: '2-digit', minute: '2-digit', timeZone: timezone === 'device' ? undefined : timezone,
  });
}

export function tillSalesFigures({ orders, refunds, filters, timezone, join }: {
  orders: readonly PosOrder[]; refunds: readonly PosRefund[]; filters: SalesFilters; timezone: string; join?: LineJoin;
}): SalesFigures {
  const kept = keptTillOrders(orders, filters);
  const ordersByStoreId = new Map(orders.flatMap((order) => (order.serverRefs?.orderId ? [[order.serverRefs.orderId, order] as const] : [])));
  const keptRefunds = refunds.flatMap((refund) => {
    const report = reportRefundFromPosRefund(refund);
    if (!report) return [];
    if (filters.registerId && refund.registerId !== filters.registerId) return [];
    if (filters.status !== 'all' && refund.status !== filters.status) return [];
    const order = ordersByStoreId.get(refund.orderId);
    // Use the refund's own cashier, else its sale's, as in report.service.ts posRefundsV2.
    if (filters.cashierId && (refund.envelope.payload.cashierRef ?? order?.cashierRef) !== filters.cashierId) return [];
    const orderReference = order?.serverRefs?.displayId;
    return [orderReference ? { ...report, orderReference } : report];
  });
  keptRefunds.sort((a, b) => {
    if (a.at !== b.at) return a.at > b.at ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const compare = comparisonRange(filters.range, filters.compare, filters.preset === 'custom' ? undefined : filters.preset);
  return salesFigures({ orders: kept.map((order) => reportOrderFromPosOrder(order, join)), refunds: keptRefunds, range: filters.range, compare, timezone });
}

/** The signed-in cashier's own sales today (CHECKLIST 6.1): the Reports hero's figure for Today with that cashier picked. */
export function cashierSalesToday({ orders, refunds, cashierRef, now, timezone }: {
  orders: readonly PosOrder[]; refunds: readonly PosRefund[]; cashierRef: string; now: Date; timezone: string;
}): number {
  return tillSalesFigures({ orders, refunds, filters: { ...initialSalesFilters(now, timezone), cashierId: cashierRef }, timezone }).totals.grossMinor;
}

export type OrderSpread = { medianMinor: number; largestMinor: number };

function spread(totals: number[]): OrderSpread {
  const sorted = [...totals].sort((a, b) => a - b);
  if (sorted.length === 0) return { medianMinor: 0, largestMinor: 0 };
  const mid = Math.floor(sorted.length / 2);
  const medianMinor = sorted.length % 2 === 1 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  return { medianMinor, largestMinor: sorted[sorted.length - 1] };
}

/** The median and largest order total in the range and in its comparison range, on salesFigures' basis (each order's totalMinor). */
export function tillOrderSpread({ orders, filters, timezone }: {
  orders: readonly PosOrder[]; filters: SalesFilters; timezone: string;
}): { current: OrderSpread; comparison: OrderSpread | undefined } {
  const kept = keptTillOrders(orders, filters).map((order) => reportOrderFromPosOrder(order));
  const compare = comparisonRange(filters.range, filters.compare, filters.preset === 'custom' ? undefined : filters.preset);
  const current = kept.filter((order) => inRange(order.at, filters.range, timezone)).map((order) => order.totalMinor);
  const before = kept.filter((order) => inRange(order.at, compare, timezone)).map((order) => order.totalMinor);
  return { current: spread(current), comparison: before.length > 0 ? spread(before) : undefined };
}

/** The hero's "Running total" (v2 10-reports): each value is the sum of it and every value before it. */
export function runningTotal(values: readonly number[]): number[] {
  let sum = 0;
  return values.map((value) => (sum += value));
}
