import { discardedRecord, draftHoldsPaymentInMotion, draftNeedsDiscardApproval } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import { holdsPayment, type HeldLeg } from './held-payment';
import type { AppT } from './app-strings';
import type { ParkedTriple } from './parked-takeover';

/** The draft's payment legs, or null when its data can't be read; no `payments` is a draft with none. */
function draftPayments(data: unknown): HeldLeg[] | null {
  let saved: unknown;
  try { saved = JSON.parse(String(data)); } catch { return null; }
  if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) return null;
  const { payments } = saved as { payments?: unknown };
  if (payments === undefined) return [];
  if (!Array.isArray(payments) || payments.some((leg) => typeof leg !== 'object' || leg === null)) return null;
  return payments as HeldLeg[];
}

/** The till must keep any parked sale the cashier may not discard. */
export function draftHoldsMoney(data: unknown): boolean {
  const payments = draftPayments(data);
  return payments === null || holdsPayment(payments) || draftNeedsDiscardApproval(data);
}

/** The open register session the discard is recorded against, and whether the store can check a manager's sign-in. */
export type DiscardGate = { sessionId: string | null; storeApproval: boolean };
export type DiscardStep = { kind: 'done' } | { kind: 'approve'; triple: ParkedTriple };

/**
 * Removes a parked sale that holds no payment, through `discard` (TallyUI's own, which refuses a sale still being saved).
 * One with a payment taken at the till, with or without a register session, or an entered payment (U11) is never removed
 * here: it needs a manager's approval recorded at the store, so this returns the park instance for the sheet to ask
 * about, and the sheet stamps the draft discarded only from the store's matching answer. The Z keeps counting its session legs.
 * A captured payment marked reopened stays refused.
 * The refusal is worded with t (9.3bq): ParkedSales shows the error's message as it is.
 */
export async function discardParkedSale(
  drafts: RxCollection, id: string, t: AppT, gate: DiscardGate, discard: (id: string) => Promise<void>,
): Promise<DiscardStep> {
  const doc = await drafts.findOne(id).exec();
  if (!doc) return { kind: 'done' };
  const data: unknown = doc.get('data');
  if (discardedRecord(data)) return { kind: 'done' };
  const payments = draftPayments(data);
  if (!payments) throw new Error(t('vendurepos.parked_discard.unreadable'));
  const needsApproval = draftNeedsDiscardApproval(data);
  if (!needsApproval && !holdsPayment(payments)) {
    await discard(id);
    return { kind: 'done' };
  }
  if (draftHoldsPaymentInMotion(data)) throw new Error(t('vendurepos.parked_discard.in_motion'));
  if (!needsApproval) throw new Error(t('vendurepos.parked_discard.holds_payment'));
  const { parkedBy } = JSON.parse(String(data)) as { parkedBy?: unknown };
  if (typeof parkedBy !== 'string' || parkedBy === '') throw new Error(t('vendurepos.parked_discard.no_cashier'));
  // Session first: with none open the till never has store approval, and opening the register is what helps.
  if (!gate.sessionId) throw new Error(t('vendurepos.parked_discard.no_session'));
  if (!gate.storeApproval) throw new Error(t('vendurepos.parked_discard.store_approval_off'));
  return { kind: 'approve', triple: { draftId: id, parkedBy, parkedAt: doc.get('parkedAt') } };
}
