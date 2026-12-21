import { buildReceiptData, couponPricingBasis, createOrderBuilder } from '@tallyui/pos';
import { expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { lineDiscountLabel } from './line-discount-label';

vi.mock('@tallyui/components', () => ({ discountLabel: ({ value }: { value: number }) => `${value}%` }));

it('labels carried coupons after a line discount and on a line with no discount of its own', () => {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { getTaxRatePpm: () => 190_000, pricesIncludeTax: false } });
  builder.addLine({ id: 'a', productId: 'mug', name: 'Mug', unitPrice: { amount: 800, currency: 'EUR' } });
  builder.addLine({ id: 'b', productId: 'cup', name: 'Cup', unitPrice: { amount: 500, currency: 'EUR' } });
  builder.applyLineDiscount('a', { type: 'percentage', value: 10 });
  builder.setCoupons(['welcome10'], {
    kind: 'store-priced', carried: true, basis: couponPricingBasis(builder.getSnapshot()),
    priced: new Map([['welcome10', { couponId: 'promo', lines: [{ lineId: 'a', amountMinor: 72 }, { lineId: 'b', amountMinor: 50 }] }]]),
  });
  const order = builder.getSnapshot();
  const label = lineDiscountLabel(order, buildReceiptData(order, { storeName: 'Store' }), englishT);
  expect(label(0, 0)).toBe('10% off');
  expect(label(0, 1)).toBe('coupon welcome10 not accepted at send');
  expect(label(1, 0)).toBe('coupon welcome10 not accepted at send');
});
