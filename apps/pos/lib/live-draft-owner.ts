/** App-owned until TallyUI#2500. A live cart waits for its cashier (ADR 0014 §5, #1187). */
import { isInMotion, legStatus, readFresh, type Order, type PosOrder } from '@tallyui/pos';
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

// TallyUI doesn't export sale/use-sale.ts's kept rule (canBeFinishedElsewhere), order/own-payments.ts's
// ownPayments/heldByStoredOrder or order/order-builder.ts's isLiveLeg. We mirror them here.
// live-draft-restart.test.ts fails if the two rules differ.
function keptAtRestart(draft: Order, stored: readonly PosOrder[]): boolean {
  const { payments, storeOrder } = draft;
  if (storeOrder || !Array.isArray(payments) || !payments.some(leg => leg.reopened === true)) return false;
  const held = stored.flatMap(order => order.payments);
  return payments.some(leg => {
    const captured = legStatus(leg) === 'captured';
    const server = leg.captureMode === 'server';
    return !leg.locked && (captured || isInMotion(leg)) && leg.reopened !== true &&
      (server || leg.takenAt !== undefined || !captured) &&
      !held.some(payment => server ? payment.id === leg.id :
        leg.takenAt !== undefined && payment.method === leg.method && payment.takenAt === leg.takenAt);
  });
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
