import { toIsoMinor, type VendureMoneyUnits } from '@tallyui/connector-vendure';
import { minorUnitDigits, type SyncContext } from '@tallyui/core';
import {
  createStorePricedDiscountCodes, lineGrossMinor, MICROS_PER_MINOR, roundMicrosToMinor, saleLogger, taxMicros,
  type Order, type SaleDiscountCodes, type StorePricedAccepted, type StorePricedCoupon,
} from '@tallyui/pos';
import type { AppT } from './app-strings';
import { couponRefusedByFee } from './coupon-fee';

export const COUPON_PRICING_TIMEOUT_MS = 20_000;
export type CouponPricingInputs = { context: SyncContext; units: VendureMoneyUnits | null; t: AppT };
export type CouponPricingRequest = {
  currency: string;
  pricesIncludeTax: boolean;
  customer?: { customerId: string };
  codes: readonly string[];
  lines: {
    clientLineId: string;
    variantId?: string;
    custom?: { name: string; sku?: string; taxStatus: 'taxable' | 'none'; taxClass?: string };
    quantity: number;
    unitPriceMinor: number;
    taxInclusive: boolean;
    discountMinor?: number;
  }[];
};

function exactMinor(amount: number, from: number, to: number): number {
  if (from === to) return amount;
  const converted = toIsoMinor(amount, from, to);
  if (toIsoMinor(converted, to, from) !== amount) throw new RangeError('Inexact money conversion');
  return converted;
}

/** The body of POST /tally/v1/coupons/price for this sale, in the store's money units. */
export function couponPricingRequest(codes: readonly string[], order: Order, units: Pick<VendureMoneyUnits, 'precision'>): CouponPricingRequest {
  const exponent = minorUnitDigits(order.currency);
  const customerId = order.customer?.id;
  return {
    currency: order.currency, pricesIncludeTax: order.pricesIncludeTax, codes,
    ...(typeof customerId === 'string' && customerId.length > 0 && customerId.length <= 64 ? { customer: { customerId } } : {}),
    lines: order.lineItems.map(line => {
      let discount = line.discountMinor;
      if (line.taxInclusive && discount > 0) {
        const gross = lineGrossMinor(line.unitPriceMinor, line.quantity);
        const ratePpm = line.taxLines.reduce((sum, tax) => sum + tax.ratePpm, 0);
        discount = roundMicrosToMinor(BigInt(discount) * MICROS_PER_MINOR
          - taxMicros(gross, ratePpm, true) + taxMicros(gross - discount, ratePpm, true));
      }
      return {
        clientLineId: line.id,
        ...(line.custom ? { custom: {
          name: line.name, ...(line.sku ? { sku: line.sku } : {}), taxStatus: line.taxStatus ?? 'taxable',
          ...(line.taxClass !== undefined ? { taxClass: line.taxClass } : {}),
        } } : { variantId: line.variantId ?? line.productId }),
        quantity: line.quantity, unitPriceMinor: exactMinor(line.unitPriceMinor, exponent, units.precision), taxInclusive: line.taxInclusive,
        ...(discount > 0 ? { discountMinor: exactMinor(discount, exponent, units.precision) } : {}),
      };
    }),
  };
}

/** The store's own coupon codes for useSale. `inputs` is read at each call, so a new sign-in or late settings are used. */
export function createTillDiscountCodes(inputs: () => CouponPricingInputs): SaleDiscountCodes<StorePricedAccepted> {
  const storeCodes = createStorePricedDiscountCodes({
    async price(codes, { order }) {
      const { context, units, t } = inputs();
      const feeRefusal = couponRefusedByFee(order, t);
      if (feeRefusal !== null) return { refusal: feeRefusal };
      if (!units) throw new Error('Store money units unavailable');
      let request: CouponPricingRequest;
      try {
        request = couponPricingRequest(codes, order, units);
      } catch (error) {
        if (!(error instanceof RangeError)) throw error;
        return { refusal: t('vendurepos.coupon_pricing.sale_unsupported') };
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), COUPON_PRICING_TIMEOUT_MS);
      try {
        const response = await fetch(`${context.baseUrl}/tally/v1/coupons/price`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers },
          body: JSON.stringify(request), signal: controller.signal,
        });
        if (response.status === 400) return { refusal: t('vendurepos.coupon_pricing.sale_unsupported') };
        if (response.status !== 200) throw new Error('Coupon pricing failed');
        const body = await response.text();
        let priced: Record<string, StorePricedCoupon>;
        try {
          let refusal: unknown;
          ({ refusal, priced } = JSON.parse(body));
          if (typeof refusal === 'string' && refusal.length > 0) return { refusal };
          if (!priced || typeof priced !== 'object' || Array.isArray(priced)) throw new Error('Invalid coupon prices');
          for (const code of codes) {
            if (!Object.hasOwn(priced, code)) throw new Error('Missing coupon');
            const { couponId, lines } = priced[code];
            if (typeof couponId !== 'string' || !couponId || !Array.isArray(lines)) throw new Error('Invalid coupon');
            const remaining = new Set(request.lines.map(line => line.clientLineId));
            for (const { lineId, amountMinor } of lines) {
              if (!remaining.delete(lineId) || !Number.isSafeInteger(amountMinor) || amountMinor < 0) throw new Error('Invalid coupon line');
            }
          }
        } catch (error) {
          const reason = error instanceof Error && !(error instanceof SyntaxError) ? error.message : 'Not JSON';
          saleLogger.warn('unreadable coupon price answer', { orderId: order.id, error: reason });
          const code = codes.at(-1)!;
          return { refusal: t('vendurepos.coupon_pricing.unreadable', { code }), transient: true };
        }
        const result = new Map<string, StorePricedCoupon>();
        const exponent = minorUnitDigits(order.currency);
        for (const code of codes) {
          const { couponId, lines } = priced[code];
          try {
            result.set(code, { couponId, lines: lines.map(({ lineId, amountMinor }) =>
              ({ lineId, amountMinor: exactMinor(amountMinor, units.precision, exponent) })) });
          } catch (error) {
            if (!(error instanceof RangeError)) throw error;
            // Rounding would make the store refuse the sale after it is paid.
            return { refusal: t('vendurepos.coupon_pricing.amount_unsupported', { code }) };
          }
        }
        const totals = new Map<string, { amount: number; code: string }>();
        for (const [code, coupon] of result) {
          for (const { lineId, amountMinor } of coupon.lines) {
            if (amountMinor > 0) totals.set(lineId, { amount: (totals.get(lineId)?.amount ?? 0) + amountMinor, code });
          }
        }
        for (const line of order.lineItems) {
          const total = totals.get(line.id);
          if (total && total.amount > lineGrossMinor(line.unitPriceMinor, line.quantity) - line.discountMinor) {
            return { refusal: t('vendurepos.coupon_pricing.exceeds_line', { code: total.code }) };
          }
        }
        return { priced: result };
      } finally {
        clearTimeout(timer);
      }
    },
  });
  return { ...storeCodes, check: (_code, _found, state) => couponRefusedByFee(state.order, inputs().t) };
}
