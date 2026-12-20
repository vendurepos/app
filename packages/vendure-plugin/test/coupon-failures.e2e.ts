import type { Order, Promotion } from '@vendure/core';
import { describe, expect, it } from 'vitest';
import { couponFailures, type OrderCoupon } from '../src/service/coupon-order';

describe('couponFailures', () => {
  const promotion = { getSourceId: () => 'PROMOTION:1' } as unknown as Promotion;
  const inclusive = {
    listPriceIncludesTax: true,
    discounts: [{ adjustmentSource: 'PROMOTION:1', amount: -83, amountWithTax: -100 }],
  };
  const inclusiveOrder = { lines: [inclusive] } as unknown as Order;

  it('an inclusive sale is bridged one unit off when tax is not rounded per line', () => {
    const coupon = { code: 'TEN', discountMinor: 84, discountTaxMinor: 17 } as unknown as OrderCoupon;
    expect(couponFailures([coupon], [promotion], inclusiveOrder, false, 1)).toEqual({ fields: [] });
  });

  it('an inclusive sale is refused two units off when tax is not rounded per line', () => {
    const coupon = { code: 'TEN', discountMinor: 85, discountTaxMinor: 17 } as unknown as OrderCoupon;
    expect(couponFailures([coupon], [promotion], inclusiveOrder, false, 1)).toEqual({
      fields: [{ field: 'coupon:TEN', tillMinor: 102, serverMinor: 100 }],
    });
  });

  it('a mixed sale is bridged one unit off even when tax is rounded per line', () => {
    const exclusive = {
      listPriceIncludesTax: false,
      discounts: [{ adjustmentSource: 'PROMOTION:1', amount: -50, amountWithTax: -60 }],
    };
    const order = { lines: [inclusive, exclusive] } as unknown as Order;
    const coupon = { code: 'TEN', discountMinor: 134, discountTaxMinor: 27 } as unknown as OrderCoupon;
    expect(couponFailures([coupon], [promotion], order, true, 1)).toEqual({ fields: [] });
  });

  it('an inclusive sale is refused one unit off when tax is rounded per line', () => {
    const coupon = { code: 'TEN', discountMinor: 84, discountTaxMinor: 17 } as unknown as OrderCoupon;
    expect(couponFailures([coupon], [promotion], inclusiveOrder, true, 1)).toEqual({
      fields: [{ field: 'coupon:TEN', tillMinor: 101, serverMinor: 100 }],
    });
  });
});
