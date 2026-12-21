import { expect, it } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { couponRefusedByFee, feeCouponBlock, feeRefusedByCoupon } from './coupon-fee';

const fees = [{ id: 'f', name: 'Fee', amountMinor: 10, netMinor: 10, taxStatus: 'none' as const, taxLines: [], taxMicros: '0' }];
const coupon = { code: 'new', couponId: '1', discountMinor: 5, discountTaxMinor: 0 };
const carried = { ...coupon, code: 'old', couponId: '2', carried: true as const };
const noCoupon = 'Remove the fee from this sale to use a coupon';
const noFee = 'Remove the coupon from this sale to add a fee.';
const blocked = 'Remove the fee or the coupon from this sale to take payment.';

it.each([
  { name: 'neither', order: {}, expected: [null, null, null] },
  { name: 'empty arrays', order: { fees: [], coupons: [] }, expected: [null, null, null] },
  { name: 'fee only', order: { fees }, expected: [noCoupon, null, null] },
  { name: 'coupon only', order: { coupons: [coupon] }, expected: [null, noFee, null] },
  { name: 'both', order: { fees, coupons: [coupon] }, expected: [noCoupon, noFee, blocked] },
  { name: 'fee and carried coupon', order: { fees, coupons: [carried] }, expected: [noCoupon, null, null] },
  { name: 'fee and both kinds of coupon', order: { fees, coupons: [carried, coupon] }, expected: [noCoupon, noFee, blocked] },
])('$name', ({ order, expected }) => {
  expect([couponRefusedByFee(order, englishT), feeRefusedByCoupon(order, englishT), feeCouponBlock(order, englishT)]).toEqual(expected);
});
