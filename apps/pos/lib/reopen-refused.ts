import { goneLineWayOut, REOPEN_LINE_UNAVAILABLE, REOPEN_LINE_UNAVAILABLE_DISCARD, REOPEN_LINE_UNAVAILABLE_CANCEL, type Order,
  PAYMENT_IN_MOTION, REGISTER_CLOSING, REOPENABLE_CODES, ReopenRefusedOrderError, SALE_IN_TENDER, SALE_PARTLY_PAID, SALE_SAVING, type PosOrder } from '@tallyui/pos';

/** The note under a reopened line the store no longer sells: TallyUI's own text for the sale's way out. */
export function goneLineText(order: Order): string {
  return { remove: REOPEN_LINE_UNAVAILABLE, discard: REOPEN_LINE_UNAVAILABLE_DISCARD, cancel_payment: REOPEN_LINE_UNAVAILABLE_CANCEL }[goneLineWayOut(order) ?? 'remove'];
}

export function canReopen(order: PosOrder): boolean {
  return order.syncStatus === 'rejected' && REOPENABLE_CODES.includes(order.error?.code ?? '')
    && order.storeOrderId === undefined && order.reopenedAt === undefined;
}

export const REOPEN_SESSION_CLOSED_TEXT = "This sale's register session has closed, so it can't be reopened here.";
export const REOPEN_REPLACED_TEXT = 'This sale has already been sold again.';
export const REOPEN_FAILED_TEXT = "The sale couldn't be reopened. Try again.";
export const REOPEN_ALREADY_OPEN_TEXT = 'This sale is already open in the cart or waiting in Parked.';
export const REOPEN_COUPON_TEXT = "This sale's coupon no longer applies. Reopen it from Orders › This till to sell it without the coupon.";
export const REOPEN_PAID_BACK_TEXT = "This sale already paid money back to the customer or cancelled a card payment, so it can't be reopened again. Ask a manager to settle it in the store.";
/** This app has its own cart; the discard-and-pay-back button belongs to TallyUI's TenderPane. */
export const DISCARD_PAY_BACK_HINT = 'This sale was paid. Choose Checkout to discard it and pay the customer back.';
export const REOPEN_NOT_FOUND_TEXT = 'This sale is no longer on this till.';
export const REOPEN_CHANGED_TEXT = "This sale's status has changed, so it can't be reopened.";
/** `switchSale` refuses with these before it parks or resumes anything, so the sale asked for is still in Parked. */
const REFUSED_BEFORE_SWITCH: readonly string[] = [SALE_SAVING, REGISTER_CLOSING, SALE_PARTLY_PAID, PAYMENT_IN_MOTION, SALE_IN_TENDER];
export const OPEN_SALE_PARKED_SUFFIX = 'The sale is waiting in Parked.';

/** The line under the till when a sale opened from Store health, the order sheet or Orders could not come into the cart. */
export function openSaleRefusalText(refusal: string): string {
  const sentence = /[.!?]$/.test(refusal.trim()) ? refusal.trim() : `${refusal.trim()}.`;
  return REFUSED_BEFORE_SWITCH.includes(refusal) ? `${sentence} ${OPEN_SALE_PARKED_SUFFIX}` : sentence;
}
export function reopenRefusedText(error: unknown): string {
  if (!(error instanceof ReopenRefusedOrderError)) return REOPEN_FAILED_TEXT;
  if (error.reason === 'session_closed') return REOPEN_SESSION_CLOSED_TEXT;
  if (error.reason === 'already_replaced') return REOPEN_REPLACED_TEXT;
  if (error.reason === 'carried_draft_exists') return REOPEN_ALREADY_OPEN_TEXT;
  if (error.reason === 'coupon_carry_inexact') return REOPEN_COUPON_TEXT;
  if (error.reason === 'paid_back') return REOPEN_PAID_BACK_TEXT;
  if (error.reason === 'not_found') return REOPEN_NOT_FOUND_TEXT;
  if (error.reason === 'store_order' || error.reason === 'not_rejected' || error.reason === 'code_not_reopenable') return REOPEN_CHANGED_TEXT;
  return REOPEN_FAILED_TEXT;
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
