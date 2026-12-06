import type { SyncContext } from '@tallyui/core';
import { createPaymentDriverRegistry, createServerTerminalDriver, type PaymentDriver, type PaymentDriverRegistry } from '@tallyui/pos';
import { useMemo, useRef } from 'react';
import { createServerTerminalClient } from './server-terminal-client';
import { sessionContext, sessionKey, type Session } from './session';
import { terminalLegStore, type TerminalLegStore } from './terminal-legs';

export const STRIPE_TERMINAL_PROVIDER = 'stripe_terminal';
type LiveOrder = { id: string; payments: readonly { id: string; methodId?: string }[] };
export type PaymentDrivers = PaymentDriverRegistry & { readerKnown(legId: string): boolean };

export function createPaymentDrivers({ context, liveOrder, legs }: { context: () => SyncContext; liveOrder: () => LiveOrder; legs?: TerminalLegStore }): PaymentDrivers {
  const collectMethods = new Map<string, string>();
  const client = createServerTerminalClient({ context, legs,
    methodOf: (id) => collectMethods.get(id) ?? liveOrder().payments.find((leg) => leg.id === id)?.methodId,
    orderId: () => liveOrder().id,
  });
  const inner: PaymentDriver = createServerTerminalDriver({ provider: STRIPE_TERMINAL_PROVIDER, client });
  const registry = createPaymentDriverRegistry();
  registry.register({ ...inner, collect(input) {
    collectMethods.set(input.legId, input.method.id);
    return inner.collect(input);
  } });
  return Object.assign(registry, { readerKnown: client.readerKnown });
}

export function usePaymentDrivers(session: Session, sale: { order: LiveOrder }): PaymentDrivers {
  const sessionRef = useRef(session); sessionRef.current = session;
  const saleRef = useRef(sale); saleRef.current = sale;
  const key = sessionKey(session);
  return useMemo(() => createPaymentDrivers({
    legs: terminalLegStore(sessionRef.current),
    context: () => sessionContext(sessionRef.current), liveOrder: () => saleRef.current.order,
  }), [key]);
}
