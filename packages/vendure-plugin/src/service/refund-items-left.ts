import { Allocation, OrderLine, OrderModificationLine, Refund, RefundLine, type ID, type Payment, type RequestContext, type TransactionalConnection, type Type } from '@vendure/core';
import { In, Not } from 'typeorm';

/**
 * #1391: the refusal of a dashboard refund that names more of an order line than is left to refund, or undefined.
 * Call it under the lock that a till refund of the order takes too, never for the till's own refund.
 * A Failed refund paid nothing, so it does not count, and one marked failed neither, for this is how the admin pays the customer after all.
 * But a till refund over several payments names its items on its first part only: they count until every part has Failed.
 */
export async function refundItemsExceeded(
  connection: TransactionalConnection, ctx: RequestContext, payment: Payment, orderId: ID, named: Array<{ orderLineId: ID; quantity: number }> | null | undefined,
): Promise<string | undefined> {
  if (!named?.length) return undefined;
  const ids = [...new Set(named.map(line => line.orderLineId))];
  // Read history first so a cancellation between reads can only undercount.
  const history = connection.rawConnection.getMetadata('OrderHistoryEntry').target as Type<{
    order: { id: ID }; type: string; data: { lines?: Array<{ orderLineId: ID; quantity: number }> };
  }>;
  const cancellations = await connection.getRepository(ctx, history).find({ where: { order: { id: orderId }, type: 'ORDER_CANCELLATION' } });
  const lines = await connection.getRepository(ctx, OrderLine).find({ where: { id: In(ids) }, relations: { productVariant: true } });
  const modifications = await connection.getRepository(ctx, OrderModificationLine).find({ where: { orderLineId: In(ids) } });
  const raised = modifications.filter(row => row.quantity > 0);
  const allocated = (await connection.getRepository(ctx, Allocation).find({
    where: { orderLine: { id: In(ids) } }, relations: { orderLine: true }, select: { quantity: true, orderLine: { id: true } } }))
    .map(({ orderLine, quantity }) => ({ orderLineId: orderLine.id, quantity }));
  const refunded = await connection.getRepository(ctx, RefundLine).find({
    where: { orderLineId: In(ids), refund: { payment: { order: { id: orderId } } } }, relations: { refund: true } });
  const standing = await connection.getRepository(ctx, Refund).find({ where: { state: Not('Failed'), payment: { order: { id: orderId } } } });
  const tillRefunds = new Set(standing.map(refund => refund.metadata?.tallyClientRefundId));
  // The dashboard sends one refund per payment, each naming every item, so its refunds of the other payments may be parts of this one.
  // Known remainder: an item it refunded in full on one payment and names again on another looks the same, and is not refused.
  const counted = refunded.filter(({ refund }) => refund.metadata?.tallyClientRefundId != null ? tillRefunds.has(refund.metadata.tallyClientRefundId)
    : refund.state !== 'Failed' && String(refund.paymentId) === String(payment.id));
  const over = lines.flatMap(line => {
    const sum = (rows: Array<{ orderLineId: ID; quantity: number }>) =>
      rows.reduce((total, row) => total + (String(row.orderLineId) === String(line.id) ? row.quantity : 0), 0);
    // A cancel ("return to stock") lowers quantity before the refund, and orderPlacedQuantity leaves out what an admin added later.
    // On an existing line addItems understates the increase, so placement plus increases can fall short.
    // History can count one decrease twice, and allocations count a cancelled fulfilment again.
    // Count extra items only on a line an order edit touched, and only when both agree.
    const fromHistory = cancellations.reduce((total, { data }) =>
      total + ((data.lines ?? []).filter(row => String(row.orderLineId) === String(line.id)).at(-1)?.quantity ?? 0), line.quantity);
    const edited = modifications.some(row => String(row.orderLineId) === String(line.id));
    const sold = Math.max(line.quantity, line.orderPlacedQuantity + sum(raised), edited ? Math.min(fromHistory, sum(allocated)) : 0);
    const left = Math.max(0, sold - sum(counted));
    return sum(named) > left ? [`${sum(named)} of ${line.productVariant.sku} (${left} left)`] : [];
  });
  return over.length ? `refund_quantity_exceeds: this refund names more than is left to refund: ${over.join(', ')}; nothing was refunded on this payment. `
    + 'Reload the order. To give more money back anyway, refund an amount without choosing items.' : undefined;
}
