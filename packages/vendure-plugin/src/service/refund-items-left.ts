import { Allocation, Order, OrderLine, OrderModificationLine, Refund, RefundLine, roundMoney, type ID, type Payment, type RequestContext, type TransactionalConnection, type Type } from '@vendure/core';
import { In, Not } from 'typeorm';
import { TALLY_DISCOUNT_SKU } from './constants';

/**
 * #1391: the refusal of a dashboard refund that names more of an order line than is left to refund, or undefined.
 * Call it under the lock that a till refund of the order takes too, never for the till's own refund.
 * A Failed refund paid nothing, so it does not count, and one marked failed neither, for this is how the admin pays the customer after all.
 * But a till refund over several payments names its items on its first part only: they count until every part has Failed.
 */
export async function refundItemsExceeded(
  connection: TransactionalConnection, ctx: RequestContext, payment: Payment, orderId: ID, named: Array<{ orderLineId: ID; quantity: number }> | null | undefined,
  amount: number,
): Promise<string | undefined> {
  if (!named?.length) return undefined;
  // Read history first so a cancellation between reads can only undercount.
  const history = connection.rawConnection.getMetadata('OrderHistoryEntry').target as Type<{
    order: { id: ID }; type: string; data: { lines?: Array<{ orderLineId: ID; quantity: number }> };
  }>;
  const cancellations = await connection.getRepository(ctx, history).find({ where: { order: { id: orderId }, type: 'ORDER_CANCELLATION' } });
  const lines = await connection.getRepository(ctx, OrderLine).find({ where: { order: { id: orderId } }, relations: { productVariant: true } });
  const ids = lines.map(line => line.id);
  const modifications = await connection.getRepository(ctx, OrderModificationLine).find({ where: { orderLineId: In(ids) } });
  const raised = modifications.filter(row => row.quantity > 0);
  const allocated = (await connection.getRepository(ctx, Allocation).find({
    where: { orderLine: { id: In(ids) } }, relations: { orderLine: true }, select: { quantity: true, orderLine: { id: true } } }))
    .map(({ orderLine, quantity }) => ({ orderLineId: orderLine.id, quantity }));
  const refunded = await connection.getRepository(ctx, RefundLine).find({
    where: { orderLineId: In(ids), refund: { payment: { order: { id: orderId } } } }, relations: { refund: true } });
  const standing = await connection.getRepository(ctx, Refund).find({ where: { state: Not('Failed'), payment: { order: { id: orderId } } } });
  const tillRefunds = new Set(standing.map(refund => refund.metadata?.tallyClientRefundId));
  const counted = refunded.filter(({ refund }) => refund.metadata?.tallyClientRefundId != null ? tillRefunds.has(refund.metadata.tallyClientRefundId)
    : refund.state !== 'Failed' && String(refund.paymentId) === String(payment.id));
  const items = lines.map(line => {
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
    return { line, sold, left, quantity: sum(named), sum };
  });
  const over = items.flatMap(({ line, left, quantity }) => quantity > left ? [`${quantity} of ${line.productVariant.sku} (${left} left)`] : []);
  if (over.length) return `refund_quantity_exceeds: this refund names more than is left to refund: ${over.join(', ')}; nothing was refunded on this payment. `
    + 'Reload the order. To give more money back anyway, refund an amount without choosing items.';

  // Across payments, count each dashboard refund by the share of the named items' price it paid.
  // The dashboard includes shipping in the amounts without naming it, so allow shipping once over the whole order.
  const order = await connection.getRepository(ctx, Order).findOneOrFail({ where: { id: orderId }, relations: { surcharges: true, shippingLines: true } });
  let links: Record<string, ID> | undefined;
  try { links = JSON.parse(order.customFields.tallySnapshot ?? '').lineDiscounts; } catch { /* No link. */ }
  const units = new Map(items.map(({ line, sold }) => {
    if (!sold) return [String(line.id), 0];
    const discount = order.surcharges.find(row => row.sku === TALLY_DISCOUNT_SKU && String(row.id) === String(links?.[String(line.id)]));
    const price = line.listPrice + line.adjustments.reduce((sum, row) => sum + row.amount, 0) / sold;
    return [String(line.id), roundMoney(line.listPriceIncludesTax ? price : price * (1 + line.taxRate / 100)) + (discount?.priceWithTax ?? 0) / sold];
  }));
  const dashboard = standing.filter(refund => refund.metadata?.tallyClientRefundId == null)
    .map(refund => ({ total: refund.total, lines: refunded.filter(row => String(row.refundId) === String(refund.id)) })).filter(refund => refund.lines.length);
  const shares = [...dashboard, { total: amount, lines: named }].map(({ total, lines }) => {
    const price = lines.reduce((sum, row) => sum + (units.get(String(row.orderLineId)) ?? 0) * row.quantity, 0);
    return { lines, share: price > 0 ? Math.min(1, total / price) : 0 };
  });
  const rounding = shares.length, till = counted.filter(({ refund }) => refund.metadata?.tallyClientRefundId != null);
  let totalOver = 0;
  const excess = items.flatMap(({ line, sold, quantity, sum }) => {
    const count = shares.reduce((n, refund) => n + sum(refund.lines) * refund.share, sum(till));
    const overMinor = Math.max(0, count - sold) * units.get(String(line.id))!;
    totalOver += overMinor;
    return quantity && overMinor > rounding ? [`${quantity} of ${line.productVariant.sku}`] : [];
  });
  const shipping = order.shippingLines.reduce((sum, line) => {
    const price = line.listPrice + line.adjustments.reduce((n, row) => n + (row.adjustmentSource === 'CANCEL_ORDER' ? 0 : row.amount), 0);
    return sum + roundMoney(line.listPriceIncludesTax ? price : price * (1 + line.taxRate / 100));
  }, 0);
  return excess.length && totalOver > shipping + rounding ? `refund_quantity_exceeds: with this refund, more would be paid back for these items than was sold: ${excess.join(', ')}; nothing was refunded on this payment. `
    + 'Reload the order and check the refunds on its other payments. If the customer is still owed money, refund the rest as an amount without choosing items.' : undefined;
}
