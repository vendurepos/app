import { REOPENABLE_CODES, ReopenRefusedOrderError, type PosOrder } from '@tallyui/pos';

export function canReopen(order: PosOrder): boolean {
  return order.syncStatus === 'rejected' && REOPENABLE_CODES.includes(order.error?.code ?? '')
    && order.storeOrderId === undefined && order.reopenedAt === undefined;
}

export const REOPEN_SESSION_CLOSED_TEXT = "This sale's register session has closed, so it can't be reopened here.";
export const REOPEN_REPLACED_TEXT = 'This sale has already been sold again.';
export const REOPEN_FAILED_TEXT = "The sale couldn't be reopened. Try again.";

export function reopenRefusedText(error: unknown): string {
  if (!(error instanceof ReopenRefusedOrderError)) return REOPEN_FAILED_TEXT;
  if (error.reason === 'session_closed') return REOPEN_SESSION_CLOSED_TEXT;
  if (error.reason === 'already_replaced') return REOPEN_REPLACED_TEXT;
  return `This sale can't be reopened here (${error.reason}).`;
}

export function taxClassLookup(products: readonly unknown[], getTaxClass: ((doc: any, variantId?: string) => string | undefined) | undefined): (productId: string, variantId?: string) => string | undefined {
  return (productId, variantId) => {
    const doc = products.find(product => (product as { id: string }).id === productId);
    return doc === undefined ? undefined : getTaxClass?.(doc, variantId);
  };
}
