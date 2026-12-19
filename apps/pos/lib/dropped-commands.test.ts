import { openSession, reconcileRegisterCommands, type RegisterCommand } from '@tallyui/pos';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { dropBytes, dropLimits, dropOffered, droppableCommands, droppedAmountMinor, dropRefusedCommands, fitDropSelection, requestDroppedCommands } from './dropped-commands';
import * as ordersDb from './orders-db';
import { sessionContext, type Session } from './session';

vi.mock('./storage', () => ({ createStorage: () => getRxStorageMemory() }));

const limits = { maxCommands: 50, maxBytes: 65536 };
const flag = { v: 1, ...limits };
it.each([
  [{ droppedCommands: flag }, limits], [{}, null], [null, null], [{ droppedCommands: { ...flag, v: 2 } }, null],
  [{ droppedCommands: { ...flag, maxCommands: 0 } }, null], [{ droppedCommands: { ...flag, maxBytes: '65536' } }, null],
])('dropLimits reads only supported positive limits from %j', (info, result) => {
  expect(dropLimits(info)).toEqual(result);
});

it('dropLimits reads maxRowBytes only when it is a safe integer no smaller than maxBytes', () => {
  expect(dropLimits({ droppedCommands: { ...flag, maxRowBytes: 1048576 } })).toEqual({ ...limits, maxRowBytes: 1048576 });
  expect(dropLimits({ droppedCommands: { ...flag, maxRowBytes: 65536 } })).toEqual({ ...limits, maxRowBytes: 65536 });
  expect(dropLimits({ droppedCommands: flag })).toEqual(limits);
  for (const maxRowBytes of [100, 1048576.5, Infinity, 'big']) {
    expect(dropLimits({ droppedCommands: { ...flag, maxRowBytes } })).toEqual(limits);
  }
});

const createdAt = '2026-12-17T10:00:00.000Z';
const type = 'register.session.open';
const payload = { countedFloatMinor: 10000 };
const error = { code: 'invalid_payload', message: 'Refused' };
const row: RegisterCommand = {
  commandId: 'c2', registerId: 'b', type, seq: 2, createdAt, payload, error, syncStatus: 'rejected', key: 'open', version: 1, updatedAt: createdAt,
};
const commands = [
  { commandId: 'c1', registerId: 'a', type, seq: 7, createdAt, code: null, payload },
  { commandId: 'c2', registerId: 'b', type, seq: 2, createdAt, code: 'invalid_payload', payload },
] as const;

it('dropBytes equals the UTF-8 length of the JSON, counting a multi-byte character as its bytes', () => {
  const command = { ...commands[0], payload: { currency: '€' } };
  const json = JSON.stringify([command]);
  expect(dropBytes([command])).toBe(Buffer.byteLength(json, 'utf8'));
  expect(dropBytes([command])).toBeGreaterThan(json.length);
});

describe('fitDropSelection', () => {
  const [a, b] = commands;
  const c = { ...a, commandId: 'c3' };

  it('fitDropSelection takes the longest prefix that fits maxBytes, to the byte', () => {
    const maxBytes = dropBytes([a, b]);
    expect(fitDropSelection([a, b, c], { ...limits, maxBytes })).toEqual({ selected: [a, b], oversized: [], held: [] });
    expect(fitDropSelection([a, b, c], { ...limits, maxBytes: maxBytes - 1 })).toEqual({ selected: [a], oversized: [], held: [] });
  });

  it('fitDropSelection takes a closure of 2,000 ids alone when the store advertises maxRowBytes', () => {
    const orderIds = Array.from({ length: 2000 }, (_, i) => String(i).padStart(36, '0'));
    const closure = { ...a, type: 'register.closure.submit' as const, seq: 1, payload: { orderIds } };
    const small = b;
    const advertised = { ...limits, maxRowBytes: 1048576 };
    expect(fitDropSelection([closure, small], advertised)).toEqual({ selected: [closure], oversized: [], held: [] });
    expect(fitDropSelection([small, closure], advertised)).toEqual({ selected: [small], oversized: [], held: [] });
    expect(fitDropSelection([closure, small], limits)).toEqual({ selected: [small], oversized: [closure], held: [] });
  });

  it('fitDropSelection takes a row at maxRowBytes alone and marks one byte over oversized', () => {
    const first = { ...a, seq: 1, payload: { pad: 'x'.repeat(100) } };
    const later = { ...c, seq: 2 };
    const maxRowBytes = dropBytes([first]);
    const maxBytes = dropBytes([later]);
    expect(fitDropSelection([first], { ...limits, maxBytes, maxRowBytes })).toEqual({ selected: [first], oversized: [], held: [] });
    expect(fitDropSelection([first, later], { ...limits, maxBytes, maxRowBytes: maxRowBytes - 1 }))
      .toEqual({ selected: [], oversized: [first], held: [later] });
  });

  it('fitDropSelection keeps the batch limit for ordinary rows when maxRowBytes is advertised', () => {
    const maxBytes = dropBytes([a, b]);
    const advertised = { ...limits, maxBytes, maxRowBytes: maxBytes * 16 };
    expect(fitDropSelection([a, b, c], advertised)).toEqual({ selected: [a, b], oversized: [], held: [] });
    expect(fitDropSelection([a, b, c], { ...advertised, maxBytes: maxBytes - 1 })).toEqual({ selected: [a], oversized: [], held: [] });
  });

  it('fitDropSelection stops at maxCommands even when more would fit', () => {
    expect(fitDropSelection([a, b, c], { ...limits, maxCommands: 2 })).toEqual({ selected: [a, b], oversized: [], held: [] });
  });

  it('fitDropSelection lists a row too large on its own and still selects the rows after it on other registers', () => {
    const big = { ...b, payload: { orderIds: Array.from({ length: 100 }, (_, i) => `order-${i}`) } };
    const maxBytes = dropBytes([a, c]) + 1;
    expect(fitDropSelection([a, big, c], { ...limits, maxBytes })).toEqual({ selected: [a, c], oversized: [big], held: [] });
  });

  it('fitDropSelection still lists an oversized row and holds the rows behind it after maxCommands is reached', () => {
    const x = a;
    const big = { ...b, commandId: 'big', seq: 1, payload: { orderIds: Array.from({ length: 100 }, (_, i) => `order-${i}`) } };
    const y = { ...b, commandId: 'y', seq: 2 };
    const maxBytes = dropBytes([x, y]);
    expect(fitDropSelection([x, big, y], { maxCommands: 1, maxBytes })).toEqual({ selected: [x], oversized: [big], held: [y] });
  });

  it('fitDropSelection still lists an oversized row and holds the rows behind it after the byte limit is reached', () => {
    const x1 = { ...a, commandId: 'x1', seq: 1 };
    const x2 = { ...a, commandId: 'x2', seq: 2 };
    const big = { ...b, commandId: 'big', seq: 1, payload: { orderIds: Array.from({ length: 100 }, (_, i) => `order-${i}`) } };
    const y = { ...b, commandId: 'y', seq: 2 };
    const maxBytes = Math.max(dropBytes([x1]), dropBytes([y]));
    expect(dropBytes([x2])).toBeLessThanOrEqual(maxBytes);
    expect(fitDropSelection([x1, x2, big, y], { ...limits, maxBytes })).toEqual({ selected: [x1], oversized: [big], held: [y] });
  });

  it('fitDropSelection holds every later row on the register of an oversized row', () => {
    const x1 = { ...a, commandId: 'x1', seq: 1 };
    const big = { ...a, commandId: 'big', seq: 2, payload: { orderIds: Array.from({ length: 100 }, (_, i) => `order-${i}`) } };
    const x3 = { ...a, commandId: 'x3', seq: 3 };
    const y1 = { ...b, commandId: 'y1', seq: 1 };
    const maxBytes = dropBytes([x1, x3, y1]) + 1;
    expect(fitDropSelection([x1, big, x3, y1], { ...limits, maxBytes })).toEqual({ selected: [x1, y1], oversized: [big], held: [x3] });
  });

  it('fitDropSelection holds a later oversized row behind the first one on its register', () => {
    const big = { ...a, commandId: 'big', seq: 1, payload: { orderIds: Array.from({ length: 100 }, (_, i) => `order-${i}`) } };
    const big2 = { ...big, commandId: 'big2', seq: 2 };
    const maxBytes = dropBytes([a]);
    expect(fitDropSelection([big, big2], { ...limits, maxBytes })).toEqual({ selected: [], oversized: [big], held: [big2] });
  });

  it('fitDropSelection counts multi-byte characters as bytes', () => {
    const r = { ...a, payload: { currency: '€€€' } };
    const maxBytes = dropBytes([r]);
    expect(maxBytes - 1).toBeGreaterThanOrEqual(JSON.stringify([r]).length);
    expect(fitDropSelection([r], { ...limits, maxBytes })).toEqual({ selected: [r], oversized: [], held: [] });
    expect(fitDropSelection([r], { ...limits, maxBytes: maxBytes - 1 })).toEqual({ selected: [], oversized: [r], held: [] });
  });
});

it('droppableCommands returns only unsettled refusals in register and sequence order with detached payloads', () => {
  const found = droppableCommands([
    { ...row, syncStatus: 'applied' }, { ...row, syncStatus: 'pending' },
    { ...row, error: { ...error, code: 'register_session_superseded' } },
    { ...row, error: { ...error, code: 'register_command_dropped' } },
    row, { ...row, commandId: 'c1', registerId: 'a', seq: 7, error: undefined },
  ]);
  expect(found).toStrictEqual(commands);
  found[1].payload.countedFloatMinor = 0;
  expect(row.payload.countedFloatMinor).toBe(10000);
});

it.each([
  ['register.session.open', 'invalid_payload', 'conflict', false],
  ['register.session.open', 'register_session_already_open', 'open', false],
  ['register.session.open', 'register_session_already_open', 'closed', true],
  ['register.movement.record', 'invalid_payload', 'conflict', true],
] as const)('dropOffered for %s refused as %s on a %s session', (type, code, status, offered) => {
  const rows = [{ ...commands[0], type, code, payload: { sessionId: 's1' } }];
  expect(dropOffered(rows, [{ id: 's1', status }])).toEqual(offered ? rows : []);
});

it.each([
  ['register.session.open', { countedFloatMinor: 10000, expectedFloatMinor: 9000 }, 10000],
  ['register.movement.record', { amountMinor: 2500 }, 2500],
  ['register.closure.submit', { counted: { cash: 4000, card: 1000 }, tillExpected: { cash: 9999 } }, 5000],
  ['register.movement.void', {}, null],
  ['register.movement.record', { amountMinor: 1.5 }, null],
] as const)('droppedAmountMinor shows only safe counted or moved amounts for %s %j', (type, payload, amount) => {
  expect(droppedAmountMinor({ type, payload })).toBe(amount);
});

const session = { url: 'https://store.example', channelToken: 'chan', email: 'cashier@example.com', token: 'token' } as Session;
const credentials = { droppedBy: session.email, username: 'manager', password: 'test-password' };
const drop = {
  id: 'rec-1', commandIds: ['c2', 'c1'], droppedBy: session.email, approvedBy: 'manager-id', approvedByName: 'Manager', droppedAt: createdAt,
};

describe('requestDroppedCommands', () => {
  const fetchMock = vi.fn<typeof fetch>();
  const input = { commands: [...commands], ...credentials };
  beforeEach(() => { vi.stubGlobal('fetch', fetchMock.mockReset()); });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('posts the commands and credentials and accepts the recorded ids in either order', async () => {
    fetchMock.mockResolvedValue(Response.json({ drop }));
    expect(await requestDroppedCommands(session, input)).toEqual({ ok: true, drop });
    const [url, options] = fetchMock.mock.calls[0];
    expect(url).toBe(`${session.url}/tally/v1/register-approvals`);
    expect(options?.method).toBe('POST');
    expect(options?.headers).toEqual({ ...sessionContext(session).headers, 'content-type': 'application/json' });
    expect(JSON.parse(options?.body as string)).toEqual({ droppedCommands: commands, ...credentials });
  });
  it.each([
    [200, { drop: { ...drop, approvedByName: undefined } }, 'failed'],
    [200, { drop: { ...drop, commandIds: ['c1'] } }, 'mismatch'],
    [413, { code: 'drop_too_large' }, 'drop_too_large'],
    [401, { code: 'approval_invalid_credentials' }, 'invalid_credentials'],
    [403, { code: 'approval_forbidden' }, 'forbidden'],
    [403, {}, 'session_ended'], [500, {}, 'failed'],
  ] as const)('maps %i %j to %s', async (status, body, code) => {
    fetchMock.mockResolvedValue(Response.json(body, { status }));
    expect(await requestDroppedCommands(session, input)).toEqual({ ok: false, code });
  });
  it('reports an unreachable store', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    expect(await requestDroppedCommands(session, input)).toEqual({ ok: false, code: 'store_unreachable' });
  });
});

describe('dropRefusedCommands', () => {
  let input: Parameters<typeof dropRefusedCommands>[0];
  let read: () => Promise<RegisterCommand>;
  beforeEach(async ({ task }) => {
    const storeKey = ordersDb.ordersDatabaseName({ ...session, channelToken: task.name });
    const store = await ordersDb.openOrderStore(storeKey, 'web');
    const register = ordersDb.registerCollections(store.orders)!;
    await openSession(register.sessions, {
      registerId: 'drawer-1', expectedFloatMinor: null, countedFloatMinor: 10000, openedBy: session.email,
      businessDay: { year: 2026, month: 9, day: 30 }, storeKey,
    });
    const [key] = await reconcileRegisterCommands({ ...register, host: register.sessions, storeKey, registerId: 'drawer-1' });
    read = () => register.commands.findOne(key).exec(true);
    const command = await register.commands.findOne(key).exec(true);
    const refused = await command.incrementalPatch({ syncStatus: 'rejected', error });
    input = { session, ...register, selected: droppableCommands([refused]), limits, ...credentials };
    return () => store.close();
  });

  it('leaves the refusal in place when approval is forbidden', async () => {
    const request = vi.fn().mockResolvedValue({ ok: false, code: 'forbidden' });
    const drop = vi.fn();
    expect(await dropRefusedCommands({ ...input, request, drop })).toEqual({ ok: false, code: 'forbidden' });
    expect(drop).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ syncStatus: 'rejected', error });
  });
  it('records the store record id on the locally dropped command', async () => {
    const commandIds = [input.selected[0].commandId];
    const record = { ...drop, commandIds };
    const request = vi.fn().mockResolvedValue({ ok: true, drop: record });
    expect(await dropRefusedCommands({ ...input, request })).toEqual({ ok: true, drop: record, dropped: commandIds, refused: [] });
    expect((await read()).error).toMatchObject({ code: 'register_command_dropped', data: { storeRecordIds: ['rec-1'] } });
  });
  it('refuses too many commands before requesting approval', async () => {
    const request = vi.fn();
    const selected = [...input.selected, commands[0]];
    expect(await dropRefusedCommands({ ...input, selected, limits: { ...limits, maxCommands: 1 }, request })).toEqual({ ok: false, code: 'too_many' });
    expect(request).not.toHaveBeenCalled();
  });
  it('refuses a list over maxBytes before requesting approval', async () => {
    const request = vi.fn();
    expect(await dropRefusedCommands({ ...input, limits: { ...limits, maxBytes: dropBytes(input.selected) - 1 }, request }))
      .toEqual({ ok: false, code: 'drop_too_large' });
    expect(request).not.toHaveBeenCalled();
    expect(await read()).toMatchObject({ syncStatus: 'rejected', error });
  });
  it('sends one row over maxBytes up to maxRowBytes, and keeps maxBytes for a list', async () => {
    const maxRowBytes = dropBytes(input.selected);
    const maxBytes = maxRowBytes - 1;
    const overRow = vi.fn();
    expect(await dropRefusedCommands({ ...input, limits: { ...limits, maxBytes, maxRowBytes: maxRowBytes - 1 }, request: overRow }))
      .toEqual({ ok: false, code: 'drop_too_large' });
    expect(overRow).not.toHaveBeenCalled();

    const selected = [...input.selected, commands[0]];
    const overBatch = vi.fn();
    expect(await dropRefusedCommands({ ...input, selected, limits: { ...limits, maxBytes: dropBytes(selected) - 1, maxRowBytes: 1048576 }, request: overBatch }))
      .toEqual({ ok: false, code: 'drop_too_large' });
    expect(overBatch).not.toHaveBeenCalled();

    const request = vi.fn().mockResolvedValue({ ok: true, drop: { ...drop, commandIds: [input.selected[0].commandId] } });
    expect(await dropRefusedCommands({ ...input, limits: { ...limits, maxBytes, maxRowBytes }, request })).toMatchObject({ ok: true });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it('propagates a thrown request and leaves the refusal in place', async () => {
    const request = vi.fn().mockRejectedValue(new Error('request failed'));
    await expect(dropRefusedCommands({ ...input, request })).rejects.toThrow('request failed');
    expect(await read()).toMatchObject({ syncStatus: 'rejected', error });
  });
});
