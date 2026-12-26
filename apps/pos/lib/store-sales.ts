import type { SalesCardId, SalesOption } from '@tallyui/components';
import { daysOf, type DayRange, type SalesFigures } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { refundRowFits, type SalesReport, type SalesReportOutcome, type SalesReportV4, type SalesReportV5, type SalesReportV6, type SalesReportV7 } from './sales-report';
import type { OrderSpread } from './till-reports';

export type Hourly = { hours: number[]; compareHours: number[] };
export type Spread = { current: OrderSpread; comparison: OrderSpread | undefined };
export type PaymentCancelled = { rows: { code: string; amountMinor: number }[]; more: number };
export type StoreSales =
  | { status: 'loading' | 'offline' | 'forbidden' | 'unsupported' | 'error' }
  // categories: the report was v3 or later, so the Categories card has the store's figures (v2 has none, and hides it).
  // cashiers: the report was v5, so the Cashiers card has the store's figures (before v5 it is hidden, #643).
  // brands: the report was v5, so the Brands card has the store's figures (before v5 it is hidden, #645).
  | { status: 'ok'; figures: SalesFigures; hourly: Hourly | null; categories?: true; cashiers?: true; brands?: true; paymentCancelled?: PaymentCancelled };
type Report = SalesReport;
// v3 and later carry the median, largest and categories.
const fromV3 = (r: Report): r is Exclude<Report, { version: 2 }> => r.version >= 3;
// v4 and later carry the cash rounding.
const fromV4 = (r: Report): r is SalesReportV4 | SalesReportV5 | SalesReportV6 | SalesReportV7 => r.version >= 4;
// v5 and later carry the sales by till cashier.
const fromV5 = (r: Report): r is SalesReportV5 | SalesReportV6 | SalesReportV7 => r.version >= 5;
// v6 and later carry the placed orders that are not POS sales.
const fromV6 = (r: Report): r is SalesReportV6 | SalesReportV7 => r.version >= 6;
// v7 carries the refund rows.
const fromV7 = (r: Report): r is SalesReportV7 => r.version >= 7;
export type ReportsView = {
  storeWide: boolean; figures: SalesFigures; hourly: Hourly | null; spread: Spread | null;
  hide: SalesCardId[]; statusOptions: SalesOption[]; tillOnly: string | null;
  paymentCancelled: PaymentCancelled | null;
};

// The route carries no cost prices, so the store's margin is unknown, as the local figures' margin with nothing costed.
export const NO_MARGIN: SalesFigures['totals']['margin'] = { costedNetMinor: 0, costMinor: 0, profitMinor: 0, marginPct: null, missingLines: 0, missingQuantity: 0 };
// Hours in a store day's bar chart.
const HOURS = 24;
// Vendure's tax rate is a percentage; TaxRow.ratePpm is parts per million.
const PPM_PER_PERCENT = 10_000;
const codeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/**
 * The report's totals on salesFigures' basis. The tax headline is the sum of the tax rows (the #289 ruling), never
 * orders.taxMinor. Median and largest come from v3 and later; v2 has no per-order totals, so they stay out and TallyUI hides them.
 * Rounding is v4's (and later) sales' cash rounding, inside gross, so net is gross − tax − rounding (SalesTotals.roundingMinor).
 */
function totals(r: Report): SalesFigures['totals'] {
  const grossMinor = r.orders.salesMinor;
  const taxMinor = r.taxes.reduce((sum, row) => sum + row.taxMinor, 0);
  const count = r.orders.count;
  // Below v4 the report has no rounding figure. A refund's returned rounding stays in refundsMinor, as TallyUI's local figures.
  const roundingMinor = fromV4(r) ? r.cashRounding.salesMinor : 0;
  // The plugin's report dates refunds by their own date.
  return {
    grossMinor, netMinor: grossMinor - taxMinor - roundingMinor, taxMinor, discountMinor: r.orders.discountsMinor,
    refundsMinor: r.refunds.totalMinor, embeddedRefundsMinor: 0, roundingMinor, refundBasis: 'dated',
    grossAfterRefundsMinor: grossMinor - r.refunds.totalMinor, orderCount: count,
    averageMinor: count > 0 ? Math.round(grossMinor / count) : 0, items: r.orders.itemCount, margin: NO_MARGIN,
    ...(fromV3(r) ? { medianMinor: r.orders.medianMinor, largestMinor: r.orders.largestMinor } : {}),
  };
}

// Products' and categories' rows alike: the line total with tax as net, no margin, best sellers first.
const groupRows = (rows: { key: string; name: string; quantity: number; salesMinor: number }[]) => rows
  .map((row) => ({ key: row.key, name: row.name, quantity: row.quantity, netMinor: row.salesMinor, margin: NO_MARGIN }))
  .sort((a, b) => b.netMinor - a.netMinor || b.quantity - a.quantity || a.name.localeCompare(b.name));

// Every day of the range, from the report's active days, zero where the store had no sale.
function series(r: Report, range: DayRange): SalesFigures['series'] {
  const byDay = new Map(r.byDay.map((row) => [row.day, row]));
  return daysOf(range).map((day) => {
    const row = byDay.get(day);
    return { day, grossMinor: row?.salesMinor ?? 0, orderCount: row?.orderCount ?? 0, refundsMinor: row?.refundsMinor ?? 0 };
  });
}

// v5's sales by till cashier as TallyUI's salesFigures keys and sorts them: no cashier is '', the largest first, then code-unit key.
function cashierRows(r: Report, grossMinor: number): SalesFigures['cashiers'] {
  if (!fromV5(r)) return [];
  const byKey = new Map<string, { amountMinor: number; orders: number }>();
  for (const row of r.cashiers) {
    // v5 already merges null and '', so summing a key is only defensive.
    const sum = byKey.get(row.cashierId ?? '') ?? { amountMinor: 0, orders: 0 };
    sum.amountMinor += row.salesMinor;
    sum.orders += row.orderCount;
    byKey.set(row.cashierId ?? '', sum);
  }
  return [...byKey].map(([key, row]) => ({ key, ...row, share: grossMinor !== 0 ? row.amountMinor / grossMinor : 0 }))
    .sort((a, b) => b.amountMinor - a.amountMinor || codeUnit(a.key, b.key));
}

/**
 * v7's refunds and corrections for the Refunds panel, newest first. Undefined unless the list is complete and adds up to
 * `refunds`, whose count is of refunds only. A correction has its refund's id, so it is given one of its own.
 */
export function refundRowsOf(report: Report): SalesFigures['refunds']['rows'] {
  if (!fromV7(report) || !Array.isArray(report.refundRows)) return undefined;
  const { refundRows: rows, refunds } = report;
  const filled = (value: unknown) => typeof value === 'string' && value !== '';
  const sound = rows.every((row) => row && refundRowFits(row) && [row.id, row.orderId, row.orderCode, row.at].every(filled)
    && !Number.isNaN(Date.parse(row.at)) && Number.isSafeInteger(row.amountMinor));
  if (!sound || new Set(rows.map((row) => `${row.kind}-${row.id}`)).size !== rows.length
    || rows.filter((row) => row.kind === 'refund').length !== refunds?.count
    || rows.reduce((sum, row) => sum + row.amountMinor, 0) !== refunds.totalMinor) return undefined;
  return rows.map(({ kind, id, orderId, orderCode, at, amountMinor, reason }) => ({
    ...(kind === 'correction' ? { kind, id: `correction-${id}` } : { id }), orderId, orderReference: orderCode, at, amountMinor,
    ...(reason && filled(reason) ? { reason } : {}) })).reverse();
}

/**
 * The sales report (and its comparison period's) as the SalesFigures the hero and cards read. Categories are v3's and
 * later; brands and cashiers come from v5 and are empty before it.
 */
export function storeSalesFigures(report: Report, compareReport: Report | null, range: DayRange, compare: DayRange): SalesFigures {
  // A refund-only method (orderCount 0) took no sale money, so it is not a payment row.
  const rows = report.byMethod.filter((row) => row.orderCount > 0)
    .map((row) => ({ method: row.method, label: '', amountMinor: row.salesMinor, orders: row.orderCount }))
    .sort((a, b) => b.amountMinor - a.amountMinor || codeUnit(a.method, b.method));
  const products = groupRows(report.products.map((row) => ({ ...row, key: row.productVariantId || row.sku || row.name })));
  const categories = fromV3(report) ? groupRows(report.categories.map((row) => ({ ...row, key: row.collectionId || row.name }))) : [];
  const taxes = report.taxes.map((row) => {
    const ratePpm = Math.round(row.ratePercent * PPM_PER_PERCENT);
    return { key: JSON.stringify([ratePpm, row.description]), ratePpm, label: row.description, taxMinor: row.taxMinor, netMinor: row.baseMinor };
  }).sort((a, b) => b.taxMinor - a.taxMinor || codeUnit(a.key, b.key));
  const reportTotals = totals(report);
  const refundRows = refundRowsOf(report);
  const { grossMinor, orderCount } = reportTotals;
  // In store is the report's POS gross; Online is v6's placed orders that are not POS sales. Shares are of the card's own
  // total, because the hero and every other figure count POS sales only.
  const online = fromV6(report) ? report.online : null;
  const channel = [
    ...(orderCount === 0 ? [] : [{ key: 'store', amountMinor: grossMinor, orders: orderCount }]),
    ...(online && online.orderCount > 0 ? [{ key: 'online', amountMinor: online.salesMinor, orders: online.orderCount }] : []),
  ];
  const channelMinor = channel.reduce((sum, row) => sum + row.amountMinor, 0);
  return {
    range, totals: reportTotals,
    payments: { rows, takenMinor: rows.reduce((sum, row) => sum + (row.method === 'unpaid' ? 0 : row.amountMinor), 0) },
    products, categories, taxes,
    whereSold: { channel: channel.map((row) => ({ ...row, share: channelMinor !== 0 ? row.amountMinor / channelMinor : 0 })) },
    // Brands and cashiers come from v5 and are empty before it.
    cashiers: cashierRows(report, grossMinor),
    brands: fromV5(report) ? groupRows(report.brands.map((row) => ({ ...row, key: row.facetValueId || row.name }))) : [],
    refunds: { count: report.refunds.count, amountMinor: report.refunds.totalMinor, orders: report.refunds.orderCount, ...(refundRows ? { rows: refundRows } : {}) },
    series: series(report, range),
    ...(compareReport ? { comparison: { range: compare, totals: totals(compareReport), series: series(compareReport, compare) } } : {}),
  };
}

// One store day's 24 hourly sales, from the byHour rows dated that day.
function hoursOf(r: Report | null, day: string): number[] {
  const hours = Array<number>(HOURS).fill(0);
  for (const row of r?.byHour ?? []) if (row.hour.slice(0, 10) === day) hours[Number(row.hour.slice(11, 13))] += row.salesMinor;
  return hours;
}

/** The hero's by-hour bars for a one-day range and its comparison day; null for a longer range, which shows days. */
export function storeHourly(report: Report, compareReport: Report | null, range: DayRange, compare: DayRange, oneDay: boolean): Hourly | null {
  if (!oneDay) return null;
  return { hours: hoursOf(report, range.from), compareHours: hoursOf(compareReport, compare.from) };
}

/**
 * What Reports shows (Front desk rulings 2026-11-17): the store's figures when they came, else this till's own under a
 * line that says so. The two are never mixed: the store view never calls `till`.
 */
export function reportsView(
  store: StoreSales,
  till: () => { figures: SalesFigures; hourly: Hourly | null; spread: Spread },
  tillStatusOptions: SalesOption[],
  t: AppT,
): ReportsView {
  if (store.status === 'ok') {
    const hide: SalesCardId[] = [...(store.brands ? [] : ['brands' as const]), ...(store.cashiers ? [] : ['cashiers' as const]), ...(store.categories ? [] : ['categories' as const])];
    // The v2 route has no sync status: every store order is on the server.
    return { storeWide: true, figures: store.figures, hourly: store.hourly, spread: null, hide, statusOptions: [{ value: 'all', label: t('vendurepos.store_sales.status_all') }],
      tillOnly: null, paymentCancelled: store.paymentCancelled ?? null };
  }
  const local = till();
  // Front desk ruling 3 (8.1f): the line over this till's own figures when the store's are not shown.
  return {
    storeWide: false, figures: local.figures, hourly: local.hourly, spread: local.spread, hide: [], statusOptions: tillStatusOptions,
    paymentCancelled: null,
    tillOnly: store.status === 'offline' || store.status === 'error' ? t('vendurepos.store_sales.till_only_offline') : t('vendurepos.store_sales.till_only'),
  };
}

/** What Reports may show for the query `key`: store figures only if they answered this same query, else loading. */
export function shownStore(current: StoreSales, okKey: string | null, key: string): StoreSales {
  // Figures for another period, register or cashier never stay on screen; every other state passes through.
  return current.status === 'ok' && okKey !== key ? { status: 'loading' } : current;
}

/** The two report answers (the period's and its comparison's) as the Reports state; a report it cannot read is an error. */
export function storeAnswer(a: SalesReportOutcome, b: SalesReportOutcome, range: DayRange, compare: DayRange, oneDay: boolean): StoreSales {
  if (a.status === 'ok' && b.status === 'ok') {
    // fetchSalesReport accepts any JSON object, so a report missing a field throws here: that is a failed answer.
    try {
      const { notPaid } = a.report;
      return { status: 'ok', figures: storeSalesFigures(a.report, b.report, range, compare), hourly: storeHourly(a.report, b.report, range, compare, oneDay),
        ...(notPaid?.orders?.length ? { paymentCancelled: { rows: notPaid.orders, more: Math.max(0, notPaid.orderCount - notPaid.orders.length) } } : {}),
        ...(fromV3(a.report) ? { categories: true as const } : {}), ...(fromV5(a.report) ? { cashiers: true as const, brands: true as const } : {}) };
    } catch {
      return { status: 'error' };
    }
  }
  const failed = (status: SalesReportOutcome['status']) => a.status === status || b.status === status;
  return { status: failed('forbidden') ? 'forbidden' : failed('unsupported') ? 'unsupported' : 'error' };
}
