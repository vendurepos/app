import { createVendureOrderTransport, createVendureRegisterTransport, vendureCapabilitiesToIso, vendureRefundResultToIso } from '@tallyui/connector-vendure';
import type { OrderRefundEnvelope, ServerCapabilities } from '@tallyui/core';
import type { CommandTransport } from '@tallyui/pos';
import { orderTransport } from './order-transport';
import type { Session } from './session';
import type { StoreMoney } from './store-money';

export function storeOrderTransport(session: () => Session, money: () => StoreMoney | undefined): ReturnType<typeof orderTransport> {
  const base = orderTransport(session);
  return { ...base, async send(batch) {
    const units = money();
    if (!units) throw new Error('The store money has not been read');
    return createVendureOrderTransport(base, { precision: units.precision }).send(batch);
  } };
}

export function storeRegisterTransport(session: () => Session, money: () => StoreMoney | undefined,
  capabilities: () => ServerCapabilities | undefined): ReturnType<typeof orderTransport> {
  const base = orderTransport(session);
  return { ...base, async send(batch) {
    const units = money();
    if (!units) throw new Error('The store money has not been read');
    return createVendureRegisterTransport(base, { precision: units.precision, currency: units.currency, capabilities }).send(batch);
  } };
}

export function storeRefundTransport(session: Session, money: { precision: number; currency: string }): CommandTransport<OrderRefundEnvelope> {
  const base = orderTransport(session);
  return { async send(batch) {
    const outcome = await base.send(batch);
    if (outcome.kind !== 'results') return outcome;
    return { ...outcome, results: outcome.results.map((result) => vendureRefundResultToIso(result, money)) };
  } };
}

export function storeCapabilities(capabilities: ServerCapabilities, money: StoreMoney): ServerCapabilities {
  return vendureCapabilitiesToIso(capabilities, money, (message) => console.warn(message));
}
