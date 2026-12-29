import { Injectable } from '@nestjs/common';
import type { HistoryEntryType } from '@vendure/common/lib/generated-types';
import { ConfigService, EntityNotFoundError, EventBus, HistoryService, ID, idsAreEqual, Logger, Order, OrderService, Payment, PaymentMethod, Refund, RefundEvent, RequestContext, RequestContextService, TransactionalConnection, Type } from '@vendure/core';
import { In, Like, Raw } from 'typeorm';
import { tallyRefundMethod } from '../config/strategies';
import { TallyRegisterApproval } from '../entities/register.entities';
import { minorToMajor } from '../vendored/money';
import { STRIPE_INTENT_LOCK_NAMESPACE, TALLY_STRIPE_TERMINAL_HANDLER_CODE } from './constants';
import { loggerCtx } from './errors';
import { refundDoubts } from './refund-doubt';
import { jsonbOf } from './sql-json';
import { isTallyStripePayment } from './stripe-marker';
import { StripeRequestError, StripeTerminalClient, type ListedStripeRefund, type StripeRefund } from './stripe-terminal-client';

/** ADR 0010 decision 6: Stripe fails a refund still pending 45 days after it was created (insufficient_funds); docs.stripe.com/refunds, read 2026-12-01. */
export const PENDING_REFUND_ATTENTION_DAYS = 45;
/** ADR 0010 decision 7: an uncertain admin refund with no refund under its key this long after it was created never reached Stripe. Stripe keeps idempotency keys for at least 24 hours (docs.stripe.com/api/idempotent_requests, read 2026-12-05). */
export const UNCERTAIN_REFUND_GRACE_MS = 3_600_000;
/** ADR 0010 decision 7: the task and the admin mutation look for a late landing this long after the row was created, Stripe's idempotency-key lifetime (docs.stripe.com/api/idempotent_requests, read 2026-12-05). A refund command's handler pass looks at any age. */
export const LATE_ADOPTION_WINDOW_MS = 24 * 3_600_000;
/** ADR 0010 decision 7, "Which clock": refund.createdAt is the start of the refund mutation's transaction, which begins before the handler runs (Vendure saves the row after it returns), and the handler stamps tallyUncertainAt after its payment-intent lock and its Stripe calls, so the task's database filter reaches this much further back than the 24 hours. A margin, not a bound: the lock waits for its holder; a row stamped later is left to the handler pass and the admin mutation. */
export const UNCERTAIN_STAMP_LAG_MS = 3_600_000;
/** ADR 0010 decision 7, "Which clock": when the plugin recorded the uncertain answer; rows from before the stamp fall back to createdAt. */
function uncertainSince(refund: Pick<Refund, 'createdAt' | 'metadata'>): number {
  const stamped = Date.parse(refund.metadata?.tallyUncertainAt);
  return Number.isFinite(stamped) ? stamped : refund.createdAt.getTime();
}
/** ADR 0010 decision 7: a Failed uncertain admin refund that Stripe has not yet listed under its key. */
export function isUnreachedFailed(refund: Pick<Refund, 'state' | 'metadata'>): boolean {
  return refund.state === 'Failed' && typeof refund.metadata?.tallyRefundKey === 'string' && !refund.metadata.stripeRefundId &&
    String(refund.metadata.stripeRefundError ?? '').startsWith('never_reached:');
}
/** ADR 0010 decision 1: the reconcile transaction's lock_timeout. It never waits on the Order row or the PaymentIntent lock (it skips); this bounds waits on the refund rows it locks. */
export const RECONCILE_LOCK_TIMEOUT = '5s';
// The task's worst case in pending-refund-task.ts assumes each payment is bounded.
const STAMP_LOCK_TIMEOUT = '2s';
// Stripe amounts reach the plugin in hundredths only: the handler refuses every other currency (STRIPE_NON_TWO_DECIMAL_CURRENCIES), and ICU gives 0 for some it accepts, e.g. HUF (app#1103 F1).
export const STRIPE_AMOUNT_DECIMALS = 2;
/** ADR 0010 decision 1: one Stripe deadline per payment for the task, shared across the order's payments for an order read (app#615 item 3). */
export const RECONCILE_STRIPE_DEADLINE_MS = 10_000;

/** ADR 0015 decision 1: an admin refund's key names no till refund, so a run waits this long for Vendure's own transaction before it takes the refund for a lost one. */
export const FOUND_ADMIN_REFUND_GRACE_SECONDS = 3600;
/** ADR 0015 decision 4: a till refund that has no row this long after Stripe made it is lost to the till. Until then the till that sent it adopts it, with its items and session; Stripe keeps an idempotency key for at least as long. */
export const LOST_TILL_REFUND_SECONDS = 24 * 3600;
/** ADR 0015 decision 5: how far back the task looks for refunds made in Stripe, how much it reads for that, and how many of a run's payments they may take. */
const FOUND_LIST_SECONDS = 7 * 24 * 3600;
const FOUND_LIST_MAX_PAGES = 10;
export const FOUND_LIST_DEADLINE_MS = 60_000;
export const FOUND_TASK_MAX_PAYMENTS = 10;

/** The till's Stripe key: one clientRefundId on one payment. The handler refunds under it and findTillRefund looks for it. */
export const tillRefundKey = (clientRefundId: string, payment: Pick<Payment, 'id' | 'transactionId'>) =>
  `tally-refund-${clientRefundId}-${payment.transactionId}-${payment.id}`;
const secretKeyOf = (method: PaymentMethod) => method.handler.args.find(arg => arg.name === 'secretKey')!.value;

/** ADR 0015 decision 7: the answer to an admin refund that would have to wait for a lock while it holds one. */
export const REFUND_RUNNING = 'Another refund of this order is running, so this payment was not refunded. Try again in a moment.';
// Vendure's dashboard sends one refundOrder request per ticked payment, one after the other, so nobody can have read the reason behind a mark this young.
const ADMIN_SEEN_AFTER_SECONDS = 30;
const SEEN_BEFORE_LOCK = Symbol('vendurepos.seenBeforeLock');
type AdminContext = RequestContext & { [SEEN_BEFORE_LOCK]?: Set<string> };
/** What Postgres's to_json writes for a timestamptz; a mark in any other form does not count. */
const DATABASE_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-](0\d|1[0-5]):[0-5]\d)$/;
export type ReconciledRefund = { id: ID; state: string; needsAttention: boolean; checked: boolean };

/** app#615 item 5: a convergence failure that must refuse the refund. */
export class ConvergenceAbortError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'ConvergenceAbortError';
  }
}

@Injectable()
export class PendingRefundReconciler {
  /** Replaced in tests. */
  clientFor: (secretKey: string) => StripeTerminalClient = key => new StripeTerminalClient(key);
  /** Replaced in tests. */
  now: () => Date = () => new Date();
  /** Replaced in tests. */
  deadlineMs = RECONCILE_STRIPE_DEADLINE_MS;
  /** Vendure raw units, plugin raw everywhere. */
  moneyPrecision: () => number = () => this.configService.entityOptions.moneyStrategy.precision ?? 2;
  constructor(private connection: TransactionalConnection, private orderService: OrderService, private historyService: HistoryService, private contexts: RequestContextService, private configService: ConfigService, private eventBus: EventBus) {}

  formatMoney(minor: number, decimals: number, currency: string): string {
    return `${minorToMajor(minor, decimals)} ${currency}`;
  }

  private warn(message: string, secretKey: string) {
    Logger.warn(secretKey ? message.replaceAll(secretKey, '[redacted]') : message, loggerCtx);
  }

  private overdue(refund: Refund) {
    return this.now().getTime() - refund.createdAt.getTime() > PENDING_REFUND_ATTENTION_DAYS * 86_400_000;
  }

  private lateCandidate(refund: Refund) {
    return isUnreachedFailed(refund) && this.now().getTime() - uncertainSince(refund) <= LATE_ADOPTION_WINDOW_MS;
  }

  /** The payment's one Stripe Terminal method in ctx's channel, or undefined when none or several match. With `preferEnabled`, the only enabled one of several with the payment's code is taken: Vendure refunds through that one. */
  private async stripeMethodOf(ctx: RequestContext, payment: Payment, preferEnabled = false): Promise<PaymentMethod | undefined> {
    const repository = this.connection.getRepository(ctx, PaymentMethod);
    const channels = { id: ctx.channelId };
    const byCode = await repository.findBy({ code: payment.method, channels });
    const candidates = !byCode.length && isTallyStripePayment(payment) ? await repository.findBy({ channels }) : byCode;
    const methods = candidates.filter(method => method.handler.code === TALLY_STRIPE_TERMINAL_HANDLER_CODE);
    if (methods.length === 1) return methods[0];
    const enabled = preferEnabled && byCode.length ? methods.filter(method => method.enabled) : [];
    if (enabled.length === 1) return enabled[0];
    if (methods.length > 1) this.warn(byCode.length ? `Multiple Stripe Terminal methods match payment ${payment.id}; not reconciling its refunds` :
      `Several Stripe Terminal methods could take payment ${payment.id}, whose method ${payment.method} no longer exists; not reconciling its refunds`, '');
    else if (byCode.length && isTallyStripePayment(payment)) this.warn(
      `Payment ${payment.id} was taken by Stripe Terminal, but its method code ${payment.method} now belongs to another payment handler; not reconciling its refunds`, '');
    return undefined;
  }

  /** #1306: `own`, the live Stripe refund an earlier attempt of this till refund made on this payment, if any; `stray`, the newest other one that the handler would refuse as refund_mismatch (ADR 0015), one with no row at all first; it is `counted` when a row carries its key, as after an uncertain refund that was settled by hand under another reference. Writes nothing and takes no lock, so the caller holds the PaymentIntent's; a failed lookup throws, so it is never read as "no refund". `payment_unknown` (#1321): Stripe says that it does not have this payment, as after the store changed its Stripe account. */
  async findTillRefund(ctx: RequestContext, payment: Payment, clientRefundId: string): Promise<{ own?: StripeRefund; stray?: StripeRefund; counted?: boolean } | 'no_method' | 'payment_unknown'> {
    const method = await this.stripeMethodOf(ctx, payment, true);
    if (!method) return 'no_method';
    const secretKey = secretKeyOf(method);
    try {
      const list = await this.clientFor(secretKey).listRefunds(payment.transactionId);
      if (list.has_more) throw new Error('Stripe lists more than 100 refunds');
      const live = list.data.filter(refund => refund.status !== 'failed' && refund.status !== 'canceled');
      const own = live.find(refund => refund.metadata?.tally_refund_key === tillRefundKey(clientRefundId, payment));
      // Read here, under the lock: an admin refund may have committed since the caller read the payment.
      const rows = (await this.connection.getRepository(ctx, Refund).findBy({ paymentId: payment.id })).filter(row => row.state !== 'Failed');
      const recorded = new Set(rows.map(row => row.metadata?.stripeRefundId ?? row.transactionId)); // As the handler reads them.
      const counted = ({ metadata }: StripeRefund) => metadata?.tally_refund_key !== undefined && rows.some(row => row.metadata?.tallyRefundKey === metadata.tally_refund_key);
      const strays = live.filter(refund => refund !== own && !recorded.has(refund.id));
      const stray = strays.find(refund => !counted(refund)) ?? strays[0];
      return { own, stray, counted: stray && counted(stray) };
    } catch (error) {
      if (error instanceof StripeRequestError && error.status === 404 && error.code === 'resource_missing' && error.message.includes(payment.transactionId)) return 'payment_unknown';
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`refund_uncertain: could not read the refunds of ${payment.transactionId}: ${secretKey ? message.replaceAll(secretKey, '[redacted]') : message}`);
    }
  }

  /** With `recordFound` (ADR 0015) it also adds a row for each Stripe refund no row stands for; only the till's refund, the admin mutation and the task's own search (reconcileDue) ask for that. */
  async reconcilePayment(ctx: RequestContext, paymentId: ID, deadlineAt = Date.now() + this.deadlineMs, { recordFound = false } = {}): Promise<ReconciledRefund[]> {
    const orders = this.connection.getRepository(ctx, Order);
    if (orders.manager.queryRunner?.isTransactionActive === true) {
      throw new Error('reconcile_inside_transaction: reconcile Pending refunds in their own transaction, before any other lock');
    }
    let pending: Refund[] = [];
    let secretKey = '';
    try {
      const payment = await this.connection.getRepository(ctx, Payment).findOne({ where: { id: paymentId }, relations: ['order', 'refunds'] });
      const find = recordFound && payment?.state === 'Settled' && isTallyStripePayment(payment);
      if (!payment?.order || !find && !payment.refunds.some(refund => refund.state === 'Pending' || this.lateCandidate(refund))) return [];
      const order = await orders.findOne({ where: { id: payment.order.id }, relations: ['channels'] });
      if (!order?.channels.some(channel => String(channel.id) === String(ctx.channelId))) return [];
      const method = await this.stripeMethodOf(ctx, payment);
      if (!method) return [];
      pending = payment.refunds.filter(refund => refund.state === 'Pending');
      secretKey = secretKeyOf(method);
      return await this.connection.withTransaction(ctx, async tx => {
        const refunds = this.connection.getRepository(tx, Refund);
        await refunds.query(`SET LOCAL lock_timeout = '${RECONCILE_LOCK_TIMEOUT}'`);
        // ADR 0010 decision 1: never wait on a lock here, since waiting could deadlock Vendure's admin refundOrder. The holder converges these refunds only when
        // it works on the same payment (a refund command under this PaymentIntent lock, or a reconcile of it); a split tender's other payment does not, so they wait for the next run.
        const locked = await this.tryIntentLock(tx, payment);
        if (!locked || !await this.tryOrderRow(tx, order.id)) {
          Logger.debug(`Skipping pending refunds for payment ${paymentId}: ${locked ? 'Order row' : 'PaymentIntent lock'} is busy`, loggerCtx);
          return pending.map(refund => ({ id: refund.id, state: 'Pending', checked: false, needsAttention: this.overdue(refund) }));
        }
        const current = await refunds.find({ where: { paymentId, state: In(['Pending', 'Failed']) }, order: { id: 'ASC' } });
        if (!find && !current.some(refund => refund.state === 'Pending' || this.lateCandidate(refund))) return [];
        let timer: ReturnType<typeof setTimeout> | undefined;
        let list;
        try {
          const remaining = deadlineAt - Date.now();
          if (remaining <= 0) throw new Error(`reconcile_deadline: the read's deadline passed before payment ${paymentId}`);
          list = await Promise.race([this.clientFor(secretKey).listRefunds(payment.transactionId), new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`reconcile_deadline: Stripe read exceeded ${remaining} ms`)), remaining);
          })]);
        } finally { clearTimeout(timer); }
        if (list.has_more) throw new Error('reconcile_uncertain: Stripe lists more than 100 refunds for ' + payment.transactionId);
        const rows = await this.applyStripeList(tx, order, paymentId, list, secretKey);
        if (find) rows.push(...await this.recordFoundRefunds(tx, order, paymentId, list.data, secretKey) ?? []);
        return rows;
      });
    } catch (error) {
      this.warn(`Could not reconcile pending refunds for payment ${paymentId}: ${String(error)}`, secretKey);
      return pending.map(refund => ({ id: refund.id, state: 'Pending', checked: false, needsAttention: this.overdue(refund) }));
    }
  }

  /** Moves the payment's Pending refunds on by Stripe's refund list (ADR 0010 decision 1). The caller runs it inside a transaction on ctx and holds the PaymentIntent lock (the reconciler also holds the Order row); it locks the payment's Pending refund rows itself. */
  async applyStripeList(ctx: RequestContext, order: Order, paymentId: ID, list: { data: StripeRefund[] }, secretKey: string): Promise<ReconciledRefund[]> {
    const refunds = this.connection.getRepository(ctx, Refund);
    const locked = (await refunds.find({ where: { paymentId, state: In(['Pending', 'Failed']) }, order: { id: 'ASC' }, lock: { mode: 'pessimistic_write' } }))
      .filter(refund => refund.state === 'Pending' || isUnreachedFailed(refund));
    const recorded = new Set((await refunds.find({ where: { paymentId } })).map(refund => refund.metadata?.stripeRefundId ?? refund.transactionId).filter(Boolean));
    const rows: ReconciledRefund[] = [];
    let published = false;
    try { for (const refund of locked) {
      if (refund.state === 'Failed') {
        const key = refund.metadata.tallyRefundKey;
        const match = list.data.find(entry => entry.metadata?.tally_refund_key === key);
        if (!match || !['succeeded', 'pending', 'requires_action', 'failed', 'canceled'].includes(match.status)) {
          if (match) this.warn(`Unknown Stripe status ${match.status} for refund ${match.id}`, secretKey);
          refund.metadata.tallyCheckedAt = this.now().toISOString();
          await refunds.save(refund);
          continue;
        }
        if (recorded.has(match.id)) {
          this.warn(`Stripe refund ${match.id} carries key ${key} but is already recorded on another refund of this payment; not adopting it`, secretKey);
          refund.metadata.tallyCheckedAt = this.now().toISOString();
          await refunds.save(refund); continue;
        }
        if (match.amount !== refund.total) {
          this.warn(`Stripe refund ${match.id} carries key ${key} but refunds ${match.amount}, not ${refund.total}; not adopting it`, secretKey);
          const first = !refund.metadata.tallyUnmatchedAt;
          refund.metadata.tallyCheckedAt = this.now().toISOString();
          if (first) refund.metadata.tallyUnmatchedAt = refund.metadata.tallyCheckedAt;
          await refunds.save(refund);
          if (first) {
            published = true;
            const money = this.formatMoney(refund.total, this.moneyPrecision(), order.currencyCode);
            const stripeMoney = this.formatMoney(match.amount, STRIPE_AMOUNT_DECIMALS, order.currencyCode);
            const note = `Card refund of ${money} was marked as not reached, but Stripe's refund ${match.id} under its key (${key}) refunds ${stripeMoney}, not ${money}, so the POS does not match it to this refund. Stripe may have paid the customer ${stripeMoney}. Check it in Stripe before you retry the refund or pay the customer another way.`;
            await this.historyService.createHistoryEntryForOrder({ ctx, orderId: order.id, type: 'ORDER_NOTE' as HistoryEntryType.ORDER_NOTE, data: { note } }, false);
          }
          continue;
        }
        refund.transactionId = match.id;
        refund.metadata = { ...refund.metadata, stripeRefundId: match.id, stripeRefundStatus: match.status };
        recorded.add(match.id);
        if (match.status === 'failed' || match.status === 'canceled') {
          refund.metadata.stripeRefundError = match.failure_reason ? `${match.status}: ${match.failure_reason}` : match.status;
          await refunds.save(refund);
          continue;
        }
        delete refund.metadata.stripeRefundError;
        refund.metadata.tallyLateAdoptionAt = this.now().toISOString();
        await refunds.save(refund);
        published = true;
        const result = await this.orderService.transitionRefundToState(ctx, refund.id, match.status === 'succeeded' ? 'Settled' : 'Pending', match.id);
        if (!('state' in result)) throw new Error(result.message);
        const money = this.formatMoney(refund.total, this.moneyPrecision(), order.currencyCode);
        const note = `Card refund ${match.id} of ${money} reached Stripe after it was marked as not reached; it is recorded as ${result.state} now. Do not pay the customer again.`;
        await this.historyService.createHistoryEntryForOrder({ ctx, orderId: order.id, type: 'ORDER_NOTE' as HistoryEntryType.ORDER_NOTE, data: { note } }, false);
        rows.push({ id: refund.id, state: result.state, checked: true, needsAttention: false });
        continue;
      }
      let stripeId = refund.metadata?.stripeRefundId ?? refund.transactionId;
      const key = refund.metadata?.tallyRefundKey;
      const unadopted = typeof key === 'string' && !refund.metadata.stripeRefundId;
      const match = unadopted ? list.data.find(entry => entry.metadata?.tally_refund_key === key) : list.data.find(entry => entry.id === stripeId);
      if (unadopted && match) {
        const money = this.formatMoney(refund.total, this.moneyPrecision(), order.currencyCode);
        const saveUnmatched = async (note: string) => {
          const first = !refund.metadata.tallyUnmatchedAt;
          refund.metadata.tallyCheckedAt = this.now().toISOString();
          if (first) refund.metadata.tallyUnmatchedAt = refund.metadata.tallyCheckedAt;
          await refunds.save(refund);
          if (first) {
            published = true;
            await this.historyService.createHistoryEntryForOrder({ ctx, orderId: order.id, type: 'ORDER_NOTE' as HistoryEntryType.ORDER_NOTE, data: { note } }, false);
          }
        };
        if (recorded.has(match.id)) {
          this.warn(`Stripe refund ${match.id} carries key ${key} but is already recorded on another refund of this payment; not adopting it`, secretKey);
          await saveUnmatched(`Card refund of ${money} stays pending: Stripe's refund ${match.id} under its key (${key}) is already recorded on another refund of this payment, so the POS does not record it twice. This refund still counts as paid out. Check the order's refunds in Stripe. Do not pay the customer again until you have.`);
          rows.push({ id: refund.id, state: 'Pending', checked: false, needsAttention: this.overdue(refund) });
          continue;
        }
        if (match.amount !== refund.total) {
          this.warn(`Stripe refund ${match.id} carries key ${key} but refunds ${match.amount}, not ${refund.total}; not adopting it`, secretKey);
          const stripeMoney = this.formatMoney(match.amount, STRIPE_AMOUNT_DECIMALS, order.currencyCode);
          await saveUnmatched(`Card refund of ${money} stays pending: Stripe's refund ${match.id} under its key (${key}) refunds ${stripeMoney}, not ${money}, so the POS does not match it to this refund. This refund still counts as paid out. Check it in Stripe. Do not pay the customer again until you have.`);
          rows.push({ id: refund.id, state: 'Pending', checked: false, needsAttention: this.overdue(refund) });
          continue;
        }
        stripeId = match.id;
        refund.transactionId = match.id;
        refund.metadata.stripeRefundId = match.id;
        recorded.add(match.id);
      }
      let state: Refund['state'] = refund.state;
      let checked = true;
      const money = this.formatMoney(refund.total, this.moneyPrecision(), order.currencyCode);
      let note: string | undefined;
      if (unadopted && !match) {
        const now = this.now();
        if (now.getTime() - uncertainSince(refund) <= UNCERTAIN_REFUND_GRACE_MS) {
          refund.metadata.tallyCheckedAt = now.toISOString();
          await refunds.save(refund);
          rows.push({ id: refund.id, state: 'Pending', checked: true, needsAttention: false });
          continue;
        }
        refund.metadata = { ...refund.metadata, tallyFailedObservedAt: now.toISOString(), stripeRefundError: `never_reached: Stripe lists no refund with key ${key}` };
        await refunds.save(refund);
        published = true;
        const result = await this.orderService.transitionRefundToState(ctx, refund.id, 'Failed');
        if (!('state' in result)) throw new Error(result.message);
        state = result.state;
        note = `Card refund of ${money} did not reach Stripe: an hour after the request, Stripe's refund list showed no refund with its key (${key}). Its units stay refunded; retry the refund or pay the customer another way.`;
      } else if (match?.status === 'succeeded') {
        refund.metadata = { ...refund.metadata, stripeRefundStatus: match.status };
        await refunds.save(refund);
        published = true;
        const result = await this.orderService.transitionRefundToState(ctx, refund.id, 'Settled', stripeId);
        if (!('state' in result)) throw new Error(result.message);
        state = result.state;
      } else if (match?.status === 'failed' || match?.status === 'canceled') {
        const observedAt = this.now().toISOString();
        const reason = match.failure_reason ? `${match.status}: ${match.failure_reason}` : match.status;
        refund.metadata = { ...refund.metadata, stripeRefundStatus: match.status, stripeRefundError: reason, tallyFailedObservedAt: observedAt };
        await refunds.save(refund);
        published = true;
        const result = await this.orderService.transitionRefundToState(ctx, refund.id, 'Failed');
        if (!('state' in result)) throw new Error(result.message);
        state = result.state;
        note = `Card refund ${stripeId} of ${money} was observed failed at Stripe on ${observedAt} (${reason}). ${refund.metadata.tallyFoundAtStripe ? 'The money did not reach the customer. Check it in Stripe.' : 'Its units stay refunded; retry the refund or pay the customer another way.'}`;
      } else if (match?.status === 'pending' || match?.status === 'requires_action') {
        const checkedAt = this.now().toISOString();
        refund.metadata = { ...refund.metadata, stripeRefundStatus: match.status, tallyCheckedAt: checkedAt };
        if (this.overdue(refund) && !refund.metadata.tallyAttentionAt) {
          refund.metadata.tallyAttentionAt = checkedAt;
          note = `Card refund ${stripeId} of ${money} has been pending at Stripe for more than 45 days. Check it in Stripe. Do not pay the customer again while it is pending there.`;
          this.warn(note, secretKey);
        }
        await refunds.save(refund);
      } else {
        this.warn(match ? `Unknown Stripe status ${match.status} for refund ${stripeId}` : `Refund ${stripeId} is missing from Stripe's refund list`, secretKey);
        checked = false;
        const checkedAt = this.now().toISOString();
        refund.metadata = { ...refund.metadata, tallyCheckedAt: checkedAt };
        if (this.overdue(refund) && !refund.metadata.tallyAttentionAt) {
          refund.metadata.tallyAttentionAt = checkedAt;
          note = match
            ? `Card refund ${stripeId} of ${money} has been pending for more than 45 days and Stripe shows it as ${match.status}, which the POS does not handle. Check it in Stripe. Do not pay the customer again until Stripe shows it failed.`
            : `Card refund ${stripeId} of ${money} has been pending for more than 45 days and is not in Stripe's refund list. Check it in Stripe. Do not pay the customer again until Stripe shows it failed.`;
          this.warn(note, secretKey);
        }
        await refunds.save(refund);
      }
      if (note) {
        published = true;
        // HistoryEntryType.ORDER_NOTE's value as a literal: the import above is type-only, because the plugin does not depend on @vendure/common at runtime.
        await this.historyService.createHistoryEntryForOrder({ ctx, orderId: order.id, type: 'ORDER_NOTE' as HistoryEntryType.ORDER_NOTE, data: { note } }, false);
      }
      rows.push({ id: refund.id, state, checked, needsAttention: state === 'Pending' && this.overdue(refund) });
    } } catch (error) {
      if (published && !(error instanceof ConvergenceAbortError)) {
        throw new ConvergenceAbortError(`convergence_incomplete: payment ${paymentId}'s Pending refunds were partly moved before convergence failed (${error instanceof Error ? error.message : String(error)})`, error);
      }
      throw error;
    }
    return rows;
  }

  /** ADR 0015 decisions 1 and 4: the listed refunds of the payment that no Refund row stands for and that are old enough to record; `now` is the database's clock in Unix seconds. */
  private withoutRow<T extends ListedStripeRefund>(listed: T[], payment: Payment, now: number, doubts: Set<string> | undefined): T[] {
    const standing = new Set(payment.refunds.flatMap(row => [row.transactionId, row.metadata?.stripeRefundId, row.metadata?.tallyRefundKey]).filter(Boolean));
    return listed.filter(({ id, status, created, metadata }) => {
      const key = metadata?.tally_refund_key;
      if (status === 'failed' || status === 'canceled' || standing.has(id) || key && standing.has(key)) return false;
      const age = created === undefined ? 0 : now - created;
      const suffix = `-${payment.transactionId}-${payment.id}`;
      if (key?.endsWith(suffix)) return age > LOST_TILL_REFUND_SECONDS ||
        (key.startsWith('tally-refund-') && doubts?.has(key.slice('tally-refund-'.length, -suffix.length)));
      return !key?.startsWith(`tally-refund-${payment.transactionId}-${payment.id}-`) || age > FOUND_ADMIN_REFUND_GRACE_SECONDS;
    });
  }

  /** ADR 0015 decisions 1 and 2: one row for each live Stripe refund of the payment that no Refund row stands for. The caller holds the PaymentIntent lock. The Order row is taken here without waiting: undefined, and nothing recorded, when another transaction has it. A failure throws, so all of it rolls back. */
  private async recordFoundRefunds(ctx: RequestContext, order: Order, paymentId: ID, listed: StripeRefund[], secretKey: string): Promise<ReconciledRefund[] | undefined> {
    const refunds = this.connection.getRepository(ctx, Refund);
    const payment = await this.connection.getRepository(ctx, Payment).findOneOrFail({ where: { id: paymentId }, relations: ['refunds'] });
    if (payment.state !== 'Settled') return [];
    const [{ now }] = await refunds.query('SELECT EXTRACT(EPOCH FROM clock_timestamp())::float8 AS now');
    const doubts = await refundDoubts(this.connection.getRepository(ctx, TallyRegisterApproval), [order.id]);
    const found = this.withoutRow(listed, payment, now, new Set(doubts.get(String(order.id))?.map(d => d.clientRefundId))).filter(({ id, status, amount, currency }) => {
      const problem = !['succeeded', 'pending', 'requires_action'].includes(status) ? `its status ${status} is unknown`
        : this.moneyPrecision() !== STRIPE_AMOUNT_DECIMALS ? `Vendure keeps money with ${this.moneyPrecision()} decimals, not ${STRIPE_AMOUNT_DECIMALS}`
          : currency?.toUpperCase() !== order.currencyCode ? `its currency is ${currency ?? 'not given'}, not ${order.currencyCode}` : undefined;
      if (problem) this.warn(`Stripe refund ${id} (${amount}) of payment ${payment.id} has no Refund row and is not recorded: ${problem}`, secretKey);
      return !problem;
    }).reverse().sort((left, right) => (left.created ?? now) - (right.created ?? now)); // Stripe lists the newest first.
    if (!found.length) return [];
    // Above READ COMMITTED the rows read here can be older than the locks, so a refund could be recorded twice.
    const [{ transaction_isolation: isolation }] = await refunds.query('SHOW transaction_isolation');
    if (isolation !== 'read committed') {
      this.warn(`Refunds found at Stripe are recorded only under READ COMMITTED, not ${isolation}; not recording ${found.map(({ id }) => id).join(', ')} of payment ${payment.id}`, secretKey);
      return [];
    }
    if (!await this.tryOrderRow(ctx, order.id)) return undefined;
    const addNote = (note: string) => this.historyService.createHistoryEntryForOrder({ ctx, orderId: order.id, type: 'ORDER_NOTE' as HistoryEntryType.ORDER_NOTE, data: { note } }, false);
    const recordedAt = new Date(now * 1000).toISOString();
    const rows: ReconciledRefund[] = [];
    let refunded = payment.refunds.filter(row => row.state !== 'Failed').reduce((sum, row) => sum + row.total, 0);
    const [prefix, suffix] = ['tally-refund-', `-${payment.transactionId}-${payment.id}`];
    for (const { id, status, amount, created, metadata } of found) {
      if (refunded + amount > payment.amount) {
        // The whole phrase, not the id alone: the note order.create writes for a sale refunded before it arrived (#1153) names the id too.
        const phrase = `Stripe's refund ${id} is not recorded here`;
        // By its TypeORM name, because @vendure/core exports no history entity (#1077).
        const noted = await this.connection.getRepository(ctx, this.connection.rawConnection.getMetadata('OrderHistoryEntry').target as Type<{ id: ID }>).createQueryBuilder('entry')
          .where('entry.orderId = :orderId AND strpos(entry.data, :phrase) > 0', { orderId: order.id, phrase }).getExists();
        if (!noted) await addNote(`${phrase}: its ${this.formatMoney(amount, STRIPE_AMOUNT_DECIMALS, order.currencyCode)} would take the refunds of card payment ${payment.transactionId} above the ${
          this.formatMoney(payment.amount, STRIPE_AMOUNT_DECIMALS, order.currencyCode)} that was paid. Check the payment in Stripe.`);
        continue;
      }
      refunded += amount;
      const madeAt = created === undefined ? undefined : new Date(created * 1000).toISOString();
      const refund = new Refund({ payment, total: amount, items: 0, shipping: 0, adjustment: 0, lines: [], method: payment.method, reason: 'Refunded in Stripe', state: 'Pending', transactionId: id });
      const key = metadata?.tally_refund_key;
      const clientRefundId = key?.startsWith(prefix) && key.endsWith(suffix) ? key.slice(prefix.length, -suffix.length) : '';
      refund.metadata = { stripeRefundId: id, stripeRefundStatus: status, ...(madeAt && { stripeCreatedAt: madeAt }), tallyFoundAtStripe: recordedAt,
        // The till reads a row with both as its own refund (refundFromOrder). No session: this money left no drawer.
        ...(clientRefundId && { tallyClientRefundId: clientRefundId, tallyMethod: tallyRefundMethod('original_method', payment) }) };
      await refunds.save(refund);
      await this.eventBus.publish(new RefundEvent(ctx, order, refund, 'created'));
      if (status === 'succeeded') {
        const result = await this.orderService.transitionRefundToState(ctx, refund.id, 'Settled', id);
        if (!('state' in result)) throw new Error(result.message);
      }
      const what = `${minorToMajor(amount, STRIPE_AMOUNT_DECIMALS)} of card payment ${payment.transactionId} was`;
      const on = madeAt ? ` on ${madeAt.slice(0, 16).replace('T', ' ')} UTC` : '';
      await addNote(`${status === 'succeeded' ? `${what} refunded in Stripe${on}. It is recorded here now.`
        : `A refund of ${what} ordered in Stripe${on}. It is recorded here now and stays pending until Stripe finishes it.`} No items were returned and no stock was changed.${
        clientRefundId && ' It belongs to a till refund that Vendure never recorded: check its items, and any part of it that was not paid to this card.'}`);
      rows.push({ id: refund.id, state: status === 'succeeded' ? 'Settled' : 'Pending', checked: true, needsAttention: false });
    }
    // Written back unchanged, so that a transaction above READ COMMITTED which read the order earlier fails instead of missing these rows (#1251).
    if (rows.length) await this.connection.getRepository(ctx, Order).createQueryBuilder().update().set({ updatedAt: () => '"updatedAt"' })
      .where({ id: order.id }).callListeners(false).execute();
    return rows;
  }

  async tryIntentLock(ctx: RequestContext, payment: Payment): Promise<boolean> {
    const [{ locked }] = await this.connection.getRepository(ctx, Payment).query('SELECT pg_try_advisory_xact_lock($1, hashtext($2)) AS locked', [STRIPE_INTENT_LOCK_NAMESPACE, payment.transactionId]);
    return locked === true;
  }

  private async tryOrderRow(ctx: RequestContext, id: ID): Promise<boolean> {
    return await this.connection.getRepository(ctx, Order).createQueryBuilder('order').setLock('for_no_key_update').setOnLocked('skip_locked')
      .where('order.id = :id', { id }).getOne() !== null;
  }

  /** The refunds of the payment's order whose mark is committed by now, or this transaction's own, and more than ADMIN_SEEN_AFTER_SECONDS older than this transaction, both by the database's clock.
   * The mark is not cast in SQL: one that is no time would fail the query, for other orders too. Here it does not count, so the next stop writes it new. */
  private async seenInAdmin(ctx: RequestContext, paymentId: ID): Promise<Set<string>> {
    const rows = await this.connection.getRepository(ctx, Refund).createQueryBuilder('refund').select('refund.id', 'id')
      .addSelect(`${jsonbOf('refund.metadata')} ->> 'tallySeenInAdminAt'`, 'mark').addSelect(`to_json(transaction_timestamp()) #>> '{}'`, 'began')
      .innerJoin('refund.payment', 'payment').innerJoin('payment.order', 'order').innerJoin('order.payments', 'own').where('own.id = :id', { id: paymentId })
      .getRawMany<{ id: ID; mark: string | null; began: string }>();
    return new Set(rows.filter(({ mark, began }) => mark !== null && DATABASE_TIME.test(mark)
      && new Date(mark.slice(0, 10)).toJSON()?.slice(0, 10) === mark.slice(0, 10) // JavaScript turns 30 February into 2 March, so the date is compared with itself.
      && Date.parse(mark) < Date.parse(began) - ADMIN_SEEN_AFTER_SECONDS * 1000).map(({ id }) => String(id)));
  }

  /** ADR 0015 decision 7: look before the resolver waits for the order. Nobody had read a mark committed during that wait when the request began. */
  async lookBeforeLock(ctx: RequestContext, paymentId: ID): Promise<void> {
    (ctx as AdminContext)[SEEN_BEFORE_LOCK] = await this.seenInAdmin(ctx, paymentId);
  }

  /** The resolver already holds the card locks. For direct OrderService calls the handler takes the first look here.
   * If it holds one card lock and another is busy, waiting could deadlock with the till. */
  async beforeAdminRefund(ctx: RequestContext, payment: Payment): Promise<{ seen: Set<string>; busy: boolean }> {
    const seen = (ctx as AdminContext)[SEEN_BEFORE_LOCK] ?? await this.seenInAdmin(ctx, payment.id);
    const [{ holding }] = await this.connection.getRepository(ctx, Refund).query(`SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()
      AND classid = CAST($1 AS oid) AND objsubid = 2) AS holding`, [STRIPE_INTENT_LOCK_NAMESPACE]);
    return { seen, busy: holding === true && !await this.tryIntentLock(ctx, payment) };
  }

  /** ADR 0015 decision 7: records what Stripe has for every card of the order, and returns the reason to stop this admin refund, if any.
   * Refunds stop until one begins more than ADMIN_SEEN_AFTER_SECONDS after the last stop for a found refund: each such stop marks every unseen row again,
   * so a long row of cards, one request each, does not outrun the marks. A refund counts as seen only when `seen` and a second look, after the last lock, both say so:
   * the second is needed because a stop that commits while this request waits starts the 30 seconds again. The caller holds this payment's PaymentIntent lock, so no other lock is waited for. */
  async foundRefundsStop(ctx: RequestContext, order: Order, paymentId: ID, listed: StripeRefund[], secretKey: string, seen: Set<string>): Promise<string | undefined> {
    const payment = await this.connection.getRepository(ctx, Payment).findOne({ where: { id: paymentId }, relations: ['order', 'order.payments'] });
    if (!payment?.order) return undefined;
    await this.recordFoundRefunds(ctx, order, paymentId, listed, secretKey); // Order row busy: the handler refuses as refund_mismatch.
    const others = payment.order.payments.filter(other => !idsAreEqual(other.id, paymentId) && other.state === 'Settled' && isTallyStripePayment(other))
      .sort((left, right) => left.transactionId < right.transactionId ? -1 : 1);
    for (const other of others) {
      const method = await this.stripeMethodOf(ctx, other, true);
      if (!method) return `The refunds of card payment ${other.transactionId} of this order cannot be read from Stripe, so this payment was not refunded. Give exactly one Stripe Terminal payment method in this channel the code ${other.method}, then refund again.`;
      if (!await this.tryIntentLock(ctx, other)) return REFUND_RUNNING;
      const key = secretKeyOf(method);
      let list;
      try {
        list = await this.clientFor(key).listRefunds(other.transactionId);
        if (list.has_more) throw new Error('Stripe lists more than 100 refunds');
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return `The refunds of card payment ${other.transactionId} of this order could not be read from Stripe (${key ? message.replaceAll(key, '[redacted]') : message}), so this payment was not refunded. ${
          error instanceof StripeRequestError && error.uncertain ? 'Try again. If it keeps failing, make' : 'Make'} the refund in Stripe.`;
      }
      await this.applyStripeList(ctx, order, other.id, list, key);
      if (!await this.recordFoundRefunds(ctx, order, other.id, list.data, key)) return REFUND_RUNNING;
    }
    const refunds = this.connection.getRepository(ctx, Refund);
    const still = await this.seenInAdmin(ctx, paymentId);
    const unseen = (await refunds.find({ where: { payment: { order: { id: payment.order.id } } } }))
      .filter(row => row.state !== 'Failed' && row.metadata?.tallyFoundAtStripe !== undefined && !(seen.has(String(row.id)) && still.has(String(row.id))));
    if (!unseen.length) return undefined;
    // As text, because a JavaScript date drops the microseconds.
    const [{ at }] = await refunds.query(`SELECT to_json(clock_timestamp()) #>> '{}' AS at`);
    for (const row of unseen) row.metadata = { ...row.metadata, tallySeenInAdminAt: at };
    await refunds.save(unseen);
    return `${minorToMajor(unseen.reduce((sum, row) => sum + row.total, 0), STRIPE_AMOUNT_DECIMALS)} of this order was already refunded in Stripe. The refund is recorded on the order now. If you still want to pay back more, wait a minute, then refund again.`;
  }

  async reconcileOrder(ctx: RequestContext, orderId: ID, options: { recordFound?: boolean } = {}): Promise<ReconciledRefund[]> {
    const deadlineAt = Date.now() + this.deadlineMs;
    const order = await this.orderService.findOne(ctx, orderId, ['payments']);
    if (!order) throw new EntityNotFoundError('Order', orderId);
    const rows: ReconciledRefund[] = [];
    for (const payment of order.payments) rows.push(...await this.reconcilePayment(ctx, payment.id, deadlineAt, options));
    return rows;
  }

  /** Stripe's refunds of the last FOUND_LIST_SECONDS, read once for each secret key. A read that fails or ends early keeps the pages it has. */
  private async recentRefunds(methods: PaymentMethod[], now: number): Promise<ListedStripeRefund[]> {
    const listed: ListedStripeRefund[] = [];
    const until = Date.now() + FOUND_LIST_DEADLINE_MS;
    for (const secretKey of new Set(methods.map(secretKeyOf))) {
      try {
        for (let page = 0, more = true, after: string | undefined; more; page++) {
          if (page === FOUND_LIST_MAX_PAGES) throw new Error(`it has more than ${FOUND_LIST_MAX_PAGES} pages`);
          const left = until - Date.now();
          if (left <= 0) throw new Error(`the ${FOUND_LIST_DEADLINE_MS} ms for it are over`);
          const list = await this.clientFor(secretKey).listRefundsSince(Math.floor(now) - FOUND_LIST_SECONDS, after, Math.min(this.deadlineMs, left));
          listed.push(...list.data);
          after = list.data.at(-1)?.id;
          more = list.has_more && after !== undefined;
        }
      } catch (error) {
        this.warn(`Could not read all recent refunds from Stripe, so one made there may be recorded later: ${String(error)}`, secretKey);
        if (Date.now() >= until) break;
      }
    }
    return listed;
  }

  /** ADR 0015 decision 5: the Stripe Terminal payments with a recent refund at Stripe that still lacks its row, the oldest such refund first. */
  private async paymentsLackingRows(methods: PaymentMethod[]): Promise<Payment[]> {
    if (this.moneyPrecision() !== STRIPE_AMOUNT_DECIMALS) return [];
    const [{ now }] = await this.connection.rawConnection.query('SELECT EXTRACT(EPOCH FROM clock_timestamp())::float8 AS now');
    const byIntent = new Map<string, ListedStripeRefund[]>();
    for (const refund of (await this.recentRefunds(methods, now)).filter(entry => entry.payment_intent))
      byIntent.set(refund.payment_intent!, [...byIntent.get(refund.payment_intent!) ?? [], refund]);
    const payments = await this.connection.rawConnection.getRepository(Payment).find({
      where: { state: 'Settled', transactionId: In([...byIntent.keys()]) }, relations: ['refunds', 'order', 'order.channels'], order: { id: 'ASC' },
    });
    const doubts = await refundDoubts(this.connection.rawConnection.getRepository(TallyRegisterApproval), payments.map(payment => payment.order.id));
    return payments.filter(isTallyStripePayment).map(payment => ({ payment, lacking: this.withoutRow(byIntent.get(payment.transactionId)!, payment, now, new Set(doubts.get(String(payment.order.id))?.map(d => d.clientRefundId))) }))
      .filter(({ lacking }) => lacking.length).map(({ payment, lacking }) => ({ payment, oldest: Math.min(...lacking.map(({ created }) => created ?? now)) }))
      .sort((left, right) => left.oldest - right.oldest).map(({ payment }) => payment);
  }

  /** ADR 0010 decision 2, app#615 item 1: the task takes found refunds only in the first order channel with exactly one matching Stripe Terminal method, then Pending refunds by oldest check or attempt, falling back to the first shared channel for those. */
  async reconcileDue(maxPayments: number): Promise<{ payments: number }> {
    const allMethods = await this.connection.rawConnection.getRepository(PaymentMethod).find({ relations: ['channels'] });
    const methods = allMethods.filter(method => method.handler.code === TALLY_STRIPE_TERMINAL_HANDLER_CODE);
    if (!methods.length) return { payments: 0 };
    const reconcilable = (payment?: Payment) => payment?.order && (methods.some(method => method.code === payment.method) ||
      (!allMethods.some(method => method.code === payment.method) && isTallyStripePayment(payment)));
    // ADR 0015 decision 5: these come first, and take at most FOUND_TASK_MAX_PAYMENTS places. A failure here must not stop the Pending refunds.
    const lackingRows = (await this.paymentsLackingRows(methods).catch(error => { this.warn(`Could not look for refunds made in Stripe: ${String(error)}`, ''); return []; })).filter(reconcilable);
    const createdAt = Raw(alias => `(${alias} AT TIME ZONE current_setting('TimeZone')) >= CAST(:lateSince AS timestamptz)`, {
      lateSince: new Date(this.now().getTime() - LATE_ADOPTION_WINDOW_MS - UNCERTAIN_STAMP_LAG_MS).toISOString(),
    });
    const pending = (await this.connection.rawConnection.getRepository(Refund).find({
      where: [
        { state: 'Pending', payment: { method: In(methods.map(method => method.code)) } },
        { state: 'Pending', payment: { transactionId: Like('pi\\_%') } },
        { state: 'Failed', createdAt, payment: { method: In(methods.map(method => method.code)) } },
        { state: 'Failed', createdAt, payment: { transactionId: Like('pi\\_%') } },
      ], relations: ['payment', 'payment.order', 'payment.order.channels'],
    })).filter(refund => refund.state === 'Pending' || this.lateCandidate(refund)).filter(({ payment }) => reconcilable(payment));
    const lastCheck = (refund: Refund) => Math.max(...[refund.metadata?.tallyCheckedAt, refund.metadata?.tallyAttemptedAt].map(Date.parse).filter(Number.isFinite));
    pending.sort((left, right) => {
      const byCheck = lastCheck(left) - lastCheck(right);
      return byCheck || left.createdAt.getTime() - right.createdAt.getTime() || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    });
    const due = new Map<ID, { payment: Payment; channel: PaymentMethod['channels'][number]; recordFound: boolean }>();
    const seen = new Set<ID>();
    for (const { payment, recordFound } of [...lackingRows.map(row => ({ payment: row, recordFound: true })), ...pending.map(row => ({ payment: row.payment, recordFound: false }))]) {
      if (due.size >= (recordFound ? Math.min(FOUND_TASK_MAX_PAYMENTS, maxPayments) : maxPayments)) continue;
      const paymentId = payment.id;
      if (seen.has(paymentId)) continue;
      const matching = methods.filter(method => method.code === payment.method);
      const candidates = matching.length ? matching : methods;
      const channels = payment.order.channels.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
      const unique = channels.find(candidate =>
        candidates.filter(method => method.channels.some(assigned => assigned.id === candidate.id)).length === 1);
      if (!unique && recordFound) {
        this.warn(`No channel of the order for payment ${paymentId} has exactly one Stripe Terminal method for ${payment.method}, so its refunds made in Stripe are not recorded`, '');
        continue;
      }
      seen.add(paymentId);
      const channel = unique ?? channels.find(candidate => candidates.some(method => method.channels.some(assigned => assigned.id === candidate.id)));
      if (!channel) {
        Logger.debug(`No shared channel for payment ${paymentId} and method ${payment.method}; skipping`, loggerCtx);
        continue;
      }
      due.set(paymentId, { payment, channel, recordFound });
    }
    let payments = 0;
    for (const { payment: { id: paymentId }, channel, recordFound } of due.values()) {
      try {
        const ctx = await this.contexts.create({ apiType: 'admin', channelOrToken: channel.token });
        const snapshot = await this.connection.rawConnection.createQueryBuilder(Refund, 'refund').select('refund.id', 'id').addSelect('refund.metadata', 'metadata')
          .where("refund.paymentId = :id AND refund.state = 'Pending'", { id: paymentId }).orderBy('refund.id', 'ASC').getRawMany<{ id: ID; metadata: string }>();
        payments++;
        const rows = await this.reconcilePayment(ctx, paymentId, undefined, { recordFound }).catch(error => { this.warn(`Could not reconcile payment ${paymentId}: ${String(error)}`, ''); return []; });
        await this.stampAttempt(paymentId, snapshot.filter(refund => !rows.some(row => String(row.id) === String(refund.id) && (row.checked === true || row.state !== 'Pending'))));
      } catch (error) {
        this.warn(`Could not reconcile payment ${paymentId}: ${String(error)}`, '');
      }
    }
    return { payments };
  }

  private async stampAttempt(paymentId: ID, snapshot: Array<{ id: ID; metadata: string }>) {
    await this.connection.rawConnection.transaction(async manager => {
      await manager.query(`SET LOCAL lock_timeout = '${STAMP_LOCK_TIMEOUT}'`);
      for (const { id, metadata } of snapshot) {
        await manager.createQueryBuilder().update(Refund).set({ metadata: { ...JSON.parse(metadata), tallyAttemptedAt: this.now().toISOString() } })
          .where("id = :id AND state = 'Pending' AND metadata = :metadata", { id, metadata }).execute();
      }
    }).catch(error => this.warn(`Could not stamp the attempt for payment ${paymentId}: ${String(error)}`, ''));
  }
}
