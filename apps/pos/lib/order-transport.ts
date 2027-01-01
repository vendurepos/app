import type { AnyCommandEnvelope, OrderCreatePayload } from '@tallyui/core';
import { createHttpCommandTransport } from '@tallyui/pos';
import { sessionContext, type Session } from './session';
import { MIN_ORDER_CREATE, readWithTimeout } from './use-sale-settings';

const FIRST_TIME_META_KEY = 'Till clock at sale';

/**
 * TallyUI 6.63.0 adds this order meta entry when a sale refused only for its time is sent with Retry: `createdAt` is
 * then the Retry's time, and the entry holds the first one. The plugin refuses the entry unless /info lists
 * `tillClockAtSale` version 1 (app#1490). The first time stays on the till's own order (its `createdAt`).
 */
function withoutFirstTime<T extends AnyCommandEnvelope>(command: T): T {
  if (command.type !== 'order.create') return command;
  const { meta, ...payload } = (command.payload ?? {}) as OrderCreatePayload;
  const kept = meta?.filter(({ key }) => key !== FIRST_TIME_META_KEY);
  if (kept?.length === meta?.length) return command;
  return { ...command, payload: kept?.length ? { ...payload, meta: kept } : payload };
}

/** Pass a getter so a re-authenticated till sends with its new token: the outboxes build their transport once per open. */
export const orderTransport = (session: Session | (() => Session)) => {
  const current = typeof session === 'function' ? session : () => session;
  const transport = createHttpCommandTransport({ baseUrl: current().url, getHeaders: () => sessionContext(current()).headers });
  return {
    async send(batch: Parameters<typeof transport.send>[0]) {
      const stripped = batch.map(withoutFirstTime);
      const listed = stripped.some((command, i) => command !== batch[i]) && await readWithTimeout(async (signal) => {
        const store = current();
        const response = await fetch(`${store.url.replace(/\/+$/, '')}/tally/v1/info`, { headers: sessionContext(store).headers, signal });
        if (!response.ok) return false;
        const body = await response.json() as { tillClockAtSale?: unknown } | null;
        if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
        const field = body.tillClockAtSale;
        return field !== null && typeof field === 'object' && !Array.isArray(field) && 'v' in field && field.v === 1;
      }, new AbortController().signal).catch(() => false);
      const outcome = await transport.send(listed ? batch : stripped);
      if (outcome.kind !== 'results') return outcome;
      return { ...outcome, results: outcome.results.map((result) => {
        const error = result.error;
        const data = error?.data;
        if (result.status !== 'rejected' || error?.code !== 'unsupported_version' ||
          typeof data?.orderCreate !== 'number' || data.orderCreate >= MIN_ORDER_CREATE) return result;
        // order-outbox.ts prefers error.data.orderCreate; below v4 would bypass the net-discount rule.
        const safeData = { ...data };
        delete safeData.orderCreate;
        return { ...result, error: { ...error, data: safeData } };
      }) };
    },
  };
};
