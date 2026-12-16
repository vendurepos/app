import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createOrderOutbox, parkedOrderSummaries$, posRefundSchema, restoreOrderDraft, type Order, type OrderOutboxOptions, type PosOrder } from '@tallyui/pos';
import { createRxDatabase, type RxJsonSchema } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { firstValueFrom } from 'rxjs';
import { expect, it, vi } from 'vitest';
import { appStorage } from './app-storage';
import { openOrderStore, orderDrafts, ordersDatabaseName } from './orders-db';

vi.mock('./storage', () => ({ createStorage: () => getRxStorageMemory() }));

const fixturePath = fileURLToPath(new URL('./__fixtures__/orders-db-tallyui-5.3.0.json', import.meta.url).href);
type StoredSchema = Omit<RxJsonSchema<Record<string, unknown>>, 'indexes' | 'required'> & {
  indexes: string[][]; required: string[];
};

function withoutMeta(row: object) {
  return Object.fromEntries(Object.entries(row).filter(([key]) => !key.startsWith('_')));
}

function seedSchema(schema: StoredSchema) {
  return {
    ...schema,
    properties: withoutMeta(schema.properties),
    required: schema.required.filter((key) => !key.startsWith('_')),
    indexes: schema.indexes.filter(([first]) => first !== '_meta.lwt').map((index) => index.filter((key) => key !== '_deleted')),
  };
}

async function reopenFixture(channelToken: string) {
  const fixture: {
    posOrderSchema: StoredSchema; orderDraftSchema: StoredSchema;
    posOrders: PosOrder[]; orderDrafts: { id: string; data: string }[];
  } = JSON.parse(await readFile(fixturePath, 'utf8'));
  const name = ordersDatabaseName({ url: 'http://127.0.0.1:1', channelToken });
  const seed = await createRxDatabase({
    name, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: appStorage() }),
  });
  try {
    await seed.addCollections({
      pos_orders: {
        schema: seedSchema(fixture.posOrderSchema),
        autoMigrate: false,
        migrationStrategies: Object.fromEntries(Array.from({ length: 23 }, (_, index) => [index + 1, (doc: unknown) => doc])),
      },
      order_drafts: { schema: seedSchema(fixture.orderDraftSchema) },
    });
    expect(seed.pos_orders.schema.version).toBe(23);
    expect((await seed.pos_orders.bulkInsert(fixture.posOrders)).error).toEqual([]);
    expect((await seed.order_drafts.bulkInsert(fixture.orderDrafts)).error).toEqual([]);
  } finally {
    await seed.close();
  }
  return { fixture, store: await openOrderStore(name, 'web') };
}

it('keeps a 5.x till refund through the pos_refunds v1 and v2 migrations', async () => {
  const name = ordersDatabaseName({ url: 'http://127.0.0.1:1', channelToken: 'upgrade-refunds-v0' });
  const seed = await createRxDatabase({
    name, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: appStorage() }),
  });
  const refund = {
    id: 'refund-1', commandId: 'command-1', orderId: 'order-1', sessionId: 'session-1', registerId: 'register-1',
    status: 'applied', envelope: { id: 'command-1', type: 'order.refund' }, result: { totalMinor: 500 },
    createdAt: '2026-11-28T08:00:00.000Z', updatedAt: '2026-11-28T08:01:00.000Z',
  };
  try {
    const properties = Object.fromEntries(Object.entries(posRefundSchema.properties).filter(([key]) => key !== 'tax'));
    await seed.addCollections({ pos_refunds: { schema: { ...posRefundSchema, version: 0, properties } } });
    await seed.pos_refunds.insert(refund);
  } finally {
    await seed.close();
  }
  const store = await openOrderStore(name, 'web');
  try {
    const refunds = store.orders.database.collections.pos_refunds;
    expect(refunds.schema.version).toBe(2);
    expect(await refunds.count().exec()).toBe(1);
    const stored = withoutMeta((await refunds.findOne(refund.id).exec(true)).toJSON());
    expect(stored).toEqual(refund);
    expect(stored).not.toHaveProperty('tax');
    expect(stored).not.toHaveProperty('appliedSessionId');
  } finally {
    await store.close();
  }
});

it('keeps 6.4.0 till refunds, with tax, error and duplicate, through the pos_refunds v2 migration', async () => {
  const name = ordersDatabaseName({ url: 'http://127.0.0.1:1', channelToken: 'upgrade-refunds-v1' });
  const seed = await createRxDatabase({
    name, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: appStorage() }),
  });
  const common = {
    orderId: 'order-1', sessionId: 'session-a', registerId: 'register-1',
    createdAt: '2026-11-28T08:00:00.000Z', updatedAt: '2026-11-28T08:01:00.000Z',
  };
  const envelope = {
    id: 'command-1', type: 'order.refund', sessionId: 'session-a',
    payload: {
      orderId: 'order-1', totalMinor: 500, lines: [{ lineId: 'line-1', quantity: 1, amountMinor: 500 }],
      payments: [{ method: 'cash', amountMinor: 500 }],
    },
  };
  const rows = [{
    ...common, id: 'refund-1', commandId: 'command-1', envelope, status: 'applied', duplicate: true,
    tax: { taxMinor: 83, rates: [{ code: 'standard', ratePpm: 200000, netMinor: 417, taxMinor: 83 }] },
    result: { totalMinor: 500, refundId: 'vendure-refund-7' },
  }, {
    ...common, id: 'refund-2', commandId: 'command-2', envelope: { ...envelope, id: 'command-2' }, status: 'rejected',
    error: { code: 'refund_exceeds_paid', message: 'Too much', data: { paidMinor: 400 } },
  }];
  try {
    const properties = Object.fromEntries(Object.entries(posRefundSchema.properties).filter(([key]) => key !== 'appliedSessionId'));
    await seed.addCollections({ pos_refunds: {
      schema: { ...posRefundSchema, version: 1, properties }, migrationStrategies: { 1: (doc: unknown) => doc },
    } });
    expect((await seed.pos_refunds.bulkInsert(rows)).error).toEqual([]);
  } finally {
    await seed.close();
  }
  const store = await openOrderStore(name, 'web');
  try {
    const refunds = store.orders.database.collections.pos_refunds;
    expect(refunds.schema.version).toBe(2);
    expect(await refunds.count().exec()).toBe(2);
    for (const row of rows) {
      const stored = withoutMeta((await refunds.findOne(row.id).exec(true)).toJSON());
      expect(stored).toEqual(row);
      expect(stored).not.toHaveProperty('appliedSessionId');
    }
  } finally {
    await store.close();
  }
});

it('keeps every 5.3.0 sale exactly as stored, queued and synced', async () => {
  const { fixture, store } = await reopenFixture('upgrade-5.3.0');
  try {
    expect(store.orders.schema.version).toBe(32); // 32: TallyUI 6.34.0's identity migration (a line quantity may be a fraction; sentVersion up to 16)
    expect(await store.orders.count().exec()).toBe(3);
    const neverSent = fixture.posOrders.find((row) => row.note === 'Queued on 5.3.0, never sent')!;
    const sentOnce = fixture.posOrders.find((row) => row.note === 'Queued on 5.3.0, sent once')!;
    const synced = fixture.posOrders.find((row) => row.note === 'Synced on 5.3.0')!;
    for (const [expected, sentVersion] of [[neverSent, undefined], [sentOnce, 10], [synced, 10]] as const) {
      const stored = await store.orders.findOne(expected.id).exec(true);
      expect(withoutMeta(stored.toJSON())).toEqual(expected);
      expect(stored.commandId).toBe(expected.commandId);
      expect(stored.sentVersion).toBe(sentVersion);
      if (expected === synced) {
        expect(stored.syncStatus).toBe('applied');
        expect(stored.serverRefs).toEqual({ orderId: '301', displayId: 'POS-301', totalMinor: 1309 });
      }
    }
    const pending = await store.orders.find({ selector: { syncStatus: 'pending' } }).exec();
    expect(pending.map((doc) => doc.id).sort()).toEqual([neverSent.id, sentOnce.id].sort());
  } finally {
    await store.close();
  }
});

it('sends only the two queued 5.3.0 sales after the upgrade, never the synced one', async () => {
  const { fixture, store } = await reopenFixture('upgrade-5.3.0-outbox');
  const send = vi.fn<OrderOutboxOptions['transport']['send']>(async (batch) => ({
    kind: 'results', results: batch.map(({ id, payload }, index) => ({
      id, status: 'applied', serverRefs: { orderId: `40${index}`, totalMinor: payload.totalMinor },
    })),
  }));
  const outbox = createOrderOutbox({ collection: store.orders, transport: { send }, deviceId: 'device-561', getMaxOrderCreateVersion: () => 11 });
  try {
    await outbox.flush();
    const sent = send.mock.calls.flatMap(([batch]) => batch.map(({ id, payload }) => ({ id, totalMinor: payload.totalMinor })));
    const queued = ['Queued on 5.3.0, never sent', 'Queued on 5.3.0, sent once'].map((note) => fixture.posOrders.find((row) => row.note === note)!);
    expect(sent).toHaveLength(2);
    for (const row of queued) expect(sent).toContainEqual({ id: row.commandId, totalMinor: 1309 });
    const synced = fixture.posOrders.find((row) => row.note === 'Synced on 5.3.0')!;
    expect(sent.map(({ id }) => id)).not.toContain(synced.commandId);
    expect((await store.orders.findOne(synced.id).exec(true)).serverRefs?.orderId).toBe('301');
    expect(await store.orders.find({ selector: { syncStatus: 'pending' } }).exec()).toEqual([]);
  } finally {
    outbox.stop();
    await store.close();
  }
});

it('keeps the 5.3.0 parked cart and restores it to the same total', async () => {
  const { fixture, store } = await reopenFixture('upgrade-5.3.0-parked');
  try {
    const expected = fixture.orderDrafts.find((row) => JSON.parse(row.data).note === 'Parked on 5.3.0')!;
    const drafts = orderDrafts(store.orders)!;
    const draft = await drafts.findOne(expected.id).exec(true);
    expect(withoutMeta(draft.toJSON())).toEqual(expected);
    const summaries = await firstValueFrom(parkedOrderSummaries$(drafts));
    expect(summaries.map(({ id }) => id).sort()).toEqual(fixture.orderDrafts.map(({ id }) => id).sort());
    expect(summaries.find(({ id }) => id === expected.id)).toMatchObject({ customerName: 'Ada Park', itemCount: 1, totalMinor: 1904, source: 'local' });
    const saved: Order = JSON.parse(draft.data);
    const taxContext = { getTaxRatePpm: () => 190000, pricesIncludeTax: false };
    const restored = restoreOrderDraft(saved, { currency: 'EUR', taxContext }).getSnapshot();
    expect(restored.totalMinor).toBe(saved.totalMinor);
    expect(restored.totalMinor).toBe(1904);
    expect(restored.taxMinor).toBe(saved.taxMinor);
    expect(restored.lineItems.map(({ variantId, quantity }) => [variantId, quantity]))
      .toEqual(saved.lineItems.map(({ variantId, quantity }) => [variantId, quantity]));
    expect(restored.customer?.id).toBe('7');
    expect(restored.note).toBe('Parked on 5.3.0');
  } finally {
    await store.close();
  }
});

it('keeps the part-paid 5.3.0 parked cart and its cash leg', async () => {
  const { fixture, store } = await reopenFixture('upgrade-5.3.0-part-paid');
  try {
    const expected = fixture.orderDrafts.find((row) => JSON.parse(row.data).note === 'Parked part paid on 5.3.0')!;
    const drafts = orderDrafts(store.orders)!;
    const draft = await drafts.findOne(expected.id).exec(true);
    expect(withoutMeta(draft.toJSON())).toEqual(expected);
    const summaries = await firstValueFrom(parkedOrderSummaries$(drafts));
    expect(summaries.map(({ id }) => id).sort()).toEqual(fixture.orderDrafts.map(({ id }) => id).sort());
    const summary = summaries.find(({ id }) => id === expected.id);
    expect(summary).toMatchObject({ itemCount: 1, totalMinor: 1428, source: 'local' });
    expect(summary?.customerName).toBeUndefined();
    const saved: Order = JSON.parse(draft.data);
    const taxContext = { getTaxRatePpm: () => 190000, pricesIncludeTax: false };
    const restored = restoreOrderDraft(saved, { currency: 'EUR', taxContext }).getSnapshot();
    expect(restored.totalMinor).toBe(1428);
    expect(restored.payments).toMatchObject([{
      id: saved.payments[0].id, method: 'cash', methodId: 'cash', amountMinor: 500, tenderedMinor: 500, changeMinor: 0, takenAt: '2026-11-28T08:00:00.000Z',
    }]);
    expect(restored.paidMinor).toBe(500);
    expect(restored.balanceDueMinor).toBe(928);
  } finally {
    await store.close();
  }
});
