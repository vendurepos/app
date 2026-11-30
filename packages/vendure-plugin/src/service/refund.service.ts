import { Injectable } from '@nestjs/common';
import {
  Cancellation, FulfillmentLine, Order, OrderLine, OrderService, Payment, Refund, RequestContext, StockMovementService, TransactionalConnection, idsAreEqual,
} from '@vendure/core';
import type { ID } from '@vendure/core';
import { tallyPosRefund } from '../config/permissions';
import { withTallyRefund } from '../config/strategies';
import { TallyCommand } from '../entities/tally-command.entity';
import type { CommandResult, OrderRefundEnvelope, OrderRefundPayload, OrderRefundResult } from '../vendored/commands';
import { refundPayloadErrors } from '../vendored/refund-payload-shape';
import { channelRefunds } from './channel-refunds';
import {
  CREATED_AT_SKEW_MS, Unstored, claim, clientTimeRefusal, loneSurrogateRefusal, nulRefusal, refuse, replayRead, storeRejection, transientAfterClaim, versionRefusal,
} from './command-ledger';
import { ORDER_REFUND_VERSIONS } from './constants';
import { ErrorResultThrown, unwrap } from './errors';
import { OrderCreateService } from './order-create.service';
import { PaymentMethodsService } from './payment-methods.service';
import { RegisterService } from './register.service';
import { REFUND_DISCOUNT_UNLINKED_MESSAGE, REFUND_ROUNDING_EXCEEDS_MESSAGE, cashRoundingForRefund, cashRoundingRefusal, lineTotalsForRefund, roundingForRefund, saleCashRoundingMinor } from './refund-line-totals';
import { jsonbOf } from './sql-json';
import { refundEnvelopeStrictErrors } from './strict-shape';

/** order.refund v2's payload (TallyUI ADR-080 amendment 4); vendored/commands.ts is core 3.9.1's, from before the field. */
type RefundPayload = OrderRefundPayload & { cashRoundingMinor?: number };

/** ADR 0007: one till refund, with the register lock before the order lock. */
@Injectable()
export class RefundService {
  constructor(
    private connection: TransactionalConnection,
    private orderService: OrderService,
    private stock: StockMovementService,
    private registers: RegisterService,
    private orders: OrderCreateService,
    private tenderMethods: PaymentMethodsService,
  ) {}

  async apply(ctx: RequestContext, command: OrderRefundEnvelope<Record<string, unknown>>, options: { requestTimeMs?: number } = {}): Promise<CommandResult> {
    const { id, version } = command;
    const refusal = nulRefusal(command) ?? versionRefusal(id, version, 'order.refund', 'orderRefund', ORDER_REFUND_VERSIONS);
    if (refusal) return refusal;
    const shape = refundPayloadErrors(command.payload, version);
    if (shape.length) return refuse(id, 'invalid_payload', shape.join('; '));
    const payload = command.payload as unknown as RefundPayload;
    const { totalMinor, shippingMinor, adjustmentMinor } = payload;
    let claimed = false;
    try {
      const replay = await replayRead(this.connection, ctx, command);
      if (replay) return replay;
      const lone = loneSurrogateRefusal(id, command);
      if (lone) return lone;
      const strict = refundEnvelopeStrictErrors(command as unknown as Record<string, unknown>, version);
      if (strict.length) return refuse(id, 'invalid_payload', strict.join('; '));
      const timeRefusal = clientTimeRefusal(id, [['createdAt', command.createdAt], ['payload.createdAt', payload.createdAt]],
        (options.requestTimeMs ?? Date.now()) + CREATED_AT_SKEW_MS);
      if (timeRefusal) return timeRefusal;
      if (!ctx.userHasPermissions([tallyPosRefund.Permission])) return refuse(id, 'forbidden', 'TallyPosRefund is required to refund');
      return await this.connection.withTransaction(ctx, async tx => {
        const concurrent = await claim(this.connection, tx, command);
        if (concurrent) return concurrent;
        claimed = true;
        await this.registers.lockRegister(tx, payload.registerId);
        const session = await this.registers.openSessionFor(tx, payload.sessionId, payload.registerId);
        if (!session) throw new Unstored(refuse(id, 'no_open_session',
          `Session ${payload.sessionId} is not open on register ${payload.registerId}`, { sessionId: payload.sessionId }));
        const tallyRefund = {
          clientRefundId: payload.clientRefundId, registerId: payload.registerId, sessionId: session.id,
          ...(payload.cashierRef === undefined ? {} : { cashierRef: payload.cashierRef }), destination: payload.destination,
          lines: [],
        };
        withTallyRefund(tx, tallyRefund);

        const orderId = this.orders.decodeId(payload.orderId);
        const locked = orderId === undefined ? undefined : await this.connection.getRepository(tx, Order)
          .createQueryBuilder('order').setLock('pessimistic_write').where('order.id = :id', { id: orderId }).getOne();
        const order = locked ? await this.orderService.findOne(tx, locked.id) : undefined;
        if (!order) throw new Unstored(refuse(id, 'invalid_payload', `orderId: no order ${payload.orderId} in this channel`));
        if (payload.clientOrderId !== undefined && payload.clientOrderId !== order.customFields.tallyClientOrderId) {
          throw new Unstored(refuse(id, 'invalid_payload', `clientOrderId: order ${payload.orderId} is ${order.customFields.tallyClientOrderId}`));
        }
        const earlier = await channelRefunds(this.connection, tx)
          .andWhere(`${jsonbOf('refund.metadata')} ->> 'tallyClientRefundId' = :clientRefundId`, { clientRefundId: payload.clientRefundId })
          .orderBy('refund.id', 'ASC').getOne();
        if (earlier) throw new Unstored(refuse(id, 'invalid_payload',
          `clientRefundId: ${payload.clientRefundId} is already refund ${this.orders.encodeId(earlier.id)}`));
        if (!order.customFields.tallyClientOrderId || order.customFields.tallyRejected) {
          throw new Unstored(refuse(id, 'not_till_order', `Order ${payload.orderId} was not taken at a till`));
        }
        if (!['PaymentSettled', 'PartiallyShipped', 'Shipped', 'PartiallyDelivered', 'Delivered'].includes(order.state)) {
          throw new Unstored(refuse(id, 'order_state', `Order ${payload.orderId} is ${order.state} and cannot be refunded`, { state: order.state }));
        }
        const payments = await this.connection.getRepository(tx, Payment).find({
          where: { order: { id: order.id } }, relations: ['refunds', 'refunds.lines'], order: { id: 'ASC' },
        });
        const previous = payments.flatMap(payment => payment.refunds).filter(refund => refund.state !== 'Failed');
        const lines = payload.lines.map((input, index) => {
          const decoded = this.orders.decodeId(input.orderLineId);
          const line = decoded === undefined ? undefined : order.lines.find(line => idsAreEqual(line.id, decoded));
          if (!line) throw new Unstored(refuse(id, 'invalid_payload',
            `lines[${index}].orderLineId: no line ${input.orderLineId} on order ${payload.orderId}`));
          return { input, line };
        });
        const refundedOf = (line: OrderLine) => previous.flatMap(refund => refund.lines)
          .filter(refundLine => idsAreEqual(refundLine.orderLineId, line.id)).reduce((sum, refundLine) => sum + refundLine.quantity, 0);
        // #460: the line totals after their till discounts; refused (lines only) when the discounts cannot be placed.
        const lineTotals = lineTotalsForRefund(order, lines.map(({ input, line }) => ({ line, quantity: input.quantity })), refundedOf,
          previous.some(refund => refund.lines.length > 0));
        const totals = 'totals' in lineTotals ? lineTotals.totals : new Map<ID, number>();
        // ADR 0007: a line's share of its total, so a whole line is the line total and partial refunds add up to it.
        const shareOf = (line: OrderLine, quantity: number) => {
          if (line.quantity === 0) return 0;
          const before = refundedOf(line);
          const total = totals.get(line.id)!;
          return Math.round((before + quantity) * total / line.quantity) - Math.round(before * total / line.quantity);
        };
        const over = lines.map(({ input, line }) => ({
          orderLineId: input.orderLineId, quantity: input.quantity,
          refundableQuantity: line.quantity - refundedOf(line),
        })).filter(line => line.quantity > line.refundableQuantity);
        if (over.length) throw new Unstored(refuse(id, 'quantity_exceeds',
          'A refunded quantity is more than the line has left to refund', { lines: over }));
        if (!lines.length && shippingMinor === 0 && adjustmentMinor === 0) throw new Unstored(refuse(id, 'nothing_to_refund', 'Nothing to refund'));
        if ('refuse' in lineTotals && lines.length) throw new Unstored(refuse(id, 'discount_unlinked', REFUND_DISCOUNT_UNLINKED_MESSAGE));
        const refundableShipping = order.shippingWithTax - previous.reduce((sum, refund) => sum + refund.shipping, 0);
        const remainderOf = (payment: Payment) => Math.max(0, payment.amount - payment.refunds
          .filter(refund => refund.state !== 'Failed').reduce((sum, refund) => sum + refund.total, 0));
        // 3.2a: a tender is a Settled payment the Tally handler created (metadata.tender), whatever its method is now.
        const methods = await this.tenderMethods.tallyMethods(tx);
        const tenders = payments.filter(payment => payment.metadata?.tender && payment.state === 'Settled');
        const moneyRemainder = tenders.reduce((sum, payment) => sum + remainderOf(payment), 0);
        // Money P2 #2: the refund taking everything left on the lines also takes the order's rounding bridge.
        const roundingMinor = roundingForRefund(order, lines.map(({ input, line }) => ({ line, quantity: input.quantity })), refundedOf);
        const raw = lines.reduce((sum, { input, line }) => sum + shareOf(line, input.quantity), 0) + shippingMinor + adjustmentMinor
          + roundingMinor;
        // TallyUI ADR-094: the cash rounding part of that, recorded on the command's first Refund for the v4 sales report.
        const cashRoundingMinor = cashRoundingForRefund(order, lines.map(({ input, line }) => ({ line, quantity: input.quantity })), refundedOf);
        // ADR 0009 item 6: on v2 the till names the cash rounding this refund returns; it must be the server's figure.
        const roundingRefusal = version >= 2
          ? cashRoundingRefusal(payload.cashRoundingMinor ?? 0, saleCashRoundingMinor(order), cashRoundingMinor) : undefined;
        if (roundingRefusal) throw new Unstored(refuse(id, 'amount_mismatch', roundingRefusal.message,
          { expectedRoundingMinor: roundingRefusal.expectedRoundingMinor, requestedRoundingMinor: payload.cashRoundingMinor ?? 0 }));
        const server = Math.min(Math.max(raw, 0), moneyRemainder);
        // #469: a final refund consumed by negative rounding must be handled in Vendure admin.
        if (roundingMinor < 0 && raw <= 0 && shippingMinor <= refundableShipping) {
          throw new Unstored(refuse(id, 'rounding_exceeds_rest', REFUND_ROUNDING_EXCEEDS_MESSAGE,
            { roundingMinor, restMinor: raw - roundingMinor }));
        }
        if (shippingMinor > refundableShipping || raw !== server || server !== totalMinor) {
          throw new Unstored(refuse(id, 'amount_mismatch', `Refund total ${totalMinor} does not match the server's ${server}`,
            { expectedMinor: totalMinor, serverMinor: server }));
        }
        if (server === 0) throw new Unstored(refuse(id, 'nothing_to_refund', 'Nothing to refund'));

        const refunds: OrderRefundResult['refunds'] = [];
        const byMethod: Record<string, number> = {};
        let left = server;
        for (const payment of tenders) {
          const share = Math.min(left, remainderOf(payment));
          if (share === 0) continue;
          // 3.2a-2 review: Vendure refunds under the one enabled method with that code, picks either of two, and without
          // one saves a Pending refund with no handler call. Refused unstored, so the refunds already made roll back with it.
          const refusal = (code: 'payment_method_disabled' | 'payment_method_unavailable', message: string) =>
            new Unstored(refuse(id, code, message, { paymentId: this.orders.encodeId(payment.id), method: payment.method }));
          const unusable = this.tenderMethods.unusable(methods, payment.method);
          if (unusable) throw refusal(unusable === 'disabled' ? 'payment_method_disabled' : 'payment_method_unavailable', `Payment method ${payment.method} ${{
            disabled: 'is disabled; enable it in the store, then refund again',
            duplicate_code: 'shares its code with another payment method in this channel; give one a unique code, then refund again',
            unknown: `no longer exists in this channel; add a Tally POS payment method with code ${payment.method}, then refund again` }[unusable]}`);
          withTallyRefund(tx, { ...tallyRefund,
            lines: refunds.length ? [] : lines.map(({ input, line }) => ({ orderLineId: String(line.id), quantity: input.quantity })),
            cashRoundingMinor: refunds.length ? 0 : cashRoundingMinor,
          });
          const refund = unwrap(await this.orderService.refundOrder(tx, {
            paymentId: payment.id, amount: share, reason: payload.reason,
            lines: refunds.length ? [] : lines.map(({ input, line }) => ({ orderLineId: line.id, quantity: input.quantity })),
            shipping: refunds.length ? 0 : shippingMinor, adjustment: 0,
          }));
          // The Tally handler always settles, so any other state means Vendure never reached it.
          if (refund.state !== 'Settled') throw refusal('payment_method_unavailable', `Vendure did not settle the refund under payment method ${payment.method}; nothing was refunded`);
          refunds.push({ id: this.orders.encodeId(refund.id), paymentId: this.orders.encodeId(payment.id), totalMinor: refund.total, state: refund.state });
          const method = refund.metadata.tallyMethod;
          byMethod[method] = (byMethod[method] ?? 0) + refund.total;
          left -= share;
          if (left === 0) break;
        }
        const restock: Array<{ orderLineId: ID; quantity: number }> = [];
        for (const { input, line } of lines) {
          if (!input.restock) continue;
          const fulfilled = await this.connection.getRepository(tx, FulfillmentLine).find({ where: { orderLineId: line.id } });
          const cancelled = await this.connection.getRepository(tx, Cancellation).find({ where: { orderLine: { id: line.id } } });
          const quantity = Math.min(input.quantity, fulfilled.reduce((sum, item) => sum + item.quantity, 0)
            - cancelled.reduce((sum, item) => sum + item.quantity, 0));
          if (quantity > 0) restock.push({ orderLineId: line.id, quantity });
        }
        if (restock.length) await this.stock.createCancellationsForOrderLines(tx, restock);
        const result: CommandResult = { id, status: 'applied', refund: { totalMinor: server, byMethod, refunds } };
        await this.connection.getRepository(tx, TallyCommand).update(id, { status: result.status, result: { ...result } });
        return result;
      });
    } catch (error) {
      if (error instanceof Unstored) return error.result;
      if (error instanceof ErrorResultThrown) {
        const { errorCode, message } = error.result;
        const result = refuse(id, 'platform_error', `${errorCode}: ${message}`, { platformCode: errorCode, platformMessage: message });
        try {
          return await this.connection.withTransaction(ctx, tx => storeRejection(this.connection, tx, command, result));
        } catch (storeError) {
          error = storeError;
        }
      }
      throw transientAfterClaim(id, error, claimed);
    }
  }
}
