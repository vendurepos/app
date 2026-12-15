import type { Order } from '@vendure/core';
import type { OrderCreatePayload } from '../vendored/commands';
import { currencyDecimals } from '../vendored/money';
import { roundHalfAwayFromZero } from './rounding';

/** #911 (desk ruling 2026-12-15): raw units per ISO minor unit, floored at one for rounding allowances. */
export function isoResolutionFactor(precision: number, currency: string): number {
  return 10 ** Math.max(0, precision - currencyDecimals(currency));
}

/** #911 cutover P1: round an absolute raw variance half away from zero to whole currency minor units. */
export function isoRoundMinor(minor: number, factor: number): number {
  const remainder = minor % factor;
  return 2 * remainder >= factor ? minor - remainder + factor : minor - remainder;
}

/** The smallest bound, in minor units, whatever the line count. */
export const BRIDGE_FLOOR_MINOR = 2;

/**
 * Money P3 #7 (Front desk ruling, 2026-11-23): the largest rounding bridge order.create accepts, in minor units:
 * max(2, one per order line). Unlike per-rate T (rateToleranceMinor), this bound keeps the saved order's count: product lines (custom items
 * included), surcharges (POS discounts and fees) and shipping lines, counted before the bridge's own surcharge exists.
 * Cash rounding is not part of the bridge (cashRoundings), so it never counts against this bound.
 */
export function bridgeBoundMinor(order: Pick<Order, 'lines' | 'surcharges' | 'shippingLines'>): number {
  return Math.max(BRIDGE_FLOOR_MINOR, order.lines.length + order.surcharges.length + order.shippingLines.length);
}

/** Per-rate tolerance T = ⌈(payload lines + fees + shipping rows + payload lines with discountMinor > 0) / 2⌉ minor units.
 * Each discounted line becomes one taxed TALLY-DISCOUNT surcharge with its own Vendure rounding, so it counts as a row.
 * Only payload rows count: the bridge and Vendure's always-present shipping line never widen T (Front desk ruling, 2026-11-26).
 */
export function rateToleranceMinor(payload: Pick<OrderCreatePayload, 'lines' | 'fees' | 'shipping'>): number {
  const rows = payload.lines.length + (payload.fees?.length ?? 0) + (payload.shipping?.length ?? 0)
    + payload.lines.filter(line => (line.discountMinor ?? 0) > 0).length;
  return Number(roundHalfAwayFromZero(BigInt(rows), 2n));
}
