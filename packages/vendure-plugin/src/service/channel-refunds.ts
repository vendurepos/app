import { Refund, type RequestContext, type TransactionalConnection } from '@vendure/core';
import { jsonbOf } from './sql-json';

function joinedRefunds(connection: TransactionalConnection, ctx: RequestContext) {
  return connection.getRepository(ctx, Refund).createQueryBuilder('refund')
    .innerJoin('refund.payment', 'payment')
    .innerJoin('payment.order', 'sale')
    .innerJoin('sale.channels', 'channel')
    .where('channel.id = :channelId', { channelId: ctx.channelId });
}

const marked = `${jsonbOf('refund.metadata')} ->> 'tallyFailedObservedAt' IS NOT NULL`;

/** ADR 0010 d3/d4: a refund Stripe failed after it was counted (the reconciler stamped tallyFailedObservedAt). Its lines stay refunded; its money and shipping do not. */
export const isMarkedFailed = (refund: Pick<Refund, 'state' | 'metadata'>): boolean =>
  refund.state === 'Failed' && refund.metadata?.tallyFailedObservedAt != null;

/** The channel's counted refunds: every non-failed refund, plus each marked-failed one (ADR 0010 d3: a Pending card refund Stripe later failed still counts as paid out at its own date). */
export function channelRefunds(connection: TransactionalConnection, ctx: RequestContext) {
  return joinedRefunds(connection, ctx).andWhere(`(refund.state != :failed OR ${marked})`, { failed: 'Failed' });
}

/** ADR 0010 d3: the channel's marked-failed refunds (Failed after the reconciler observed Stripe fail them), joined as channelRefunds; callers add their own filters. */
export function channelFailedCorrections(connection: TransactionalConnection, ctx: RequestContext) {
  return joinedRefunds(connection, ctx).andWhere(`refund.state = :failed AND ${marked}`, { failed: 'Failed' });
}
