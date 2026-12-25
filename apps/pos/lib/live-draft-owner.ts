/** App-owned until TallyUI#2500. A live cart waits for its cashier (ADR 0014 §5, #1187). */
import { isInMotion, legStatus, readFresh, type EnteredPayment, type Order, type PosOrder } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';

const owners = new WeakMap<RxCollection, string>();

function liveDraft(data: string): { live: { sessionId: string; at: string }; parkedBy?: unknown } | undefined {
  try {
    const saved = JSON.parse(data);
    const live = saved?.live;
    if (live && typeof live === 'object' && typeof live.sessionId === 'string' && live.sessionId &&
      typeof live.at === 'string' && live.at) return saved;
  } catch { return undefined; }
}

/** Registers the hooks that stamp `parkedBy` on live drafts. Called once, when the collection is created. */
export function stampLiveDrafts(drafts: RxCollection): void {
  const stamp = (row: { data: string }) => {
    const owner = owners.get(drafts);
    if (typeof owner !== 'string' || !owner) return;
    const saved = liveDraft(row.data);
    if (!saved || (typeof saved.parkedBy === 'string' && saved.parkedBy)) return;
    try { row.data = JSON.stringify({ ...saved, parkedBy: owner }); } catch { /* Leave the original data intact. */ }
  };
  drafts.preInsert(stamp, false);
  drafts.preSave(stamp, false);
}

/** The cashier whose live drafts are written from now on. */
export function setLiveDraftOwner(drafts: RxCollection, owner: string): void {
  owners.set(drafts, owner);
}

// Mirrors TallyUI's useSale start-up check, unheldPayments, heldByStoredOrder, isLiveLeg,
// enteredPaymentOf, unmatchedEntry and paymentsToGiveBack. Within one page load TallyUI also
// knows which stored payment came from which cart payment. We don't, so when only that link
// matches, we park a copy TallyUI would remove.
// live-draft-restart.test.ts compares the two rules for its rows, not for every state.
function keptAtRestart(draft: Order, stored: readonly PosOrder[]): boolean {
  const { payments, enteredPayment } = draft as Order & { enteredPayment?: EnteredPayment };
  if (!Array.isArray(payments)) return false;
  const active = payments.filter(leg => leg.reopened || (!leg.locked && (legStatus(leg) === 'captured' || isInMotion(leg))));
  const held = stored.flatMap(order => order.payments);
  for (const leg of active) {
    if (leg.reopened) continue;
    const matched = held.some(payment => {
      if (leg.captureMode === 'server') return payment.id === leg.id;
      if (payment.method !== leg.method) return false;
      if (leg.takenAt !== undefined) return payment.takenAt === leg.takenAt;
      return (leg.captureMode ?? 'manual') === 'manual' && legStatus(leg) === 'captured' && payment.id === leg.id;
    });
    if (!matched) return true;
  }

  if (!enteredPayment || typeof enteredPayment !== 'object') return false;
  const { paymentId, registerId, method, methodId, amountMinor, reference, at } = enteredPayment;
  if (typeof paymentId !== 'string' || !paymentId || (method !== 'cash' && method !== 'external') ||
    (registerId !== undefined && typeof registerId !== 'string') ||
    !Number.isInteger(amountMinor) || amountMinor <= 0 || typeof at !== 'string' || !at ||
    (methodId !== undefined && typeof methodId !== 'string') ||
    (reference !== undefined && typeof reference !== 'string')) return false;
  for (const order of stored) {
    if (registerId !== undefined && order.registerId !== undefined && order.registerId !== registerId) continue;
    for (const payment of order.payments) {
      if (payment.captureMode === 'server' || payment.method !== method) continue;
      if (active.some(leg => leg.captureMode === 'server' ? payment.id === leg.id :
        leg.takenAt !== undefined && payment.method === leg.method && payment.takenAt === leg.takenAt)) continue;
      if (payment.id === paymentId || payment.amountMinor === amountMinor ||
        (method === 'cash' && payment.tenderedMinor === amountMinor)) return false;
    }
  }
  return true;
}

/** Live drafts of other cashiers become parked sales of their own cashier. */
export async function releaseOthersLiveDrafts(
  drafts: RxCollection, orders: RxCollection<PosOrder>, owner: string, options?: { mountedId?: string; now?: Date },
): Promise<void> {
  const at = (options?.now ?? new Date()).toISOString();
  const otherDraft = (data: string) => {
    const saved = liveDraft(data);
    return typeof saved?.parkedBy === 'string' && saved.parkedBy && saved.parkedBy !== owner ? saved : undefined;
  };
  const errors: unknown[] = [];
  for (const { id, data } of await readFresh(drafts, { selector: {} })) {
    if (id === options?.mountedId || !otherDraft(data)) continue;
    try {
      const stored = await readFresh(orders, { selector: { saleId: id } });
      if (stored.length && !keptAtRestart(JSON.parse(data), stored)) continue;
      const doc = await drafts.findOne(id).exec();
      await doc?.incrementalModify((current: { data: string }) => {
        const draft = otherDraft(current.data);
        if (!draft) return current;
        const { live, ...saved } = draft;
        return { ...current, data: JSON.stringify({ ...saved, unfinished: { sessionId: live.sessionId, at } }) };
      });
    } catch (error) {
      errors.push(error);
    }
  }
  if (errors.length) throw errors[0];
}
