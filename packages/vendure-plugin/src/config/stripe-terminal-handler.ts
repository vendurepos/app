import { randomUUID } from 'node:crypto';
import { ConfigService, LanguageCode, Logger, Order, Payment, PaymentMethodHandler, Refund, TransactionalConnection } from '@vendure/core';
import type { ID, PaymentMethodConfigOptions, RequestContext } from '@vendure/core';
import { In, Not } from 'typeorm';
import { isMarkedFailed } from '../service/channel-refunds';
import { STRIPE_INTENT_LOCK_NAMESPACE, TALLY_STRIPE_TERMINAL_HANDLER_CODE } from '../service/constants';
import { loggerCtx } from '../service/errors';
import { ConvergenceAbortError, PendingRefundReconciler, REFUND_RUNNING, tillRefundKey } from '../service/pending-refund-reconciler';
import { refundItemsExceeded } from '../service/refund-items-left';
import { withinStripeReadBudget } from '../service/stripe-read-budget';
import { StripeConfigurationError, StripeRequestError, StripeTerminalClient, type StripePaymentIntent, type StripeRefund } from '../service/stripe-terminal-client';
import { isTallyRoute, tallyRefundMetadata, tallyRefundOf } from './strategies';

export { TALLY_STRIPE_TERMINAL_HANDLER_CODE } from '../service/constants';
// At money precision 2 (checked before every Stripe amount), Vendure amounts are hundredths; decline Stripe's zero- and three-decimal currencies rather than guess, and ISK and UGX out of caution.
export const STRIPE_NON_TWO_DECIMAL_CURRENCIES = new Set('BIF CLP DJF GNF JPY KMF KRW MGA PYG RWF UGX VND VUV XAF XOF XPF ISK BHD JOD KWD OMR TND'.split(' '));
/** #1412: whatever holds the order row, a cash refund among others, may change what is left to refund. */
const ORDER_CHANGING = 'This order is being changed right now, so this payment was not refunded. Nothing was sent to the card. Try again in a moment.';
const stripeTerminalArgs = {
  secretKey: { type: 'string' as const, required: true, ui: { component: 'password-form-input' },
    label: [{ languageCode: LanguageCode.en, value: 'Stripe secret key' }] },
  locationId: { type: 'string' as const, required: true,
    label: [{ languageCode: LanguageCode.en, value: 'Stripe Terminal location id' }] },
};
export type StripeTerminalDeps = {
  /** Vendure's money precision (decimal places); Stripe Terminal is only safe at 2 (#597 N-5). */
  moneyPrecision: () => number;
  clientFor: (secretKey: string) => StripeTerminalClient;
  /** Waits for, then holds until the transaction ends, the lock on this PaymentIntent (#597). Throws outside a transaction, or in one that is not READ COMMITTED. */
  lockPaymentIntent: (ctx: RequestContext, paymentIntentId: string) => Promise<void>;
  /** True when a Payment other than Declined/Cancelled/Error already has this transactionId. */
  transactionIdInUse: (ctx: RequestContext, transactionId: string) => Promise<boolean>;
  /** #704: the live payment (Authorized or Settled) of another order that records this PaymentIntent, if any; read after the PaymentIntent lock. */
  paymentIntentHeldElsewhere: (ctx: RequestContext, paymentIntentId: string, orderId: ID) => Promise<{ paymentId: ID; orderId: ID; orderCode: string } | undefined>;
  /** The payment's Refund rows as the database holds them now; read after the PaymentIntent lock (#604). */
  recordedRefunds: (ctx: RequestContext, payment: Payment) => Promise<Array<Pick<Refund, 'transactionId' | 'state' | 'metadata'>>>;
  /** #1391: why a dashboard refund of these order lines names more than is left to refund, if it does; read after the PaymentIntent lock. */
  itemsExceeded: (ctx: RequestContext, payment: Payment, orderId: ID, lines: Array<{ orderLineId: ID; quantity: number }> | null | undefined, amount: number) => Promise<string | undefined>;
  /** Moves the payment's Pending refunds on by Stripe's list, under the PaymentIntent lock (ADR 0010 decision 2). */
  convergePendingRefunds: (ctx: RequestContext, order: Order, payment: Payment, list: { data: StripeRefund[] }, secretKey: string) => Promise<Array<{ id: ID; state: string }> | void>;
};

export async function lockStripePaymentIntent(connection: TransactionalConnection, ctx: RequestContext, paymentIntentId: string): Promise<void> {
  const repository = connection.getRepository(ctx, Payment);
  // #602 review: outside a transaction the xact lock is released as soon as it is taken, so refuse instead of racing.
  if (!repository.manager.queryRunner?.isTransactionActive) throw new Error(`stripe_lock_outside_transaction: PaymentIntent ${paymentIntentId} must be locked inside a transaction`);
  // #604 review: the reads after this lock only see a concurrent commit under READ COMMITTED; any later snapshot would miss it.
  const [{ transaction_isolation: isolation }] = await repository.query('SHOW transaction_isolation');
  if (isolation !== 'read committed') throw new StripeConfigurationError(`stripe_isolation_unsupported: PaymentIntent ${paymentIntentId} needs READ COMMITTED; this transaction is ${isolation}`);
  await repository.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [STRIPE_INTENT_LOCK_NAMESPACE, paymentIntentId]);
}

export async function stripePaymentIntentRecorded(connection: TransactionalConnection, ctx: RequestContext, paymentIntentId: string): Promise<boolean> {
  return await connection.getRepository(ctx, Payment).count({ where: { transactionId: paymentIntentId, state: Not(In(['Declined', 'Cancelled', 'Error'])) } }) > 0;
}

/** #704: the live payment (Authorized or Settled) of another order that records this PaymentIntent, if any. */
export async function stripePaymentIntentHeldElsewhere(connection: TransactionalConnection, ctx: RequestContext, paymentIntentId: string, orderId: ID): Promise<{ paymentId: ID; orderId: ID; orderCode: string } | undefined> {
  const payment = await connection.getRepository(ctx, Payment).createQueryBuilder('payment')
    .innerJoin('payment.order', 'order').addSelect(['order.id', 'order.code'])
    .where('payment.transactionId = :paymentIntentId', { paymentIntentId })
    .andWhere('payment.state IN (:...states)', { states: ['Authorized', 'Settled'] })
    .andWhere('order.id <> :orderId', { orderId })
    .orderBy('payment.id', 'ASC').getOne();
  return payment ? { paymentId: payment.id, orderId: payment.order.id, orderCode: payment.order.code } : undefined;
}

export function stripeTerminalHandlerOptions(deps?: Partial<StripeTerminalDeps>): PaymentMethodConfigOptions<typeof stripeTerminalArgs> {
  let connection: TransactionalConnection;
  let configService: ConfigService;
  let reconciler: PendingRefundReconciler;
  const moneyPrecision = deps?.moneyPrecision ?? (() => configService.entityOptions.moneyStrategy.precision ?? 2);
  const clientFor = deps?.clientFor ?? (key => new StripeTerminalClient(key));
  const lockPaymentIntent = deps?.lockPaymentIntent ?? ((ctx, id) => lockStripePaymentIntent(connection, ctx, id));
  const transactionIdInUse = deps?.transactionIdInUse ?? ((ctx, id) => stripePaymentIntentRecorded(connection, ctx, id));
  const paymentIntentHeldElsewhere = deps?.paymentIntentHeldElsewhere ?? ((ctx, id, orderId) => stripePaymentIntentHeldElsewhere(connection, ctx, id, orderId));
  const recordedRefunds = deps?.recordedRefunds ?? (async (ctx, payment) =>
    connection.getRepository(ctx, Refund).find({ where: { paymentId: payment.id } }));
  const itemsExceeded = deps?.itemsExceeded ?? ((ctx, payment, orderId, lines, amount) => refundItemsExceeded(connection, ctx, payment, orderId, lines, amount));
  const convergePendingRefunds = deps?.convergePendingRefunds ?? (async (ctx, order, payment, list, secretKey) => {
    // ADR 0010 d2, app#615 item 5: only a failure before publication with a clean rollback lets the refund carry on.
    const runner = connection.getRepository(ctx, Refund).manager.queryRunner;
    if (!runner?.isTransactionActive) return reconciler.applyStripeList(ctx, order, payment.id, list, secretKey);
    await runner.query('SAVEPOINT tally_converge');
    let rows;
    try {
      rows = await reconciler.applyStripeList(ctx, order, payment.id, list, secretKey);
    } catch (error) {
      if (error instanceof ConvergenceAbortError) throw error;
      try { await runner.query('ROLLBACK TO SAVEPOINT tally_converge'); }
      catch (rollbackError) { throw new ConvergenceAbortError(`convergence_incomplete: could not roll back the convergence of ${payment.transactionId} (${String(rollbackError)})`, rollbackError); }
      throw error;
    }
    try { await runner.query('RELEASE SAVEPOINT tally_converge'); }
    catch (releaseError) { throw new ConvergenceAbortError(`convergence_incomplete: could not release the convergence of ${payment.transactionId} (${String(releaseError)})`, releaseError); }
    return rows;
  });
  return {
    code: TALLY_STRIPE_TERMINAL_HANDLER_CODE,
    description: [{ languageCode: LanguageCode.en, value: 'Stripe Terminal tender' }],
    args: stripeTerminalArgs,
    init(injector) { connection = injector.get(TransactionalConnection); configService = injector.get(ConfigService); reconciler = injector.get(PendingRefundReconciler); },
    async createPayment(ctx, order, amount, args, metadata) {
      if (ctx.apiType !== 'custom' || !isTallyRoute(ctx)) {
        return { amount, state: 'Declined', errorMessage: 'Stripe Terminal tender is only available to the POS route', metadata };
      }
      const decline = (message: string) => ({ amount, state: 'Declined' as const, errorMessage: 'payment_unverified: ' + message, metadata });
      // These causes are store-wide, so the sale is not refused for them (TallyUI #219).
      const misconfigured = (message: string) => ({ amount, state: 'Declined' as const, errorMessage: 'store_configuration: ' + message, metadata });
      const precision = moneyPrecision();
      if (precision !== 2) return misconfigured(`Stripe Terminal needs Vendure's money precision of 2; this server uses ${precision}`);
      const code = order.currencyCode.toUpperCase();
      if (STRIPE_NON_TWO_DECIMAL_CURRENCIES.has(code)) return misconfigured(`Stripe Terminal cannot take ${code}: its minor unit differs from Vendure's`);
      const tender = metadata.tender;
      const id = tender?.reference;
      if (typeof id !== 'string' || !/^pi_[A-Za-z0-9]{1,255}$/.test(id)) return decline('no Stripe PaymentIntent id on the payment');
      const verify = () => withinStripeReadBudget(ctx, async ms => clientFor(args.secretKey).retrievePaymentIntent(id, ms)).then(pi => {
        if (pi.status !== 'requires_capture' && pi.status !== 'succeeded') return decline(`PaymentIntent ${id} is ${pi.status}`);
        if (pi.status === 'requires_capture' && pi.amount_capturable !== amount) return decline(`PaymentIntent ${id} has ${pi.amount_capturable} capturable, expected ${amount}`);
        if (pi.status === 'succeeded' && pi.amount_received !== amount) return decline(`PaymentIntent ${id} has ${pi.amount_received} captured, expected ${amount}`);
        if (pi.currency.toLowerCase() !== order.currencyCode.toLowerCase()) return decline(`PaymentIntent ${id} has currency ${pi.currency}, expected ${order.currencyCode}`);
        if (!pi.metadata.tally_client_payment_id || pi.metadata.tally_client_payment_id !== tender.clientPaymentId) return decline(`PaymentIntent ${id} is for another payment`);
        return pi;
      }, (error: unknown) => {
        if (error instanceof StripeConfigurationError) return misconfigured(error.message);
        if (!(error instanceof StripeRequestError)) throw error;
        if (error.uncertain) return { amount, state: 'Error' as const, errorMessage: 'payment_uncertain: ' + error.message, metadata };
        if (error.status === 401 || error.status === 403) return misconfigured(error.requestId ? `${error.message} (Stripe request ${error.requestId})` : error.message);
        return decline(error.message);
      });
      const first = await verify();
      if (!('object' in first)) return first;
      try {
        await lockPaymentIntent(ctx, id);
      } catch (error) {
        if (error instanceof StripeConfigurationError) return misconfigured(error.message);
        throw error;
      }
      // #1019: another transaction may have cancelled the PaymentIntent between the first read and the lock.
      const pi = await verify();
      if (!('object' in pi)) return pi;
      if (await transactionIdInUse(ctx, id)) return decline(`PaymentIntent ${id} is already recorded`);
      const card = typeof pi.latest_charge === 'object' ? pi.latest_charge?.payment_method_details?.card_present : undefined;
      return { amount, state: pi.status === 'succeeded' ? 'Settled' : 'Authorized', transactionId: pi.id, metadata: { ...metadata, stripe: {
        paymentIntentId: pi.id, ...(card?.brand != null ? { brand: card.brand } : {}), ...(card?.last4 != null ? { last4: card.last4 } : {}),
      } } };
    },
    async settlePayment(ctx, order, payment, args) {
      const precision = moneyPrecision();
      if (precision !== 2) return { success: false, state: 'Authorized', metadata: { stripeCapture: 'refused' },
        errorMessage: `capture_refused: Stripe Terminal needs Vendure's money precision of 2; this server uses ${precision}; capture in Stripe` };
      const client = clientFor(args.secretKey);
      const id = payment.transactionId;
      const settled = (pi: StripePaymentIntent) => pi.status === 'succeeded' && pi.amount_received === payment.amount;
      const failed = async (pi: StripePaymentIntent, message: string) => {
        let stripeHold: 'released' | 'release_failed' | undefined;
        if (pi.status === 'requires_capture') {
          try {
            // #702: a fresh key per attempt; Stripe replays a saved failure for 24 h, and a second cancel is harmless.
            const release = await client.cancelPaymentIntent(id, `tally-release-${id}-${randomUUID()}`);
            stripeHold = release.status === 'canceled' ? 'released' : 'release_failed';
          } catch { stripeHold = 'release_failed'; }
          if (stripeHold === 'release_failed') message += `; the card hold was not released, cancel PaymentIntent ${id} in Stripe`;
        }
        return { success: false as const, state: 'Error' as const, errorMessage: 'capture_failed: ' + message,
          metadata: { stripeCapture: 'failed', ...(stripeHold && { stripeHold }) } };
      };
      let key = `tally-capture-${id}`;
      if (payment.metadata?.stripeCapture === 'uncertain') {
        const pi = await client.retrievePaymentIntent(id).catch(() => undefined);
        if (pi && settled(pi)) return { success: true };
        // #1068: a marked payment Stripe already captured for another amount is definite; capturing again would replay the saved 5xx for 24 h.
        if (pi?.status === 'succeeded') return failed(pi, `PaymentIntent ${id} is ${pi.status}, received ${pi.amount_received} of ${payment.amount}`);
        if (pi?.status === 'requires_capture') key += `-${randomUUID()}`;
      }
      try {
        const pi = await client.capturePaymentIntent(id, payment.amount, key);
        return settled(pi) ? { success: true } : failed(pi, `PaymentIntent ${id} is ${pi.status}, received ${pi.amount_received} of ${payment.amount}`);
      } catch (error) {
        if (!(error instanceof StripeRequestError)) throw error;
        const pi = await client.retrievePaymentIntent(id).catch(() => undefined);
        if (pi && settled(pi)) return { success: true };
        if (!pi || (error.uncertain && pi.status !== 'canceled')) return { success: false, state: 'Authorized', errorMessage: 'capture_uncertain: ' + error.message,
          metadata: { stripeCapture: 'uncertain' } };
        return failed(pi, error.message);
      }
    },
    async cancelPayment(ctx, order, payment, args) {
      const client = clientFor(args.secretKey);
      const id = payment.transactionId;
      let pi: StripePaymentIntent | undefined;
      let refusal: string | undefined;
      // #704: the PaymentIntent lock, then never cancel a hold another order's live payment records.
      const refused = (message: string, prefix = 'cancel_refused: ') => ({ success: false as const, state: payment.state as Exclude<typeof payment.state, 'Cancelled'>, errorMessage: prefix + message });
      try {
        await lockPaymentIntent(ctx, id);
      } catch (error) {
        if (error instanceof StripeConfigurationError) return refused(error.message);
        throw error;
      }
      const hit = await paymentIntentHeldElsewhere(ctx, id, order.id);
      if (hit) return refused(`PaymentIntent ${id} is held by order ${hit.orderCode} (payment ${hit.paymentId}); it was not cancelled`, 'cancel_held_elsewhere: ');
      try {
        // #702: a fresh key per attempt; Stripe replays a saved failure for 24 h, and a second cancel is harmless.
        pi = await client.cancelPaymentIntent(id, `tally-cancel-${id}-${payment.id}-${randomUUID()}`);
      } catch (error) {
        if (!(error instanceof StripeRequestError)) throw error;
        refusal = error.message;
        pi = await client.retrievePaymentIntent(id).catch(() => undefined);
        if (error.uncertain && pi?.status !== 'canceled' && pi?.status !== 'succeeded') {
          return { success: false, state: 'Authorized', errorMessage: 'cancel_uncertain: ' + error.message };
        }
      }
      if (pi?.status === 'canceled') return { success: true };
      if (pi?.status === 'succeeded') return { success: false, state: 'Error',
        errorMessage: `cancel_refused: PaymentIntent ${id} was captured; refund it instead` };
      return { success: false, state: 'Authorized', errorMessage: 'cancel_failed: ' + (refusal ?? `PaymentIntent ${id} is ${pi?.status}`) };
    },
    async createRefund(ctx, input, amount, order, payment, args) {
      const till = isTallyRoute(ctx) && tallyRefundOf(ctx);
      const metadata = tallyRefundMetadata(ctx, payment) ?? {};
      const precision = moneyPrecision();
      if (precision !== 2) return { state: 'Failed', metadata: { ...metadata,
        stripeRefundError: `refund_refused: Stripe Terminal needs Vendure's money precision of 2; this server uses ${precision}; refund in Stripe` } };
      const mapRefund = (refund: Awaited<ReturnType<StripeTerminalClient['createRefund']>>) => {
        if (refund.status === 'succeeded') {
          return { state: 'Settled' as const, transactionId: refund.id, metadata: { ...metadata, stripeRefundStatus: refund.status, stripeRefundId: refund.id } };
        }
        // #598: Stripe has ordered the money but not paid it out; the refund stays Pending until it is re-read.
        if (refund.status === 'pending') {
          return { state: 'Pending' as const, transactionId: refund.id, metadata: { ...metadata, stripeRefundStatus: refund.status, stripeRefundId: refund.id } };
        }
        if (refund.status === 'failed' || refund.status === 'canceled') return { state: 'Failed' as const, metadata: { ...metadata, stripeRefundError: refund.status } };
        throw new Error(`refund_uncertain: Stripe refund ${refund.id} is ${refund.status}`);
      };
      try {
        // ADR 0015 decision 7: the till has its own rule for refunds found at Stripe (order.refund).
        const admin = isTallyRoute(ctx) ? undefined : await reconciler?.beforeAdminRefund(ctx, payment);
        if (admin?.busy) return { state: 'Failed', metadata: { ...metadata, stripeRefundError: REFUND_RUNNING } };
        await lockPaymentIntent(ctx, payment.transactionId);
        const client = clientFor(args.secretKey);
        const list = await client.listRefunds(payment.transactionId).catch(error => {
          if (!till || !(error instanceof StripeRequestError)) throw error;
          // #1321: an earlier try of this refund may have been paid, so the till waits, however certain Stripe's answer is.
          throw new Error('refund_uncertain: could not read the refunds of ' + payment.transactionId + ': ' + error.message.replaceAll(args.secretKey, '[redacted]'));
        });
        if (list.has_more) throw new Error('refund_uncertain: Stripe lists more than 100 refunds for ' + payment.transactionId);
        let converged: Array<{ id: ID; state: string }> | void = undefined;
        try {
          converged = await convergePendingRefunds(ctx, order, payment, list, args.secretKey);
        } catch (error) {
          const message = (error instanceof Error ? error.message : String(error)).replaceAll(args.secretKey, '[redacted]');
          if (error instanceof ConvergenceAbortError) throw new Error(`${message}; payment ${payment.transactionId} was not refunded, retry the refund`);
          Logger.warn(`Could not converge Pending refunds on ${payment.transactionId}: ${message}`, loggerCtx);
        }
        const stop = admin && await reconciler.foundRefundsStop(ctx, order, payment.id, list.data, args.secretKey, admin.seen);
        if (stop) return { state: 'Failed', metadata: { ...metadata, stripeRefundError: stop } };
        // ADR 0010 d4: the key reads the states convergence just produced, so a retry after a sibling is observed failed reproduces it.
        const now = new Map((converged ?? []).map(row => [String(row.id), row.state]));
        const current = (payment.refunds ?? []).map(refund => ({ refund, state: now.get(String(refund.id)) ?? refund.state }));
        // Use the prior non-failed total so an operator's retry of the same refund reproduces the key.
        const refundedSoFar = current.reduce((sum, { refund, state }) => sum + (state === 'Failed' ? 0 : refund.total), 0);
        // app#1088: a refund Stripe failed or canceled in the create answer names its Stripe refund; a retry needs a new key, or Stripe replays that answer for 24 h.
        const failed = current.filter(({ refund, state }) => state === 'Failed' && (isMarkedFailed(refund) || now.has(String(refund.id))
          || (typeof refund.metadata?.stripeRefundId === 'string' && refund.metadata.stripeRefundId.length > 0))).length;
        // ADR 0010 decision 7: Vendure's refundable check ran before this pass; a late landing adopted here may leave less to refund.
        if (refundedSoFar + amount > payment.amount) return { state: 'Failed', metadata: { ...metadata,
          stripeRefundError: `refund_exceeds_payment: refund ${amount} on ${payment.transactionId} would take its refunds to ${refundedSoFar + amount}, above the payment's ${payment.amount}; reload the order` } };
        const key = till ? tillRefundKey(till.clientRefundId, payment)
          : `tally-refund-${payment.transactionId}-${payment.id}-${refundedSoFar}-${amount}${failed ? `-failed${failed}` : ''}`;
        const fresh = await recordedRefunds(ctx, payment);
        const recorded = new Set(fresh.filter(refund => refund.state !== 'Failed').map(refund => refund.metadata?.stripeRefundId ?? refund.transactionId));
        const live = list.data.filter(refund => refund.status !== 'failed' && refund.status !== 'canceled');
        // ADR 0010 decision 7, one Stripe refund, one row: Vendure read the refunds before this lock, so a concurrent admin refund can reach a Pending row's key.
        if (fresh.some(refund => refund.state === 'Pending' && refund.metadata?.tallyRefundKey === key && !refund.metadata?.stripeRefundId)) return { state: 'Failed', metadata: { ...metadata,
          stripeRefundError: `refund_pending: a refund of ${amount} on ${payment.transactionId} under this key is still waiting for Stripe; wait until it is recorded or marked as not reached, then reload the order` } };
        const match = live.find(refund => refund.metadata?.tally_refund_key === key && refund.amount === amount);
        if (match && recorded.has(match.id)) return { state: 'Failed', metadata: { ...metadata,
          stripeRefundError: `refund_already_recorded: Stripe refund ${match.id} for ${match.amount} is already recorded in Vendure; reload the order before refunding again` } };
        if (match) return mapRefund(match);
        // ADR 0010 decision 7, one Stripe refund, one row: a stale read rebuilds the key of a row that has since failed, and a POST under it gets Stripe's first answer again. A live refund under the key was adopted above (#604).
        const keyed = fresh.find(refund => refund.metadata?.tallyRefundKey === key
          || list.data.some(entry => entry.metadata?.tally_refund_key === key && entry.id === (refund.metadata?.stripeRefundId ?? refund.transactionId)));
        if (keyed) return { state: 'Failed', metadata: { ...metadata,
          stripeRefundError: `refund_key_used: a ${keyed.state} refund on ${payment.transactionId} already carries this refund's key; reload the order before refunding again` } };
        const unrecorded = live.find(refund => !recorded.has(refund.id));
        if (unrecorded) return { state: 'Failed', metadata: { ...metadata,
          stripeRefundError: `refund_mismatch: Stripe refund ${unrecorded.id} for ${unrecorded.amount} is not recorded in Vendure; reconcile in Stripe before refunding` } };
        if (!till && input.lines?.some(line => line.quantity > 0)) {
          // Never wait for the order row while holding the PaymentIntent lock (ADR 0010 decision 1).
          const orders = connection.getRepository(ctx, Order);
          const locked = await orders.createQueryBuilder('order').select('order.id').setLock('for_no_key_update').setOnLocked('skip_locked')
            .where('order.id = :id', { id: order.id }).getOne();
          if (!locked) return { state: 'Failed', metadata: { ...metadata, stripeRefundError: ORDER_CHANGING } };
          // #1251: change the row so a refund above READ COMMITTED that began earlier fails instead of missing this one.
          await orders.createQueryBuilder().update().set({ updatedAt: () => '"updatedAt"' }).where({ id: locked.id }).callListeners(false).execute();
        }
        const exceeded = till ? undefined : await itemsExceeded(ctx, payment, order.id, input.lines, amount);
        if (exceeded) return { state: 'Failed', metadata: { ...metadata, stripeRefundError: exceeded } };
        let refund: StripeRefund;
        try {
          refund = await client.createRefund(payment.transactionId, amount, key);
        } catch (error) {
          if (till || !(error instanceof StripeRequestError) || !error.uncertain) throw error;
          const redacted = error.message.replaceAll(args.secretKey, '[redacted]');
          return { state: 'Pending', metadata: { ...metadata, tallyRefundKey: key, stripeRefundStatus: 'uncertain',
            tallyUncertainAt: new Date().toISOString(),
            stripeRefundError: `refund_uncertain: ${redacted}; the outcome at Stripe is unknown. The POS records it from Stripe's refund list, or marks it as not reached if Stripe shows no refund with its key an hour after the request. Do not refund it again while it is pending.` } };
        }
        const mapped = mapRefund(refund);
        if (mapped.state === 'Failed') return { ...mapped, metadata: { ...mapped.metadata, tallyRefundKey: key, stripeRefundId: refund.id } };
        return mapped;
      } catch (error) {
        if (!(error instanceof StripeRequestError)) throw error;
        const message = error.message.replaceAll(args.secretKey, '[redacted]');
        // #1321: an idempotency_error proves that an earlier POST with the till refund's key reached Stripe.
        if (error.uncertain || (till && error.type === 'idempotency_error')) throw new Error('refund_uncertain: ' + message + '; the outcome at Stripe is unknown, so retry the same amount to resolve');
        return { state: 'Failed', metadata: { ...metadata, stripeRefundError: message } };
      }
    },
  };
}

export function createStripeTerminalHandler(deps?: Partial<StripeTerminalDeps>): PaymentMethodHandler<typeof stripeTerminalArgs> {
  return new PaymentMethodHandler(stripeTerminalHandlerOptions(deps));
}

export const tallyStripeTerminalHandler = createStripeTerminalHandler();
