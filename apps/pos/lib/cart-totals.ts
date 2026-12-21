import { taxedLinesFor, taxLinesByRate, type Order } from '@tallyui/pos';
import type { AppT } from './app-strings';

export function discountRows(display: Pick<Order['display'], 'discountMinor' | 'coupons'>): {
  coupons: { code: string; amountMinor: number }[]; discountMinor: number;
} {
  const coupons = display.coupons ?? [];
  const couponMinor = coupons.reduce((sum, coupon) => sum + coupon.amountMinor, 0);
  return { coupons, discountMinor: Math.max(0, display.discountMinor - couponMinor) };
}

/** A tax rate's testID key: its code and percentage, "incl. " first in an inclusive store. An id, never shown; a rate with no code is keyed `rate`. */
export function taxRowKey(taxInclusive: boolean, code: string | undefined, ratePpm: number): string {
  return `${taxInclusive ? 'incl. ' : ''}${code ?? 'rate'} ${ratePpm / 10_000}%`;
}
/** A tax rate's name as the cart and the receipt show it: the store's rate code and percentage, or the catalogue's for a rate with no code. */
export function taxRateName(code: string | undefined, ratePpm: number, t: AppT): string {
  return code === undefined ? t('vendurepos.cart_totals.unnamed_rate', { rate: ratePpm / 10_000 }) : `${code} ${ratePpm / 10_000}%`;
}

/**
 * The cart's figures: the order's display totals (TallyUI ADR-063) and its tax by rate, named by the store's rate: `label`
 * as the rate's testID has it, `name` as the row under Tax reads it.
 */
export function cartTotals(order: Order, t: AppT) {
  const { subtotalMinor, taxMinor, totalMinor, taxInclusive } = order.display;
  // A tax-exempt sale: TallyUI's Cart shows one exempt row instead of the rate breakdown.
  if (order.taxExempt === true) return { subtotalMinor, taxMinor, totalMinor, taxLabel: t('vendurepos.cart_totals.tax_exempt'), taxRows: [] };
  // Each line and charge in the mode its tax was rounded in (a charge in its own, else the order's): TallyUI's rule (ADR-065).
  const taxedLines = taxedLinesFor(order.lineItems, [...(order.fees ?? []), ...(order.shipping ?? [])], order.pricesIncludeTax, order.taxRounding);
  const taxRows = taxLinesByRate(taxedLines, order.taxMinor, undefined, order.taxRounding).map(({ code, ratePpm, amountMinor }) => ({
    label: taxRowKey(taxInclusive, code, ratePpm), name: taxRateName(code, ratePpm, t), amountMinor,
  }));
  return { subtotalMinor, taxMinor, totalMinor, taxLabel: taxInclusive ? t('vendurepos.cart_totals.tax_inclusive') : t('vendurepos.cart_totals.tax'), taxRows };
}

/**
 * The store's tax categories, offered as ChargeForm's tax classes. The till's tax context and the plugin resolve
 * the id (ADR 0005 point 4). Leave out `default`: "No class" already means the default category.
 */
export function chargeTaxClasses(taxRateCodes: Record<string, string> | undefined): { id: string; label: string }[] {
  return Object.entries(taxRateCodes ?? {}).filter(([id]) => id !== 'default').map(([id, label]) => ({ id, label }));
}

export function cartItemCount(order: Order): number {
  return order.lineItems.reduce((sum, line) => sum + line.quantity, 0);
}

/** The narrow layout's Cart tab: the item count (the sum of quantities) and the total, formatted as the cart formats it. */
export function cartTabLabel(order: Order, format: (money: { amount: number; currency: string }) => string, t: AppT): string {
  const count = cartItemCount(order);
  return t('vendurepos.cart_totals.tab', { count, total: format({ amount: order.display.totalMinor, currency: order.currency }) });
}
