import type { VendureOrder } from '@tallyui/connector-vendure';
import type { CommandResult, OrderRefundEnvelope, OrderRefundPayload, OrderRefundResult } from '@tallyui/core';
import type { CommandTransport, TransportOutcome } from '@tallyui/pos';

// Versions 4 and 5 are local because TallyUI 6.63.0 types only versions 1 to 3 (#1495).
export type RefundVersion = 1 | 2 | 3 | 4 | 5;
export type FoundRefundsPayload = OrderRefundPayload & { foundRefundsMinor?: number; seenRefundIds?: string[] };

/** The same command (same ids) at a lower version, without the keys that version does not have. Takes the ISO payload and the store-unit wire alike. */
export function refundAtVersion(envelope: OrderRefundEnvelope, version: RefundVersion): OrderRefundEnvelope {
  const { cashierCheckId, cashRoundingMinor, foundRefundsMinor, seenRefundIds, ...payload } = envelope.payload as FoundRefundsPayload;
  return { ...envelope, version: version as OrderRefundEnvelope['version'], payload: {
    ...payload,
    ...(version >= 2 && cashRoundingMinor !== undefined ? { cashRoundingMinor } : {}),
    ...(version >= 3 && cashierCheckId !== undefined ? { cashierCheckId } : {}),
    ...(version >= 4 && foundRefundsMinor !== undefined ? { foundRefundsMinor } : {}),
    ...(version >= 5 && seenRefundIds !== undefined ? { seenRefundIds } : {}),
  } };
}

/** The store's own record of this refund, in store units; null when the order has none. Throws when the till cannot say what happened. */
export function refundFromOrder(order: VendureOrder, payload: OrderRefundPayload): OrderRefundResult | null {
  const byMethod: Record<string, number> = {};
  const refunds: OrderRefundResult['refunds'] = [];
  let totalMinor = 0;
  for (const payment of order.payments ?? []) {
    for (const { id, total, state, metadata } of payment.refunds) {
      const { tallyClientRefundId, tallyMethod } = (metadata ?? {}) as Record<string, unknown>;
      if (tallyClientRefundId !== payload.clientRefundId) continue;
      if (state === 'Failed') throw new Error(`Refund ${id} failed`);
      if (typeof tallyMethod !== 'string' || !tallyMethod) throw new Error(`Refund ${id} has no till method`);
      refunds.push({ id, paymentId: payment.id, totalMinor: total, state });
      byMethod[tallyMethod] = (byMethod[tallyMethod] ?? 0) + total;
      totalMinor += total;
    }
  }
  if (!refunds.length) return null;
  if (totalMinor !== payload.totalMinor) throw new Error(`The store refunded ${totalMinor}, not ${payload.totalMinor}`);
  return { totalMinor, byMethod, refunds };
}

export type RefundReaders = {
  /** The store's order.refund version now; undefined when it advertises none or could not be read. */
  readVersion(): Promise<number | undefined>;
  /** The store's own record of the refund in ISO minor units; null when it has none. Throws when that is not known. */
  readRefund(payload: OrderRefundPayload): Promise<OrderRefundResult | null>;
};

/**
 * Sends one refund at the version the store speaks now (#1297). It lives in the transport so the stored record keeps its
 * first envelope and every later press repeats the same path. A refusal is passed on only when nothing was refunded, or when it
 * says itself what Stripe already paid (refund_recorded).
 */
export function recoveringRefundTransport(base: CommandTransport<OrderRefundEnvelope>, { resent, readVersion, readRefund }: RefundReaders & {
  /** This command may have reached the store before this press. */
  resent: boolean;
}): CommandTransport<OrderRefundEnvelope> {
  const storeVersion = async () => { try { return await readVersion(); } catch { return undefined; } };

  async function send(envelope: OrderRefundEnvelope): Promise<TransportOutcome> {
    const { id, version, payload } = envelope;
    const outcome = await base.send([envelope]);
    if (outcome.kind !== 'results') return outcome;
    const results = outcome.results.filter((result) => result.id === id);
    if (results.length !== 1 || results[0].status !== 'rejected') return outcome;
    const code = results[0].error?.code;

    if (code === 'unsupported_version' && (version >= 5 || !('foundRefundsMinor' in payload))) {
      const isLower = (value: unknown): value is 1 | 2 | 3 | 4 => Number.isInteger(value) && (value as number) >= 1 && (value as number) < version;
      const named = results[0].error?.data?.orderRefund;
      const lower = isLower(named) ? named : await storeVersion();
      if (isLower(lower) && (lower >= 4 || !('foundRefundsMinor' in payload))) return send(refundAtVersion(envelope, lower));
    }
    // Nothing was sent before a fresh command, so its refusal is true. A mismatch means the store already holds this command.
    if (!resent && code !== 'idempotency_mismatch' && code !== 'refund_recorded') return outcome;

    // Stripe already paid part or all of this refund and the store recorded it. The plugin refuses every copy
    // before paying more, including a manager's release, so refund_recorded is final.
    const refusal: TransportOutcome = code === 'refund_recorded'
      ? { ...outcome, results: outcome.results.map(result => result.id === id ? { ...result, released: true } : result) }
      : outcome;
    let refund: OrderRefundResult | null;
    try { refund = await readRefund(payload); } catch {
      // refund_recorded already says what was paid. A different total on the order would throw on every press.
      if (code === 'refund_recorded') return refusal;
      return { kind: 'retry', reason: 'refund_read_failed' };
    }
    if (refund) return { kind: 'results', results: [{ id, status: 'duplicate', refund } satisfies CommandResult] };
    // Not on the order: these answers still do not say the store refused the refund (it may wait for an admin).
    if (code === 'unsupported_version' || code === 'idempotency_mismatch') return { kind: 'retry', reason: code };
    // A plugin without refunds answers invalid_payload to every order.refund.
    if (code === 'invalid_payload' && !await storeVersion()) return { kind: 'retry', reason: 'refund_version_unknown' };
    return refusal;
  }

  return { send: ([envelope]) => send(envelope) };
}
