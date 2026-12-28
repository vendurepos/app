import { Allocation, Order, OrderLine, OrderModificationLine, Payment, Refund, RefundLine, roundMoney, type ID, type RequestContext, type TransactionalConnection, type Type } from '@vendure/core';
import type { RefundOrderInput } from '@vendure/common/lib/generated-types';
import { In, Not } from 'typeorm';
import { isPosOrder } from '../api/shop-api';
import { isMarkedFailed } from './channel-refunds';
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
  const rows = await soldLines(connection, ctx, orderId);
  const refunded = await connection.getRepository(ctx, RefundLine).find({
    where: { orderLineId: In(rows.map(({ line }) => line.id)), refund: { payment: { order: { id: orderId } } } }, relations: { refund: true } });
  const standing = await connection.getRepository(ctx, Refund).find({ where: { state: Not('Failed'), payment: { order: { id: orderId } } } });
  const tillRefunds = new Set(standing.map(refund => refund.metadata?.tallyClientRefundId));
  const counted = refunded.filter(({ refund }) => refund.metadata?.tallyClientRefundId != null ? tillRefunds.has(refund.metadata.tallyClientRefundId)
    : refund.state !== 'Failed' && String(refund.paymentId) === String(payment.id));
  const items = rows.map(({ line, sold, sum }) => ({ line, sold, left: Math.max(0, sold - sum(counted)), quantity: sum(named), sum }));
  const over = items.flatMap(({ line, left, quantity }) => quantity > left ? [`${quantity} of ${line.productVariant.sku} (${left} left)`] : []);
  if (over.length) return `refund_quantity_exceeds: this refund names more than is left to refund: ${over.join(', ')}; nothing was refunded on this payment. `
    + 'Reload the order. To give more money back anyway, refund an amount without choosing items.';

  // Across payments, count each dashboard refund by the share of the named items' price it paid.
  // The dashboard includes shipping in the amounts without naming it, so allow shipping once over the whole order.
  const { units, shipping } = await paidPrices(connection, ctx, orderId, items);
  const dashboard = standing.filter(refund => refund.metadata?.tallyClientRefundId == null)
    .map(refund => ({ total: refund.total, lines: refunded.filter(row => String(row.refundId) === String(refund.id)) })).filter(refund => refund.lines.length);
  const shares = [...dashboard, { total: amount, lines: named }].map(({ total, lines }) => {
    const price = lines.reduce((sum, row) => sum + (units.get(String(row.orderLineId))?.paid ?? 0) * row.quantity, 0);
    return { lines, share: price > 0 ? Math.min(1, total / price) : 0 };
  });
  const rounding = shares.length, till = counted.filter(({ refund }) => refund.metadata?.tallyClientRefundId != null);
  let totalOver = 0;
  const excess = items.flatMap(({ line, sold, quantity, sum }) => {
    const count = shares.reduce((n, refund) => n + sum(refund.lines) * refund.share, sum(till));
    const overMinor = Math.max(0, count - sold) * units.get(String(line.id))!.paid;
    totalOver += overMinor;
    return quantity && overMinor > rounding ? [`${quantity} of ${line.productVariant.sku}`] : [];
  });
  return excess.length && totalOver > shipping + rounding ? `refund_quantity_exceeds: with this refund, more would be paid back for these items than was sold: ${excess.join(', ')}; nothing was refunded on this payment. `
    + 'Reload the order and check the refunds on its other payments. If the customer is still owed money, refund the rest as an amount without choosing items.' : undefined;
}

/** Each line of the order with how many of it were sold; `sum` adds up the quantities of the line in other rows. */
async function soldLines(connection: TransactionalConnection, ctx: RequestContext, orderId: ID) {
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
  return lines.map(line => {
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
    return { line, sold, sum };
  });
}

/** Per line id the unit price with tax before the till discount and as paid (not rounded), and the shipping of the order. */
async function paidPrices(connection: TransactionalConnection, ctx: RequestContext, orderId: ID, items: Array<{ line: OrderLine; sold: number }>) {
  const order = await connection.getRepository(ctx, Order).findOneOrFail({ where: { id: orderId }, relations: { surcharges: true, shippingLines: true } });
  let links: Record<string, ID> | undefined;
  try { links = JSON.parse(order.customFields.tallySnapshot ?? '').lineDiscounts; } catch { /* No link. */ }
  const units = new Map(items.map(({ line, sold }) => {
    if (!sold) return [String(line.id), { price: 0, paid: 0, discounted: false }];
    const discount = order.surcharges.find(row => row.sku === TALLY_DISCOUNT_SKU && String(row.id) === String(links?.[String(line.id)]));
    const price = line.listPrice + line.adjustments.reduce((sum, row) => sum + row.amount, 0) / sold;
    const withTax = roundMoney(line.listPriceIncludesTax ? price : price * (1 + line.taxRate / 100));
    return [String(line.id), { price: withTax, paid: withTax + (discount?.priceWithTax ?? 0) / sold, discounted: !!discount }];
  }));
  const shipping = order.shippingLines.reduce((sum, line) => {
    const price = line.listPrice + line.adjustments.reduce((n, row) => n + (row.adjustmentSource === 'CANCEL_ORDER' ? 0 : row.amount), 0);
    return sum + roundMoney(line.listPriceIncludesTax ? price : price * (1 + line.taxRate / 100));
  }, 0);
  return { units, shipping };
}

// #1425: the dashboard names the items on every part of a refund split over payments.
// One payment's quantities count even at a partial price, but together the payments can cover more items.
// Allow shipping once for the order because the dashboard adds it to the amount without naming it.
// Set uncertain when dashboard refunds on several payments name more items than were counted or paid less than they name.
export async function refundedItems(connection: TransactionalConnection, ctx: RequestContext, orderId: ID, refunds: Refund[]):
  Promise<Map<string, { refunded: number; uncertain: boolean }>> {
  const counted = refunds.filter(refund => refund.state !== 'Failed' || isMarkedFailed(refund));
  const till = counted.filter(refund => refund.metadata?.tallyClientRefundId != null);
  const dashboard = counted.filter(refund => refund.metadata?.tallyClientRefundId == null && refund.lines.length);
  const paidOut = dashboard.filter(refund => refund.state !== 'Failed');
  const payments = new Set(dashboard.map(refund => String(refund.paymentId)));
  const result = new Map<string, { refunded: number; uncertain: boolean }>();
  if (payments.size <= 1) {
    for (const { orderLineId, quantity } of counted.flatMap(refund => refund.lines)) {
      const id = String(orderLineId);
      result.set(id, { refunded: (result.get(id)?.refunded ?? 0) + quantity, uncertain: false });
    }
    return result;
  }

  const items = await soldLines(connection, ctx, orderId);
  const { units, shipping } = await paidPrices(connection, ctx, orderId, items);
  const groups = [...payments].map(id => dashboard.filter(refund => String(refund.paymentId) === id));
  const parts = paidOut.map(refund => {
    const price = refund.lines.reduce((total, row) => total + (units.get(String(row.orderLineId))?.paid ?? 0) * row.quantity, 0);
    return { refund, part: price > 0 ? Math.min(1, refund.total / price) : 0 };
  });
  let above = 0;
  const shares = items.map(({ line, sum }) => {
    const id = String(line.id), paid = units.get(id)!.paid;
    const named = (rows: Refund[]) => sum(rows.flatMap(refund => refund.lines));
    const perPayment = Math.max(...groups.map(named));
    const share = parts.reduce((total, { refund, part }) => total + sum(refund.lines) * part, 0);
    const floor = Math.floor(share + Math.min(0.5, paidOut.length / paid) + 1e-9);
    above += Math.max(0, share - Math.max(perPayment, floor)) * paid;
    const namedOn = new Set(dashboard.filter(refund => sum(refund.lines) > 0).map(refund => String(refund.paymentId)));
    return { id, fromTill: named(till), perPayment, share, floor, namedOn, named, paid };
  });
  const roundDown = above <= shipping + paidOut.length + 1e-6;
  for (const { id, fromTill, perPayment, share, floor, namedOn, named, paid } of shares) {
    const rounded = roundDown ? floor : Math.ceil(share - 1e-9);
    const count = Math.max(perPayment, rounded);
    const uncertain = namedOn.size > 1 && (count < named(dashboard) || (named(paidOut) - share) * paid > paidOut.length);
    result.set(id, { refunded: fromTill + count, uncertain });
  }
  return result;
}

export async function refundItemsLeft(connection: TransactionalConnection, ctx: RequestContext, orderId: ID):
  Promise<Array<{ orderLineId: ID; quantityLeft: number; uncertain: boolean }>> {
  const payments = await connection.getRepository(ctx, Payment).find({ where: { order: { id: orderId } }, relations: ['refunds', 'refunds.lines'] });
  const lines = await connection.getRepository(ctx, OrderLine).find({ where: { order: { id: orderId } } });
  const items = await refundedItems(connection, ctx, orderId, payments.flatMap(payment => payment.refunds));
  return lines.map(line => {
    const item = items.get(String(line.id));
    return { orderLineId: line.id, quantityLeft: Math.max(0, line.quantity - (item?.refunded ?? 0)), uncertain: item?.uncertain ?? false };
  });
}

/** #1414: one row per line of the order that has a linked till discount. */
export async function paidItemPrices(connection: TransactionalConnection, ctx: RequestContext, orderId: ID) {
  const items = await soldLines(connection, ctx, orderId);
  const { units } = await paidPrices(connection, ctx, orderId, items);
  return items.flatMap(({ line, sold }) => {
    const { price, paid, discounted } = units.get(String(line.id))!;
    return discounted ? [{ orderLineId: line.id, quantity: sold, priceWithTax: price, paidWithTax: roundMoney(paid) }] : [];
  });
}

/**
 * #1414: the refusal of a dashboard refund that names items and asks for more than the customer paid for them, or undefined.
 * The dashboard proposes an item's price before its till discount. Shipping and one minor unit per item, for rounding, may come on top.
 */
export async function refundAbovePaid(
  connection: TransactionalConnection, ctx: RequestContext, input: RefundOrderInput, money: (minor: number, currency: string) => string,
): Promise<string | undefined> {
  const named = (input.lines ?? []).filter(row => row.quantity > 0);
  if (!named.length) return undefined;
  const payment = await connection.getRepository(ctx, Payment).findOne({ where: { id: input.paymentId, order: { channels: { id: ctx.channelId } } }, relations: { order: true } });
  if (!payment || !isPosOrder(payment.order.customFields as Parameters<typeof isPosOrder>[0])) return undefined;
  const items = (await soldLines(connection, ctx, payment.order.id)).map(item => ({ ...item, quantity: item.sum(named) }));
  // Vendure answers for a line that is not on this order.
  if (named.some(row => !items.some(({ line }) => String(line.id) === String(row.orderLineId)))) return undefined;
  const { units, shipping } = await paidPrices(connection, ctx, payment.order.id, items);
  // Without an amount Vendure adds up its own prices, which leave the till discount out too.
  const amount = input.amount || items.reduce((total, { line, sum }) =>
    total + (line.orderPlacedQuantity > 0 ? sum(input.lines!) * line.proratedUnitPriceWithTax : 0), (input.shipping ?? 0) + (input.adjustment ?? 0));
  const limit = items.reduce((total, { line, quantity }) => total + quantity * (units.get(String(line.id))!.paid + 1), shipping);
  if (amount <= limit) return undefined;
  const format = (minor: number) => money(roundMoney(minor), payment.order.currencyCode);
  const paid = items.filter(({ quantity }) => quantity).map(({ line }) => `${line.customFields.tallyCustomSku || line.customFields.tallyCustomName
    || line.productVariant.sku}: ${format(units.get(String(line.id))!.paid)} each`).join(', ');
  return `This refund was not made: ${format(amount)} is more than the customer paid for the chosen items (${paid}${shipping > 0 ? `, plus ${format(shipping)} shipping` : ''}). `
    + 'Nothing was refunded on this payment. If "Return to stock" was ticked, the items are already back in stock: clear that box before you try again. '
    + 'To pay back more as goodwill, refund an amount without choosing items.';
}
