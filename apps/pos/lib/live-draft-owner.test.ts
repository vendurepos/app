import { createOrderBuilder, finalizeOrder, parkedOrderSummaries$, readFresh, writeOrderDraft } from '@tallyui/pos';
import type { EnteredPayment, Order, Payment, PosOrderPayment } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { firstValueFrom } from 'rxjs';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { releaseOthersLiveDrafts, setLiveDraftOwner } from './live-draft-owner';
import { openOrderStore, orderDrafts } from './orders-db';

vi.mock('./storage', () => ({ createStorage: () => getRxStorageMemory() }));

const ann = 'ann@example.com', bob = 'bob@example.com';
const live = { sessionId: 'session-1', registerId: 'register-1', at: '2026-12-01T10:00:00.000Z' };
const now = new Date('2026-12-01T11:00:00.000Z');
let store: Awaited<ReturnType<typeof openOrderStore>>;
let drafts: RxCollection;
let sequence = 0;

beforeEach(async () => {
  store = await openOrderStore(`live_draft_owner_${++sequence}`, 'web');
  drafts = orderDrafts(store.orders)!;
});
afterEach(async () => { await store.close(); });

function sale(id: string) {
  const builder = createOrderBuilder({ id, currency: 'EUR', taxContext: { getTaxRatePpm: () => 190000, pricesIncludeTax: false } });
  builder.addLine({ productId: 'mug', variantId: '11', name: 'Tally Fixture Mug', sku: 'TALLY-MUG', unitPrice: { amount: 800, currency: 'EUR' } });
  builder.addPayment({ method: 'cash', amountMinor: 1000 });
  return builder.getSnapshot();
}

async function saved(id: string) {
  const [row] = await readFresh(drafts, { selector: { id } });
  return JSON.parse(row.data);
}

it('openOrderStore stamps the first live write and every upsert with the current cashier', async () => {
  const order = sale('cart');
  setLiveDraftOwner(drafts, ann);
  await writeOrderDraft(drafts, order, undefined, { live });
  expect(await saved(order.id)).toMatchObject({ live, parkedBy: ann });
  await writeOrderDraft(drafts, order, undefined, { live });
  expect(await saved(order.id)).toMatchObject({ live, parkedBy: ann });
  setLiveDraftOwner(drafts, bob);
  await writeOrderDraft(drafts, order, undefined, { live });
  expect(await saved(order.id)).toMatchObject({ live, parkedBy: bob });
});

it('leaves a live write alone without an owner', async () => {
  await writeOrderDraft(drafts, sale('legacy'), undefined, { live });
  expect(await saved('legacy')).not.toHaveProperty('parkedBy');
  setLiveDraftOwner(drafts, '');
  await writeOrderDraft(drafts, sale('empty'), undefined, { live });
  expect(await saved('empty')).not.toHaveProperty('parkedBy');
});

it('preserves an explicit cashier on a park and on a live incremental change', async () => {
  setLiveDraftOwner(drafts, bob);
  await writeOrderDraft(drafts, sale('parked'), undefined, { parkedBy: ann });
  expect(await saved('parked')).toMatchObject({ parkedBy: ann });
  await writeOrderDraft(drafts, sale('cart'), undefined, { live });
  const doc = await drafts.findOne('cart').exec();
  await doc!.incrementalModify((row: { data: string }) => ({
    ...row, data: JSON.stringify({ ...JSON.parse(row.data), parkedBy: ann }),
  }));
  expect(await saved('cart')).toMatchObject({ live, parkedBy: ann });
});

it.each(['not JSON', 'null', '{}', '{"live":{"sessionId":"","at":"now"}}', '{"live":{"sessionId":"s","at":1}}'])(
  'stores data without a usable live record verbatim (%s)', async data => {
    setLiveDraftOwner(drafts, ann);
    await drafts.insert({ id: 'cart', data });
    expect((await drafts.findOne('cart').exec())!.get('data')).toBe(data);
  },
);

it('parks another cashier’s live sale with its original lines, payments, owner and parkedAt', async () => {
  const order = sale('cart');
  setLiveDraftOwner(drafts, ann);
  await writeOrderDraft(drafts, order, undefined, { live });
  const [before] = await readFresh(drafts, { selector: {} });
  setLiveDraftOwner(drafts, bob);
  await releaseOthersLiveDrafts(drafts, store.orders, bob, { now });
  const [after] = await readFresh(drafts, { selector: {} });
  expect(after.parkedAt).toBe(before.parkedAt);
  const data = JSON.parse(after.data);
  expect(data).not.toHaveProperty('live');
  expect(data).toEqual({ ...JSON.parse(JSON.stringify(order)), parkedBy: ann, unfinished: { sessionId: live.sessionId, at: now.toISOString() } });
  expect(await firstValueFrom(parkedOrderSummaries$(drafts))).toEqual([expect.objectContaining({ id: order.id, parkedBy: ann })]);
});

it('leaves own, legacy, mounted, finalized, parked and unreadable drafts untouched', async () => {
  await writeOrderDraft(drafts, sale('legacy'), undefined, { live });
  await writeOrderDraft(drafts, sale('parked'), undefined, { parkedBy: ann });
  await drafts.insert({ id: 'unreadable', data: 'not JSON' });
  setLiveDraftOwner(drafts, ann);
  await writeOrderDraft(drafts, sale('mounted'), undefined, { live });
  const draft = sale('stored');
  const finalized = { ...draft, payments: [{ ...draft.payments[0], takenAt: live.at }] };
  await writeOrderDraft(drafts, finalized, undefined, { live });
  await store.orders.insert(finalizeOrder(finalized, { registerId: live.registerId, cashierRef: ann }));
  setLiveDraftOwner(drafts, bob);
  await writeOrderDraft(drafts, sale('own'), undefined, { live });
  const before = await readFresh(drafts, { selector: {} });
  await releaseOthersLiveDrafts(drafts, store.orders, bob, { mountedId: 'mounted' });
  expect(await readFresh(drafts, { selector: {} })).toEqual(before);
});

it('releases the second draft before rejecting with the first write error', async () => {
  setLiveDraftOwner(drafts, ann);
  await writeOrderDraft(drafts, sale('a'), undefined, { live });
  await writeOrderDraft(drafts, sale('b'), undefined, { live });
  const failure = new Error('first write failed');
  drafts.preSave(row => { if (row.id === 'a') throw failure; }, false);
  await expect(releaseOthersLiveDrafts(drafts, store.orders, bob, { now })).rejects.toBe(failure);
  expect(await saved('a')).toMatchObject({ live });
  expect(await saved('b')).toMatchObject({ unfinished: { sessionId: live.sessionId, at: now.toISOString() } });
});

const reopened = { id: 'original', method: 'cash', amountMinor: 500, reopened: true, takenAt: '2026-12-01T09:00:00.000Z' } as const;
const cash = { id: 'own', method: 'cash', amountMinor: 452, takenAt: live.at } as const;
const second = { ...cash, id: 'second', takenAt: '2026-12-01T10:01:00.000Z' };
const server = { id: crypto.randomUUID(), method: 'external', amountMinor: 452, captureMode: 'server', status: 'pending' } as const;
const held = { takenAt: cash.takenAt };
const entered: EnteredPayment = { paymentId: '1796119200000-1', registerId: live.registerId, method: 'cash', amountMinor: cash.amountMinor, at: live.at };
const sameAmount = { amountMinor: entered.amountMinor };
const copies: {
  row: string; payments: Payment[]; successors: Partial<PosOrderPayment>[]; park: boolean; storeOrder?: Order['storeOrder'];
  entered?: EnteredPayment; storedRegisterId?: string;
}[] = [
  { row: 'a', payments: [reopened, cash], successors: [{}], park: true },
  { row: 'b', payments: [reopened, cash], successors: [held], park: false },
  { row: 'c', payments: [reopened], successors: [{}], park: false },
  { row: 'd', payments: [cash], successors: [{}], park: true },
  { row: 'e voided', payments: [reopened, { ...cash, status: 'voided' }], successors: [{}], park: false },
  { row: 'e failed', payments: [reopened, { ...cash, status: 'failed' }], successors: [{}], park: false },
  { row: 'f', payments: [reopened, server], successors: [{}], park: true },
  { row: 'g', payments: [reopened, server], successors: [{ id: server.id, method: 'external', captureMode: 'server' }], park: false },
  { row: 'h', payments: [reopened, { ...cash, takenAt: undefined, status: 'captured' }], successors: [{}], park: true },
  { row: 'i', payments: [reopened, cash], successors: [{}], storeOrder: { id: '1', revision: '1' }, park: true },
  { row: 'j', payments: [reopened, { ...cash, locked: true }], successors: [{}], park: false },
  { row: 'k', payments: [reopened, cash, second], successors: [held, { takenAt: second.takenAt }], park: false },
  { row: 'l', payments: [reopened, cash], successors: [{ ...held, method: 'external' }], park: true },
  { row: 'm', payments: [reopened, cash], successors: [], park: true },
  { row: 'n', payments: [], entered, successors: [{}], park: true },
  { row: 'o', payments: [], entered, successors: [sameAmount], park: false },
  { row: 'p', payments: [], entered, successors: [sameAmount], storedRegisterId: 'register-2', park: true },
  { row: 'q', payments: [cash], entered, successors: [{ ...held, ...sameAmount }], park: true },
  { row: 'r', payments: [reopened, { ...cash, takenAt: undefined, status: 'captured' }], successors: [sameAmount], park: true },
  { row: 's', payments: [{ ...reopened, locked: true }], entered, successors: [{ takenAt: reopened.takenAt, ...sameAmount }], park: true },
];

it.each(copies)('row $row releases Ann’s copy only if it survives restart', async copy => {
  const { payments, successors, storeOrder, park, entered, storedRegisterId } = copy;
  const order = sale('copy');
  await writeOrderDraft(drafts, { ...order, payments, storeOrder }, undefined, { live, parkedBy: ann, enteredPayment: entered });
  for (const payment of successors) {
    const stored = finalizeOrder(order, { registerId: storedRegisterId ?? live.registerId, cashierRef: ann });
    await store.orders.insert({ ...stored, payments: [{ ...stored.payments[0], ...payment }] });
  }
  const [before] = await readFresh(drafts, { selector: {} });
  await releaseOthersLiveDrafts(drafts, store.orders, bob, { now });
  const { live: original, ...saved } = JSON.parse(before.data);
  const unfinished = { sessionId: original.sessionId, at: now.toISOString() };
  const expected = park ? { ...before, data: JSON.stringify({ ...saved, parkedBy: ann, unfinished }) } : before;
  expect(await readFresh(drafts, { selector: {} })).toEqual([expected]);
});

it('leaves a live draft with null payments and a stored order untouched', async () => {
  const order = sale('copy');
  await drafts.insert({ id: order.id, data: JSON.stringify({ ...order, live, parkedBy: ann, payments: null }) });
  await store.orders.insert(finalizeOrder(order, { registerId: live.registerId, cashierRef: ann }));
  const before = await readFresh(drafts, { selector: {} });
  await expect(releaseOthersLiveDrafts(drafts, store.orders, bob)).resolves.toBeUndefined();
  expect(await readFresh(drafts, { selector: {} })).toEqual(before);
});
