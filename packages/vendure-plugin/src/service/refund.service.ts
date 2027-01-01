import { Injectable } from '@nestjs/common';
import {
  Cancellation, FulfillmentLine, Logger, Order, OrderService, Payment, Refund, RequestContext, StockMovementService, TransactionalConnection, idsAreEqual, isGraphQlErrorResult,
} from '@vendure/core';
import type { ID } from '@vendure/core';
import { IsNull, MoreThan, Not } from 'typeorm';
import { tallyPosRefund } from '../config/permissions';
import { cancelledQuantity, withTallyRefund } from '../config/strategies';
import { lockStripePaymentIntent } from '../config/stripe-terminal-handler';
import { TallyRegisterApproval } from '../entities/register.entities';
import { TallyCommand } from '../entities/tally-command.entity';
import type { CommandResult, OrderRefundEnvelope, OrderRefundPayload, OrderRefundResult } from '../vendored/commands';
import { refundPayloadErrors } from '../vendored/refund-payload-shape';
import { type CashierCheckRefused, cashierCheckRefusedNote, verifyCashierCheck } from './cashier-attribution';
import { channelRefunds, isMarkedFailed } from './channel-refunds';
import {
  CREATED_AT_SKEW_MS, Unstored, clientTimeRefusal, loneSurrogateRefusal, nulRefusal, refuse, transientAfterClaim, versionRefusal,
} from './command-ledger';
import { CASHIER_CHECK_ID_MAX_LENGTH, ORDER_REFUND_VERSIONS } from './constants';
import { CommandNeedsAdminError, ErrorResultThrown, loggerCtx, unwrap } from './errors';
import { OrderCreateService } from './order-create.service';
import { PaymentMethodsService, handlerLabel } from './payment-methods.service';
import { PendingRefundReconciler, STRIPE_AMOUNT_DECIMALS } from './pending-refund-reconciler';
import { refundDoubts } from './refund-doubt';
import { refundableLines, type RefundableLine } from './refund-items-left';
import { RefundRefusals } from './refund-refusals';
import { RegisterService } from './register.service';
import { REFUND_DISCOUNT_UNLINKED_MESSAGE, REFUND_ROUNDING_EXCEEDS_MESSAGE, cashRoundingForRefund, cashRoundingRefusal, lineTotalsForRefund, roundingForRefund, roundingReturned, saleCashRoundingMinor } from './refund-line-totals';
import { jsonbOf } from './sql-json';
import { refundEnvelopeStrictErrors, seenRefundIdsError } from './strict-shape';
import { isTallyStripePayment } from './stripe-marker';
import type { StripeRefund } from './stripe-terminal-client';

/** order.refund v2's payload (TallyUI ADR-080 amendment 4); vendored/commands.ts is core 3.9.1's, from before the field. */
type RefundPayload = OrderRefundPayload & { cashRoundingMinor?: number };
type PaidNow = { refundId: string; method: string; by: 'stripe' | 'till' };
export type RefundResult = Omit<CommandResult, 'warnings' | 'refund'> & { refund?: OrderRefundResult & { afterClose?: { paidNow: PaidNow[] } }; warnings?: CashierCheckRefused[]; released?: true };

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
    private reconciler: PendingRefundReconciler,
    private refusals: RefundRefusals,
  ) {}

  async apply(ctx: RequestContext, command: OrderRefundEnvelope<Record<string, unknown>>, options: { requestTimeMs?: number; retry?: string } = {}): Promise<CommandResult | RefundResult> {
    const { id, version } = command;
    const refusal = nulRefusal(command) ?? versionRefusal(id, version, 'order.refund', 'orderRefund', ORDER_REFUND_VERSIONS);
    if (refusal) return refusal;
    let cashierCheckId: string | undefined;
    let foundRefundsMinor: number | undefined;
    let seenRefundIds: string[] | undefined;
    if (version >= 3) {
      const { cashierCheckId: checkId, ...rest } = command.payload;
      const confirmed = version >= 4 ? rest.foundRefundsMinor : undefined;
      if (version >= 4) delete rest.foundRefundsMinor;
      if (version >= 5) {
        const error = seenRefundIdsError(rest.seenRefundIds);
        if (error) return refuse(id, 'invalid_payload', error);
        seenRefundIds = rest.seenRefundIds as string[];
        delete rest.seenRefundIds;
      }
      const shape = refundPayloadErrors(rest, version);
      if (shape.length) return refuse(id, 'invalid_payload', shape.join('; '));
      if (checkId !== undefined && (typeof checkId !== 'string' || checkId.length < 1 || checkId.length > CASHIER_CHECK_ID_MAX_LENGTH)) {
        return refuse(id, 'invalid_payload', `cashierCheckId: expected a non-empty string of at most ${CASHIER_CHECK_ID_MAX_LENGTH} characters`);
      }
      if (confirmed !== undefined && !(Number.isSafeInteger(confirmed) && (confirmed as number) > 0)) {
        return refuse(id, 'invalid_payload', 'foundRefundsMinor: expected a positive safe integer');
      }
      cashierCheckId = checkId;
      foundRefundsMinor = confirmed as number | undefined;
    } else {
      const shape = refundPayloadErrors(command.payload, version);
      if (shape.length) return refuse(id, 'invalid_payload', shape.join('; '));
    }
    const payload = command.payload as unknown as RefundPayload;
    const { totalMinor, shippingMinor, adjustmentMinor } = payload;
    let claimed = false;
    let heldError: CommandNeedsAdminError | undefined;
    try {
      try {
        const replay = await this.refusals.answer(ctx, command, options);
        if (replay) return replay;
      } catch (error) {
        if (!(error instanceof CommandNeedsAdminError)) throw error;
        heldError = error;
      }
      const lone = loneSurrogateRefusal(id, command);
      if (lone && heldError) throw heldError;
      if (lone) return lone;
      const strict = refundEnvelopeStrictErrors(command as unknown as Record<string, unknown>, version);
      if (strict.length && heldError) throw heldError;
      if (strict.length) return refuse(id, 'invalid_payload', strict.join('; '));
      const timeRefusal = clientTimeRefusal(id, [['createdAt', command.createdAt], ['payload.createdAt', payload.createdAt]],
        (options.requestTimeMs ?? Date.now()) + CREATED_AT_SKEW_MS);
      if (timeRefusal && heldError) throw heldError;
      if (timeRefusal) return timeRefusal;
      if (!ctx.userHasPermissions([tallyPosRefund.Permission])) {
        if (heldError) throw heldError;
        throw new Unstored(refuse(id, 'forbidden', 'TallyPosRefund is required to refund'));
      }
      // ADR 0010 decision 2: a failed card refund counts as failed in Vendure's refundable-amount check; committed before this command's locks.
      const reconcileId = this.orders.decodeId(payload.orderId);
      if (reconcileId !== undefined) {
        try { await this.reconciler.reconcileOrder(ctx, reconcileId, { recordFound: true }); }
        catch (error) { Logger.warn(`Could not reconcile Pending refunds before order.refund ${id}: ${error instanceof Error ? error.message : String(error)}`, loggerCtx); }
      }
      const applied = await this.connection.withTransaction(ctx, async tx => {
        const claim = await this.refusals.claim(tx, command, options.retry);
        if (claim.kind === 'superseded') return claim.result;
        if (claim.kind === 'taken') return;
        if (claim.kind === 'held') heldError = claim.error;
        claimed = true;
        await this.registers.lockRegister(tx, payload.registerId);
        const noOpenSession = () => new Unstored(refuse(id, 'no_open_session',
          `Session ${payload.sessionId} is not open on register ${payload.registerId}`, { sessionId: payload.sessionId }));
        const openSession = await this.registers.openSessionFor(tx, payload.sessionId, payload.registerId);
        // #1328: Stripe may have paid this refund before its session ended, so an ended session is refused only once Stripe was asked.
        const late = openSession ? undefined : await this.registers.endedSessionFor(tx, payload.sessionId, payload.registerId);
        const session = openSession ?? late?.session;
        if (!session) throw noOpenSession();
        const attribution = cashierCheckId === undefined ? undefined : await verifyCashierCheck(this.connection, tx,
          { cashierCheckId, cashierRef: payload.cashierRef, createdAt: payload.createdAt });
        const tallyRefund = {
          ...(attribution && 'administratorId' in attribution ? { cashierAdministratorId: attribution.administratorId, cashierCheckId: attribution.checkId } : {}),
          clientRefundId: payload.clientRefundId, registerId: payload.registerId, sessionId: session.id,
          ...(payload.cashierRef === undefined ? {} : { cashierRef: payload.cashierRef }), destination: payload.destination,
          lines: [],
        };
        withTallyRefund(tx, tallyRefund);

        const orderId = this.orders.decodeId(payload.orderId);
        const locked = orderId === undefined ? undefined : await this.connection.getRepository(tx, Order)
          // ADR 0010: NO KEY UPDATE still serialises refunds of one order, but lets Vendure's admin refundOrder, which holds the PaymentIntent lock, insert rows that reference this order, so the two cannot deadlock.
          .createQueryBuilder('order').setLock('for_no_key_update').where('order.id = :id', { id: orderId }).getOne();
        if (locked) {
          const orders = this.connection.getRepository(tx, Order);
          // #1251: Above READ COMMITTED a waiting refund keeps its old snapshot and misses the refund it waited for.
          // Changing the row makes Postgres fail the waiter (40001) so the till resends.
          // Write at every level because the waiter may be on another server with a different isolation level.
          await orders.createQueryBuilder().update().set({ updatedAt: () => '"updatedAt"' })
            .where({ id: locked.id }).callListeners(false).execute();
        }
        const order = locked ? await this.orderService.findOne(tx, locked.id) : undefined;
        if (!order) throw new Unstored(refuse(id, 'invalid_payload', `orderId: no order ${payload.orderId} in this channel`));
        if (payload.clientOrderId !== undefined && payload.clientOrderId !== order.customFields.tallyClientOrderId) {
          throw new Unstored(refuse(id, 'invalid_payload', `clientOrderId: order ${payload.orderId} is ${order.customFields.tallyClientOrderId}`));
        }
        const carrying = await channelRefunds(this.connection, tx).addSelect(['payment.id', 'sale.id'])
          .andWhere(`${jsonbOf('refund.metadata')} ->> 'tallyClientRefundId' = :clientRefundId`, { clientRefundId: payload.clientRefundId })
          .orderBy('refund.id', 'ASC').getMany();
        const earlier = carrying.at(0);
        const [good, ...more] = carrying.filter(row => row.state !== 'Failed' && idsAreEqual(row.payment.order.id, order.id));
        const recordedRows = version >= 4 && good?.metadata?.tallyFoundAtStripe !== undefined ? [good, ...more] : [];
        if (!recordedRows.length && earlier) throw new Unstored(refuse(id, 'invalid_payload',
          `clientRefundId: ${payload.clientRefundId} is already refund ${this.orders.encodeId(earlier.id)}`));
        if (!recordedRows.length && (!order.customFields.tallyClientOrderId || order.customFields.tallyRejected)) {
          throw new Unstored(refuse(id, 'not_till_order', `Order ${payload.orderId} was not taken at a till`));
        }
        const loadPayments = () => this.connection.getRepository(tx, Payment).find({
          where: { order: { id: order.id } }, relations: ['refunds', 'refunds.lines'], order: { id: 'ASC' },
        });
        const refusal = (payment: Payment, code: 'payment_method_disabled' | 'payment_method_unavailable', message: string, more: Record<string, unknown> = {}) =>
          new Unstored(refuse(id, code, message, { paymentId: this.orders.encodeId(payment.id), method: payment.method, ...more }));
        const lockIntents = async (locking: Payment[]) => {
          for (const intentId of [...new Set(locking.map(payment => payment.transactionId))].sort()) await lockStripePaymentIntent(this.connection, tx, intentId);
        };
        // 3.2a: a tender is a Settled payment the Tally handler created (metadata.tender), whatever its method is now.
        const isTender = (payment: Payment) => payment.metadata?.tender && payment.state === 'Settled';
        const loaded = await loadPayments();
        const split = loaded.filter(payment => isTender(payment) && isTallyStripePayment(payment));
        // #1309: an admin refund that holds a card's lock commits while this waits for it. With one card or more, wait here and read again, so that everything below counts that refund before anything is paid.
        // #1046: sorted, and after the order row: the order order.create (#1030) and the admin rejection use, so a split-card refund cannot deadlock against them.
        if (split.length) await lockIntents(split);
        const payments = split.length ? await loadPayments() : loaded;
        const tenders = payments.filter(isTender);
        const cards = tenders.filter(isTallyStripePayment);
        const approvals = this.connection.getRepository(tx, TallyRegisterApproval);
        const doubts = cards.length ? (await refundDoubts(approvals, [order.id])).get(String(order.id)) : undefined;
        // This refund's money already paid out, by Stripe (`stripe`) or by another processor, that a command which is not applied leaves unrecorded in Vendure.
        const paidOut: Array<{ transactionId: string; total: number; stripe: boolean }> = [];
        const already = () => `already refunded at the card processor and not recorded in Vendure: ${paidOut.map(leg => `${leg.transactionId} for ${leg.total}`).join(', ')}`;
        const tail = () => paidOut.length ? `${already()}; nothing else was refunded` : 'nothing was refunded';
        /** #1326, #1327: Stripe holds money for this refund and it cannot be applied; a refusal would make the till drop it, so an admin must act. */
        const held = () => {
          const legs = paidOut.filter(leg => leg.stripe);
          const money = (minor: number) => this.reconciler.formatMoney(minor, STRIPE_AMOUNT_DECIMALS, order.currencyCode);
          return new CommandNeedsAdminError(id, 'held_at_stripe', `Stripe already has ${money(legs.reduce((sum, leg) => sum + leg.total, 0))} of this refund: ${legs.map(leg => `${leg.transactionId} for ${money(leg.total)}`).join(', ')}. It is not recorded in Vendure.`);
        };
        const found = new Map<ID, number>();
        const unread: Payment[] = [];
        const readErrors = new Map<Payment, Error>();
        const strays: Array<{ payment: Payment; refund: StripeRefund; counted?: boolean }> = [];
        let asked = false;
        const askStripe = async (asking = cards, keepUnread = false) => {
          if (asked) return; // #1328: a late refund asks early; a second answer would count its money twice.
          asked = true;
          await lockIntents(cards); // Locked already, except a card payment that became Settled between the two reads.
          const lookups = await Promise.all(asking.map(payment => this.reconciler.findTillRefund(tx, payment, payload.clientRefundId).catch(error => {
            if (!keepUnread) throw error;
            readErrors.set(payment, new Error(`refund_uncertain: could not read the refunds of ${payment.transactionId}`));
            return 'no_method' as const;
          })));
          for (const [index, lookup] of lookups.entries()) {
            const payment = asking[index];
            if (lookup === 'no_method') { unread.push(payment); continue; }
            if (lookup === 'payment_unknown') {
              // #1321: the store changed its Stripe account, so waiting may never end; the refusal says that an earlier try could not be checked.
              const error = cards.length < 2 ? refusal(payment, 'payment_method_unavailable', `Stripe no longer has payment ${payment.transactionId} under the store's account, so the till could not check whether an earlier try of this refund was paid; look in the old Stripe account before refunding another way`, { stripeCheck: 'payment_unknown' })
                : new Error(`refund_uncertain: could not read the refunds of ${payment.transactionId}: Stripe does not have this payment under the store's key`);
              if (!keepUnread) throw error;
              readErrors.set(payment, error);
              unread.push(payment);
              continue;
            }
            if (lookup.own) {
              found.set(payment.id, lookup.own.amount);
              paidOut.push({ transactionId: lookup.own.id, total: lookup.own.amount, stripe: true });
            }
            if (lookup.stray) strays.push({ payment, refund: lookup.stray, counted: lookup.counted });
          }
        };
        const unreadable = (payment: Payment) => new Error(`refund_uncertain: payment ${this.orders.encodeId(payment.id)} has no single Stripe Terminal method in this channel with the code ${payment.method}, so its Stripe refunds cannot be read; give exactly one that code`);
        // Ask Stripe about cards without rows only when the recorded total falls short, so an unreadable card cannot block a fully recorded refund (ADR 0015 decision 4).
        if (recordedRows.length) {
          const recordedMinor = recordedRows.reduce((sum, row) => sum + row.total, 0);
          const lacking = cards.filter(payment => !recordedRows.some(row => idsAreEqual(row.payment.id, payment.id)));
          if (recordedMinor < payload.totalMinor && lacking.length) {
            await askStripe(lacking);
            if (unread.length) throw unreadable(unread[0]);
          }
          const refundedMinor = recordedMinor + [...found.values()].reduce((sum, amount) => sum + amount, 0);
          throw new Unstored(refuse(id, 'refund_recorded',
            `clientRefundId: ${payload.clientRefundId} was already refunded in Stripe and is refund ${this.orders.encodeId(good.id)}; nothing more was refunded`,
            { refundedMinor }));
        }
        /** #1327: what to throw for a refusal over the order itself. An earlier send may have paid, so Stripe is asked first, except for an order without a card or a refund in cash. */
        const unlessHeld = async (refused: Unstored): Promise<Error> => {
          if (!cards.length || payload.destination === 'cash') return refused;
          await askStripe();
          if (found.size) return held();
          return unread.length && cards.length > 1 ? unreadable(unread[0]) : refused;
        };
        // ADR 0015: refunds the reconciler found at Stripe. The till must name their total (version 4), or no new card money moves.
        const foundAtStripe = (refund: Refund) => refund.state !== 'Failed' && refund.metadata?.tallyFoundAtStripe !== undefined;
        const foundRows = payments.flatMap(payment => payment.refunds).filter(foundAtStripe);
        const foundTotal = foundRows.reduce((sum, refund) => sum + refund.total, 0);
        const unconfirmed = foundTotal !== (foundRefundsMinor ?? 0);
        const notConfirmed = () => new Unstored(refuse(id, 'found_refunds_unconfirmed',
          `The refunds made in Stripe for order ${payload.orderId} come to ${foundTotal}, and this refund confirms ${foundRefundsMinor ?? 0}; ${tail()}`,
          { foundRefundsMinor: foundTotal, requestedFoundRefundsMinor: foundRefundsMinor ?? 0 }));
        if (!['PaymentSettled', 'PartiallyShipped', 'Shipped', 'PartiallyDelivered', 'Delivered'].includes(order.state)) {
          throw await unlessHeld(new Unstored(refuse(id, 'order_state', `Order ${payload.orderId} is ${order.state} and cannot be refunded`, { state: order.state })));
        }
        // #1328: after its session ended, a refund goes on only when Stripe already holds it; any other is refused as before.
        if (late) {
          if (!cards.length || payload.destination === 'cash') throw noOpenSession();
          await askStripe();
          if (unread.length && cards.length > 1) throw unreadable(unread[0]);
          if (!found.size) throw noOpenSession();
        }
        if (version >= 4 && unconfirmed) {
          if (payload.destination !== 'cash') await askStripe();
          if (unread.length) throw unreadable(unread[0]);
          if (!found.size) throw notConfirmed();
        }
        // ADR 0010 d4: a marked-failed refund's lines stay refunded.
        const previous = payments.flatMap(payment => payment.refunds).filter(refund => refund.state !== 'Failed' || isMarkedFailed(refund));
        const seen = seenRefundIds && new Set(seenRefundIds.map(id => String(this.orders.decodeId(id))));
        const unseen = seen !== undefined && previous.some(refund => !foundAtStripe(refund) && !seen.has(String(refund.id)));
        if (unseen) {
          const changed = await unlessHeld(new Unstored(refuse(id, 'refunds_changed',
            `Order ${payload.orderId} has a refund that the till had not seen; nothing was refunded`)));
          if (!found.size) throw changed;
        }
        const returned = roundingReturned(payments.flatMap(payment => payment.refunds));
        const items = await refundableLines(this.connection, tx, order.id, order.lines, payments.flatMap(payment => payment.refunds));
        const counted = { lines: items, surcharges: order.surcharges, customFields: order.customFields };
        const lines = payload.lines.map((input, index) => {
          const decoded = this.orders.decodeId(input.orderLineId);
          const line = decoded === undefined ? undefined : order.lines.find(line => idsAreEqual(line.id, decoded));
          if (!line) throw new Unstored(refuse(id, 'invalid_payload',
            `lines[${index}].orderLineId: no line ${input.orderLineId} on order ${payload.orderId}`));
          return { input, line, item: items.find(item => idsAreEqual(item.id, line.id))! };
        });
        const refundedOf = (line: RefundableLine) => line.refunded;
        // #460: the line totals after their till discounts; refused (lines only) when the discounts cannot be placed.
        const lineTotals = lineTotalsForRefund(counted, lines.map(({ input, item }) => ({ line: item, quantity: input.quantity })), refundedOf,
          previous.some(refund => refund.lines.length > 0));
        const totals = 'totals' in lineTotals ? lineTotals.totals : new Map<ID, number>();
        // ADR 0007: a line's share of its total, so a whole line is the line total and partial refunds add up to it.
        const shareOf = (line: RefundableLine, quantity: number) => {
          if (line.quantity === 0) return 0;
          const before = refundedOf(line);
          const total = totals.get(line.id)!;
          return Math.round((before + quantity) * total / line.quantity) - Math.round(before * total / line.quantity);
        };
        const over = lines.map(({ input, item }) => ({
          orderLineId: input.orderLineId, quantity: input.quantity,
          refundableQuantity: item.quantity - item.refunded,
          ...(item.cancelled ? { cancelled: item.cancelled } : {}),
          ...(item.refundAsAmount ? { refundAsAmount: true } : {}),
        })).filter(line => line.quantity > line.refundableQuantity);
        if (over.length) throw await unlessHeld(new Unstored(refuse(id, 'quantity_exceeds',
          'A refunded quantity is more than the line has left to refund'
          + (over.some(row => row.cancelled) ? '. Items that were cancelled in Vendure can only be refunded in its dashboard' : ''),
          { lines: over })));
        if (!lines.length && shippingMinor === 0 && adjustmentMinor === 0) throw await unlessHeld(new Unstored(refuse(id, 'nothing_to_refund', 'Nothing to refund')));
        if ('refuse' in lineTotals && lines.length) throw await unlessHeld(new Unstored(refuse(id, 'discount_unlinked', REFUND_DISCOUNT_UNLINKED_MESSAGE)));
        // A marked-failed refund's shipping never reached the customer.
        const refundableShipping = order.shippingWithTax - previous.filter(refund => !isMarkedFailed(refund)).reduce((sum, refund) => sum + refund.shipping, 0);
        // An unconfirmed command is planned as if the found refunds were not recorded, so every other refusal keeps its words; it moves no new card money.
        const remainderOf = (payment: Payment, planned = unconfirmed) => Math.max(0, payment.amount - payment.refunds
          .filter(refund => refund.state !== 'Failed' && !(planned && foundAtStripe(refund))).reduce((sum, refund) => sum + refund.total, 0));
        const methods = await this.tenderMethods.tallyMethods(tx);
        const moneyRemainder = tenders.reduce((sum, payment) => sum + remainderOf(payment), 0);
        // Money P2 #2: the refund taking everything left on the lines also takes the order's rounding bridge.
        const roundingMinor = roundingForRefund(counted, lines.map(({ input, item }) => ({ line: item, quantity: input.quantity })), refundedOf, returned);
        const raw = lines.reduce((sum, { input, item }) => sum + shareOf(item, input.quantity), 0) + shippingMinor + adjustmentMinor
          + roundingMinor;
        // TallyUI ADR-094: the cash rounding part of that, recorded on the command's first Refund for the v4 sales report.
        const cashRoundingMinor = cashRoundingForRefund(counted, lines.map(({ input, item }) => ({ line: item, quantity: input.quantity })), refundedOf, returned);
        // ADR 0009 item 6: on v2 the till names the cash rounding this refund returns; it must be the server's figure.
        const roundingRefusal = version >= 2
          ? cashRoundingRefusal(payload.cashRoundingMinor ?? 0, saleCashRoundingMinor(order), cashRoundingMinor, returned) : undefined;
        if (roundingRefusal) throw await unlessHeld(new Unstored(refuse(id, 'amount_mismatch', roundingRefusal.message,
          { expectedRoundingMinor: roundingRefusal.expectedRoundingMinor, requestedRoundingMinor: payload.cashRoundingMinor ?? 0 })));
        const server = Math.min(Math.max(raw, 0), moneyRemainder);
        // #469: a final refund consumed by negative rounding must be handled in Vendure admin.
        if (roundingMinor < 0 && raw <= 0 && shippingMinor <= refundableShipping) {
          throw await unlessHeld(new Unstored(refuse(id, 'rounding_exceeds_rest', REFUND_ROUNDING_EXCEEDS_MESSAGE,
            { roundingMinor, restMinor: raw - roundingMinor })));
        }
        if (shippingMinor > refundableShipping || raw !== server || server !== totalMinor) {
          throw await unlessHeld(new Unstored(refuse(id, 'amount_mismatch', `Refund total ${totalMinor} does not match the server's ${server}`,
            { expectedMinor: totalMinor, serverMinor: server })));
        }
        if (server === 0) throw await unlessHeld(new Unstored(refuse(id, 'nothing_to_refund', 'Nothing to refund')));

        const refunds: OrderRefundResult['refunds'] = [];
        const byMethod: Record<string, number> = {};
        // #601: check every tender that takes a share before refunding any of them.
        const planOf = () => {
          const plan: Array<{ payment: Payment; share: number }> = [];
          let left = server - paidOut.reduce((sum, leg) => sum + leg.total, 0);
          for (const payment of tenders) {
            const leg = found.get(payment.id);
            const share = leg ?? Math.min(Math.max(left, 0), remainderOf(payment));
            if (share === 0) continue;
            plan.push({ payment, share });
            if (leg === undefined) left -= share;
          }
          return { plan, left };
        };
        let { plan, left } = planOf();
        // #1326: a refund that is not Failed, on a card that stands before a payment of the plan, may be why the plan left that card, on which an earlier send can have paid; only one Settled by Stripe is different.
        const unsettled = (card: Payment) => card.refunds.some(({ state, metadata }) => state !== 'Failed'
          && !(state === 'Settled' && typeof metadata?.stripeRefundId === 'string' && metadata.stripeRefundId.length > 0));
        const passedOver = () => unsettled(cards[0]) && plan.some(({ payment }) => tenders.indexOf(payment) > tenders.indexOf(cards[0]));
        // #1306, #1321, #1323: always ask for split cards. With one card, a cash destination checks a release in doubt only for a cash-only plan.
        const reachesCard = plan.some(({ payment }) => isTallyStripePayment(payment));
        if (!(version >= 4 && unconfirmed) && (cards.length > 1 || (cards.length === 1 &&
          (payload.destination === 'cash' ? doubts && !reachesCard : doubts || reachesCard || passedOver())))) {
          await askStripe(cards, !!doubts && !reachesCard);
          ({ plan, left } = planOf());
          if (found.size && readErrors.size) throw readErrors.values().next().value;
        }
        const overfull = plan.some(({ payment, share }) => found.has(payment.id) && share > remainderOf(payment, false));
        // #1327: what Stripe holds does not fit this refund, so nothing more is paid.
        if (left !== 0 || overfull || (unseen && plan.some(({ payment }) => !found.has(payment.id)))) throw held();
        if (payload.destination === 'cash') {
          const payment = plan.find(({ payment }) => isTallyStripePayment(payment))?.payment;
          if (payment) throw new Unstored(refuse(id, 'invalid_payload',
            `destination: cash cannot refund Stripe Terminal payment ${this.orders.encodeId(payment.id)}; refund it to original_method`));
        }
        const stripe = plan.some(({ payment }) => isTallyStripePayment(payment)) ? await this.tenderMethods.stripeTerminalMethods(tx) : undefined;
        // #1306: once money was found at Stripe, or a card could not be read and may have paid, a refusal would make the till start a new refund and pay again, so the store repairs the method and the till sends this one again.
        // #1321: with one card, a method that cannot be read is refused as before: a refund that landed stops the next one as refund_mismatch, so nothing is paid twice.
        const blocked = (...[payment, code, message]: Parameters<typeof refusal>) => found.size || (unread.length && cards.length > 1)
          ? new Error(`refund_uncertain: ${message}${found.size ? `; ${already()}` : ''}`) : refusal(payment, code, message);
        // app#623: only a Stripe Terminal method may refund a Stripe Terminal tender; once unusable passes, Vendure's enabled-only lookup can resolve nothing else.
        for (const { payment } of plan) {
          // 3.2a-2 review: Vendure picks either of two enabled methods with the same code, and without one saves a Pending refund.
          const marked = stripe && isTallyStripePayment(payment);
          const held = this.tenderMethods.heldBy(marked ? stripe : methods, payment.method);
          if (held) {
            const own = marked ? 'Stripe Terminal' : 'Tally POS';
            const other = handlerLabel(held);
            throw blocked(payment, 'payment_method_unavailable', `Payment method ${payment.method} is the code of an enabled ${other} payment method in this channel, but this payment needs a ${own} one; give that ${other} method another code, make sure an enabled ${own} payment method has the code ${payment.method}, then refund again`);
          }
          const unusable = this.tenderMethods.unusable(marked ? stripe : methods, payment.method);
          if (unusable) throw blocked(payment, unusable === 'disabled' ? 'payment_method_disabled' : 'payment_method_unavailable', `Payment method ${payment.method} ${{
            disabled: 'is disabled; enable it in the store, then refund again',
            duplicate_code: 'shares its code with another payment method in this channel; give one a unique code, then refund again',
            unknown: marked ? `is not a Stripe Terminal payment method in this channel; this payment was taken by Stripe Terminal, so give a Stripe Terminal payment method the code ${payment.method}, then refund again`
              : `no longer exists in this channel; add a Tally POS payment method with code ${payment.method}, then refund again` }[unusable]}`);
        }
        // #1306: a card whose refunds could not be read may already have paid; the till keeps the refund and sends it again.
        const card = plan.find(({ payment }) => isTallyStripePayment(payment))?.payment;
        const mismatch = (method: string, refundId: string, amount: number) => `Vendure did not settle the refund under payment method ${method} (refund_mismatch: Stripe refund ${refundId} for ${amount} is not recorded in Vendure; reconcile in Stripe before refunding)`;
        if (doubts && !card) {
          for (const payment of unread) {
            if (unsettled(payment) || !doubts.some(d => d.unread.includes(payment.transactionId))) throw readErrors.get(payment) ?? unreadable(payment);
          }
          for (const { payment, refund, counted } of strays) {
            if (!counted) throw refusal(payment, 'payment_method_unavailable', `${mismatch(payment.method, refund.id, refund.amount)}; ${tail()}`);
          }
          if (unconfirmed && version < 4) {
            const row = foundRows.find(row => doubts.some(d => d.clientRefundId === row.metadata.tallyClientRefundId));
            if (row) {
              const payment = cards.find(card => idsAreEqual(card.id, row.paymentId))!;
              throw refusal(payment, 'payment_method_unavailable', `${mismatch(payment.method, row.metadata.stripeRefundId, row.total)}; ${tail()}`);
            }
          }
          if (unread.length) {
            const refunds = doubts.filter(d => unread.some(card => d.unread.includes(card.transactionId))).map(({ unread, ...refund }) => refund);
            const givenUpMinor = refunds.reduce((sum, refund) => sum + refund.amountMinor, 0);
            const amount = this.reconciler.formatMoney(givenUpMinor, this.reconciler.moneyPrecision(), order.currencyCode);
            const approval = (await approvals.findBy({ channelId: String(tx.channelId), kind: 'refund_in_doubt', droppedKey: String(order.id),
              approvedBy: Not(IsNull()), usedAt: IsNull(), expiresAt: MoreThan(new Date()) })).find(({ droppedCommands: data }) =>
              data && 'totalMinor' in data && data.totalMinor === server && data.givenUpMinor === givenUpMinor);
            if (!approval) throw new Unstored(refuse(id, 'refund_approval_required',
              `The card payment cannot be checked in Stripe, and ${amount} of refunds on this sale was released without knowing whether Stripe paid any of it. The customer may already have part or all of it by card. Look in the Stripe account that took the payment before you hand over cash. A manager must approve this refund.`,
              { orderId: payload.orderId, givenUpMinor, refunds }));
            await approvals.update(approval.id, { usedAt: new Date(), usedByCommandId: id });
            await this.orderService.addNoteToOrder(tx, { id: order.id, isPublic: false,
              note: `Refund ${payload.clientRefundId} was paid while the card payment could not be checked in Stripe; ${amount} of refunds on this sale had been released before. Cashier: ${approval.takenBy}. Approved by: ${approval.approvedByName}.` });
          }
        } else if (unread.length) throw unreadable(unread[0]);
        // ADR 0015: these stop the refund before the first POST, unless its own money at Stripe already covers every card's share; the handler records that.
        if (plan.some(({ payment, share }) => isTallyStripePayment(payment) && found.get(payment.id) !== share)) {
          for (const { payment, refund, counted } of strays) {
            // Money a row already counts stops only a plan that pays from its card, where the handler would refuse after another card is paid.
            // #1321: with one card the handler converges that row itself just before it pays.
            if (counted && ((cards.length < 2 && !unconfirmed) || !plan.some(leg => leg.payment === payment && !found.has(payment.id)))) continue;
            const message = mismatch(payment.method, refund.id, refund.amount);
            throw blocked(payment, 'payment_method_unavailable', found.size ? message : `${message}; ${tail()}`);
          }
          // #1327: neither answer below fits when Stripe already holds a part of this refund.
          if (unconfirmed && found.size) throw held();
          if (unconfirmed && version >= 4) throw notConfirmed();
          if (unconfirmed && card) {
            // Versions 1 to 3 cannot name the total: the answer they got before these refunds had rows, naming the newest one.
            const madeAt = (refund: Refund) => refund.metadata?.stripeCreatedAt ?? '';
            const own = foundRows.filter(refund => idsAreEqual(refund.paymentId, card.id));
            const newest = (own.length ? own : foundRows).reduce((left, right) => madeAt(right) >= madeAt(left) ? right : left);
            throw refusal(card, 'payment_method_unavailable', `${mismatch(card.method, newest.metadata.stripeRefundId, newest.total)}; ${tail()}`);
          }
        }
        const paidNow: PaidNow[] = [];
        const lateNote: { found: string[]; paid: string[] } = { found: [], paid: [] };
        for (const { payment, share } of plan) {
          withTallyRefund(tx, { ...tallyRefund,
            lines: refunds.length ? [] : lines.map(({ input, line }) => ({ orderLineId: String(line.id), quantity: input.quantity })),
            cashRoundingMinor: refunds.length ? 0 : cashRoundingMinor,
            roundingMinor: refunds.length ? 0 : roundingMinor,
          });
          const answer = await this.orderService.refundOrder(tx, {
            paymentId: payment.id, amount: share, reason: payload.reason,
            lines: refunds.length ? [] : lines.map(({ input, line }) => ({ orderLineId: line.id, quantity: input.quantity })),
            shipping: refunds.length ? 0 : shippingMinor, adjustment: 0,
          });
          // #1309: an earlier card was paid, or this one may be: Vendure moves the refund's state after the handler has answered, and a store's rule can refuse that. A refused move to Failed paid nothing.
          // A refusal would make the till drop this refund, with that money unrecorded, so the till sends the same one again until Vendure accepts it.
          if (isGraphQlErrorResult(answer)) {
            const moveRefused = isTallyStripePayment(payment) && answer.errorCode === 'REFUND_STATE_TRANSITION_ERROR';
            const mayBePaid = moveRefused && !('toState' in answer && answer.toState === 'Failed');
            const reason = ('transitionError' in answer && answer.transitionError) || answer.message;
            const refused = `Vendure refused the refund under payment method ${payment.method} (${answer.errorCode}: ${reason})`;
            if (paidOut.length || mayBePaid) throw new Error(`refund_uncertain: ${refused}`
              + `${mayBePaid ? '; this card may already have been refunded at the card processor' : ''}${paidOut.length ? `; ${already()}` : ''}`);
            if (moveRefused) throw refusal(payment, 'payment_method_unavailable', `${refused}; ${tail()}`);
          }
          const refund = unwrap(answer);
          // #601: an unsettled tender paid nothing out. Refusal rolls back earlier Vendure refunds,
          // so name any earlier legs another processor already paid out; with money at Stripe the refund is held instead (#1327).
          // #598: a Pending leg was ordered at the card processor; it counts as refunded, with its real state in the result.
          // A Pending leg with no transaction id was never ordered at a processor (no handler ran), so it is refused like any unsettled leg.
          if ((refund.state !== 'Settled' && refund.state !== 'Pending') || (refund.state === 'Pending' && !refund.transactionId)) {
            if (paidOut.some(leg => leg.stripe)) throw held();
            const error = refund.metadata?.stripeRefundError;
            const reason = typeof error === 'string' && error.length > 0 ? ` (${error})` : '';
            throw refusal(payment, 'payment_method_unavailable', `Vendure did not settle the refund under payment method ${payment.method}${reason}; ${tail()}`);
          }
          if (typeof refund.transactionId === 'string' && refund.transactionId.length > 0
            && !paidOut.some(leg => leg.transactionId === refund.transactionId)) paidOut.push({ transactionId: refund.transactionId, total: refund.total, stripe: isTallyStripePayment(payment) });
          refunds.push({ id: this.orders.encodeId(refund.id), paymentId: this.orders.encodeId(payment.id), totalMinor: refund.total, state: refund.state });
          const method = refund.metadata.tallyMethod;
          byMethod[method] = (byMethod[method] ?? 0) + refund.total;
          if (late) {
            const money = this.reconciler.formatMoney(refund.total, this.reconciler.moneyPrecision(), order.currencyCode);
            const by = isTallyStripePayment(payment) ? 'stripe' : 'till';
            if (found.has(payment.id)) lateNote.found.push(`${money} (${refund.transactionId})`);
            else {
              paidNow.push({ refundId: this.orders.encodeId(refund.id), method, by });
              lateNote.paid.push(`${money} by ${by === 'stripe' ? 'Stripe' : method}`);
            }
          }
        }
        const restock: Array<{ orderLineId: ID; quantity: number }> = [];
        for (const { input, line } of lines) {
          if (!input.restock) continue;
          const fulfilled = await this.connection.getRepository(tx, FulfillmentLine).find({ where: { orderLineId: line.id } });
          const cancelled = await this.connection.getRepository(tx, Cancellation).find({ where: { orderLine: { id: line.id } } });
          const quantity = Math.min(input.quantity, fulfilled.reduce((sum, item) => sum + item.quantity, 0) - cancelledQuantity(cancelled));
          if (quantity > 0) restock.push({ orderLineId: line.id, quantity });
        }
        if (restock.length) await this.stock.createCancellationsForOrderLines(tx, restock);
        let warning: CashierCheckRefused | undefined;
        if (attribution && 'refused' in attribution && cashierCheckId !== undefined) {
          warning = { code: 'cashier_check_refused', cashierCheckId, reason: attribution.refused };
          await this.orderService.addNoteToOrder(tx, { id: order.id, isPublic: false,
            note: cashierCheckRefusedNote(warning, payload.cashierRef, payload.clientRefundId) });
        }
        if (late) {
          await this.orderService.addNoteToOrder(tx, { id: order.id, isPublic: false, note: [
            `Refund ${payload.clientRefundId} was recorded after its register session ${session.id} was closed.`,
            `Already refunded at Stripe: ${lateNote.found.join(', ')}.`,
            ...(lateNote.paid.length ? [`Paid now: ${lateNote.paid.join(', ')}.`] : []),
            late.open ? `The register's open session was then ${late.open.id}.` : 'The register had no open session then.',
          ].join(' ') });
        }
        // #1328: afterClose names the legs paid by this late command, so that the till hands over only that cash.
        const result: RefundResult = { id, status: 'applied', refund: { totalMinor: server, byMethod, refunds, ...(late ? { afterClose: { paidNow } } : {}) }, ...(warning ? { warnings: [warning] } : {}) };
        await this.connection.getRepository(tx, TallyCommand).update(id, { status: result.status, result: { ...result } });
        return result;
      });
      return applied ?? (await this.refusals.answer(ctx, command))!;
    } catch (error) {
      try {
        if (error instanceof CommandNeedsAdminError) {
          if (!claimed || error === heldError) throw error;
          return await this.refusals.hold(ctx, command, error);
        }
        if (error instanceof Unstored) return await this.refusals.refused(ctx, command, error.result, heldError);
        if (error instanceof ErrorResultThrown) {
          const { errorCode, message } = error.result;
          const result = refuse(id, 'platform_error', `${errorCode}: ${message}`, { platformCode: errorCode, platformMessage: message });
          return await this.refusals.refused(ctx, command, result, heldError);
        }
      } catch (storeError) {
        if (storeError instanceof CommandNeedsAdminError) throw storeError;
        error = storeError;
      }
      throw transientAfterClaim(id, error, claimed);
    }
  }
}
