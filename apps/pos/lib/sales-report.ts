import { vendureSalesReportToIso, type VendureMoneyUnits } from '@tallyui/connector-vendure';
import { sessionContext, type Session } from './session';

/**
 * The plugin's `TallySalesReportV2` (packages/vendure-plugin/src/service/report.service.ts), copied so the app never
 * imports plugin source. Every figure is integer minor units; sorts are code-unit order.
 */
export type SalesReportV2 = {
  version: 2;
  from: string; to: string; timezone: string; currencyCode: string;
  registerId: string | null; cashierId: string | null;
  orders: { count: number; salesMinor: number; taxMinor: number; discountsMinor: number; itemCount: number };
  // Absent orders means the plugin predates this field.
  notPaid?: { orderCount: number; orders?: { code: string; amountMinor: number }[] };
  refunds: { count: number; totalMinor: number; orderCount: number };
  byMethod: { method: string; salesMinor: number; refundsMinor: number; orderCount: number; refundCount: number }[];
  byDay: { day: string; orderCount: number; salesMinor: number; refundsMinor: number }[];
  byHour: { hour: string; orderCount: number; salesMinor: number; refundsMinor: number }[];
  products: { productVariantId: string; sku: string; name: string; quantity: number; salesMinor: number }[];
  productsTruncated: boolean;
  taxes: { description: string; ratePercent: number; baseMinor: number; taxMinor: number }[];
};
/** The plugin's `TallySalesReportV3`: v2 plus the median and largest order total and sales by collection. */
export type SalesReportV3 = Omit<SalesReportV2, 'version' | 'orders'> & {
  version: 3;
  orders: SalesReportV2['orders'] & { medianMinor: number; largestMinor: number | null };
  categories: { collectionId: string; name: string; quantity: number; salesMinor: number }[];
};
/**
 * The plugin's `TallySalesReportV4`: v3 plus the cash roundings (TallyUI ADR-094). `salesMinor` is the sales' rounding,
 * already in `orders.salesMinor`; `refundedMinor` is the rounding full refunds returned, already in `refunds.totalMinor`.
 */
export type SalesReportV4 = Omit<SalesReportV3, 'version'> & {
  version: 4;
  cashRounding: { salesMinor: number; orderCount: number; unexplainedOrderCount: number; refundedMinor: number; refundCount: number; netMinor: number };
};
/** The plugin's `TallySalesReportV5`: v4 plus the range's sales by till cashier (a null `cashierId` is no cashier)
 * and its sold lines by the product's public `brand` facet value, on the products' basis. */
export type SalesReportV5 = Omit<SalesReportV4, 'version'> & {
  version: 5;
  cashiers: { cashierId: string | null; orderCount: number; salesMinor: number }[];
  brands: { facetValueId: string; name: string; quantity: number; salesMinor: number }[];
};
// The plugin's TallySalesReportV6: v5 plus `online`, the range's placed, not cancelled orders that are not POS sales (app#641),
// on orders.salesMinor's per-order total; in no other figure. Null under a register or cashier filter (an online order has neither).
export type SalesReportV6 = Omit<SalesReportV5, 'version'> & {
  version: 6;
  online: { orderCount: number; salesMinor: number } | null;
};
/** The plugin's `TallySalesReportV7`: v6 plus the entries `refunds` is made of, oldest first; a correction is a minus. Null above 500 rows. */
export type SalesReportV7 = Omit<SalesReportV6, 'version'> & {
  version: 7;
  refundRows: { kind: 'refund' | 'correction'; id: string; orderId: string; orderCode: string; reason: string | null; amountMinor: number; at: string }[] | null;
};
/** Whether a refund row's kind and sign fit: a refund is zero or more, a correction zero or less. */
export const refundRowFits = (row: { kind: string; amountMinor: number }) =>
  row.kind === 'refund' ? row.amountMinor >= 0 : row.kind === 'correction' && row.amountMinor <= 0;
export type SalesReport = SalesReportV2 | SalesReportV3 | SalesReportV4 | SalesReportV5 | SalesReportV6 | SalesReportV7;
export type SalesReportQuery = { from: string; to: string; timezone: string; registerId?: string; cashierId?: string };
export type SalesReportOutcome =
  | { status: 'ok'; report: SalesReport }
  | { status: 'unsupported' } // 404: a plugin older than the v2 report
  | { status: 'forbidden' } // 403: the account lacks TallyPosSell or ReadOrder
  | { status: 'error'; message: string };
type Init = { signal?: AbortSignal };

/** GET /tally/v1/reports/sales/v2: the store's figures for a range, optionally for one register or cashier. */
export const fetchSalesReportV2 = (session: Session, query: SalesReportQuery, units: VendureMoneyUnits | null, init?: Init) => fetchReport('v2', session, query, units, init);

/**
 * v7 first; a plugin older than v7 (404) answers v6, and so on down to v2; one older than v2 is unsupported, as v2 alone
 * answers. Any other answer (a refusal, an error) is final: it never falls back.
 */
export async function fetchSalesReport(session: Session, query: SalesReportQuery, units: VendureMoneyUnits | null, init?: Init): Promise<SalesReportOutcome> {
  const v7 = await fetchReport('v7', session, query, units, init);
  if (v7.status !== 'unsupported') return v7;
  const v6 = await fetchReport('v6', session, query, units, init);
  if (v6.status !== 'unsupported') return v6;
  const v5 = await fetchReport('v5', session, query, units, init);
  if (v5.status !== 'unsupported') return v5;
  const v4 = await fetchReport('v4', session, query, units, init);
  if (v4.status !== 'unsupported') return v4;
  const v3 = await fetchReport('v3', session, query, units, init);
  return v3.status === 'unsupported' ? fetchSalesReportV2(session, query, units, init) : v3;
}

async function fetchReport(version: 'v2' | 'v3' | 'v4' | 'v5' | 'v6' | 'v7', session: Session, query: SalesReportQuery, units: VendureMoneyUnits | null, init?: Init): Promise<SalesReportOutcome> {
  if (!units) return { status: 'error', message: 'The store money has not been read' };
  const params = new URLSearchParams({ from: query.from, to: query.to, timezone: query.timezone });
  if (query.registerId !== undefined) params.set('registerId', query.registerId);
  if (query.cashierId !== undefined) params.set('cashierId', query.cashierId);
  try {
    const response = await fetch(`${session.url}/tally/v1/reports/sales/${version}?${params}`, {
      headers: sessionContext(session).headers, signal: init?.signal,
    });
    if (response.status === 404) return { status: 'unsupported' };
    if (response.status === 403) return { status: 'forbidden' };
    const body: unknown = await response.json().catch(() => null);
    if (response.ok && body && typeof body === 'object') {
      // v7's rows are taken off first: TallyUI's report converter does not convert them. Older answers have no such key.
      const { refundRows: rows, ...raw } = body as SalesReportV7;
      const report = vendureSalesReportToIso(raw, units) as SalesReport;
      // Start from raw rows so a later TallyUI that converts this path won't convert them twice.
      if (raw.notPaid?.orders && report.notPaid) report.notPaid.orders = raw.notPaid.orders.map(row => ({
        ...row, amountMinor: vendureSalesReportToIso({ notPaid: { salesMinor: row.amountMinor } }, units).notPaid.salesMinor,
      }));
      // The rows in the same way, the kind as sent; a list with a row whose kind and sign do not fit, or that cannot be converted, is null.
      if (rows !== undefined) {
        const v7 = report as SalesReportV7;
        try {
          v7.refundRows = Array.isArray(rows) && rows.every(refundRowFits)
            ? rows.map(row => ({ ...row, amountMinor: vendureSalesReportToIso({ notPaid: { salesMinor: row.amountMinor } }, units).notPaid.salesMinor }))
            : null;
        } catch {
          v7.refundRows = null;
        }
      }
      return { status: 'ok', report };
    }
    const message = (body as { message?: unknown } | null)?.message;
    return { status: 'error', message: typeof message === 'string' ? message : `Sales report failed (HTTP ${response.status})` };
  } catch (error) {
    if ((error as { name?: unknown })?.name === 'AbortError') throw error;
    return { status: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}
