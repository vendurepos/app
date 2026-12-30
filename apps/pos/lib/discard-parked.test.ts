import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import type { RxCollection } from 'rxdb';
import { PARKED_SALE_SAVING, stampDiscarded } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { discardParkedSale, draftHoldsMoney, type DiscardGate } from './discard-parked';
import { englishT } from './__fixtures__/app-t-en';
import { openOrderStore, orderDrafts } from './orders-db';

const PARKED_HOLDS_PAYMENT = englishT('vendurepos.parked_discard.holds_payment');
const PARKED_UNREADABLE = englishT('vendurepos.parked_discard.unreadable');
const IN_MOTION = englishT('vendurepos.parked_discard.in_motion');
const NO_CASHIER = englishT('vendurepos.parked_discard.no_cashier');
// Ruling 2026-12-17: every existing call passes an open session with store approval on.
const GATE: DiscardGate = { sessionId: 's-open', storeApproval: true };

// Memory storage stands in for SQLite, as in orders-db.test.ts.
vi.mock('./storage', () => ({ createStorage: () => getRxStorageMemory() }));

let store: Awaited<ReturnType<typeof openOrderStore>>;
let drafts: RxCollection;
let n = 0;
// Stands in for TallyUI's useParkedSales discard: removes the draft.
const discard = vi.fn(async (id: string) => { await (await drafts.findOne(id).exec())?.remove(); });

beforeEach(async () => {
  discard.mockClear();
  store = await openOrderStore(`discard_parked_${n++}`, 'web');
  drafts = orderDrafts(store.orders)!;
});
afterEach(async () => { await store.close(); });

/** A parked draft as writeOrderDraft writes it, with `data` given as is (a snapshot holding `payments`, or not). */
async function park(data: string): Promise<string> {
  await drafts.insert({ id: 'draft-1', data, customerName: '', itemCount: 1, total: 952, parkedAt: '2026-11-25T10:00:00.000Z' });
  return 'draft-1';
}
const snapshot = (payments?: unknown) =>
  JSON.stringify({ id: 'draft-1', currency: 'EUR', lineItems: [{ id: 'l1', name: 'Mug' }], totalMinor: 952, ...(payments === undefined ? {} : { payments }) });
const leg = (extra: Record<string, unknown>) => ({ id: `leg-${JSON.stringify(extra)}`, method: 'cash', amountMinor: 500, ...extra });
const taken = { takenAt: '2026-11-25T10:00:00.000Z', sessionId: 'session-1' };

async function expectRefused(data: string, message: string, gate: DiscardGate = GATE) {
  const id = await park(data);
  await expect(discardParkedSale(drafts, id, englishT, gate, discard)).rejects.toThrow(message);
  expect(discard).not.toHaveBeenCalled();
  expect((await drafts.findOne(id).exec())?.get('data')).toBe(data);
}
async function expectDiscarded(data: string) {
  const id = await park(data);
  await expect(discardParkedSale(drafts, id, englishT, GATE, discard)).resolves.toEqual({ kind: 'done' });
  expect(discard).toHaveBeenCalledTimes(1);
  expect(discard).toHaveBeenCalledWith(id);
  expect(await drafts.findOne(id).exec()).toBeNull();
}

it('discards a parked sale with no payments', async () => {
  await expectDiscarded(snapshot([]));
});

it('refuses a captured leg, status absent counting as captured', async () => {
  await expectRefused(snapshot([leg({ ...taken })]), NO_CASHIER);
});

it('refuses a captured leg an older build wrote with no takenAt and no sessionId', async () => {
  await expectRefused(snapshot([leg({ status: 'captured' })]), NO_CASHIER);
});

it.each(['pending', 'authorized'])('refuses a leg that is %s', async (status) => {
  await expectRefused(snapshot([leg({ status, ...taken })]), IN_MOTION);
});

it.each(['voided', 'failed', 'cancelled'])('discards a sale whose only leg is %s', async (status) => {
  await expectDiscarded(snapshot([leg({ status, ...taken })]));
});

it("discards a reopened sale whose only legs are its locked store payments", async () => {
  await expectDiscarded(snapshot([leg({ locked: true, reopened: true, storePaymentId: 'payment-1' }), leg({ status: 'captured', locked: true, method: 'card', storePaymentId: 'payment-2' })]));
});

it.each([
  ['a voided and a captured leg', [leg({ status: 'voided', ...taken }), leg({ status: 'captured', ...taken, method: 'card' })]],
  ['a locked and a captured leg', [leg({ locked: true, storePaymentId: 'payment-1' }), leg({ status: 'captured', ...taken, method: 'card' })]],
])('refuses %s', async (_, payments) => {
  await expectRefused(snapshot(payments), NO_CASHIER);
});

it('refuses a captured, unlocked leg marked reopened', async () => {
  await expectRefused(snapshot([leg({ status: 'captured', reopened: true })]), PARKED_HOLDS_PAYMENT);
});

it.each([
  ['data that is not JSON', '{not json'],
  ['data that is not an object', '"a string"'],
  ['data that is null', 'null'],
  ['payments that are not an array', snapshot({ 0: { status: 'captured' } })],
  ['payments that are null', snapshot(null)],
  ['a payment that is not an object', snapshot(['captured'])],
])('refuses %s, as unreadable', async (_, data) => {
  await expectRefused(data, PARKED_UNREADABLE);
});

it('discards a draft with no payments field', async () => {
  await expectDiscarded(snapshot());
});

it('resolves and removes nothing when the draft is no longer there', async () => {
  await park(snapshot([]));
  await expect(discardParkedSale(drafts, 'gone', englishT, GATE, discard)).resolves.toEqual({ kind: 'done' });
  expect(await drafts.count().exec()).toBe(1);
});

it('words both refusals exactly as before 9.3bq', () => {
  expect(PARKED_HOLDS_PAYMENT).toBe('This parked sale holds a payment, so it can’t be discarded. Resume it to finish the sale or cancel the payment.');
  expect(PARKED_UNREADABLE).toBe('This parked sale can’t be read, so it can’t be checked for payments and can’t be discarded.');
});

// U11: a draft whose captured leg names a session needs a manager's approval recorded at the store.
const sessionLeg = { parkedBy: 'cashier-1', payments: [leg({ status: 'captured', ...taken })] };
const withSessionLeg = (extra: Record<string, unknown> = {}) => JSON.stringify({ ...JSON.parse(snapshot()), ...sessionLeg, ...extra });

const enteredPayment = { paymentId: 'card-1', method: 'external', methodId: 'card-terminal', amountMinor: 500, at: taken.takenAt };

it.each([
  ['e1: no legs', []],
  ['e2: only a voided leg', [leg({ status: 'voided', ...taken })]],
] as const)('%s with an entered payment needs approval', async (_, payments) => {
  const data = withSessionLeg({ payments, enteredPayment });
  const id = await park(data);
  expect((await discardParkedSale(drafts, id, englishT, GATE, discard)).kind).toBe('approve');
  expect(discard).not.toHaveBeenCalled();
  expect((await drafts.findOne(id).exec())?.get('data')).toBe(data);
});

it('e3: ignores an entered payment TallyUI cannot read', async () => {
  const data = withSessionLeg({ payments: [], enteredPayment: { ...enteredPayment, amountMinor: 0 } });
  expect(draftHoldsMoney(data)).toBe(false);
  await expectDiscarded(data);
});

it('e4: refuses an entered payment without a recorded cashier', async () => {
  await expectRefused(withSessionLeg({ payments: [], enteredPayment, parkedBy: undefined }), NO_CASHIER);
});

it('e5: keeps a draft with an entered payment at store reset', () => {
  expect(draftHoldsMoney(withSessionLeg({ payments: [], enteredPayment }))).toBe(true);
});

it('A1: returns the parked triple for approval and leaves the draft as it was', async () => {
  const data = withSessionLeg();
  const id = await park(data);
  await expect(discardParkedSale(drafts, id, englishT, GATE, discard)).resolves.toEqual({
    kind: 'approve', triple: { draftId: 'draft-1', parkedBy: 'cashier-1', parkedAt: '2026-11-25T10:00:00.000Z' },
  });
  expect(discard).not.toHaveBeenCalled();
  const doc = await drafts.findOne(id).exec();
  expect(doc?.get('data')).toBe(data);
  expect(doc?.get('parkedAt')).toBe('2026-11-25T10:00:00.000Z');
  expect(await drafts.count().exec()).toBe(1);
});

it('A1: the existing captured-with-session fixture plus parkedBy returns approve', async () => {
  const data = JSON.stringify({ ...JSON.parse(snapshot([leg({ ...taken })])), parkedBy: 'cashier-1' });
  const id = await park(data);
  expect((await discardParkedSale(drafts, id, englishT, GATE, discard)).kind).toBe('approve');
  expect(discard).not.toHaveBeenCalled();
  expect((await drafts.findOne(id).exec())?.get('data')).toBe(data);
});

it('A2: refuses a session leg in motion even with a cashier, and opens no sheet', async () => {
  await expectRefused(withSessionLeg({ payments: [leg({ status: 'authorized', ...taken })] }), IN_MOTION);
});

it('A3: refuses a session leg with no cashier recorded', async () => {
  await expectRefused(withSessionLeg({ parkedBy: '' }), NO_CASHIER);
});

it('A4: refuses when the store cannot take an approval', async () => {
  await expectRefused(withSessionLeg(), englishT('vendurepos.parked_discard.store_approval_off'), { sessionId: 's-open', storeApproval: false });
});

it('A5: refuses with no open register session', async () => {
  await expectRefused(withSessionLeg(), englishT('vendurepos.parked_discard.no_session'), { sessionId: null, storeApproval: true });
});

it('A6: resolves and changes nothing for a draft already stamped discarded', async () => {
  const data = stampDiscarded(withSessionLeg(), { at: '2026-11-25T11:00:00.000Z', sessionId: 's-open', approvedBy: 'manager-1' });
  const id = await park(data);
  await expect(discardParkedSale(drafts, id, englishT, GATE, discard)).resolves.toEqual({ kind: 'done' });
  expect((await drafts.findOne(id).exec())?.get('data')).toBe(data);
});

it('d1: passes on that the sale is still being saved, and leaves the draft', async () => {
  const data = snapshot([]);
  const id = await park(data);
  discard.mockRejectedValueOnce(new Error(PARKED_SALE_SAVING));
  await expect(discardParkedSale(drafts, id, englishT, GATE, discard)).rejects.toThrow(new Error(PARKED_SALE_SAVING));
  expect((await drafts.findOne(id).exec())?.get('data')).toBe(data);
});

const noSessionLeg = () => withSessionLeg({ payments: [leg({ status: 'captured' })] });

it('d3: a captured payment with no session needs approval', async () => {
  const data = noSessionLeg();
  const id = await park(data);
  await expect(discardParkedSale(drafts, id, englishT, GATE, discard)).resolves.toEqual({
    kind: 'approve', triple: { draftId: 'draft-1', parkedBy: 'cashier-1', parkedAt: '2026-11-25T10:00:00.000Z' },
  });
  expect(discard).not.toHaveBeenCalled();
  expect((await drafts.findOne(id).exec())?.get('data')).toBe(data);
});

it('d4: refuses a captured payment with no session while no register session is open', async () => {
  await expectRefused(noSessionLeg(), englishT('vendurepos.parked_discard.no_session'), { sessionId: null, storeApproval: false });
});
