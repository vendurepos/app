import type { ID } from '@vendure/core';
import { TALLY_CASH_ROUNDING_SKU, TALLY_DISCOUNT_SKU, TALLY_ROUNDING_SKU } from './constants';

// #460, desk ruling 2: an order whose discounts have no line link, refunded one line at a time, is refused, never guessed.
export const REFUND_DISCOUNT_UNLINKED_MESSAGE =
  "This order's discounts were recorded before they were linked to its lines, so one line of it can't be refunded at the till. Refund everything left on the order, or refund it in Vendure.";
// #469, desk ruling 2026-11-26 (direction b): the order's negative rounding is more than what is left; refused, never spread.
export const REFUND_ROUNDING_EXCEEDS_MESSAGE =
  "This order's rounding is more than what is left to refund on it, so the rest can't be refunded at the till. Refund the rest in Vendure admin, by amount.";
// #578, desk ruling 2026-12-16: an order's rounding goes back once.
export const REFUND_ROUNDING_RETURNED_MESSAGE = "This order's cash rounding went back with an earlier refund.";

/** #578: an earlier Refund of the order that is not Failed already returned its rounding (metadata.tallyRoundingMinor, or
 * metadata.tallyCashRoundingMinor on a Refund made before tallyRoundingMinor existed). A marked-failed Refund never paid it out. */
export function roundingReturned(refunds: Array<{ state: string; metadata?: Record<string, unknown> | null }>): boolean {
  return refunds.some(({ state, metadata }) => state !== 'Failed' && [metadata?.tallyRoundingMinor, metadata?.tallyCashRoundingMinor]
    .some(minor => typeof minor === 'number' && minor !== 0));
}

type RefundLine = { id: ID; quantity: number; proratedLinePriceWithTax: number; discountQuantity: number };
type RefundOrder<L> = {
  lines: L[]; surcharges: Array<{ id: ID; sku: string; priceWithTax: number }>; customFields: { tallySnapshot?: string | null };
};

/** #1433: the part of the discount on the line's items; a cancelled item keeps its own. Not rounded, for the caller rounds once. */
const discountOn = (line: RefundLine, discount: number) => line.discountQuantity === 0 ? 0 : discount * line.quantity / line.discountQuantity;

/** #460: each line's total with tax after its till discount (a TALLY_DISCOUNT_SKU surcharge), for the refund to prorate. */
export function lineTotalsForRefund<L extends RefundLine>(order: RefundOrder<L>, payloadLines: Array<{ line: L; quantity: number }>,
  refundedOf: (line: L) => number, previousHadLines: boolean): { totals: Map<ID, number> } | { refuse: true } {
  const totals = new Map<ID, number>(order.lines.map(line => [line.id, line.proratedLinePriceWithTax]));
  const discounts = order.surcharges.filter(surcharge => surcharge.sku === TALLY_DISCOUNT_SKU);
  if (!discounts.length) return { totals };
  let links: unknown;
  try {
    links = JSON.parse(order.customFields.tallySnapshot ?? '').lineDiscounts;
  } catch { /* unparsable: unlinked */ }
  if (typeof links === 'object' && links !== null && !Array.isArray(links)) {
    // Money P2 #2: a discount no link names would refund undiscounted (an overpay), so refuse it.
    if (discounts.some(surcharge => !Object.values(links as object).some(id => String(id) === String(surcharge.id)))) return { refuse: true };
    for (const [lineId, surchargeId] of Object.entries(links)) {
      const surcharge = discounts.find(item => String(item.id) === String(surchargeId));
      if (!surcharge) return { refuse: true };
      const line = order.lines.find(item => String(item.id) === lineId);
      if (line) totals.set(line.id, line.proratedLinePriceWithTax + discountOn(line, surcharge.priceWithTax));
    }
    return { totals };
  }
  const discountSum = discounts.reduce((sum, surcharge) => sum + surcharge.priceWithTax, 0);
  if (order.lines.length === 1) return { totals: totals.set(order.lines[0].id, order.lines[0].proratedLinePriceWithTax + discountOn(order.lines[0], discountSum)) };
  const whole = !previousHadLines && order.lines.every(line => line.quantity - refundedOf(line)
    === payloadLines.filter(item => String(item.line.id) === String(line.id)).reduce((sum, item) => sum + item.quantity, 0));
  if (!whole || !payloadLines.length) return { refuse: true };
  // Everything left is refunded together, so the discounts go with the order's lines as a whole: the line part is
  // sum(proratedLinePriceWithTax) + sum(discounts). Only in this case, the whole sum sits on the refunded line with the highest id.
  const last = payloadLines.map(item => item.line)
    .sort((a, b) => String(a.id).localeCompare(String(b.id), undefined, { numeric: true })).at(-1)!;
  return { totals: totals.set(last.id, last.proratedLinePriceWithTax + discountSum) };
}

/** The refund takes everything left on the order's lines: the one gate both rounding figures below share, so they cannot drift. */
function takesEverythingLeft<L extends RefundLine>(order: Pick<RefundOrder<L>, 'lines'>,
  payloadLines: Array<{ line: L; quantity: number }>, refundedOf: (line: L) => number): boolean {
  return payloadLines.length > 0 && !order.lines.some(line => Math.max(0, line.quantity - refundedOf(line))
    !== payloadLines.filter(item => String(item.line.id) === String(line.id)).reduce((sum, item) => sum + item.quantity, 0));
}

/** Money P2 #2: the order's TALLY_ROUNDING_SKU bridge and TALLY_CASH_ROUNDING_SKU cash rounding both go with the refund that takes
 * everything left on its lines unless already returned (TallyUI ADR-094, #578); else 0. */
export function roundingForRefund<L extends RefundLine>(order: Pick<RefundOrder<L>, 'lines' | 'surcharges'>,
  payloadLines: Array<{ line: L; quantity: number }>, refundedOf: (line: L) => number, returned: boolean): number {
  if (returned || !takesEverythingLeft(order, payloadLines, refundedOf)) return 0;
  return order.surcharges.filter(surcharge => surcharge.sku === TALLY_ROUNDING_SKU || surcharge.sku === TALLY_CASH_ROUNDING_SKU)
    .reduce((sum, surcharge) => sum + surcharge.priceWithTax, 0);
}

/** TallyUI ADR-094: the cash rounding part of roundingForRefund alone (never the TALLY_ROUNDING_SKU bridge), which the refund
 * records as metadata.tallyCashRoundingMinor for the v4 sales report; 0 if already returned. */
export function cashRoundingForRefund<L extends RefundLine>(order: Pick<RefundOrder<L>, 'lines' | 'surcharges'>,
  payloadLines: Array<{ line: L; quantity: number }>, refundedOf: (line: L) => number, returned: boolean): number {
  if (returned || !takesEverythingLeft(order, payloadLines, refundedOf)) return 0;
  return saleCashRoundingMinor(order);
}

export function saleCashRoundingMinor(order: Pick<RefundOrder<RefundLine>, 'surcharges'>): number {
  return order.surcharges.filter(surcharge => surcharge.sku === TALLY_CASH_ROUNDING_SKU)
    .reduce((sum, surcharge) => sum + surcharge.priceWithTax, 0);
}

/** order.refund v2 (TallyUI ADR-080 amendment 4, ADR 0009 item 6): why the till's cashRoundingMinor is refused, else undefined.
 * saleMinor is saleCashRoundingMinor(order); refundMinor is what cashRoundingForRefund gives this refund. */
export function cashRoundingRefusal(requestedMinor: number, saleMinor: number, refundMinor: number, returned = false):
  { message: string; expectedRoundingMinor: number } | undefined {
  if (requestedMinor === refundMinor) return undefined;
  if (saleMinor === 0) return { message: 'This sale took no cash rounding to hand back.', expectedRoundingMinor: 0 };
  if (refundMinor === 0 && returned) return { message: REFUND_ROUNDING_RETURNED_MESSAGE, expectedRoundingMinor: 0 };
  if (refundMinor === 0) return {
    message: "The cash rounding goes back only on the refund that takes every line's remaining quantity.", expectedRoundingMinor: 0,
  };
  return { message: "The cash rounding differs from the sale's.", expectedRoundingMinor: refundMinor };
}
