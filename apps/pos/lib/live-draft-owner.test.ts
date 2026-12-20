import { createOrderBuilder, finalizeOrder, parkedOrderSummaries$, readFresh, writeOrderDraft } from '@tallyui/pos';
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
  const finalized = sale('stored');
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
