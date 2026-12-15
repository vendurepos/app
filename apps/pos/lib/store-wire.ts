import { createVendureOrderTransport, createVendureRegisterTransport, vendureCapabilitiesToIso } from '@tallyui/connector-vendure';
import type { ServerCapabilities } from '@tallyui/core';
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

export function storeCapabilities(capabilities: ServerCapabilities, money: StoreMoney): ServerCapabilities {
  return vendureCapabilitiesToIso(capabilities, money, (message) => console.warn(message));
}
