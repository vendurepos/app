import { goneLineWayOut, REOPEN_LINE_UNAVAILABLE, REOPEN_LINE_UNAVAILABLE_DISCARD, REOPEN_LINE_UNAVAILABLE_CANCEL, type Order,
  PARTIAL_UNRESOLVED,
  PAYMENT_IN_MOTION, REGISTER_CLOSING, REOPENABLE_CODES, ReopenRefusedOrderError, SALE_IN_TENDER, SALE_PARTLY_PAID, SALE_SAVING, type PosOrder } from '@tallyui/pos';
import type { AppT } from './app-strings';

/** TallyUI's refusal constant for the note under a reopened line the store no longer sells, by the sale's way out; render it through saleErrorText. */
export function goneLineText(order: Order): string {
  return { remove: REOPEN_LINE_UNAVAILABLE, discard: REOPEN_LINE_UNAVAILABLE_DISCARD, cancel_payment: REOPEN_LINE_UNAVAILABLE_CANCEL }[goneLineWayOut(order) ?? 'remove'];
}

export function canReopen(order: PosOrder): boolean {
  return order.syncStatus === 'rejected' && REOPENABLE_CODES.includes(order.error?.code ?? '')
    && order.storeOrderId === undefined && order.reopenedAt === undefined;
}

/** `switchSale` refuses with these before it parks or resumes anything, so the sale asked for is still in Parked.
 * The finished-elsewhere messages tell the cashier to park this sale. Adding "The sale is waiting in Parked." would imply that was done. */
const REFUSED_BEFORE_SWITCH: readonly string[] = [
  SALE_SAVING, REGISTER_CLOSING, SALE_PARTLY_PAID, PAYMENT_IN_MOTION, SALE_IN_TENDER, PARTIAL_UNRESOLVED,
  'Finish or cancel the payment before parking the sale', // TallyUI exports no constant for this refusal.
];

/** The line under the till when a sale opened from Store health, the order sheet or Orders could not come into the cart, with the refusal shown through TallyUI's own translation. */
export function openSaleRefusalText(refusal: string, t: AppT, saleText: (refusal: string) => string): string {
  const translated = saleText(refusal).trim();
  const sentence = /[.!?]$/.test(translated) ? translated : `${translated}.`;
  return REFUSED_BEFORE_SWITCH.includes(refusal) ? t('vendurepos.reopen.open_sale_parked', { refusal: sentence }) : sentence;
}
export function reopenRefusedText(error: unknown, t: AppT): string {
  if (!(error instanceof ReopenRefusedOrderError)) return t('vendurepos.reopen.failed');
  if (error.reason === 'session_closed') return t('vendurepos.reopen.session_closed');
  if (error.reason === 'already_replaced') return t('vendurepos.reopen.replaced');
  if (error.reason === 'carried_draft_exists') return t('vendurepos.reopen.already_open');
  if (error.reason === 'open_in_cart') return t('vendurepos.reopen.open_in_cart');
  if (error.reason === 'coupon_carry_inexact') return t('vendurepos.reopen.coupon');
  if (error.reason === 'paid_back') return t('vendurepos.reopen.paid_back');
  if (error.reason === 'not_found') return t('vendurepos.reopen.not_found');
  if (error.reason === 'store_order' || error.reason === 'not_rejected' || error.reason === 'code_not_reopenable') return t('vendurepos.reopen.changed');
  if (error.reason === 'discarded_draft') return t('vendurepos.reopen.discarded');
  if (error.reason === 'returned_line') return t('vendurepos.reopen.returned_line');
  // A reason TallyUI adds later fails typecheck here until it has its own text.
  error.reason satisfies never;
  return t('vendurepos.reopen.failed');
}

export function taxClassLookup(products: readonly unknown[], getTaxClass: ((doc: any, variantId?: string) => string | undefined) | undefined): (productId: string, variantId?: string) => string | undefined {
  return (productId, variantId) => {
    const doc = products.find(product => (product as { id: string }).id === productId);
    return doc === undefined ? undefined : getTaxClass?.(doc, variantId);
  };
}

/** Answers TallyUI's variantGone and stays false until the catalogue has synced. */
export function variantGoneLookup(products: readonly unknown[], loaded: boolean): (productId: string, variantId?: string) => boolean {
  return (productId, variantId) => {
    if (!loaded) return false;
    const doc = products.find(product => (product as { id: string }).id === productId) as
      { enabled?: boolean; variants?: { id: string | number; enabled?: boolean }[] } | undefined;
    if (!doc || doc.enabled === false) return true;
    if (variantId === undefined) return false;
    const variant = doc.variants?.find(item => String(item.id) === variantId);
    return !variant || variant.enabled === false;
  };
}

/** useSale's variantGone (TallyUI 6.18.0, #1899): undefined until the catalogue has loaded, then variantGoneLookup,
 * which answers false only for a variant the loaded catalogue sells (true when unsure, as useSale asks). */
export function saleVariantGone(products: readonly unknown[] | null): ((productId: string, variantId?: string) => boolean) | undefined {
  return products === null ? undefined : variantGoneLookup(products, true);
}
