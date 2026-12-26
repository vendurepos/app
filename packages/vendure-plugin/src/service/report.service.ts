import { Injectable } from '@nestjs/common';
import { ChannelService, Collection, FacetValue, idsAreEqual, Order, OrderLine, Payment, ProductVariant, RefundLine, RequestContext, ShippingLine, Surcharge, TransactionalConnection, translateEntity } from '@vendure/core';
import type { ID } from '@vendure/core';
import { In } from 'typeorm';
import type { SelectQueryBuilder } from 'typeorm';
import { channelFailedCorrections, channelRefunds } from './channel-refunds';
import { TALLY_CASH_ROUNDING_SKU, TALLY_DISCOUNT_SKU } from './constants';
import { OrderCreateService } from './order-create.service';
import { jsonbOf } from './sql-json';
import { chargeMayHaveBeenTakenSql, unsettledStripePaymentSql } from './stripe-marker';

type LeftOutLine = { orderCount: number; salesMinor: number; receivedMinor: number; received: Array<{ method: string; amountMinor: number }>; note: string | null };

/** The plugin's own sales report shape, versioned; it moves into TallyUI once TallyUI has a report contract. */
export type TallySalesReport = {
  version: 1;
  from: string; to: string;            // as given
  timezone: string;                    // as given or 'UTC'
  currencyCode: string;
  registerId: string | null;
  orders: { count: number; salesMinor: number; taxMinor: number; discountsMinor: number };
  // Excluded orders with a possible card charge (unsettled), or a cancelled payment of any method or a released card hold and settled payments below the total (notPaid).
  unsettled: LeftOutLine;
  notPaid: LeftOutLine & { orders: Array<{ code: string; amountMinor: number }> };
  // refunds, byMethod and byDay count marked-failed originals at their own date; observed-date corrections are −total, count 0 (ADR 0010 d3).
  refunds: { count: number; totalMinor: number };
  byMethod: Array<{ method: string; salesMinor: number; refundsMinor: number }>;   // sorted by method, ascending
  byDay: Array<{ day: string; orderCount: number; salesMinor: number; refundsMinor: number }>; // 'YYYY-MM-DD' ascending, only days with an order or a refund
};
export type SalesQuery = { from: string; to: string; registerId?: string; timezone: string };

/** GET /tally/v1/reports/sales/v2: v1's fields plus the figures TallyUI's SalesFigures needs. Every figure is integer minor units. */
export type TallySalesReportV2 = Omit<TallySalesReport, 'version' | 'orders' | 'refunds' | 'byMethod'> & {
  version: 2;
  cashierId: string | null;
  orders: TallySalesReport['orders'] & { itemCount: number };       // itemCount: the sum of order-line quantities
  // refunds, byMethod, byDay and byHour use the same original and observed-date correction (−total, count 0) as v1 (ADR 0010 d3).
  refunds: TallySalesReport['refunds'] & { orderCount: number };   // orderCount: distinct sale orders refunded in the range
  // orderCount: distinct orders with a settled payment of the method; refundCount: refunds by the method. Sorted by method.
  byMethod: Array<TallySalesReport['byMethod'][number] & { orderCount: number; refundCount: number }>;
  byHour: Array<{ hour: string; orderCount: number; salesMinor: number; refundsMinor: number }>; // 'YYYY-MM-DDTHH' ascending, only active hours
  // Lines sold, by variant: the line total with tax, before the till's order discount (a TALLY_DISCOUNT_SKU surcharge,
  // in orders.discountsMinor). Refunded quantities are not netted. salesMinor descending, then sku; at most 100 rows.
  products: Array<{ productVariantId: string; sku: string; name: string; quantity: number; salesMinor: number }>;
  productsTruncated: boolean;
  // Vendure's own Order.taxSummary (lines, shipping and surcharges), summed by (description, rate); by rate, then description.
  taxes: Array<{ description: string; ratePercent: number; baseMinor: number; taxMinor: number }>;
};
export type SalesQueryV2 = SalesQuery & { cashierId?: string };

/** GET /tally/v1/reports/sales/v3: v2's figures plus the median and largest order and sales by collection. */
export type TallySalesReportV3 = Omit<TallySalesReportV2, 'version' | 'orders'> & {
  version: 3;
  // Over the same per-order totals orders.salesMinor sums (subTotalWithTax + shippingWithTax). medianMinor: the middle
  // total, the mean of the two middles for an even count, rounded half up; 0 with no orders. largestMinor: null with none.
  orders: TallySalesReportV2['orders'] & { medianMinor: number; largestMinor: number | null };
  // Products' line basis, added to every collection of the variant in the channel (a variant in several counts in each,
  // one in none in none). salesMinor descending, then name.
  categories: Array<{ collectionId: string; name: string; quantity: number; salesMinor: number }>;
};

/** GET /tally/v1/reports/sales/v4: v3's report plus how much of it was cash rounding (TallyUI ADR-094). A breakdown only:
 * salesMinor is inside orders.salesMinor and refundedMinor inside refunds.totalMinor, never added again. Signed integer minor units. */
export type TallySalesReportV4 = Omit<TallySalesReportV3, 'version'> & {
  version: 4;
  cashRounding: {
    salesMinor: number;            // Σ TALLY_CASH_ROUNDING_SKU surcharges on the counted orders (order.create writes one only when non-zero)
    orderCount: number;            // counted orders carrying one
    unexplainedOrderCount: number; // counted orders stored with a cash_rounding_unexplained warning (tallySnapshot.cashRoundingUnexplained),
                                   // a sale whose entries net to 0 too (it stores no surcharge), so not a subset of orderCount
    // ADR 0010 d3: a failure counts on its own observed date; a correction never changes refundCount.
    refundedMinor: number;         // keyed rounding + inferred crossings + keyed-walk changes (app#615 item 4), less corrections at observation
    refundCount: number;           // crediting events: keyed refunds made, inferred crossings, keyed-walk credits on a retry's made date
    netMinor: number;              // salesMinor − refundedMinor
  };
};

/** GET /tally/v1/reports/sales/v5: v4's report plus the range's sales by till cashier (vendurepos/app#643). */
export type TallySalesReportV5 = Omit<TallySalesReportV4, 'version'> & {
  version: 5;
  // The counted orders (v2's posOrdersV2, so every filter applies) grouped by Order.customFields.tallyCashierRef;
  // cashierId null for sales rung with no cashier or an empty cashierRef. salesMinor and orderCount use the same per-order total as
  // orders.salesMinor and orders.count, so the rows add up to them. Refunds are not netted (TallyUI's Cashiers card is gross).
  // salesMinor descending, then cashierId ascending, null last. Only cashiers with a sale in the range.
  cashiers: Array<{ cashierId: string | null; orderCount: number; salesMinor: number }>;
  // Sold lines by brand: a product's brand is its value in the channel's public facet coded 'brand' (BRAND_FACET_CODE);
  // a product with several takes the one with the lowest id, one with none counts in no row. Products' line basis
  // (quantity, and the line total with tax before the till's order discount, as products and categories), so a brand's
  // row is the sum of its products' rows. salesMinor descending, then name, then facetValueId, code-unit ascending.
  brands: Array<{ facetValueId: string; name: string; quantity: number; salesMinor: number }>;
};
/** GET /tally/v1/reports/sales/v6: v5's report plus the range's placed orders that are not POS sales (vendurepos/app#641). */
export type TallySalesReportV6 = Omit<TallySalesReportV5, 'version'> & {
  version: 6;
  // The channel's orders with no tallyClientOrderId, placed in [from, to), not Cancelled, in its default currency (storefront
  // and placed draft orders), on orders.salesMinor's per-order total, refunds not netted; in no other figure of the report.
  // null when the query names registerId or cashierId, since an online order has neither.
  online: { orderCount: number; salesMinor: number } | null;
};
/** One entry of the report's refund figures. */
export type TallyRefundRow = {
  kind: 'refund' | 'correction';
  id: string; orderId: string; orderCode: string;
  reason: string | null;
  amountMinor: number;
  at: string;
};
export type TallySalesReportV7 = Omit<TallySalesReportV6, 'version'> & { version: 7; refundRows: TallyRefundRow[] | null };
// Above this many refunds and corrections combined, omit the whole list.
const REFUND_ROWS_MAX = 500;
// Vendure has no brand field, so a store labels brands with a facet of this code; the app's till side reads the same code.
const BRAND_FACET_CODE = 'brand';
// loadV2's sold variants: every sold variant of the counted orders, unsliced, on the products' line basis.
type SoldVariant = { id: ID; quantity: number; salesMinor: number };
const hourKey = (instant: string) => `to_char(${instant} AT TIME ZONE :timezone, 'YYYY-MM-DD"T"HH24')`;
const MAX_PRODUCTS = 100;
// Show the newest unpaid sales. orderCount includes the rest.
const LEFT_OUT_ORDERS_MAX = 20;
// Orders are loaded for products and taxes (OrderLine prices and Order.taxSummary are getters, not columns) this many at a time.
const ORDER_PAGE = 500;
// Measured on the year fixture: four raw reads can load larger pages without the joined cartesian product.
const RAW_PAGE = 5000;
// Vendure 3.7.3: the drift test reads these copied keys through the guarded entity instances.
const RAW_KEYS = {
  Order: ['id', 'subTotalWithTax', 'shippingWithTax'],
  OrderLine: ['productVariantId', 'quantity', 'orderPlacedQuantity', 'listPrice', 'listPriceIncludesTax', 'adjustments', 'taxLines'],
  Surcharge: ['listPrice', 'listPriceIncludesTax', 'taxLines'],
  ShippingLine: ['listPrice', 'listPriceIncludesTax', 'adjustments', 'taxLines'],
} as const;

// tallySaleAt is timestamp without time zone holding the Node process's wall time (node-pg writes a Date in local time);
// Refund.createdAt holds the Postgres session's wall time (now()). Both become real instants before any comparison.
const SALE_AT = '(o.customFields.tallySaleAt AT TIME ZONE :writerZone)';
const REFUND_AT = "(refund.createdAt AT TIME ZONE current_setting('TimeZone'))";
const OBSERVED_AT = `CAST(${jsonbOf('refund.metadata')} ->> 'tallyFailedObservedAt' AS timestamptz)`; // An instant written by toISOString().
const ROUNDING = `CAST(${jsonbOf('refund.metadata')} ->> 'tallyCashRoundingMinor' AS integer)`;
const dayKey = (instant: string) => `to_char(${instant} AT TIME ZONE :timezone, 'YYYY-MM-DD')`;
const SALE_METHOD = `COALESCE(${jsonbOf('p.metadata')} -> 'tender' ->> 'method', p.method)`;
const REFUND_METHOD = `COALESCE(${jsonbOf('refund.metadata')} ->> 'tallyMethod', ${jsonbOf('payment.metadata')} -> 'tender' ->> 'method', payment.method)`;
// SUM and COUNT come back from Postgres as strings (bigint/numeric); money stays integer minor units.
const minor = (value: string | null | undefined) => Number(value ?? 0);

export type InferredRoundingEvent = { id: string; at: 'made' | 'observed' };
/** One entry per crossing of the settled sum: 'made' credits the sale's rounding on that refund's made date, 'observed' debits it on that refund's observed date.
 * #513: any keyed refund in the sale's counted history, or a non-positive settled payment sum, rules out inference. */
export function inferredRoundingEvents(refunds: ReadonlyArray<{ id: string; createdAt: Date; total: number; keyed: boolean; observedAt: Date | null }>,
  paidMinor: number): InferredRoundingEvent[] {
  if (paidMinor <= 0 || refunds.some(refund => refund.keyed)) return [];
  const timeline = refunds.flatMap(({ id, createdAt, observedAt, total }) => [
    { id, time: createdAt.getTime(), at: 'made' as const, delta: total },
    ...(observedAt === null ? [] : [{ id, time: observedAt.getTime(), at: 'observed' as const, delta: -total }]),
  ]).sort((left, right) => left.time - right.time || Number(left.at === 'observed') - Number(right.at === 'observed')
    || Number(left.id) - Number(right.id));
  const crossings: InferredRoundingEvent[] = [];
  let total = 0, returned = false;
  for (const { id, at, delta } of timeline) {
    total += delta;
    if (at === 'made' ? !returned && total >= paidMinor : returned && total < paidMinor) {
      crossings.push({ id, at });
      returned = at === 'made';
    }
  }
  return crossings;
}

export type KeyedRoundingEvent = { id: string; at: 'made' | 'observed'; minor: number; credit: boolean };
/** Apply all events at one instant and phase (made or observed) before emitting a correction on the group's first id.
 * The level is min(paid, sum of all refunds made through the first key's instant, including failed refunds, counting only instants where some refund carries lines or shipping).
 * A correction is a credit only on the made side and only when its sign matches the first key's sign. */
export function keyedRoundingEvents(refunds: ReadonlyArray<{ id: string; createdAt: Date; total: number; carriesLines: boolean; keyedMinor: number | null; observedAt: Date | null }>,
  paidMinor: number): KeyedRoundingEvent[] {
  if (paidMinor <= 0 || !refunds.some(refund => refund.keyedMinor)) return [];
  const timeline = refunds.flatMap(({ id, createdAt, observedAt, total, keyedMinor, carriesLines }) => [
    { id, keyedMinor, time: createdAt.getTime(), at: 'made' as const, delta: total, carriesLines },
    ...(observedAt === null ? [] : [{ id, keyedMinor, time: observedAt.getTime(), at: 'observed' as const, delta: -total }]),
  ]).sort((left, right) => left.time - right.time || Number(left.at === 'observed') - Number(right.at === 'observed')
    || Number(left.id) - Number(right.id));
  const events: KeyedRoundingEvent[] = [];
  let standing = 0, madeSum = 0, counted = 0, level = 0, unit: number | undefined;
  for (let index = 0; index < timeline.length;) {
    const { id, at, time } = timeline[index];
    let groupKey: number | undefined;
    let groupMade = 0, groupCarriesLines = false;
    do {
      const entry = timeline[index++];
      const { delta, keyedMinor } = entry;
      standing += delta;
      if (entry.at === 'made') {
        groupMade += delta;
        groupCarriesLines ||= entry.carriesLines;
      }
      if (keyedMinor) {
        counted += at === 'made' ? keyedMinor : -keyedMinor;
        groupKey ??= keyedMinor;
      }
    } while (timeline[index]?.time === time && timeline[index].at === at);
    // The keyed refund's own instant always counts (ADR 0010 d3).
    if (groupCarriesLines || groupKey !== undefined) madeSum += groupMade;
    if (unit === undefined && at === 'made' && groupKey !== undefined) {
      unit = groupKey;
      level = Math.min(paidMinor, madeSum);
    }
    const wanted = unit !== undefined && standing >= level ? unit : 0;
    if (wanted !== counted) {
      const minor = wanted - counted;
      events.push({ id, at, minor, credit: at === 'made' && Math.sign(minor) === Math.sign(unit!) });
      counted = wanted;
    }
  }
  return events;
}

/** GET /tally/v1/reports/sales: the channel's POS sales and refunds in a range, every figure but discounts a SQL aggregate. */
@Injectable()
export class ReportService {
  // The zone node-pg wrote tallySaleAt in, read once.
  private readonly writerZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  private readonly rawPage = RAW_PAGE;
  private readonly refundRowsMax = REFUND_ROWS_MAX;

  constructor(private connection: TransactionalConnection, private ids: OrderCreateService, private channels: ChannelService) {}

  async sales(ctx: RequestContext, query: SalesQuery): Promise<TallySalesReport> {
    const params = { timezone: query.timezone };
    const days = await this.posOrders(ctx, query)
      .select(dayKey(SALE_AT), 'day')
      .addSelect('COUNT(*)', 'count')
      .addSelect('SUM(o.subTotalWithTax + o.shippingWithTax)', 'sales')
      .addSelect('SUM(o.subTotalWithTax - o.subTotal + o.shippingWithTax - o.shipping)', 'tax')
      .setParameters(params).groupBy(dayKey(SALE_AT))
      .getRawMany<{ day: string; count: string; sales: string | null; tax: string | null }>();
    const discounts = await this.discountsOf(ctx, this.posOrders(ctx, query));
    const methods = await this.posOrders(ctx, query)
      .innerJoin('o.payments', 'p')
      .andWhere("p.state = 'Settled'")
      .select(SALE_METHOD, 'method')
      .addSelect('SUM(p.amount)', 'sales')
      .groupBy(SALE_METHOD)
      .getRawMany<{ method: string; sales: string | null }>();
    const refunds = await this.posRefunds(ctx, query)
      .select(dayKey(REFUND_AT), 'day')
      .addSelect(REFUND_METHOD, 'method')
      .addSelect('COUNT(*)', 'count')
      .addSelect('SUM(refund.total)', 'total')
      .setParameters(params).groupBy(dayKey(REFUND_AT)).addGroupBy(REFUND_METHOD)
      .getRawMany<{ day: string; method: string; count: string; total: string | null }>();

    const byDay = new Map<string, TallySalesReport['byDay'][number]>();
    const dayOf = (day: string) => byDay.get(day) ?? byDay.set(day, { day, orderCount: 0, salesMinor: 0, refundsMinor: 0 }).get(day)!;
    const byMethod = new Map<string, TallySalesReport['byMethod'][number]>();
    const methodOf = (method: string) => byMethod.get(method) ?? byMethod.set(method, { method, salesMinor: 0, refundsMinor: 0 }).get(method)!;
    const orders = { count: 0, salesMinor: 0, taxMinor: 0, discountsMinor: discounts };
    for (const row of days) {
      const entry = dayOf(row.day);
      entry.orderCount += minor(row.count);
      entry.salesMinor += minor(row.sales);
      orders.count += minor(row.count);
      orders.salesMinor += minor(row.sales);
      orders.taxMinor += minor(row.tax);
    }
    for (const row of methods) methodOf(row.method).salesMinor += minor(row.sales);
    const refundTotals = { count: 0, totalMinor: 0 };
    for (const row of refunds) {
      dayOf(row.day).refundsMinor += minor(row.total);
      methodOf(row.method).refundsMinor += minor(row.total);
      refundTotals.count += minor(row.count);
      refundTotals.totalMinor += minor(row.total);
    }
    for (const row of await this.posRefunds(ctx, query, 'observed').select(dayKey(OBSERVED_AT), 'day')
      .addSelect(REFUND_METHOD, 'method').addSelect('SUM(refund.total)', 'total').setParameters(params)
      .groupBy(dayKey(OBSERVED_AT)).addGroupBy(REFUND_METHOD).getRawMany<{ day: string; method: string; total: string }>()) {
      dayOf(row.day).refundsMinor -= minor(row.total);
      methodOf(row.method).refundsMinor -= minor(row.total);
      refundTotals.totalMinor -= minor(row.total);
    }
    // Code-unit order, so the answer never depends on the server's locale.
    const ascending = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return {
      version: 1, from: query.from, to: query.to, timezone: query.timezone, currencyCode: ctx.channel.defaultCurrencyCode,
      registerId: query.registerId ?? null, orders, refunds: refundTotals,
      unsettled: await this.leftOutLine(this.posOrders(ctx, query, 'unsettled'), 'unsettled'),
      notPaid: await this.leftOutLine(this.posOrders(ctx, query, 'notPaid'), 'notPaid'),
      byMethod: [...byMethod.values()].sort((a, b) => ascending(a.method, b.method)),
      byDay: [...byDay.values()].sort((a, b) => ascending(a.day, b.day)),
    };
  }

  // Gross to match salesMinor: priceWithTax is Vendure's gross-up from stored taxLines, whatever the command version stored.
  private async discountsOf(ctx: RequestContext, orders: SelectQueryBuilder<Order>): Promise<number> {
    const surcharges = await this.connection.getRepository(ctx, Surcharge).createQueryBuilder('s').innerJoin('s.order', 'discountOrder')
      .where(`discountOrder.id IN (${orders.select('o.id').getQuery()}) AND s.sku = :discountSku`, { ...orders.getParameters(), discountSku: TALLY_DISCOUNT_SKU }).getMany();
    return surcharges.reduce((sum, s) => sum - s.priceWithTax, 0);
  }

  /** Count excluded orders at their full sale value and explain why a missing capture is not proof of no charge. */
  private leftOutLine(orders: SelectQueryBuilder<Order>, kind: 'notPaid'): Promise<TallySalesReport['notPaid']>;
  private leftOutLine(orders: SelectQueryBuilder<Order>, kind: 'unsettled'): Promise<LeftOutLine>;
  private async leftOutLine(orders: SelectQueryBuilder<Order>, kind: 'unsettled' | 'notPaid') {
    const total = 'o.subTotalWithTax + o.shippingWithTax';
    const amount = kind === 'unsettled' ? total : `CASE WHEN o.state = 'Cancelled' THEN
      (SELECT SUM(till.amount) FROM payment till WHERE till."orderId" = o.id AND ${jsonbOf('till.metadata')} ? 'tender')
      ELSE ${total} END`;
    const [row] = await orders.select('COUNT(*)', 'count').addSelect(`SUM(${amount})`, 'sales')
      .getRawMany<{ count: string; sales: string | null }>();
    const orderCount = minor(row.count);
    const methods = await orders.clone().innerJoin('o.payments', 'p', "p.state = 'Settled'").select(SALE_METHOD, 'method')
      .addSelect('SUM(p.amount)', 'amount').groupBy(SALE_METHOD).having('SUM(p.amount) <> 0').getRawMany<{ method: string; amount: string }>();
    const received = methods.sort((left, right) => left.method < right.method ? -1 : left.method > right.method ? 1 : 0).map(({ method, amount }) => ({ method, amountMinor: minor(amount) }));
    const note = orderCount === 0 ? null : kind === 'notPaid' ? (orderCount === 1
      ? '1 sale is left out of these figures because a payment on it was cancelled or its card hold was released. That payment was not taken, so the sale is not fully paid: check the order in the Vendure dashboard.'
      : `${orderCount} sales are left out of these figures because payments on them were cancelled or their card holds were released. Those payments were not taken, so these sales are not fully paid: check the orders in the Vendure dashboard.`) : orderCount === 1
      ? '1 sale is left out of these figures because its card payment was not captured or the capture is unconfirmed. The card may still have been charged: check the order in Stripe and in the Vendure dashboard.'
      : `${orderCount} sales are left out of these figures because their card payments were not captured or the capture is unconfirmed. A card may still have been charged: check the orders in Stripe and in the Vendure dashboard.`;
    const line = { orderCount, salesMinor: minor(row.sales), receivedMinor: received.reduce((sum, entry) => sum + entry.amountMinor, 0), received, note };
    if (kind === 'unsettled') return line;
    const list = await orders.select('o.code', 'code').addSelect(amount, 'amount')
      .orderBy('o.customFields.tallySaleAt', 'DESC').addOrderBy('o.id', 'DESC').limit(LEFT_OUT_ORDERS_MAX)
      .getRawMany<{ code: string; amount: string | null }>();
    return { ...line, orders: list.map(({ code, amount }) => ({ code, amountMinor: minor(amount) })) };
  }

  /** POS sales: order.create recorded them in full (tallyPayments is written last), not rejected (ADR-068 d13.6), in the channel's currency. */
  private posOrders(ctx: RequestContext, query: SalesQuery, settled: 'settled' | 'unsettled' | 'notPaid' = 'settled') {
    const unsettledLeg = `EXISTS (SELECT 1 FROM payment leg WHERE leg."orderId" = o.id AND ${unsettledStripePaymentSql('leg')})`;
    const cancelledLeg = `EXISTS (SELECT 1 FROM payment leg WHERE leg."orderId" = o.id AND leg.state = 'Cancelled')`;
    const possibleCharge = `EXISTS (SELECT 1 FROM payment leg WHERE leg."orderId" = o.id AND ${chargeMayHaveBeenTakenSql('leg')})`;
    const covered = `EXISTS (SELECT 1 FROM payment paid WHERE paid."orderId" = o.id AND paid.state = 'Settled'
      HAVING COUNT(*) > 0 AND SUM(paid.amount) >= o.subTotalWithTax + o.shippingWithTax)`;
    const builder = this.connection.getRepository(ctx, Order).createQueryBuilder('o')
      .innerJoin('o.channels', 'channel')
      .where('channel.id = :channelId', { channelId: ctx.channelId })
      .andWhere('o.customFields.tallyClientOrderId IS NOT NULL')
      .andWhere('o.customFields.tallyPayments IS NOT NULL')
      .andWhere('o.customFields.tallyRejected IS NOT TRUE')
      .andWhere('o.currencyCode = :currency', { currency: ctx.channel.defaultCurrencyCode })
      .andWhere(`${SALE_AT} >= CAST(:from AS timestamptz)`, { writerZone: this.writerZone, from: query.from })
      .andWhere(`${SALE_AT} < CAST(:to AS timestamptz)`, { to: query.to });
    builder.andWhere(settled === 'settled' ? `(NOT (${unsettledLeg} OR ${cancelledLeg}) OR (${covered} AND NOT ${possibleCharge}))`
      : settled === 'unsettled' ? `(${unsettledLeg} AND ${possibleCharge})`
      : `((${unsettledLeg} OR ${cancelledLeg}) AND NOT ${possibleCharge} AND NOT ${covered})`);
    return query.registerId === undefined ? builder
      : builder.andWhere('o.customFields.tallyRegisterId = :registerId', { registerId: query.registerId });
  }

  /** Counted POS refunds on their own date, or corrections on the date failure was observed. */
  private posRefunds(ctx: RequestContext, query: SalesQuery, at: 'made' | 'observed' = 'made') {
    const instant = at === 'made' ? REFUND_AT : OBSERVED_AT;
    const builder = (at === 'made' ? channelRefunds : channelFailedCorrections)(this.connection, ctx)
      .andWhere("payment.state <> 'Cancelled'")
      .andWhere('sale.customFields.tallyClientOrderId IS NOT NULL')
      .andWhere('sale.currencyCode = :currency', { currency: ctx.channel.defaultCurrencyCode })
      .andWhere(`${instant} >= CAST(:from AS timestamptz)`, { from: query.from })
      .andWhere(`${instant} < CAST(:to AS timestamptz)`, { to: query.to });
    // A dashboard refund carries no register id, so it counts under its sale's register.
    return query.registerId === undefined ? builder : builder.andWhere(
      `COALESCE(${jsonbOf('refund.metadata')} ->> 'tallyRegisterId', sale.customFields.tallyRegisterId) = :registerId`,
      { registerId: query.registerId });
  }

  /** GET /tally/v1/reports/sales/v2. Every figure is built on posOrdersV2/posRefundsV2, so every filter applies to all of them. */
  async salesV2(ctx: RequestContext, query: SalesQueryV2): Promise<TallySalesReportV2> {
    return (await this.loadV2(ctx, query)).report;
  }

  /** GET /tally/v1/reports/sales/v3: v2's report from the same loader, so the two cannot drift. */
  async salesV3(ctx: RequestContext, query: SalesQueryV2): Promise<TallySalesReportV3> {
    return (await this.v3(ctx, query)).report;
  }

  /** v3's report and loadV2's sold variants, so v5's brands reuse them without loading twice. */
  private async v3(ctx: RequestContext, query: SalesQueryV2): Promise<{ report: TallySalesReportV3; sold: SoldVariant[] }> {
    const { report, orderTotals, sold } = await this.loadV2(ctx, query);
    const totals = [...orderTotals].sort((a, b) => a - b);
    const mid = totals.length >> 1;
    const medianMinor = !totals.length ? 0 : totals.length % 2 ? totals[mid] : Math.round((totals[mid - 1] + totals[mid]) / 2);
    const largestMinor = totals.length ? totals[totals.length - 1] : null;
    return { report: {
      ...report, version: 3, orders: { ...report.orders, medianMinor, largestMinor },
      categories: await this.categories(ctx, sold),
    }, sold };
  }

  /** GET /tally/v1/reports/sales/v4: v3's report unchanged, plus its cash rounding through v3's own builders, so every filter applies. */
  async salesV4(ctx: RequestContext, query: SalesQueryV2): Promise<TallySalesReportV4> {
    return (await this.v4(ctx, query)).report;
  }

  /** v4's report and v3's sold variants. */
  private async v4(ctx: RequestContext, query: SalesQueryV2): Promise<{ report: TallySalesReportV4; sold: SoldVariant[] }> {
    const { report, sold } = await this.v3(ctx, query);
    // As discountsOf: the surcharges of the orders v3 counts, summed by Vendure's priceWithTax getter (the surcharge is untaxed).
    const orders = this.posOrdersV2(ctx, query).select('o.id');
    const surcharges = await this.connection.getRepository(ctx, Surcharge).createQueryBuilder('s').innerJoin('s.order', 'roundingOrder').addSelect('roundingOrder.id')
      .where(`roundingOrder.id IN (${orders.getQuery()}) AND s.sku = :cashRoundingSku`, { ...orders.getParameters(), cashRoundingSku: TALLY_CASH_ROUNDING_SKU })
      .getMany();
    const salesMinor = surcharges.reduce((sum, s) => sum + s.priceWithTax, 0);
    // Parsed here, never cast to jsonb: JSON.stringify keeps a lone surrogate as \ud83d, which jsonb rejects (#514). LIKE only
    // pre-filters (a label may contain the words); a snapshot that does not parse is not unexplained, as refund-line-totals.
    const snapshots = await this.posOrdersV2(ctx, query)
      .andWhere('o.customFields.tallySnapshot LIKE :unexplainedKey', { unexplainedKey: '%"cashRoundingUnexplained"%' })
      .select('o.customFields.tallySnapshot', 'snapshot').getRawMany<{ snapshot: string }>();
    const unexplained = snapshots.filter(({ snapshot }) => {
      try {
        const parsed: unknown = JSON.parse(snapshot);
        return typeof parsed === 'object' && parsed !== null && Object.hasOwn(parsed, 'cashRoundingUnexplained')
          && (parsed as { cashRoundingUnexplained: unknown }).cashRoundingUnexplained != null;
      } catch { return false; }
    }).length;
    const keyed = (at: 'made' | 'observed') => this.posRefundsV2(ctx, query, at)
      .andWhere(`${ROUNDING} IS NOT NULL`)
      .select(`SUM(${ROUNDING})`, 'total').addSelect('COUNT(*)', 'count').getRawMany<{ total: string | null; count: string }>();
    const candidates = (at: 'made' | 'observed') => this.posRefundsV2(ctx, query, at)
      .andWhere(qb => `EXISTS ${qb.subQuery().select('1').from(Surcharge, 's')
        .where('s.order = sale.id AND s.sku = :roundingSku').getQuery()}`, { roundingSku: TALLY_CASH_ROUNDING_SKU })
      .select('CAST(refund.id AS text)', 'id').addSelect('sale.id', 'saleId').getRawMany<{ id: string; saleId: ID }>();
    const [original] = await keyed('made'), [correction] = await keyed('observed');
    const made = await this.inferredRounding(ctx, await candidates('made'), 'made');
    const observed = await this.inferredRounding(ctx, await candidates('observed'), 'observed');
    const refundedMinor = minor(original.total) + made.minor - minor(correction.total) - observed.minor;
    const refundCount = minor(original.count) + made.count;
    const cashRounding = {
      salesMinor, orderCount: new Set(surcharges.map(s => String(s.order.id))).size, unexplainedOrderCount: unexplained,
      refundedMinor, refundCount, netMinor: salesMinor - refundedMinor,
    };
    return { report: { ...report, version: 4, cashRounding }, sold };
  }

  /** GET /tally/v1/reports/sales/v5: v4's report unchanged, plus its sales by till cashier over posOrdersV2, so every filter applies,
   * and v3's sold lines by brand. */
  async salesV5(ctx: RequestContext, query: SalesQueryV2): Promise<TallySalesReportV5> {
    const { report, sold } = await this.v4(ctx, query);
    // loadV2's COUNT and per-order total, so the rows add up to orders.count and orders.salesMinor.
    // order.create accepts cashierRef '', which also means no cashier, so it counts in the null row.
    const cashier = "NULLIF(o.customFields.tallyCashierRef, '')";
    const rows = await this.posOrdersV2(ctx, query)
      .select(cashier, 'cashierId')
      .addSelect('COUNT(*)', 'count')
      .addSelect('SUM(o.subTotalWithTax + o.shippingWithTax)', 'sales')
      .groupBy(cashier)
      .getRawMany<{ cashierId: string | null; count: string; sales: string | null }>();
    // Code-unit order, so the answer never depends on the server's locale; the null cashier last among equal sales.
    const ascending = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const cashiers = rows.map(row => ({ cashierId: row.cashierId, orderCount: minor(row.count), salesMinor: minor(row.sales) }))
      .sort((a, b) => b.salesMinor - a.salesMinor || Number(a.cashierId === null) - Number(b.cashierId === null)
        || ascending(a.cashierId ?? '', b.cashierId ?? ''));
    return { ...report, version: 5, cashiers, brands: await this.brands(ctx, sold) };
  }

  /** GET /tally/v1/reports/sales/v6: v5's report unchanged, plus the range's placed orders that are not POS sales. */
  async salesV6(ctx: RequestContext, query: SalesQueryV2): Promise<TallySalesReportV6> {
    const report = await this.salesV5(ctx, query);
    if (query.registerId !== undefined || query.cashierId !== undefined) return { ...report, version: 6, online: null };
    // A seller channel is any channel but the default one whose seller is not the default channel's seller, a channel with no
    // seller included.
    const defaultChannel = await this.channels.getDefaultChannel(ctx);
    const isSellerChannel = !idsAreEqual(ctx.channelId, defaultChannel.id) && !idsAreEqual(ctx.channel.sellerId, defaultChannel.sellerId);
    // loadV2's per-order total. The channel join matches one row per counted order (one channel id) and the agg join at most
    // one (by id), so COUNT and SUM never double an order.
    const [row] = await this.connection.getRepository(ctx, Order).createQueryBuilder('o')
      .select('COUNT(o.id)', 'count')
      .addSelect('COALESCE(SUM(o.subTotalWithTax + o.shippingWithTax), 0)', 'sales')
      .innerJoin('o.channels', 'channel')
      .where('channel.id = :channelId', { channelId: ctx.channelId })
      .andWhere('o.customFields.tallyClientOrderId IS NULL')
      .andWhere('o.orderPlacedAt IS NOT NULL')
      .andWhere('o.state != :cancelled', { cancelled: 'Cancelled' })
      .andWhere('o.currencyCode = :currency', { currency: ctx.channel.defaultCurrencyCode })
      // orderPlacedAt is timestamp without time zone holding the Node process's wall time, as tallySaleAt (SALE_AT).
      .andWhere('(o.orderPlacedAt AT TIME ZONE :writerZone) >= CAST(:from AS timestamptz)', { writerZone: this.writerZone, from: query.from })
      .andWhere('(o.orderPlacedAt AT TIME ZONE :writerZone) < CAST(:to AS timestamptz)', { to: query.to })
      // vendurepos/app#784, #789: a seller never sees another seller's takings in its Online figure. The default channel, and any
      // channel that shares its seller, counts Regular and Aggregate orders, never a Seller order. A seller channel counts Regular
      // orders and its own Seller orders, never an Aggregate. A cancelled Aggregate's seller orders count nowhere (Vendure leaves
      // them open).
      .leftJoin(Order, 'agg', 'agg.id = o.aggregateOrderId')
      .andWhere(isSellerChannel ? '(o.type = :regular OR (o.type = :seller AND agg.state != :cancelled))' : 'o.type != :seller',
        { regular: 'Regular', seller: 'Seller' })
      .getRawMany<{ count: string; sales: string | null }>();
    return { ...report, version: 6, online: { orderCount: minor(row?.count), salesMinor: minor(row?.sales) } };
  }

  /** GET /tally/v1/reports/sales/v7: v6's report unchanged, plus one row for each counted refund and each correction (ADR 0010 d3). */
  async salesV7(ctx: RequestContext, query: SalesQueryV2): Promise<TallySalesReportV7> {
    const report = await this.salesV6(ctx, query);
    const refundRows: TallyRefundRow[] = [];
    for (const [kind, instant, builder] of [
      ['refund', REFUND_AT, this.posRefundsV2(ctx, query)],
      ['correction', OBSERVED_AT, this.posRefundsV2(ctx, query, 'observed')],
    ] as const) {
      const rows = await builder.select('refund.id', 'id').addSelect('sale.id', 'orderId').addSelect('sale.code', 'orderCode')
        .addSelect('refund.reason', 'reason').addSelect('refund.total', 'total').addSelect(instant, 'at')
        .limit(this.refundRowsMax + 1)
        .getRawMany<{ id: ID; orderId: ID; orderCode: string; reason: string | null; total: string; at: Date }>();
      if (refundRows.length + rows.length > this.refundRowsMax) return { ...report, version: 7, refundRows: null };
      for (const row of rows) {
        const total = minor(row.total);
        refundRows.push({ kind, id: this.ids.encodeId(row.id), orderId: this.ids.encodeId(row.orderId),
          orderCode: row.orderCode, reason: row.reason || null, amountMinor: kind === 'refund' ? total : 0 - total,
          at: row.at.toISOString() });
      }
    }
    const ascending = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    refundRows.sort((a, b) => ascending(a.at, b.at) || ascending(a.id, b.id)
      || (a.kind === b.kind ? 0 : a.kind === 'refund' ? -1 : 1));
    return { ...report, version: 7, refundRows };
  }

  /** Returns the inferred walk and the keyed walk's changes for the candidate refunds on this side. */
  private async inferredRounding(ctx: RequestContext, candidates: Array<{ id: string; saleId: ID }>, at: 'made' | 'observed') {
    let refundedMinor = 0, refundCount = 0;
    if (candidates.length) {
      const candidateIds = new Set(candidates.map(row => String(row.id)));
      const saleIds = [...new Set(candidates.map(row => String(row.saleId)))];
      const qb = channelRefunds(this.connection, ctx).andWhere('sale.id IN (:...saleIds)', { saleIds });
      const lines = qb.subQuery().select('1').from(RefundLine, 'rl').where('rl.refundId = refund.id');
      const rows = await qb
        .andWhere("payment.state <> 'Cancelled'")
        .select('sale.id', 'saleId').addSelect('CAST(refund.id AS text)', 'id').addSelect(REFUND_AT, 'createdAt')
        .addSelect(`refund.shipping > 0 OR EXISTS ${lines.getQuery()}`, 'carriesLines').setParameters(lines.getParameters())
        .addSelect('refund.total', 'total').addSelect(`${ROUNDING} IS NOT NULL`, 'keyed')
        .addSelect(ROUNDING, 'keyedMinor')
        .addSelect(`CASE WHEN refund.state = 'Failed' THEN ${OBSERVED_AT} END`, 'observedAt')
        .getRawMany<{ saleId: ID; id: string; createdAt: Date; observedAt: Date | null; total: number | string; carriesLines: boolean; keyed: boolean; keyedMinor: number | null }>();
      const paid = await this.connection.getRepository(ctx, Payment).createQueryBuilder('p').innerJoin('p.order', 'sale')
        .where('sale.id IN (:...saleIds) AND p.state = :state', { saleIds, state: 'Settled' })
        .select('sale.id', 'saleId').addSelect('SUM(p.amount)', 'total').groupBy('sale.id').getRawMany<{ saleId: ID; total: string }>();
      const rounding = await this.connection.getRepository(ctx, Surcharge).createQueryBuilder('s').innerJoin('s.order', 'sale').addSelect('sale.id')
        .where('sale.id IN (:...saleIds) AND s.sku = :sku', { saleIds, sku: TALLY_CASH_ROUNDING_SKU }).getMany();
      const history = rows.map(row => ({ ...row, saleId: String(row.saleId), id: String(row.id), total: Number(row.total),
        keyedMinor: row.keyedMinor === null ? null : Number(row.keyedMinor), carriesLines: Boolean(row.carriesLines),
        observedAt: row.observedAt === null ? null : new Date(row.observedAt) }));
      const historyBySale = new Map<string, typeof history>();
      for (const row of history) {
        const group = historyBySale.get(row.saleId);
        if (group) group.push(row);
        else historyBySale.set(row.saleId, [row]);
      }
      const roundingBySale = new Map<string, number>();
      for (const surcharge of rounding) {
        const saleId = String(surcharge.order.id);
        roundingBySale.set(saleId, (roundingBySale.get(saleId) ?? 0) + surcharge.priceWithTax);
      }
      for (const { saleId: rawSaleId, total } of paid) {
        const saleId = String(rawSaleId);
        const amount = roundingBySale.get(saleId);
        if (!amount) continue;
        for (const event of inferredRoundingEvents(historyBySale.get(saleId)!, minor(total))) {
          if (event.at !== at || !candidateIds.has(event.id)) continue;
          refundedMinor += amount;
          refundCount++;
        }
        for (const event of keyedRoundingEvents(historyBySale.get(saleId)!, minor(total))) {
          if (event.at !== at || !candidateIds.has(event.id)) continue;
          refundedMinor += at === 'made' ? event.minor : -event.minor;
          if (at === 'made' && event.credit) refundCount++;
        }
      }
    }
    return { minor: refundedMinor, count: refundCount };
  }

  /** Sold lines by collection: each variant's quantity and amount added to every collection of it in the channel. */
  private async categories(ctx: RequestContext, sold: Array<{ id: ID; quantity: number; salesMinor: number }>) {
    const pairs = sold.length ? await this.connection.getRepository(ctx, Collection).createQueryBuilder('c')
      .innerJoin('c.channels', 'ch', 'ch.id = :channelId', { channelId: ctx.channelId })
      .innerJoin('c.productVariants', 'v')
      .where('v.id = ANY(:variantIds)', { variantIds: sold.map(row => row.id) })
      .select('c.id', 'collectionId').addSelect('v.id', 'variantId')
      .getRawMany<{ collectionId: ID; variantId: ID }>() : [];
    const byVariant = new Map(sold.map(row => [String(row.id), row]));
    const rows = new Map<string, TallySalesReportV3['categories'][number] & { id: ID }>();
    for (const { collectionId, variantId } of pairs) {
      const line = byVariant.get(String(variantId))!;
      const row = rows.get(String(collectionId)) ?? rows.set(String(collectionId), {
        id: collectionId, collectionId: this.ids.encodeId(collectionId), name: '', quantity: 0, salesMinor: 0,
      }).get(String(collectionId))!;
      row.quantity += line.quantity;
      row.salesMinor += line.salesMinor;
    }
    const collections = rows.size ? await this.connection.getRepository(ctx, Collection).find({
      where: { id: In([...rows.values()].map(row => row.id)) }, relations: { translations: true },
    }) : [];
    const names = new Map(collections.map(collection => [String(collection.id),
      translateEntity(collection, [ctx.languageCode, ctx.channel.defaultLanguageCode]).name]));
    const ascending = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return [...rows.values()].map(({ id, ...row }) => ({ ...row, name: names.get(String(id)) ?? '' }))
      .sort((a, b) => b.salesMinor - a.salesMinor || ascending(a.name, b.name) || ascending(a.collectionId, b.collectionId));
  }

  /** Sold lines by brand: each variant's quantity and amount added to its product's lowest-id public brand value in the channel. */
  private async brands(ctx: RequestContext, sold: SoldVariant[]) {
    const pairs = sold.length ? await this.connection.getRepository(ctx, ProductVariant).createQueryBuilder('v')
      .innerJoin('v.product', 'p')
      .innerJoin('p.facetValues', 'fv')
      .innerJoin('fv.facet', 'f')
      .innerJoin('fv.channels', 'ch', 'ch.id = :channelId', { channelId: ctx.channelId })
      .where('v.id = ANY(:variantIds)', { variantIds: sold.map(row => row.id) })
      .andWhere('f.code = :brandCode AND f.isPrivate = :isPrivate', { brandCode: BRAND_FACET_CODE, isPrivate: false })
      .select('v.id', 'variantId').addSelect('fv.id', 'facetValueId')
      .orderBy('fv.id', 'ASC')
      .getRawMany<{ variantId: ID; facetValueId: ID }>() : [];
    // Ordered by facet value id, so the first pair of a variant is its product's lowest-id brand value.
    const brandOf = new Map<string, ID>();
    for (const { variantId, facetValueId } of pairs) if (!brandOf.has(String(variantId))) brandOf.set(String(variantId), facetValueId);
    const rows = new Map<string, TallySalesReportV5['brands'][number] & { id: ID }>();
    for (const line of sold) {
      const facetValueId = brandOf.get(String(line.id));
      if (facetValueId === undefined) continue;
      const row = rows.get(String(facetValueId)) ?? rows.set(String(facetValueId), {
        id: facetValueId, facetValueId: this.ids.encodeId(facetValueId), name: '', quantity: 0, salesMinor: 0,
      }).get(String(facetValueId))!;
      row.quantity += line.quantity;
      row.salesMinor += line.salesMinor;
    }
    const values = rows.size ? await this.connection.getRepository(ctx, FacetValue).find({
      where: { id: In([...rows.values()].map(row => row.id)) }, relations: { translations: true },
    }) : [];
    const names = new Map(values.map(value => [String(value.id),
      translateEntity(value, [ctx.languageCode, ctx.channel.defaultLanguageCode]).name]));
    const ascending = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    return [...rows.values()].map(({ id, ...row }) => ({ ...row, name: names.get(String(id)) ?? '' }))
      .sort((a, b) => b.salesMinor - a.salesMinor || ascending(a.name, b.name) || ascending(a.facetValueId, b.facetValueId));
  }

  /** v2's report, plus each counted order's total and every sold variant (unsliced) for v3. */
  private async loadV2(ctx: RequestContext, query: SalesQueryV2) {
    const params = { timezone: query.timezone };
    const hours = await this.posOrdersV2(ctx, query)
      .select(hourKey(SALE_AT), 'hour')
      .addSelect('COUNT(*)', 'count')
      .addSelect('SUM(o.subTotalWithTax + o.shippingWithTax)', 'sales')
      .addSelect('SUM(o.subTotalWithTax - o.subTotal + o.shippingWithTax - o.shipping)', 'tax')
      .setParameters(params).groupBy(hourKey(SALE_AT))
      .getRawMany<{ hour: string; count: string; sales: string | null; tax: string | null }>();
    const [items] = await this.posOrdersV2(ctx, query).innerJoin('o.lines', 'l')
      .select('SUM(l.quantity)', 'items').getRawMany<{ items: string | null }>();
    const discounts = await this.discountsOf(ctx, this.posOrdersV2(ctx, query));
    const methods = await this.posOrdersV2(ctx, query)
      .innerJoin('o.payments', 'p')
      .andWhere("p.state = 'Settled'")
      .select(SALE_METHOD, 'method')
      .addSelect('SUM(p.amount)', 'sales')
      .addSelect('COUNT(DISTINCT o.id)', 'orders')
      .groupBy(SALE_METHOD)
      .getRawMany<{ method: string; sales: string | null; orders: string }>();
    const refunds = await this.posRefundsV2(ctx, query)
      .select(hourKey(REFUND_AT), 'hour')
      .addSelect(REFUND_METHOD, 'method')
      .addSelect('COUNT(*)', 'count')
      .addSelect('SUM(refund.total)', 'total')
      .setParameters(params).groupBy(hourKey(REFUND_AT)).addGroupBy(REFUND_METHOD)
      .getRawMany<{ hour: string; method: string; count: string; total: string | null }>();
    const [refunded] = await this.posRefundsV2(ctx, query)
      .select('COUNT(DISTINCT sale.id)', 'orders').getRawMany<{ orders: string }>();

    type Row = { orderCount: number; salesMinor: number; refundsMinor: number };
    const bucket = <T extends Row>(map: Map<string, T>, key: string, make: () => T) => map.get(key) ?? map.set(key, make()).get(key)!;
    const byHour = new Map<string, TallySalesReportV2['byHour'][number]>();
    const hourOf = (hour: string) => bucket(byHour, hour, () => ({ hour, orderCount: 0, salesMinor: 0, refundsMinor: 0 }));
    const byMethod = new Map<string, TallySalesReportV2['byMethod'][number]>();
    const methodOf = (method: string) => bucket(byMethod, method,
      () => ({ method, salesMinor: 0, refundsMinor: 0, orderCount: 0, refundCount: 0 }));
    const orders = { count: 0, salesMinor: 0, taxMinor: 0, discountsMinor: discounts, itemCount: minor(items?.items) };
    for (const row of hours) {
      const entry = hourOf(row.hour);
      entry.orderCount += minor(row.count);
      entry.salesMinor += minor(row.sales);
      orders.count += minor(row.count);
      orders.salesMinor += minor(row.sales);
      orders.taxMinor += minor(row.tax);
    }
    for (const row of methods) Object.assign(methodOf(row.method), { salesMinor: minor(row.sales), orderCount: minor(row.orders) });
    const refundTotals = { count: 0, totalMinor: 0, orderCount: minor(refunded?.orders) };
    for (const row of refunds) {
      hourOf(row.hour).refundsMinor += minor(row.total);
      const method = methodOf(row.method);
      method.refundsMinor += minor(row.total);
      method.refundCount += minor(row.count);
      refundTotals.count += minor(row.count);
      refundTotals.totalMinor += minor(row.total);
    }
    for (const row of await this.posRefundsV2(ctx, query, 'observed').select(hourKey(OBSERVED_AT), 'hour')
      .addSelect(REFUND_METHOD, 'method').addSelect('SUM(refund.total)', 'total').setParameters(params)
      .groupBy(hourKey(OBSERVED_AT)).addGroupBy(REFUND_METHOD).getRawMany<{ hour: string; method: string; total: string }>()) {
      hourOf(row.hour).refundsMinor -= minor(row.total);
      methodOf(row.method).refundsMinor -= minor(row.total);
      refundTotals.totalMinor -= minor(row.total);
    }
    // A day is its hours' date in the same zone, so the day and hour rows always add up alike.
    const byDay = new Map<string, TallySalesReport['byDay'][number]>();
    for (const hour of byHour.values()) {
      const day = bucket(byDay, hour.hour.slice(0, 10), () => ({ day: hour.hour.slice(0, 10), orderCount: 0, salesMinor: 0, refundsMinor: 0 }));
      day.orderCount += hour.orderCount;
      day.salesMinor += hour.salesMinor;
      day.refundsMinor += hour.refundsMinor;
    }
    const ascending = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
    const { products, productsTruncated, taxes, orderTotals, sold } = await this.linesAndTaxes(ctx, query, ascending);
    const report: TallySalesReportV2 = {
      version: 2, from: query.from, to: query.to, timezone: query.timezone, currencyCode: ctx.channel.defaultCurrencyCode,
      registerId: query.registerId ?? null, cashierId: query.cashierId ?? null, orders, refunds: refundTotals,
      unsettled: await this.leftOutLine(this.posOrdersV2(ctx, query, 'unsettled'), 'unsettled'),
      notPaid: await this.leftOutLine(this.posOrdersV2(ctx, query, 'notPaid'), 'notPaid'),
      byMethod: [...byMethod.values()].sort((a, b) => ascending(a.method, b.method)),
      byDay: [...byDay.values()].sort((a, b) => ascending(a.day, b.day)),
      byHour: [...byHour.values()].sort((a, b) => ascending(a.hour, b.hour)),
      products, productsTruncated, taxes,
    };
    return { report, orderTotals, sold };
  }

  private async ordersFind(ctx: RequestContext, ids: ID[]): Promise<Order[]> {
    // Only the relations Order.taxSummary reads (lines, surcharges, shipping lines).
    return this.connection.getRepository(ctx, Order).find({
      where: { id: In(ids) }, relations: { lines: true, surcharges: true, shippingLines: true },
    });
  }

  private async ordersRaw(ctx: RequestContext, ids: ID[]): Promise<Order[]> {
    const driver = this.connection.rawConnection.driver;
    const orders = new Map<string, Order>();
    for (const [Entity, keys] of [
      [Order, RAW_KEYS.Order], [OrderLine, RAW_KEYS.OrderLine],
      [Surcharge, RAW_KEYS.Surcharge], [ShippingLine, RAW_KEYS.ShippingLine],
    ] as const) {
      const repository = this.connection.getRepository<Order | OrderLine | Surcharge | ShippingLine>(ctx, Entity);
      const builder = repository.createQueryBuilder('row');
      const columns = keys.map(key => {
        const column = repository.metadata.findColumnWithPropertyName(key);
        if (!column) throw new Error(`raw copy lacks ${Entity.name}.${key} column`);
        return { key, column };
      });
      const fk = Entity === Order ? undefined : repository.metadata.findRelationWithPropertyPath('order')?.joinColumns[0];
      if (Entity !== Order && !fk) throw new Error(`raw copy lacks ${Entity.name}.order relation column`);
      builder.select([]);
      for (const { key, column } of columns) {
        builder.addSelect(`${builder.escape('row')}.${builder.escape(column.databaseName)}`, key);
      }
      if (fk) builder.addSelect(`${builder.escape('row')}.${builder.escape(fk.databaseName)}`, 'order_fk');
      const filterColumn = fk ?? columns[0].column;
      const rows = await builder.where(`${builder.escape('row')}.${builder.escape(filterColumn.databaseName)} = ANY(:ids)`, { ids })
        .getRawMany<Record<string, unknown>>();
      for (const row of rows) {
        const copied = Object.fromEntries(columns.map(({ key, column }) => [key, driver.prepareHydratedValue(row[key], column)]));
        if (Entity === Order) {
          const order = new Order({ ...copied, lines: [], surcharges: [], shippingLines: [] });
          orders.set(String(order.id), order);
        } else {
          const order = orders.get(String(driver.prepareHydratedValue(row.order_fk, fk!)))!;
          if (Entity === OrderLine) order.lines.push(new OrderLine(copied));
          else if (Entity === Surcharge) order.surcharges.push(new Surcharge(copied));
          else order.shippingLines.push(new ShippingLine(copied));
        }
      }
    }
    // An order deleted after the id query has no row: skip it, as find does (#481).
    return ids.flatMap(id => orders.get(String(id)) ?? []);
  }

  /** Products and tax rows from the matching orders, loaded in pages by id. */
  private async linesAndTaxes(ctx: RequestContext, query: SalesQueryV2, ascending: (a: string, b: string) => number) {
    const products = new Map<string, TallySalesReportV2['products'][number] & { id: ID }>();
    const taxes = new Map<string, TallySalesReportV2['taxes'][number]>();
    const orderTotals: number[] = [];
    // One id query instead of one per page (#481); ids alone are small.
    const ids = (await this.posOrdersV2(ctx, query).select('o.id', 'id').orderBy('o.id', 'ASC').getRawMany<{ id: ID }>()).map(row => row.id);
    // Postgres only: the raw reads bind = ANY(:ids); other databases keep find.
    const raw = this.connection.rawConnection.options.type === 'postgres';
    const pageSize = raw ? this.rawPage : ORDER_PAGE;
    for (let start = 0; start < ids.length; start += pageSize) {
      const slice = ids.slice(start, start + pageSize);
      const loaded = await (raw ? this.ordersRaw(ctx, slice) : this.ordersFind(ctx, slice));
      for (const order of loaded) {
        orderTotals.push(order.subTotalWithTax + order.shippingWithTax);
        for (const line of order.lines) {
          const product = products.get(String(line.productVariantId)) ?? products.set(String(line.productVariantId), {
            id: line.productVariantId, productVariantId: this.ids.encodeId(line.productVariantId), sku: '',
            name: '', quantity: 0, salesMinor: 0,
          }).get(String(line.productVariantId))!;
          product.quantity += line.quantity;
          product.salesMinor += line.proratedLinePriceWithTax;
        }
        for (const row of order.taxSummary) {
          const key = `${row.description}\u0000${row.taxRate}`;
          const tax = taxes.get(key) ?? taxes.set(key, { description: row.description, ratePercent: row.taxRate, baseMinor: 0, taxMinor: 0 }).get(key)!;
          tax.baseMinor += row.taxBase;
          tax.taxMinor += row.taxTotal;
        }
      }
    }
    if (products.size) {
      const skus = await this.connection.getRepository(ctx, ProductVariant).createQueryBuilder('v')
        .select('v.id', 'id').addSelect('v.sku', 'sku')
        .where('v.id = ANY(:ids)', { ids: [...products.values()].map(row => row.id) })
        .getRawMany<{ id: ID; sku: string }>();
      for (const { id, sku } of skus) products.get(String(id))!.sku = sku;
    }
    const sorted = [...products.values()].sort((a, b) => b.salesMinor - a.salesMinor || ascending(a.sku, b.sku)
      || ascending(a.productVariantId, b.productVariantId));
    const kept = sorted.slice(0, MAX_PRODUCTS);
    // Names only for the rows kept, in the request's language, else the channel's.
    const variants = kept.length ? await this.connection.getRepository(ctx, ProductVariant).find({
      where: { id: In(kept.map(row => row.id)) }, relations: { translations: true },
    }) : [];
    const names = new Map(variants.map(variant => [String(variant.id),
      translateEntity(variant, [ctx.languageCode, ctx.channel.defaultLanguageCode]).name]));
    return {
      products: kept.map(({ id, ...row }) => ({ ...row, name: names.get(String(id)) ?? '' })),
      productsTruncated: sorted.length > MAX_PRODUCTS,
      taxes: [...taxes.values()].sort((a, b) => a.ratePercent - b.ratePercent || ascending(a.description, b.description)),
      orderTotals, sold: sorted,
    };
  }

  /** posOrders, plus the sale's own till cashier when the query names one. */
  private posOrdersV2(ctx: RequestContext, query: SalesQueryV2, settled: 'settled' | 'unsettled' | 'notPaid' = 'settled') {
    const builder = this.posOrders(ctx, query, settled);
    return query.cashierId === undefined ? builder
      : builder.andWhere('o.customFields.tallyCashierRef = :cashierId', { cashierId: query.cashierId });
  }

  /**
   * posRefunds, plus the cashier when the query names one: the refund's own till cashier (tallyCashierRef in the refund
   * metadata, written by withTallyRefund when the refund command carried cashierRef), else its sale's tallyCashierRef,
   * as v1's register rule.
   */
  private posRefundsV2(ctx: RequestContext, query: SalesQueryV2, at: 'made' | 'observed' = 'made') {
    const builder = this.posRefunds(ctx, query, at);
    return query.cashierId === undefined ? builder : builder.andWhere(
      `COALESCE(${jsonbOf('refund.metadata')} ->> 'tallyCashierRef', sale.customFields.tallyCashierRef) = :cashierId`,
      { cashierId: query.cashierId });
  }
}
