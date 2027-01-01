import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Order, OrderService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { TallyCommand } from '../src/entities/tally-command.entity';
import { TransientCommandError } from '../src/service/errors';
import { OrderCreateService, TEST_HOOKS_ENV } from '../src/service/order-create.service';
import { withoutTillClock } from '../src/service/till-clock';
import { commandFingerprint } from '../src/vendored/fingerprint';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

describe('Till clock at sale', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, shopClient, variantIds, run } = environment;
  let connection: TransactionalConnection;
  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
  });
  afterAll(() => server.destroy());

  const entry = { key: 'Till clock at sale', value: '2027-01-03T10:15:00.000Z' };
  const other = { ...entry, key: 'Other' };
  const privateNote = (time = '2027-01-03 10:15') => ({
    isPublic: false,
    data: { note: `Till clock at sale: ${time} UTC. The store did not accept this time, so the order has the time when the sale was sent again. The till's clock may have been wrong.` },
  });
  type Sale = ReturnType<typeof orderCommand>;
  function sale(version = 17) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]);
    Object.assign(command, { version });
    command.createdAt = command.payload.createdAt = new Date().toISOString();
    return command;
  }
  const withMeta = (command: Sale, meta: unknown = [entry]) => ({ ...command, payload: { ...command.payload, meta } });
  const orders = () => connection.rawConnection.getRepository(Order).count();
  const stored = (id: string) => connection.rawConnection.getRepository(TallyCommand).findOneBy({ id });
  async function applied(command: Sale) {
    const result = await run(command);
    expect(result.status).toBe('applied');
    return result.serverRefs!;
  }
  async function readOrder(id: string) {
    const { order } = await adminClient.query<{ order: {
      orderPlacedAt: string; history: { items: Array<{ type: string; isPublic: boolean; data: { note?: string } }> };
    } }>(parse(`query Notes($id: ID!) {
      order(id: $id) { orderPlacedAt history { items { type isPublic data } } }
    }`), { id });
    return { orderPlacedAt: order.orderPlacedAt, notes: order.history.items.filter(item => item.type === 'ORDER_NOTE') };
  }
  async function refused(command: Sale) {
    const before = await orders();
    const result = await run(command);
    expect(result).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload' } });
    expect(await orders()).toBe(before);
    expect(await stored(command.id)).toBeNull();
    return result.error!.message;
  }
  async function retry() {
    const command = sale();
    const first = new Date(Date.now() + 48 * 60 * 60 * 1000).toISOString();
    command.createdAt = command.payload.createdAt = first;
    const message = await refused(command);
    expect(message).toContain('createdAt must be a time from');
    expect(message).toContain('payload.createdAt must be a time from');
    command.createdAt = command.payload.createdAt = new Date().toISOString();
    const resent = withMeta(command, [{ ...entry, value: first }]);
    const refs = await applied(resent);
    return { resent, refs, note: privateNote(first.slice(0, 10) + ' ' + first.slice(11, 16)) };
  }

  it('T1: Retry records one order at the new time and keeps the refused time in one private note', async () => {
    const before = await orders();
    const { resent, refs, note } = await retry();
    expect(await orders()).toBe(before + 1);
    expect(await readOrder(refs.orderId)).toMatchObject({ orderPlacedAt: resent.createdAt, notes: [note] });
  });

  it('T2: sending the Retry again leaves one note', async () => {
    const before = await orders();
    const { resent, refs, note } = await retry();
    expect(await run({ ...resent, attempt: 2 })).toMatchObject({ status: 'duplicate', serverRefs: refs });
    expect(await orders()).toBe(before + 1);
    expect((await readOrder(refs.orderId)).notes).toMatchObject([note]);
  });

  it('T3: adding the entry to a saved sale replays the original order without a note', async () => {
    const command = sale();
    const refs = await applied(command);
    expect((await stored(command.id))?.fingerprint).toBe(commandFingerprint(command));
    expect(await run(withMeta(command))).toMatchObject({ status: 'duplicate', serverRefs: refs });
    expect((await readOrder(refs.orderId)).notes).toEqual([]);
  });

  it('T4: dropping the entry replays the original order with one note', async () => {
    const command = sale();
    const refs = await applied(withMeta(command));
    expect(await run(command)).toMatchObject({ status: 'duplicate', serverRefs: refs });
    expect((await readOrder(refs.orderId)).notes).toMatchObject([privateNote()]);
  });

  it.each([
    { meta: [other] },
    { meta: [{ ...entry, value: '<b>' }] },
    { meta: [entry, other] },
  ])('T13: a saved sale sent again with any other meta is a mismatch, not a duplicate (%#)', async ({ meta }) => {
    const command = sale();
    const refs = await applied(command);
    const afterFirst = await orders();
    expect(await run(withMeta(command, meta))).toMatchObject({
      status: 'rejected', error: { code: 'idempotency_mismatch' },
    });
    expect(await orders()).toBe(afterFirst);
    expect((await readOrder(refs.orderId)).notes).toEqual([]);
  });

  const wrong = [
    { meta: { 'Till clock at sale': entry.value } }, { meta: [] }, { meta: [other] },
    { meta: [entry, entry] }, { meta: [entry, other] }, { meta: [other, entry] },
    { meta: [{ ...entry, note: 'x' }] },
    ...[
      '2027-01-03', '2027-01-03T10:15:00Z', '2027-01-03T10:15:00.000+00:00', '2027-02-30T10:15:00.000Z',
      'not a date', '', 123, null, '<b>2027-01-03T10:15:00.000Z</b>', '2027-01-03T10:15:00.000Z <img src=x>',
      ' 2027-01-03T10:15:00.000Z', '2027-01-03T10:15:00.000Z\n',
    ].map(value => ({ meta: [{ ...entry, value }] })),
  ];
  for (const version of [12, 17]) {
    it.each(wrong)(`T5: version ${version} refuses unsupported meta %# without storing it`, async ({ meta }) => {
      expect(await refused(withMeta(sale(version), meta))).toBe('meta: not supported by this server');
    });
  }

  it('T6: version 11 refuses even the right entry', async () => {
    expect(await refused(withMeta(sale(11)))).toContain('meta: requires order.create version 12');
  });

  it('T7: a sale without meta has no note', async () => {
    const refs = await applied(sale());
    expect((await readOrder(refs.orderId)).notes).toEqual([]);
  });

  it('T8: an anonymous shopper cannot read the note through orderByCode', async () => {
    const refs = await applied(withMeta(sale(12)));
    expect((await readOrder(refs.orderId)).notes).toMatchObject([privateNote()]);
    await shopClient.asAnonymousUser();
    const { orderByCode } = await shopClient.query(parse(`query Order($code: String!) {
      orderByCode(code: $code) { code history { items { type data } } }
    }`), { code: refs.displayId });
    expect(orderByCode.code).toBe(refs.displayId);
    expect(JSON.stringify(orderByCode.history.items)).not.toContain('Till clock at sale');
  });

  it('T9: commands without meta retain the 0.21.0 fingerprints', async () => {
    const fixture: Sale = JSON.parse(readFileSync(join(__dirname, 'fixtures/order-create-v3.json'), 'utf8'));
    for (const [command, hash] of [
      [fixture, 'aea62fe9f460bbdfd93771cbe08b3bb98e5761f172b974b62d72dfe30f6bc436'],
      [{ ...fixture, version: 17 }, 'bfd502765e47580de85f949ea64fe54ecf53c40a740a2a963f22e268116df838'],
    ] as const) {
      expect(withoutTillClock(command)).toBe(command);
      expect(commandFingerprint(command)).toBe(hash);
      expect(commandFingerprint(withoutTillClock(command))).toBe(hash);
    }
    const command = sale(17);
    await applied(command);
    expect((await stored(command.id))?.fingerprint).toBe(commandFingerprint(command));
  });

  it('T10: a failure after captures rolls back the sale and its note before a resend', async () => {
    const command = withMeta(sale());
    const before = await orders();
    const recipe = server.app.get(OrderCreateService);
    const failure = new Error('late failure');
    const addNote = vi.spyOn(server.app.get(OrderService), 'addNoteToOrder');
    let notesBeforeFailure = 0;
    recipe.testHooks.afterCaptures = async id => {
      if (id === command.id) {
        notesBeforeFailure = addNote.mock.calls.filter(([, input]) => input.note.startsWith('Till clock at sale')).length;
        throw failure;
      }
    };
    vi.stubEnv(TEST_HOOKS_ENV, '1');
    try {
      const result = run(command);
      await expect(result).rejects.toBeInstanceOf(TransientCommandError);
      await expect(result).rejects.toHaveProperty('cause', failure);
      expect(notesBeforeFailure).toBe(1);
      expect(await orders()).toBe(before);
      expect(await stored(command.id)).toBeNull();
    } finally {
      delete recipe.testHooks.afterCaptures;
      addNote.mockRestore();
      vi.unstubAllEnvs();
    }
    const refs = await applied(command);
    expect(await orders()).toBe(before + 1);
    expect((await readOrder(refs.orderId)).notes).toMatchObject([privateNote()]);
  });

  it.each(['entry', 'plain'])('T12: a kept refusal is the same with and without the entry (%s first)', async first => {
    const plain = sale();
    plain.payload.lines[0].variantId = environment.encode(999999);
    const withEntry = withMeta(plain);
    const [initial, resend] = first === 'entry' ? [withEntry, plain] : [plain, withEntry];
    const before = await orders();
    const refusal = { status: 'rejected', error: { code: 'unknown_variant' } };

    expect(await run(initial)).toMatchObject(refusal);
    expect(await stored(plain.id)).toMatchObject({
      status: 'rejected',
      fingerprint: commandFingerprint(plain),
    });
    expect(await run({ ...resend, attempt: 2 })).toMatchObject(refusal);
    expect(await orders()).toBe(before);
  });
});
