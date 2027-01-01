import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Logger, Payment, Refund, RequestContext, TransactionalConnection } from '@vendure/core';
import { IsNull, Not, Raw } from 'typeorm';
import { lockStripePaymentIntent } from '../config/stripe-terminal-handler';
import { TallyRegisterApproval } from '../entities/register.entities';
import { TallyCommand } from '../entities/tally-command.entity';
import type { CommandResult, OrderRefundEnvelope, OrderRefundPayload } from '../vendored/commands';
import { commandFingerprint } from '../vendored/fingerprint';
import { CLAIM_LOCK_TIMEOUT, RECIPE_LOCK_TIMEOUT, ledgerTablePath, refuse, replayAnswer } from './command-ledger';
import { CommandNeedsAdminError, PLATFORM_ERROR_CODE, loggerCtx } from './errors';
import { OrderCreateService } from './order-create.service';
import { PendingRefundReconciler, STRIPE_AMOUNT_DECIMALS, UNCERTAIN_REFUND_GRACE_MS } from './pending-refund-reconciler';
import type { RefundResult } from './refund.service';
import { jsonbOf } from './sql-json';
import { isTallyStripePayment } from './stripe-marker';
import type { StripeRefund } from './stripe-terminal-client';

type RefundCommand = OrderRefundEnvelope<Record<string, unknown>>;
/** tallyui#3250: store these refusals so no later copy of the command can pay.
 * Store forbidden too because the refund right is checked only before the Stripe look-up.
 * A copy that passed the check earlier would still pay. */
const STORED_REFUSALS: ReadonlySet<string> = new Set([
  'refunds_changed', 'quantity_exceeds', 'amount_mismatch', 'nothing_to_refund', 'discount_unlinked', 'rounding_exceeds_rest',
  'not_till_order', 'no_open_session', 'forbidden', 'found_refunds_unconfirmed', 'refund_approval_required', PLATFORM_ERROR_CODE,
]);

@Injectable()
export class RefundRefusals {
  constructor(private connection: TransactionalConnection, private orders: OrderCreateService, private reconciler: PendingRefundReconciler) {}

  private async inspect(tx: RequestContext, command: RefundCommand, recordedOnly = false) {
    const payload = command.payload as unknown as OrderRefundPayload;
    const orderId = this.orders.decodeId(payload.orderId);
    if (orderId === undefined) return { possible: false, recorded: false } as const;
    const payments = recordedOnly || payload.destination === 'cash' ? [] : await this.connection.getRepository(tx, Payment).find({
      where: { order: { id: orderId } }, relations: ['order'], order: { id: 'ASC' },
    });
    const cards = payments.filter(isTallyStripePayment);
    for (const intentId of [...new Set(cards.map(payment => payment.transactionId))].sort()) {
      await lockStripePaymentIntent(this.connection, tx, intentId);
    }
    const lookups = await Promise.allSettled(cards.map(payment => this.reconciler.findTillRefund(tx, payment, payload.clientRefundId)));
    const own: StripeRefund[] = [];
    const unread = new Set<string>();
    for (const [index, lookup] of lookups.entries()) {
      if (lookup.status === 'rejected' || lookup.value === 'no_method' || lookup.value === 'payment_unknown') unread.add(cards[index].transactionId);
      else if (lookup.value.own) own.push(lookup.value.own);
    }
    const recorded = await this.connection.getRepository(tx, Refund).createQueryBuilder('refund')
      .innerJoin('refund.payment', 'payment').innerJoin('payment.order', 'sale')
      .where('sale.id = :orderId AND refund.state != :failed', { orderId, failed: 'Failed' })
      .andWhere(`${jsonbOf('refund.metadata')} ->> 'tallyClientRefundId' = :clientRefundId`, { clientRefundId: payload.clientRefundId }).getExists();
    if (!cards.length) return { possible: false, recorded } as const;
    return { possible: true, own, unreadable: unread.size > 0, unread, recorded, orderId, currencyCode: cards[0].order.currencyCode } as const;
  }

  private stripeMessage({ own, currencyCode }: { own: StripeRefund[]; currencyCode: string }) {
    const money = (minor: number) => this.reconciler.formatMoney(minor, STRIPE_AMOUNT_DECIMALS, currencyCode);
    const sum = money(own.reduce((total, leg) => total + leg.amount, 0));
    const legs = own.map(leg => `${leg.id} for ${money(leg.amount)}`).join(', ');
    return `Stripe already has ${sum} of this refund: ${legs}.`;
  }

  /** The retry marks that stand when a request starts, read once for all its refunds (#1366). */
  async retryMarks(ctx: RequestContext, commands: { id: string; type: string }[]): Promise<Map<string, string>> {
    const ids = commands.filter(c => c.type === 'order.refund' && !c.id.includes('\0')).map(c => c.id);
    if (!ids.length) return new Map();
    const ledger = this.connection.getRepository(ctx, TallyCommand);
    const rows: { id: string; retry: string }[] = await ledger.query(`SELECT id, ${jsonbOf('result')} ->> 'retry' AS retry
      FROM ${ledgerTablePath(ledger)} WHERE "channelId" = $1 AND id = ANY($2)
      AND jsonb_typeof(${jsonbOf('result')} -> 'retry') = 'string'`, [String(ctx.channelId), ids]);
    return new Map(rows.map(row => [row.id, row.retry]));
  }

  async answer(ctx: RequestContext, command: RefundCommand, attempt?: { retry?: string }): Promise<RefundResult | undefined> {
    const { id } = command;
    const row = await this.connection.getRepository(ctx, TallyCommand).findOneBy({ id });
    if (!row) return undefined;
    if (row.channelId === String(ctx.channelId) && typeof row.result?.retry === 'string') {
      const { retry, ...result } = row.result;
      if (!attempt) return result as RefundResult;
      return undefined;
    }
    if (row.channelId !== String(ctx.channelId) || row.fingerprint !== commandFingerprint(command)) {
      return replayAnswer(ctx, command, row) as RefundResult;
    }
    if (row.status === 'needs_admin') {
      const { reason, message } = row.result!.needsAdmin as { reason: string; message: string };
      throw new CommandNeedsAdminError(id, reason, message);
    }
    if (row.status !== 'rejected') return replayAnswer(ctx, command, row) as RefundResult;
    const answer = await this.connection.withTransaction(ctx, async tx => {
      const ledger = this.connection.getRepository(tx, TallyCommand);
      await ledger.query(`SET LOCAL lock_timeout = '${CLAIM_LOCK_TIMEOUT}'`);
      const locked = await ledger.findOneOrFail({ where: { id }, lock: { mode: 'pessimistic_write' } });
      await ledger.query(`SET LOCAL lock_timeout = '${RECIPE_LOCK_TIMEOUT}'`);
      if (locked.channelId !== row.channelId || locked.fingerprint !== row.fingerprint) {
        return replayAnswer(ctx, command, locked) as RefundResult;
      }
      if (locked.status === 'needs_admin') {
        const { reason, message } = locked.result!.needsAdmin as { reason: string; message: string };
        return new CommandNeedsAdminError(id, reason, message);
      }
      if (locked.status !== 'rejected') return replayAnswer(ctx, command, locked) as RefundResult;
      const result = { ...locked.result, status: 'rejected' } as RefundResult;
      const released = result.error?.code === 'released_by_manager';
      if (released && await this.connection.getRepository(tx, TallyRegisterApproval).existsBy({
        channelId: locked.channelId, kind: 'refund_release', usedByCommandId: id, approvedBy: Not(IsNull()), droppedCommands: Not(IsNull()),
      })) return { ...result, released: true as const };
      const check = await this.inspect(tx, command, result.error?.code === 'refund_approval_required');
      if (!check.possible) return check.recorded ? result : { ...result, released: true as const };
      if (check.own.length) {
        if (released) return result;
        const reason = 'held_at_stripe';
        const message = this.stripeMessage(check) + (check.recorded ? '' : ' It is not recorded in Vendure.');
        await ledger.update(id, { status: 'needs_admin', result: { needsAdmin: { reason, message } } });
        return new CommandNeedsAdminError(id, reason, message);
      }
      if (!check.unreadable && !check.recorded && (released || await ledger.existsBy({
        id, createdAt: Raw(column => `${column} <= now() - interval '${UNCERTAIN_REFUND_GRACE_MS} milliseconds'`),
      }))) result.released = true;
      return result;
    });
    if (answer instanceof CommandNeedsAdminError) throw answer;
    return answer;
  }

  private async claimRow(tx: RequestContext, command: RefundCommand) {
    const ledger = this.connection.getRepository(tx, TallyCommand);
    const { id } = command;
    const fingerprint = commandFingerprint(command);
    await ledger.query(`SET LOCAL lock_timeout = '${CLAIM_LOCK_TIMEOUT}'`);
    const rows = await ledger.query(`INSERT INTO ${ledgerTablePath(ledger)} ("id", "channelId", "fingerprint", "status") VALUES ($1, $2, $3, 'pending')
      ON CONFLICT (id) DO NOTHING RETURNING id`, [id, String(tx.channelId), fingerprint]);
    const row = rows.length ? undefined : await ledger.findOneOrFail({ where: { id }, lock: { mode: 'pessimistic_write' } });
    await ledger.query(`SET LOCAL lock_timeout = '${RECIPE_LOCK_TIMEOUT}'`);
    return { ledger, row, fingerprint };
  }

  async release(tx: RequestContext, command: RefundCommand, unreadConfirmed?: true) {
    const { id } = command;
    const { ledger, row, fingerprint } = await this.claimRow(tx, command);
    const refused = async (code: string, message: string) => {
      if (!row) await ledger.delete(id);
      return { kind: 'refused', code, message } as const;
    };
    if (row && (row.channelId !== String(tx.channelId) || row.fingerprint !== fingerprint)) {
      return refused('refund_mismatch', "The store has a different request under this refund's id. It was not released.");
    }
    const recorded = () => refused('refund_recorded', 'This refund is already recorded in the store. It was not released.');
    if (row && row.status !== 'needs_admin' && row.status !== 'rejected') return recorded();
    const check = await this.inspect(tx, command);
    if (check.recorded) return recorded();
    if (check.possible) {
      if (check.own.length) return refused('refund_paid', this.stripeMessage(check) + ' It was not released.');
      if (check.unreadable && !unreadConfirmed) return refused('refund_unreadable', "The store can't read every card payment of this sale, so it can't tell whether this refund was paid. It was not released.");
    }
    const stripe = check.possible ? 'nothing_paid' : 'no_card';
    if (row?.status === 'rejected' && (row.result?.error as CommandResult['error'])?.code === 'released_by_manager') return { kind: 'already_released', stripe } as const;
    const result = refuse(id, 'released_by_manager', 'A manager released this refund; nothing was refunded');
    await ledger.update(id, { status: 'rejected', result: { ...result } });
    const { clientRefundId, totalMinor: amountMinor } = command.payload as unknown as OrderRefundPayload;
    const doubt = check.possible && check.unreadable ? {
      orderId: check.orderId, amount: this.reconciler.formatMoney(amountMinor, this.reconciler.moneyPrecision(), check.currencyCode),
      droppedCommands: { clientRefundId, amountMinor, unread: [...check.unread].sort() },
    } : undefined;
    return { kind: 'released', stripe, doubt } as const;
  }

  /** A changed mark means another copy was refused while this request was running. */
  async claim(tx: RequestContext, command: RefundCommand, retry?: string): Promise<
    { kind: 'claimed' } | { kind: 'held'; error: CommandNeedsAdminError } | { kind: 'taken' } | { kind: 'superseded'; result: RefundResult }> {
    const { id } = command;
    const { ledger, row, fingerprint } = await this.claimRow(tx, command);
    if (!row) return { kind: 'claimed' };
    if (row.channelId === String(tx.channelId) && typeof row.result?.retry === 'string') {
      const { retry: mark, ...result } = row.result;
      if (mark !== retry) return { kind: 'superseded', result: result as RefundResult };
      await ledger.update(id, { status: 'pending', channelId: String(tx.channelId), fingerprint, result: null, createdAt: () => 'now()' });
      return { kind: 'claimed' };
    }
    if (row.channelId !== String(tx.channelId) || row.fingerprint !== fingerprint || row.status !== 'needs_admin') return { kind: 'taken' };
    const { reason, message } = row.result!.needsAdmin as { reason: string; message: string };
    return { kind: 'held', error: new CommandNeedsAdminError(id, reason, message) };
  }

  /** Stores a held refund (or its newest message) and throws `error`, or answers from another copy's row. */
  async hold(ctx: RequestContext, command: RefundCommand, error: CommandNeedsAdminError): Promise<RefundResult> {
    try {
      const rows = await this.connection.withTransaction(ctx, async tx => {
        const ledger = this.connection.getRepository(tx, TallyCommand);
        await ledger.query(`SET LOCAL lock_timeout = '${RECIPE_LOCK_TIMEOUT}'`);
        const { reason, message } = error;
        return ledger.query(`INSERT INTO ${ledgerTablePath(ledger)} AS standing ("id", "channelId", "fingerprint", "status", "result")
          VALUES ($1, $2, $3, 'needs_admin', $4) ON CONFLICT (id) DO UPDATE
          SET status = EXCLUDED.status, fingerprint = EXCLUDED.fingerprint, result = EXCLUDED.result
          WHERE standing."channelId" = EXCLUDED."channelId" AND ((standing.status = 'needs_admin'
            AND standing.fingerprint = EXCLUDED.fingerprint) OR ${jsonbOf('standing.result')} ->> 'retry' IS NOT NULL) RETURNING id`,
        [command.id, String(tx.channelId), commandFingerprint(command), JSON.stringify({ needsAdmin: { reason, message } })]);
      });
      if (!rows.length) return (await this.answer(ctx, command))!;
    } catch (failure) {
      if (failure instanceof CommandNeedsAdminError) throw failure;
      Logger.warn(`Could not store or answer held order.refund ${command.id}`, loggerCtx);
    }
    throw error;
  }

  /** What a refusal of the attempt becomes. */
  async refused(ctx: RequestContext, command: RefundCommand, result: CommandResult, held: CommandNeedsAdminError | undefined): Promise<RefundResult> {
    const code = result.error!.code;
    if (code === 'refund_recorded') return result as RefundResult;
    const retryable = !STORED_REFUSALS.has(code);
    if (held && retryable) throw held;
    const { id } = command;
    const stillHeld = await this.connection.withTransaction(ctx, async tx => {
      const ledger = this.connection.getRepository(tx, TallyCommand);
      await ledger.query(`SET LOCAL lock_timeout = '${RECIPE_LOCK_TIMEOUT}'`);
      if (!held) {
        await ledger.query(`INSERT INTO ${ledgerTablePath(ledger)} AS standing ("id", "channelId", "fingerprint", "status", "result")
          VALUES ($1, $2, $3, 'rejected', $4) ON CONFLICT (id) DO UPDATE
          SET fingerprint = EXCLUDED.fingerprint, result = EXCLUDED.result, "createdAt" = now()
          WHERE standing."channelId" = EXCLUDED."channelId" AND ${jsonbOf('standing.result')} ->> 'retry' IS NOT NULL`,
        [id, String(tx.channelId), commandFingerprint(command), JSON.stringify(retryable ? { ...result, retry: randomUUID() } : result)]);
        return;
      }
      const row = await ledger.findOneOrFail({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (row.status !== 'needs_admin') return;
      const check = await this.inspect(tx, command);
      if (check.recorded || (check.possible && (check.own.length || check.unreadable))) return held;
      await ledger.update(id, { status: 'rejected', result: { ...result }, createdAt: () => 'now()' });
    });
    if (stillHeld) throw stillHeld;
    return (await this.answer(ctx, command))!;
  }
}
