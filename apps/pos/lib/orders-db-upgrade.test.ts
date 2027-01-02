import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import {
  createOrderOutbox, ensureRegister, parkedOrderSummaries$, posOrderSchema, posRefundSchema, readRegister, restoreOrderDraft,
  type Order, type OrderOutboxOptions, type PosOrder, type RegisterSession,
} from '@tallyui/pos';
import { addRxPlugin, createRxDatabase, type RxCollection, type RxJsonSchema } from 'rxdb';
import { RxDBLocalDocumentsPlugin } from 'rxdb/plugins/local-documents';
import { RxDBMigrationSchemaPlugin } from 'rxdb/plugins/migration-schema';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { firstValueFrom } from 'rxjs';
import { expect, it, vi } from 'vitest';
import registerSessionsFixture from './__fixtures__/register-sessions-tallyui.json';
import { appStorage } from './app-storage';
import { openOrderStore, orderDrafts, ordersDatabaseName, registerCollections } from './orders-db';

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
    expect(refunds.schema.version).toBe(3);
    expect(await refunds.count().exec()).toBe(1);
    const stored = withoutMeta((await refunds.findOne(refund.id).exec(true)).toJSON());
    expect(stored).toEqual(refund);
    expect(stored).not.toHaveProperty('tax');
    expect(stored).not.toHaveProperty('appliedSessionId');
  } finally {
    await store.close();
  }
});

it('keeps 6.4.0 till refunds, with tax, error and duplicate, through the pos_refunds v2 and v3 migrations', async () => {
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
    expect(refunds.schema.version).toBe(3);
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
    expect(store.orders.schema.version).toBe(40); // 33 and 34: TallyUI 6.57.0's identity migrations (sentVersion and downgradedFrom up to 17 for payment sessions, then optional releasedPayments); 35 is TallyUI 6.58.0's identity migration (optional paymentOutcomes and optional indexed captureChangedAt); 36 is TallyUI 6.59.0's identity migration (the customer's optional taxIdSource); 37 is TallyUI 6.62.0's identity migration (optional noSessionRegisterId on a payment and optional indexed noSessionTakenAt); 38 and 39 are TallyUI 6.63.0's identity migrations (a payment's optional sentWithoutSession and soldInSessionIds, then the order's optional sendAt); 40 is TallyUI 6.65.0's (the order's optional indexed otherSessionTakenAt, set only on an order that holds another session's payment)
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

it('marks only the 6.64.0 orders that hold another session\'s payment, and changes nothing else', async () => {
  // The seed runs before openOrderStore, which adds this itself. addRxPlugin ignores a plugin it already has.
  addRxPlugin(RxDBMigrationSchemaPlugin);
  const { posOrders }: { posOrders: PosOrder[] } = JSON.parse(await readFile(fixturePath, 'utf8'));
  const base = posOrders.find((row) => row.note === 'Synced on 5.3.0')!;
  const [at1000, at1030, at1100] = ['2026-12-30T10:00:00.000Z', '2026-12-30T10:30:00.000Z', '2026-12-30T11:00:00.000Z'];
  const order = (id: string, sessionId: string, payments: Partial<PosOrder['payments'][number]>[]): PosOrder => ({
    ...base, id, commandId: `command-${id}`, saleId: `sale-${id}`, sessionId,
    payments: payments.map((payment, index) => ({ id: `${id}-${index + 1}`, method: 'cash', methodId: 'cash', amountMinor: 0, ...payment })),
  });
  // The payments of every row add up to the order's 1309.
  const cases: { row: PosOrder; mark?: string }[] = [
    { row: order('visiting', 'S2', [
      { sessionId: 'S1', takenAt: at1000, amountMinor: 500 }, { sessionId: 'S2', takenAt: at1100, amountMinor: 809 },
    ]), mark: at1000 },
    { row: order('two-visiting', 'S3', [
      { sessionId: 'S1', takenAt: at1000, amountMinor: 500 }, { sessionId: 'S2', takenAt: at1030, amountMinor: 400 },
      { sessionId: 'S3', takenAt: at1100, amountMinor: 409 },
    ]), mark: at1030 },
    { row: order('own-only', 'S2', [{ sessionId: 'S2', takenAt: at1100, amountMinor: 1309 }]) },
    { row: order('no-payment-session', 'S2', [{ takenAt: at1100, amountMinor: 1309 }]) },
    { row: order('sent-without-session', 'S2', [{ sessionId: 'S1', takenAt: at1000, amountMinor: 1309, sentWithoutSession: true }]) },
  ];
  for (const { row } of cases) expect(row.payments.reduce((sum, { amountMinor }) => sum + amountMinor, 0), row.id).toBe(row.totalMinor);

  const name = ordersDatabaseName({ url: 'http://127.0.0.1:1', channelToken: 'upgrade-6.64.0-mark' });
  const seed = await createRxDatabase({
    name, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: appStorage() }),
  });
  try {
    // Schema 39 is today's without otherSessionTakenAt and its index; that is the whole difference.
    const properties = Object.fromEntries(Object.entries(posOrderSchema.properties).filter(([key]) => key !== 'otherSessionTakenAt'));
    const indexes = posOrderSchema.indexes!.filter((index) => index !== 'otherSessionTakenAt');
    await seed.addCollections({ pos_orders: {
      schema: { ...posOrderSchema, version: 39, properties, indexes },
      migrationStrategies: Object.fromEntries(Array.from({ length: 39 }, (_, index) => [index + 1, (doc: unknown) => doc])),
    } });
    expect(seed.pos_orders.schema.version).toBe(39);
    expect((await seed.pos_orders.bulkInsert(cases.map(({ row }) => row))).error).toEqual([]);
  } finally {
    await seed.close();
  }
  const store = await openOrderStore(name, 'web');
  try {
    expect(store.orders.schema.version).toBe(40);
    expect(await store.orders.count().exec()).toBe(cases.length);
    for (const { row, mark } of cases) {
      const stored = withoutMeta((await store.orders.findOne(row.id).exec(true)).toJSON());
      expect(stored, row.id).toEqual(mark ? { ...row, otherSessionTakenAt: mark } : row);
      if (!mark) expect(stored, row.id).not.toHaveProperty('otherSessionTakenAt');
    }
    const marked = await store.orders.find({ selector: { otherSessionTakenAt: { $gte: '2000-01-01T00:00:00.000Z' } } }).exec();
    expect(marked.map(({ id }) => id).sort()).toEqual(['two-visiting', 'visiting']);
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

// Every register_sessions field up to version 3, each with a value on at least one of the three rows.
const registerSessionRows: Partial<RegisterSession>[] = [{
  id: 'session-open', register_id: 'drawer-1', store_key: 'store-1', status: 'open', business_day: '2026-12-01',
  opened_at_gmt: '2026-12-01T08:00:00.000Z', opened_by: 'cashier@example.com',
  expected_float_minor: 20000, counted_float_minor: 19950, opening_variance_minor: -50,
  pending_status: 'open', server_status: 'counting', status_at: '2026-12-01T09:30:00.000Z',
  server_expected: { cash: 23450, card: 1190 }, server_sales_count: 4,
}, {
  id: 'session-counting', register_id: 'drawer-2', store_key: 'store-1', status: 'counting', business_day: '2026-12-01',
  server_session_id: 'store-session-2', opened_at_gmt: '2026-12-01T08:05:00.000Z', opened_by: 'cashier@example.com',
  expected_float_minor: null, counted_float_minor: 10000, opening_variance_minor: null,
  counting_started_at_gmt: '2026-12-01T17:00:00.000Z', pending_status: 'counting', status_at: '2026-12-01T17:00:00.000Z',
}, {
  id: 'session-closed', register_id: 'drawer-3', store_key: 'store-1', status: 'closed', business_day: '2026-11-30',
  opened_at_gmt: '2026-11-30T08:00:00.000Z', opened_by: 'cashier@example.com',
  expected_float_minor: 15000, counted_float_minor: 15000, opening_variance_minor: 0,
  counting_started_at_gmt: '2026-11-30T17:00:00.000Z', closed_at_gmt: '2026-11-30T17:10:00.000Z', closed_by: 'closer@example.com',
  approval_required: true, approved_by: 'manager@example.com', approver_token: 'approval-proof-1',
  counted: { cash: 48735, card: 12340, voucher: 0 }, count_note: 'Two euros short, recounted', closure_id: 'session-closed',
  opening_counted_minor: 17500, opening_held_minor: 2500, opening_held_order_ids: ['order-held-1'],
  closed_without: [{ sale_id: 'sale-1', store_order_id: null, amount_minor: 1190, cash_minor: 1190, currency: 'EUR' }],
  pending_status: 'closed', server_status: 'closed', status_at: '2026-11-30T17:10:00.000Z',
}];
const addedInVersion3 = { opening_counted_minor: null, opening_held_minor: null, opening_held_order_ids: null, closed_without: null };
const addedInVersion4 = { opening_clock: null };

async function storedSessions(sessions: RxCollection<RegisterSession>) {
  return (await sessions.find({ sort: [{ id: 'asc' }] }).exec()).map((doc) => doc.toJSON());
}

it.each([
  [0, { server_session_id: null, count_note: null, ...addedInVersion3, ...addedInVersion4 }],
  [1, { count_note: null, ...addedInVersion3, ...addedInVersion4 }],
  [2, { ...addedInVersion3, ...addedInVersion4 }],
  [3, addedInVersion4],
] as const)('keeps every field of the register sessions stored at schema version %i, and the register document', async (version, added) => {
  // The seed runs before openOrderStore, which adds these itself. addRxPlugin ignores a plugin it already has.
  addRxPlugin(RxDBLocalDocumentsPlugin);
  addRxPlugin(RxDBMigrationSchemaPlugin);
  const name = ordersDatabaseName({ url: 'http://127.0.0.1:1', channelToken: `upgrade-sessions-v${version}` });
  // The schema as TallyUI published it, so its fields are the ones a till of that version stored.
  const schema = registerSessionsFixture.schemas[version] as unknown as RxJsonSchema<RegisterSession>;
  const seed = await createRxDatabase({
    name, multiInstance: false, storage: wrappedValidateAjvStorage({ storage: appStorage() }),
  });
  let before: Awaited<ReturnType<typeof storedSessions>>;
  let register: Awaited<ReturnType<typeof readRegister>>;
  try {
    await seed.addCollections({ register_sessions: {
      schema, localDocuments: true,
      migrationStrategies: Object.fromEntries(Array.from({ length: version }, (_, index) => [index + 1, (doc: unknown) => doc])),
    } });
    expect(seed.register_sessions.schema.version).toBe(version);
    await ensureRegister(seed.register_sessions, 'web');
    const rows = registerSessionRows.map((row) => Object.fromEntries(Object.entries(row).filter(([key]) => key in schema.properties)));
    expect((await seed.register_sessions.bulkInsert(rows)).error).toEqual([]);
    before = await storedSessions(seed.register_sessions);
    register = await readRegister(seed.register_sessions);
  } finally {
    await seed.close();
  }
  const fields = Object.keys(schema.properties) as (keyof RegisterSession)[];
  expect(fields.filter((field) => before.every((row) => (row[field] ?? null) === null)), 'fields no row fills').toEqual([]);
  expect(register).not.toBeNull();

  // The first open migrates; the second finds nothing left to migrate and changes nothing.
  for (const open of ['first open', 'second open']) {
    const store = await openOrderStore(name, 'web');
    try {
      const { sessions } = registerCollections(store.orders)!;
      expect(sessions.schema.version, open).toBe(4);
      const after = await storedSessions(sessions);
      expect(after.map(({ id }) => id), open).toEqual(['session-closed', 'session-counting', 'session-open']);
      expect(after, open).toEqual(before.map((row) => ({ ...row, ...added })));
      expect(await readRegister(sessions), open).toEqual(register);
    } finally {
      await store.close();
    }
  }
});
