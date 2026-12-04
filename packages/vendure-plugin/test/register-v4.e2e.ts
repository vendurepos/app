import { randomUUID } from 'node:crypto';
import { RequestContextService, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { RegisterService, TallyCommand, TallyPosPlugin, TallyRegisterClosure, type RegisterEnvelope } from '../src';
import { markTallyRoute } from '../src/config/strategies';
import { TallyRegisterSession } from '../src/entities/register.entities';
import { registerStrictErrors } from '../src/service/strict-shape';
import type { RegisterCommandType } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';

const NOW = Date.parse('2026-10-01T00:00:00.000Z');
const AT = '2026-09-30T10:00:00.000Z';
const fullFloat = { countedMinor: 10000, expectedMinor: 10000, varianceMinor: 0 };

describe('register contract 4: the closure opening float', () => {
  const environment = createPluginTestEnvironment({}, [TallyPosPlugin.init({ registerApproval: { thresholdMinor: 500 } })]);
  const { server, adminClient, decode } = environment;
  let registers: RegisterService;
  let connection: TransactionalConnection;
  const email = `${randomUUID()}@staff.example`;
  let managerUserId: string;
  beforeAll(async () => {
    await environment.init();
    registers = server.app.get(RegisterService);
    connection = server.app.get(TransactionalConnection);
    const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id } }`), { input: { code: `role-${randomUUID()}`, description: 'test',
      permissions: ['ApproveTallyPosVariance'], channelIds: [activeChannel.id] } });
    const { createAdministrator } = await adminClient.query<{ createAdministrator: { user: { id: string } } }>(parse(`
      mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { user { id } } }`),
    { input: { firstName: 'Mia', lastName: 'Manager', emailAddress: email, password: 'secret-password', roleIds: [createRole.id] } });
    managerUserId = decode(createAdministrator.user.id);
  });
  afterAll(() => server.destroy());

  async function proofFor(sessionId: string) {
    const response = await fetch(`${await server.app.getUrl()}/tally/v1/register-approvals`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminClient.getAuthToken()}` },
      body: JSON.stringify({ sessionId, variance: { cash: 600 }, username: email, password: 'secret-password' }) });
    expect(response.status).toBe(200);
    return (await response.json()).approval as string;
  }
  async function send(command: RegisterEnvelope) {
    const ctx = markTallyRoute(await server.app.get(RequestContextService).create({ apiType: 'custom' }));
    return registers.apply(ctx, command, { requestTimeMs: NOW });
  }
  const envelope = (type: RegisterCommandType, version: number, payload: Record<string, unknown>): RegisterEnvelope =>
    ({ id: randomUUID(), type, version, createdAt: AT, deviceId: 'till-1', attempt: 1, payload });
  async function session(version = 3) {
    const sessionId = randomUUID(), registerId = randomUUID();
    const open = envelope('register.session.open', version, { sessionId, registerId, openedAt: AT, countedFloatMinor: 10000 });
    expect(await send(open)).toMatchObject({ status: 'applied' });
    return { sessionId, registerId };
  }
  const closure = (sessionId: string, registerId: string, cash: number, extra: Record<string, unknown> = {}, version = 4) =>
    envelope('register.closure.submit', version, { closureId: randomUUID(), sessionId, registerId, number: 1,
      openedAt: AT, closedAt: AT, tillExpected: { cash }, counted: { cash }, periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0,
      perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0, unsyncedCount: 0, unsyncedTotalMinor: 0,
      softwareVersion: '6.11.0', orderIds: [], movementIds: [], ...extra });
  const row = (closureId: string) => connection.rawConnection.getRepository(TallyRegisterClosure).findOneBy({ id: closureId });
  async function refused(command: RegisterEnvelope, message: string) {
    expect(await send(command)).toEqual({ id: command.id, status: 'rejected', error: { code: 'invalid_payload', message } });
    expect(await connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id })).toBeNull();
    expect(await row(String(command.payload.closureId))).toBeNull();
  }

  it('F1 stores all three figures on a v4 closure of a v3 session', async () => {
    const { sessionId, registerId } = await session(3);
    const command = closure(sessionId, registerId, 10000, { openingFloat: fullFloat });
    expect(await send(command)).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: false } } });
    expect(await row(String(command.payload.closureId))).toMatchObject({ openingFloatCountedMinor: 10000,
      openingFloatExpectedMinor: 10000, openingFloatVarianceMinor: 0 });
  });

  it('F2 stores only the counted figure when the other two are absent', async () => {
    const { sessionId, registerId } = await session();
    const command = closure(sessionId, registerId, 10000, { openingFloat: { countedMinor: 9500 } });
    expect(await send(command)).toMatchObject({ status: 'applied' });
    expect(await row(String(command.payload.closureId))).toMatchObject({ openingFloatCountedMinor: 9500,
      openingFloatExpectedMinor: null, openingFloatVarianceMinor: null });
  });

  it('F3 stores three nulls when the closure carries no opening float', async () => {
    const { sessionId, registerId } = await session();
    const command = closure(sessionId, registerId, 10000);
    expect(await send(command)).toMatchObject({ status: 'applied' });
    expect(await row(String(command.payload.closureId))).toMatchObject({ openingFloatCountedMinor: null,
      openingFloatExpectedMinor: null, openingFloatVarianceMinor: null });
  });

  it('F4 preserves a zero count and a negative opening variance without changing the server figures', async () => {
    const { sessionId, registerId } = await session();
    const command = closure(sessionId, registerId, 10000, { openingFloat: { countedMinor: 0, expectedMinor: 10000, varianceMinor: -10000 } });
    expect(await send(command)).toMatchObject({ status: 'applied', register: { closure: { expected: { cash: 10000 }, variance: { cash: 0 } } } });
    expect(await row(String(command.payload.closureId))).toMatchObject({ openingFloatCountedMinor: 0,
      openingFloatExpectedMinor: 10000, openingFloatVarianceMinor: -10000 });
  });

  it.each([1, 3])('F5 refuses an opening float on a version %i closure without storing it', async version => {
    const { sessionId, registerId } = await session();
    await refused(closure(sessionId, registerId, 10000, { openingFloat: { countedMinor: 10000 } }, version),
      `openingFloat: requires register.closure.submit version 4, command is version ${version}`);
  });

  const objectError = 'openingFloat: expected an object';
  const countedError = 'openingFloat.countedMinor: expected a safe integer >= 0';
  const expectedError = 'openingFloat.expectedMinor: expected a safe integer >= 0';
  it.each<[unknown, string]>([
    [null, objectError], [[], objectError], [5, objectError],
    [{}, countedError], [{ countedMinor: -1 }, countedError], [{ countedMinor: 1.5 }, countedError],
    [{ countedMinor: '100' }, countedError], [{ countedMinor: 2 ** 53 }, countedError],
    [{ countedMinor: 0, expectedMinor: -1 }, expectedError], [{ countedMinor: 0, expectedMinor: null }, expectedError],
    [{ countedMinor: 0, varianceMinor: 0.5 }, 'openingFloat.varianceMinor: expected a safe integer'],
    [{ countedMinor: 0, counted: 1 }, 'openingFloat.counted: unknown field in register.closure.submit version 4'],
  ])('F6 refuses %j without storing it', async (openingFloat, message) => {
    const { sessionId, registerId } = await session();
    await refused(closure(sessionId, registerId, 10000, { openingFloat }), message);
  });

  it('F7 requires a manager proof for a cash variance over the threshold', async () => {
    const { sessionId, registerId } = await session();
    const openingFloat = { countedMinor: 10000 };
    expect(await send(closure(sessionId, registerId, 10600, { openingFloat }))).toMatchObject({
      status: 'rejected', error: { code: 'register_approval_required' } });
    const command = closure(sessionId, registerId, 10600, { openingFloat, approval: await proofFor(sessionId) });
    expect(await send(command)).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: true } } });
    expect(await row(String(command.payload.closureId))).toMatchObject({ approvedBy: managerUserId, openingFloatCountedMinor: 10000 });
  });

  it('F7b does not use the till’s opening float to calculate variance or decide approval', async () => {
    const { sessionId, registerId } = await session();
    const command = closure(sessionId, registerId, 10600, { openingFloat: { countedMinor: 10600 } });
    expect(await send(command)).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required' } });
    expect(await row(String(command.payload.closureId))).toBeNull();
  });

  it('F8 replays the stored answer and writes only one closure', async () => {
    const { sessionId, registerId } = await session();
    const command = closure(sessionId, registerId, 10000, { openingFloat: fullFloat });
    const first = await send(command);
    expect(first).toMatchObject({ status: 'applied' });
    expect(await send(command)).toEqual({ ...first, status: 'duplicate' });
    expect(await connection.rawConnection.getRepository(TallyRegisterClosure).countBy({ sessionId })).toBe(1);
  });

  it('F8b rejects a replay with a different opening float and keeps the first figures', async () => {
    const { sessionId, registerId } = await session();
    const command = closure(sessionId, registerId, 10000, { openingFloat: fullFloat });
    expect(await send(command)).toMatchObject({ status: 'applied' });
    const replay = { ...command, payload: { ...command.payload, openingFloat: { ...fullFloat, countedMinor: 9000 } } };
    expect(await send(replay)).toEqual({ id: command.id, status: 'rejected',
      error: { code: 'idempotency_mismatch', message: 'Command id was already used with a different payload' } });
    expect(await row(String(command.payload.closureId))).toMatchObject({
      openingFloatCountedMinor: 10000, openingFloatExpectedMinor: 10000, openingFloatVarianceMinor: 0 });
    expect(await connection.rawConnection.getRepository(TallyRegisterClosure).countBy({ sessionId })).toBe(1);
  });

  it('F9 records openVersion 4 with manager approval enabled', async () => {
    const { sessionId } = await session(4);
    expect(await connection.rawConnection.getRepository(TallyRegisterSession).findOneBy({ id: sessionId })).toMatchObject({ openVersion: 4 });
  });

  it('F10 accepts the till’s closure payload in wire order', async () => {
    const { sessionId, registerId } = await session();
    const closureId = randomUUID();
    // TallyUI 6.11.0: @tallyui/pos src/register/register-commands.ts, closureCommand at contract 4.
    const command = envelope('register.closure.submit', 4, {
      closureId, sessionId, registerId, number: 1, openedAt: AT, closedAt: AT, businessDay: '2026-09-30',
      closedBy: 'cashier', tillExpected: { cash: 10000 }, counted: { cash: 10000 },
      periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0,
      unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '6.11.0', orderIds: [], movementIds: [],
      openingFloat: { countedMinor: 10000, expectedMinor: 10000, varianceMinor: 0 },
    });
    expect(registerStrictErrors(command, command.type, command.version)).toEqual([]);
    expect(await send(command)).toMatchObject({ status: 'applied' });
    expect(await row(closureId)).toMatchObject({ openingFloatCountedMinor: 10000, openingFloatExpectedMinor: 10000, openingFloatVarianceMinor: 0 });
  });
});
