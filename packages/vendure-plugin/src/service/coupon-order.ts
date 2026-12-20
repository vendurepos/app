import type { Order, Promotion } from '@vendure/core';
import type { OrderCreatePayload } from '../vendored/commands';
import { MAX_COUPON_CODES } from './constants';
import { MAX_STRING } from './value-ranges';

export type OrderCoupon = { code: string; couponId: string; discountMinor: number; discountTaxMinor: number };

export function couponPayloadErrors(payload: OrderCreatePayload & { coupons?: unknown }, maxMoney: number): string[] {
  const { coupons } = payload;
  const display = payload.display as { coupons?: unknown } | undefined;
  if (coupons === undefined && display?.coupons === undefined) return [];
  if (coupons !== undefined && (!Array.isArray(coupons) || coupons.length > MAX_COUPON_CODES)) {
    return [`coupons: expected an array of at most ${MAX_COUPON_CODES} entries`];
  }
  const errors: string[] = [];
  const codes = new Set<string>(), folded = new Set<string>();
  const ids = new Set(payload.lines.map(line => line.clientLineId));
  const object = (value: unknown, path: string): value is Record<string, unknown> => {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) return true;
    errors.push(`${path}: expected an object`);
    return false;
  };
  const amount = (value: unknown, path: string) => {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= maxMoney) return value;
    errors.push(`${path}: expected an integer from 0 to ${maxMoney}`);
    return 0;
  };
  for (const [index, coupon] of (coupons ?? []).entries()) {
    const path = `coupons[${index}]`;
    if (!object(coupon, path)) continue;
    const { code, couponId, lines } = coupon;
    if (typeof code !== 'string' || !code.length || code.length > MAX_STRING) {
      errors.push(`${path}.code: expected a non-empty string of at most ${MAX_STRING} characters`);
    } else {
      if (folded.has(code.toLowerCase())) errors.push(`${path}.code: duplicate code`);
      folded.add(code.toLowerCase());
      codes.add(code);
    }
    if (typeof couponId !== 'string' || !couponId.length || couponId.length > 64) {
      errors.push(`${path}.couponId: expected a non-empty string of at most 64 characters`);
    }
    const net = amount(coupon.discountMinor, `${path}.discountMinor`);
    const tax = amount(coupon.discountTaxMinor, `${path}.discountTaxMinor`);
    if (lines === undefined) continue;
    if (!Array.isArray(lines) || lines.length > payload.lines.length) {
      errors.push(`${path}.lines: expected an array of at most ${payload.lines.length} entries`);
      continue;
    }
    const seen = new Set<string>();
    let netSum = 0, taxSum = 0;
    for (const [i, line] of lines.entries()) {
      const at = `${path}.lines[${i}]`;
      if (!object(line, at)) continue;
      const id = line.clientLineId;
      if (typeof id !== 'string' || !ids.has(id)) errors.push(`${at}.clientLineId: expected a payload.lines[].clientLineId`);
      else if (seen.has(id)) errors.push(`${at}.clientLineId: duplicate line id`);
      else seen.add(id);
      netSum += amount(line.discountMinor, `${at}.discountMinor`);
      taxSum += amount(line.discountTaxMinor, `${at}.discountTaxMinor`);
    }
    if (netSum !== net) errors.push(`${path}.discountMinor: expected the sum of lines[].discountMinor`);
    if (taxSum !== tax) errors.push(`${path}.discountTaxMinor: expected the sum of lines[].discountTaxMinor`);
  }
  if (display?.coupons !== undefined) {
    if (!Array.isArray(display.coupons)) return [...errors, 'display.coupons: expected an array'];
    const seen = new Set<string>();
    for (const [index, entry] of display.coupons.entries()) {
      const path = `display.coupons[${index}]`;
      if (!object(entry, path)) continue;
      const { code, amountMinor } = entry;
      if (typeof code !== 'string' || !codes.has(code)) errors.push(`${path}.code: expected a coupons[].code`);
      else if (seen.has(code)) errors.push(`${path}.code: duplicate code`);
      else seen.add(code);
      if (typeof amountMinor !== 'number' || !Number.isSafeInteger(amountMinor) || amountMinor < 0) {
        errors.push(`${path}.amountMinor: expected a non-negative safe integer`);
      }
    }
  }
  return errors;
}

export function withoutCoupons(payload: OrderCreatePayload): OrderCreatePayload {
  if (!payload.display || !Object.hasOwn(payload.display, 'coupons')) return payload;
  const { coupons, ...display } = payload.display as typeof payload.display & { coupons: unknown };
  return { ...payload, display };
}

// Vendure's adjustment is one integer in the line's tax mode. Comparing the net/tax split could refuse a paid
// sale over one rounding unit. figures_mismatch and the bridge bound still cover the order's tax.
export function couponFailures(coupons: OrderCoupon[], promotions: Promotion[], order: Order, perLine: boolean, tolerance: number) {
  const fields: Array<{ field: string; tillMinor: number; serverMinor: number }> = [];
  for (const [index, promotion] of promotions.entries()) {
    const coupon = coupons[index];
    let net = 0, gross = 0, inclusive = false, exclusive = false;
    for (const line of order.lines) {
      for (const discount of line.discounts) {
        if (discount.adjustmentSource !== promotion.getSourceId()) continue;
        if (line.listPriceIncludesTax) inclusive = true;
        else exclusive = true;
        net -= discount.amount;
        gross -= discount.amountWithTax;
      }
    }
    const serverMinor = inclusive ? gross : net;
    if (serverMinor === 0) return { invalid: coupon.code };
    const tillMinor = coupon.discountMinor + (inclusive ? coupon.discountTaxMinor : 0);
    const allowance = !inclusive || (!exclusive && perLine) ? 0 : tolerance;
    if (Math.abs(tillMinor - serverMinor) > allowance) fields.push({ field: `coupon:${coupon.code}`, tillMinor, serverMinor });
  }
  return { fields };
}
