import { randomUUID } from 'node:crypto';
import { RequestContextService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RegisterService, TallyPosPlugin, TallyRegisterClosure, type RegisterEnvelope } from '../src';
import { markTallyRoute } from '../src/config/strategies';
import { TallyRegisterSession } from '../src/entities/register.entities';
import type { RegisterCommandType } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';

const NOW = Date.parse('2026-10-01T00:00:00.000Z');
const AT = '2026-09-30T10:00:00.000Z';

describe('register contract 5: the closure count note', () => {
  const environment = createPluginTestEnvironment({}, [TallyPosPlugin.init({ registerApproval: { thresholdMinor: 500 } })]);
  const { server, adminClient } = environment;
  let registers: RegisterService;
  let connection: TransactionalConnection;
  let base: string;
  beforeAll(async () => {
    await environment.init();
    registers = server.app.get(RegisterService);
    connection = server.app.get(TransactionalConnection);
    base = await server.app.getUrl();
  });
  afterAll(() => server.destroy());

  async function send(command: RegisterEnvelope) {
    const ctx = markTallyRoute(await server.app.get(RequestContextService).create({ apiType: 'custom' }));
    return registers.apply(ctx, command, { requestTimeMs: NOW });
  }
  const envelope = (type: RegisterCommandType, version: number, payload: Record<string, unknown>): RegisterEnvelope =>
    ({ id: randomUUID(), type, version, createdAt: AT, deviceId: 'till-1', attempt: 1, payload });
  async function session(version = 4) {
    const sessionId = randomUUID(), registerId = randomUUID();
    const open = envelope('register.session.open', version, { sessionId, registerId, openedAt: AT, countedFloatMinor: 10000 });
    expect(await send(open)).toMatchObject({ status: 'applied' });
    return { sessionId, registerId };
  }
  const closure = (sessionId: string, registerId: string, extra: Record<string, unknown> = {}, version = 5) =>
    envelope('register.closure.submit', version, { closureId: randomUUID(), sessionId, registerId, number: 1,
      openedAt: AT, closedAt: AT, tillExpected: { cash: 10000 }, counted: { cash: 10000 }, periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0,
      perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
      softwareVersion: '6.30.0', orderIds: [], movementIds: [], ...extra });
  const row = (closureId: string) => connection.rawConnection.getRepository(TallyRegisterClosure).findOneBy({ id: closureId });
  async function readItem(registerId: string, token = adminClient.getAuthToken()) {
    const response = await fetch(`${base}/tally/v1/registers/${registerId}`, { headers: { Authorization: `Bearer ${token}` } });
    expect(response.status).toBe(200);
    const { closures } = await response.json();
    expect(closures.items).toHaveLength(1);
    return closures.items[0];
  }

  it.each([
    ['N1 stores and reads a multiline note', { countNote: 'Short by 5\nGave wrong change' }, 'Short by 5\nGave wrong change'],
    ['N2 stores and reads null when the note is absent', {}, null],
  ] as const)('%s', async (_title, extra, expected) => {
    const { sessionId, registerId } = await session();
    const command = closure(sessionId, registerId, extra);
    expect(await send(command)).toMatchObject({ status: 'applied' });
    expect(await row(String(command.payload.closureId))).toMatchObject({ countNote: expected });
    expect(await readItem(registerId)).toMatchObject({ closureId: command.payload.closureId, countNote: expected });
  });

  it.each([
    ['  a\u0007b\tc  ', 'abc'], ['\u0007', null],
  ])('N3 cleans %j before storing the note', async (countNote, expected) => {
    const { sessionId, registerId } = await session();
    const command = closure(sessionId, registerId, { countNote });
    expect(await send(command)).toMatchObject({ status: 'applied' });
    expect(await row(String(command.payload.closureId))).toMatchObject({ countNote: expected });
  });

  it('N4 refuses a note on a v4 closure without writing the row', async () => {
    const { sessionId, registerId } = await session();
    const command = closure(sessionId, registerId, { countNote: 'Short by 5' }, 4);
    expect(await send(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
      message: expect.stringContaining('countNote: requires register.closure.submit version 5, command is version 4') } });
    expect(await row(String(command.payload.closureId))).toBeNull();
  });

  it.each(['   ', 5, '', 'a'.repeat(1001)])('N5 refuses an invalid v5 note without writing the row (case %#)', async countNote => {
    const { sessionId, registerId } = await session();
    const command = closure(sessionId, registerId, { countNote });
    expect(await send(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
      message: expect.stringContaining('countNote: expected a non-blank string of at most 1000 code points') } });
    expect(await row(String(command.payload.closureId))).toBeNull();
  });

  it('N6 stores all 1000 code points including the final emoji', async () => {
    const { sessionId, registerId } = await session();
    const countNote = 'a'.repeat(999) + '😀';
    const command = closure(sessionId, registerId, { countNote });
    expect(await send(command)).toMatchObject({ status: 'applied' });
    expect(await row(String(command.payload.closureId))).toMatchObject({ countNote });
  });

  it('N7 rejects a replay with a different note and keeps the first note', async () => {
    const { sessionId, registerId } = await session();
    const command = closure(sessionId, registerId, { countNote: 'First note' });
    expect(await send(command)).toMatchObject({ status: 'applied' });
    const replay = { ...command, payload: { ...command.payload, countNote: 'Different note' } };
    expect(await send(replay)).toEqual({ id: command.id, status: 'rejected',
      error: { code: 'idempotency_mismatch', message: 'Command id was already used with a different payload' } });
    expect(await row(String(command.payload.closureId))).toMatchObject({ countNote: 'First note' });
    expect(await connection.rawConnection.getRepository(TallyRegisterClosure).countBy({ sessionId })).toBe(1);
  });

  it('N8 omits the note for a till without ApproveTallyPosVariance', async () => {
    const { sessionId, registerId } = await session();
    const command = closure(sessionId, registerId, { countNote: 'Short by 5' });
    expect(await send(command)).toMatchObject({ status: 'applied' });
    expect(await readItem(registerId)).toMatchObject({ countNote: 'Short by 5' });
    const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id }
    }`), { input: { code: `read-${randomUUID()}`, description: 'Till register read test', permissions: ['TallyPosSell'], channelIds: [activeChannel.id] } });
    const emailAddress = `${randomUUID()}@till.example`;
    await adminClient.query(parse(`mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }`),
      { input: { firstName: 'Till', lastName: 'Read', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
    const response = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "till-password") {
        ... on CurrentUser { id } ... on ErrorResult { errorCode } } }` }) });
    expect((await response.json()).data.login).toMatchObject({ id: expect.any(String) });
    const token = response.headers.get('vendure-auth-token');
    expect(token).toBeTruthy();
    const item = await readItem(registerId, token!);
    expect(item.closureId).toBe(command.payload.closureId);
    expect(item).not.toHaveProperty('countNote');
  });

  it('N9 records openVersion 5 for a v5 session open', async () => {
    const { sessionId } = await session(5);
    expect(await connection.rawConnection.getRepository(TallyRegisterSession).findOneBy({ id: sessionId })).toMatchObject({ openVersion: 5 });
  });
});
