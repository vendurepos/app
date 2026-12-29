import { ID, idsAreEqual, Order, OrderLine, Payment, Refund, RequestContext, TransactionalConnection } from '@vendure/core';
import { In } from 'typeorm';
import { isTallyStripePayment } from './stripe-marker';

export type RefundRequest = {
  paymentId: ID; amount?: number | null; lines?: Array<{ orderLineId: ID; quantity: number }> | null;
  shipping?: number | null; adjustment?: number | null;
};

export const ENTER_REFUND_AMOUNT = 'Nothing was paid back. Enter the amount of each refund and try again.';
/** Vendure's own states of a payment that took no money. Vendure refunds such a payment all the same. */
const TOOK_NOTHING = ['Created', 'Authorized', 'Declined', 'Error', 'Cancelled'];

/** #1399: why these refunds would stop after one of them is paid, or undefined. Called with the order locked. */
export async function refundStop(
  connection: TransactionalConnection, ctx: RequestContext, orderId: ID, refunds: RefundRequest[],
  change: 'modifyOrder' | 'refundOrder', surcharges: Array<{ price: number }> | null | undefined,
  tryCardLock: (payment: Payment) => Promise<boolean>, money: (minor: number, currency: string) => string,
): Promise<string | undefined> {
  // Never name an amount from an order outside the request's channel.
  const order = await connection.getRepository(ctx, Order).findOne({ where: { id: orderId, channels: { id: ctx.channelId } }, relations: ['payments', 'surcharges'] });
  if (!order || (change === 'modifyOrder' && order.state !== 'Modifying')) return undefined;

  const cards = order.payments.filter(isTallyStripePayment).sort((a, b) => a.transactionId < b.transactionId ? -1 : 1);
  for (const card of cards) {
    if (!await tryCardLock(card)) return 'Another change to a card payment of this order is running. Nothing was paid back. Reload the order and try again.';
  }
  // A card's refunds can change until we hold its lock.
  const recorded = await connection.getRepository(ctx, Refund).findBy({ paymentId: In(order.payments.map(p => p.id)) });
  if (refunds.some(r => [r.amount, r.shipping, r.adjustment].some(value => value != null && !Number.isInteger(value)))) {
    return "Nothing was paid back. An amount of this refund is not a whole number of the currency's smallest unit. Correct it and try again.";
  }
  if (refunds.length > 1 && refunds.some(r => r.amount != null && r.amount < 0)) {
    return 'Nothing was paid back. An amount of this refund is below zero. Correct it and try again.';
  }
  if (refunds.some(r => !order.payments.some(p => idsAreEqual(p.id, r.paymentId)))) {
    return 'Nothing was paid back. A payment of this refund does not belong to this order. Reload the order and try again.';
  }
  const lineIds = change === 'refundOrder' ? refunds.flatMap(r => (r.lines ?? []).map(line => line.orderLineId)) : [];
  const lines = lineIds.length ? await connection.getRepository(ctx, OrderLine).find({ where: { id: In(lineIds) }, relations: ['order'] }) : [];
  if (lineIds.some(id => !lines.some(line => idsAreEqual(line.id, id)))) {
    return 'Nothing was paid back. An item of this refund does not exist. Reload the order and try again.';
  }
  if (lines.some(line => !idsAreEqual(line.order.id, orderId))) return undefined;

  const payments = order.payments.map(p => ({
    id: p.id, amount: p.amount, refunded: recorded.filter(r => idsAreEqual(r.paymentId, p.id) && r.state !== 'Failed').reduce((sum, r) => sum + r.total, 0),
    // The till's own card handler answers Failed for such a payment, which stops nothing.
    tookNothing: TOOK_NOTHING.includes(p.state) && !isTallyStripePayment(p),
  }));
  if (change === 'modifyOrder' && refunds.some(r => !r.amount)) {
    // Vendure pays the fall in price, if there is one. On ENTER_REFUND_AMOUNT the caller finds out whether the price falls.
    if (refunds.length !== 1 || surcharges?.some(s => s.price < 0) || order.surcharges.some(s => s.listPrice < 0)
      || payments.some(p => p.tookNothing && p.refunded < p.amount) || payments.reduce((sum, p) => sum + (p.amount - p.refunded), 0) < order.totalWithTax) {
      return ENTER_REFUND_AMOUNT;
    }
    return undefined;
  }
  return simulateRefunds(payments, refunds, lines, change, minor => money(minor, order.currencyCode));
}

/** Vendure PaymentService.createRefund and getRefundAmount, carrying each payout into the next refund. */
export function simulateRefunds(
  payments: Array<{ id: ID; amount: number; refunded: number; tookNothing: boolean }>, refunds: RefundRequest[], lines: OrderLine[],
  change: 'modifyOrder' | 'refundOrder', money: (minor: number) => string,
): string | undefined {
  const running = payments.map(p => ({ ...p }));
  for (const input of refunds) {
    if (input.amount) {
      const selected = running.find(p => idsAreEqual(p.id, input.paymentId))!;
      const refundable = selected.amount - selected.refunded;
      if (refundable < input.amount) {
        if (change === 'refundOrder') return undefined; // Vendure returns REFUND_AMOUNT_ERROR before paying.
        return `Nothing was paid back. A refund of ${money(input.amount)} is more than the ${money(refundable)} its payment has left. Correct the amounts and try again.`;
      }
    }
    const refundablePayments = running.filter(p => p.refunded < p.amount);
    const total = input.amount || (input.lines ?? []).reduce((sum, { orderLineId, quantity }) => {
      const line = lines.find(l => idsAreEqual(l.id, orderLineId))!;
      return sum + (0 < line.orderPlacedQuantity ? quantity * line.proratedUnitPriceWithTax : 0);
    }, 0) + (input.shipping ?? 0) + (input.adjustment ?? 0);
    const refundMax = running.reduce((sum, p) => sum + (p.amount - p.refunded), 0);
    let outstanding = Math.min(total, refundMax);
    const refundedPaymentIds: ID[] = [];
    let created = 0;
    do {
      const payment = (refundedPaymentIds.length === 0 && refundablePayments.find(p => idsAreEqual(p.id, input.paymentId)))
        || refundablePayments.find(p => !refundedPaymentIds.includes(p.id));
      // Vendure can give its own answer when this refund has paid nothing yet.
      if (!payment && change === 'refundOrder' && created === 0) return undefined;
      if (!payment) return 'Nothing was paid back. The payments of this order have too little left for this refund. Reload the order and enter a lower amount.';
      if (payment.tookNothing && (refunds.length > 1 || refundedPaymentIds.length > 0)) {
        return 'Nothing was paid back. A part of this refund would go to a payment that took no money. Reload the order and enter an amount for each payment.';
      }
      const constrainedTotal = Math.min(payment.amount - payment.refunded, outstanding);
      payment.refunded += constrainedTotal;
      created += constrainedTotal;
      refundedPaymentIds.push(payment.id);
      outstanding = total - created;
    } while (0 < outstanding);
  }
  return undefined;
}
