import { useEffect, useState } from 'react';
import { buildReceiptData, receiptHold, type PosOrder, type ReceiptHold } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import type { AppT } from './app-strings';
import { toOrderStatus } from './order-detail';

/** What the live receipt offers under a hold. The notice is worded with t (9.3bs). */
export interface ReceiptActions { print: boolean; email: boolean; notice: string | null; noticePrints: boolean }
export function receiptActions(hold: ReceiptHold, t: AppT): ReceiptActions {
  switch (hold) {
    case 'print': return { print: true, email: true, notice: null, noticePrints: false };
    case 'wait': return { print: false, email: false, notice: t('vendurepos.receipt_hold.wait'), noticePrints: true };
    case 'not_paid': return { print: false, email: false, notice: t('vendurepos.receipt_hold.not_paid'), noticePrints: true };
  }
}

/** The change a completed sale gave, as its receipt's Change row has it: the order's plus each cash leg's own (H4). */
export function receiptChangeMinor(order: Parameters<typeof buildReceiptData>[0], posOrder?: Parameters<typeof buildReceiptData>[2]): number {
  return buildReceiptData(order, { storeName: '' }, posOrder).changeDueMinor;
}

/** True when a completed sale's receipt may be skipped (auto-show receipt off): nothing in it waits on the store. */
export function receiptSkippable(order: Parameters<typeof receiptHold>[0]): boolean {
  return receiptHold(order, undefined) === 'print';
}

/**
 * True when the showing receipt should be skipped now (auto-show receipt off), once per order: at once when nothing in it
 * waits on the store, or once SaleReceipt reports the store confirmed it ('print'). Never while it waits or is not paid.
 * Never while `heldForChange`: a sale that completed itself and gave change keeps its paid screen (H4).
 */
export function receiptSkipDue(order: Parameters<typeof receiptHold>[0], orderId: string, autoShow: boolean,
  skippedFor: string | null, confirmedFor: string | null, heldForChange: boolean): boolean {
  return !heldForChange && !autoShow && orderId !== skippedFor && (confirmedFor === orderId || receiptSkippable(order));
}

/** True when the receipt of `orderId` should auto-print now: an order is showing, it has not auto-printed yet, and its hold is 'print'. */
export function autoPrintDue(orderId: string | null, printedFor: string | null, hold: ReceiptHold): boolean {
  return orderId !== null && orderId !== printedFor && hold === 'print';
}

/** True for a stored order the store has not marked paid (OrderDetail's 'pending' states). */
export function storedOrderNotPaid(order: { state: string }): boolean {
  return toOrderStatus(order.state) === 'pending';
}

/** receiptHold of the showing receipt, with the stored order read live from `orders`. */
export function useReceiptHold(orders: RxCollection<PosOrder> | null, order: Parameters<typeof receiptHold>[0] | null, posOrderId: string | null): ReceiptHold {
  const [state, setState] = useState<{ id: string; stored: PosOrder | null } | null>(null);
  useEffect(() => {
    if (orders === null || posOrderId === null) return;
    const subscription = orders.findOne(posOrderId).$.subscribe((doc) => {
      setState({ id: posOrderId, stored: doc ? (doc.toJSON() as PosOrder) : null });
    });
    return () => subscription.unsubscribe();
  }, [orders, posOrderId]);
  const stored = state?.id === posOrderId ? state.stored : undefined;
  return order === null ? 'print' : receiptHold(order, stored);
}
