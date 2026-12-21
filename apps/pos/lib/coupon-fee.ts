import type { Order } from '@tallyui/pos';
import type { AppT } from './app-strings';

type FeeCouponOrder = Pick<Order, 'fees' | 'coupons'>;

// The store counts fees in a whole-order coupon, but the till's price request has none (vendurepos/app#1214).
export function couponRefusedByFee(order: FeeCouponOrder, t: AppT): string | null {
  return order.fees?.length ? t('vendurepos.coupon_fee.coupon_refused') : null;
}

export function feeRefusedByCoupon(order: FeeCouponOrder, t: AppT): string | null {
  return order.coupons?.some(coupon => !coupon.carried) ? t('vendurepos.coupon_fee.fee_refused') : null;
}

export function feeCouponBlock(order: FeeCouponOrder, t: AppT): string | null {
  return order.fees?.length && order.coupons?.some(coupon => !coupon.carried) ? t('vendurepos.coupon_fee.block') : null;
}
