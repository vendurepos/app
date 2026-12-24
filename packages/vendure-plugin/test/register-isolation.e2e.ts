import { randomUUID } from 'node:crypto';
import { TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { Not } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TallyRegister, TallyRegisterClosure, TallyRegisterMovement, TallyRegisterSession } from '../src';
import { TallyRegisterClosureRefund } from '../src/entities/register.entities';
import { TallyCommand } from '../src/entities/tally-command.entity';
import { REGISTER_LOCK_NAMESPACE } from '../src/service/constants';
import type { AnyCommandEnvelope, CommandResult, OrderRefundEnvelope, RegisterCommandType } from '../src/vendored/commands';
import { bootstrapSecondInstance, createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const environment = createPluginTestEnvironment();
const { server, adminClient, variantIds } = environment;
const instances: Awaited<ReturnType<typeof bootstrapSecondInstance>>[] = [];
let connection: TransactionalConnection;
let channelId: string;
let base: string;
let headers: Record<string, string>;

beforeAll(async () => {
  await environment.init();
  await adminClient.query(parse(`mutation Stock($input: [UpdateProductVariantInput!]!) {
    updateProductVariants(input: $input) { id }
  }`), { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
  connection = server.app.get(TransactionalConnection);
  base = await server.app.getUrl();
  const { activeChannel } = await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'));
  channelId = environment.decode(activeChannel.id);
  const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
    createRole(input: $input) { id }
  }`), { input: { code: `register-${randomUUID()}`, description: 'Register isolation test',
    permissions: ['TallyPosSell', 'TallyPosRefund'], channelIds: [activeChannel.id] } });
  const emailAddress = `${randomUUID()}@till.example`;
  await adminClient.query(parse(`mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }`),
    { input: { firstName: 'Till', lastName: 'Refund', emailAddress, password: 'till-password', roleIds: [createRole.id] } });
  const response = await fetch(`${base}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "till-password") {
      ... on CurrentUser { id } ... on ErrorResult { errorCode } } }` }),
  });
  expect((await response.json()).data.login).toMatchObject({ id: expect.any(String) });
  const token = response.headers.get('vendure-auth-token');
  expect(token).toBeTruthy();
  headers = { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', Authorization: `Bearer ${token}` };
});

afterAll(async () => {
  for (const instance of instances) await instance.app.close();
  await server.destroy();
});

const post = (url: string, command: AnyCommandEnvelope) => fetch(`${url}/tally/v1/commands`, {
  method: 'POST', headers, body: JSON.stringify({ commands: [command] }),
});
async function setup(command: AnyCommandEnvelope): Promise<CommandResult> {
  const response = await post(base, command);
  expect(response.status).toBe(200);
  const result = (await response.json()).results[0];
  expect(result.status).toBe('applied');
  return result;
}

type Session = { registerId: string; sessionId: string };
const at = new Date().toISOString();
const envelope = (type: RegisterCommandType, payload: Record<string, unknown>) =>
  ({ id: randomUUID(), type, version: 1, createdAt: at, deviceId: 'till-1', attempt: 1, payload });
const open = (session: Session) => envelope('register.session.open', { ...session, openedAt: at, countedFloatMinor: 10000 });
const closure = (session: Session) => envelope('register.closure.submit', {
  ...session, closureId: randomUUID(), number: 1, openedAt: at, closedAt: at, tillExpected: { cash: 10000 }, counted: { cash: 10000 },
  periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0,
  unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '3.0.0-next.1', orderIds: [], movementIds: [],
});
async function openSession() {
  const session = { registerId: randomUUID(), sessionId: randomUUID() };
  await setup(open(session));
  return session;
}

type ReadOrder = { id: string; shippingWithTax: number; lines: { id: string; quantity: number }[]; payments: { refunds: { id: string }[] }[] };
async function readOrder(id: string) {
  const { order } = await adminClient.query<{ order: ReadOrder }>(parse(`query Order($id: ID!) { order(id: $id) {
    id shippingWithTax lines { id quantity } payments { refunds { id } }
  } }`), { id });
  return order;
}
async function sell() {
  const sale = orderCommand([{ variantId: variantIds.mug[0], quantity: 2, unitPriceMinor: 800 }]);
  const result = await setup(sale);
  expect(result.serverRefs!.totalMinor).toBe(2000);
  return readOrder(result.serverRefs!.orderId);
}
function refundFor(order: ReadOrder, session: Session): OrderRefundEnvelope {
  const createdAt = new Date().toISOString();
  return { id: randomUUID(), type: 'order.refund', version: 1, createdAt, deviceId: 'till-1', attempt: 1, payload: {
    clientRefundId: randomUUID(), orderId: order.id, ...session, cashierRef: 'refund-cashier', createdAt,
    lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: false })),
    shippingMinor: order.shippingWithTax, adjustmentMinor: 0, totalMinor: 2000, destination: 'original_method', reason: 'Returned at till',
  } };
}

async function waitFor(count: number, event = 'advisory') {
  const start = performance.now();
  while (performance.now() - start < 5000) {
    const rows = await connection.rawConnection.query(`SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock' AND wait_event = $1 AND state = 'active'`, [event]);
    if (rows.length === count) return true;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  return false;
}

async function raceClosures(url: string, count: number, loserStatus: 409 | 503) {
  const sessions = [await openSession(), await openSession()];
  const ids: string[] = [];
  for (let i = 0; i < count; i++) {
    const refund = refundFor(await sell(), sessions[0]);
    await setup(refund);
    ids.push(refund.payload.clientRefundId);
  }
  ids.sort();
  const cash = 10000 - 2000 * count;
  const commands = sessions.map((session, i) => {
    const command = closure(session);
    return { ...command, version: 7, payload: { ...command.payload, closureId: randomUUID(),
      refundIds: i === 0 ? ids : [...ids].reverse(), tillExpected: { cash }, counted: { cash } } };
  });
  const db = connection.rawConnection;
  const holder = db.createQueryRunner();
  await holder.startTransaction();
  let pending: Promise<Response[]>, queued: boolean;
  try {
    await holder.query('INSERT INTO tally_register_closure_refund ("channelId", "clientRefundId", "closureId") VALUES ($1, $2, $3)',
      [channelId, ids[0], randomUUID()]);
    pending = Promise.all(commands.map(command => post(url, command)));
    queued = await waitFor(2, 'transactionid');
  } finally {
    try { await holder.rollbackTransaction(); } finally { await holder.release(); }
  }
  const responses = await pending;
  expect(queued).toBe(true);
  expect(responses.map(response => response.status).sort()).toEqual([200, loserStatus]);
  const winner = responses.findIndex(response => response.status === 200), loser = 1 - winner;
  const { closureId } = commands[winner].payload;
  const id = commands[loser].id;
  expect((await responses[winner].json()).results).toMatchObject([{ id: commands[winner].id, status: 'applied' }]);
  const error = await responses[loser].json();
  if (loserStatus === 409) expect(error).toEqual({ code: 'in_progress', id });
  else expect(error).toMatchObject({ code: 'transient', id });

  const closures = db.getRepository(TallyRegisterClosure);
  expect(await closures.findBy({ channelId, ...sessions[winner] })).toMatchObject([
    { id: closureId, expected: { cash }, variance: { cash: 0 } },
  ]);
  expect(await closures.findBy({ channelId, ...sessions[loser] })).toEqual([]);
  expect(await db.getRepository(TallyCommand).countBy({ id })).toBe(0);
  for (const clientRefundId of ids) {
    expect(await db.getRepository(TallyRegisterClosureRefund).findBy({ channelId, clientRefundId })).toMatchObject([{ closureId }]);
  }
  const resend = await post(url, commands[loser]);
  expect(resend.status).toBe(200);
  expect((await resend.json()).results).toMatchObject([{ id, status: 'applied' }]);
  expect(await closures.findOneByOrFail({ channelId, ...sessions[loser] })).toMatchObject({
    expected: { cash: 10000 }, variance: { cash: cash - 10000 },
  });
}

it('l1: two registers racing at READ COMMITTED count a refund once', () => raceClosures(base, 1, 409));
it('l3: reversed lists at READ COMMITTED give both refunds to one closure', () => raceClosures(base, 2, 409));

describe.each(['repeatable read', 'serializable'])('overlapping commands on one register at %s (#1253)', level => {
  let url: string;
  beforeAll(async () => {
    const options = `-c default_transaction_isolation=${level.replace(' ', '\\ ')}`;
    const instance = await bootstrapSecondInstance(connection.rawConnection.options.database as string,
      { dbConnectionOptions: { extra: { options } } });
    instances.push(instance);
    url = instance.url;
    expect((await instance.app.get(TransactionalConnection).rawConnection.query('SHOW default_transaction_isolation'))[0])
      .toEqual({ default_transaction_isolation: level });
  });

  async function overlap(registerId: string, first: AnyCommandEnvelope, second: AnyCommandEnvelope, firstUrl = url) {
    const resent: string[] = [];
    async function send(command: AnyCommandEnvelope, targetUrl: string): Promise<CommandResult> {
      let response = await post(targetUrl, command);
      if (response.status === 503) {
        expect(await response.json()).toMatchObject({ code: 'transient', id: command.id });
        resent.push(command.id);
        response = await post(targetUrl, command);
      }
      expect(response.status).toBe(200);
      return (await response.json()).results[0];
    }
    const holder = connection.rawConnection.createQueryRunner();
    await holder.startTransaction();
    let a: Promise<CommandResult>, b: Promise<CommandResult>, queued: boolean;
    try {
      await holder.query('SELECT pg_advisory_xact_lock($1, hashtext($2))',
        [REGISTER_LOCK_NAMESPACE, JSON.stringify([String(channelId), registerId])]);
      a = send(first, firstUrl);
      const one = await waitFor(1);
      b = send(second, url);
      const two = await waitFor(2);
      queued = one && two;
    } finally {
      try { await holder.commitTransaction(); } finally { await holder.release(); }
    }
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out waiting for both commands')), 15000);
    });
    try {
      const results = await Promise.race([Promise.all([a, b]), timeout]);
      return { results, resent, queued };
    } finally { clearTimeout(timer!); }
  }

  it('l2: two registers racing for one refund give the loser a transient answer', () => raceClosures(url, 1, 503));

  it('V1: a cash movement that waited behind the closure of its session is refused', async () => {
    const session = await openSession();
    const movement = envelope('register.movement.record', { movementId: randomUUID(), sessionId: session.sessionId,
      type: 'paid_in', amountMinor: 500, reason: 'float', createdAt: at });
    const { results, resent, queued } = await overlap(session.registerId, closure(session), movement);
    expect(await connection.rawConnection.getRepository(TallyRegisterMovement).findBy({ sessionId: session.sessionId })).toEqual([]);
    expect(queued).toBe(true);
    expect(results[0].status).toBe('applied');
    expect(results[1]).toMatchObject({ status: 'rejected', error: { code: 'register_session_closed' } });
    expect(resent).toEqual([movement.id]);
  });

  it.each([
    { server: 'same server', onBase: false },
    { server: 'READ COMMITTED harness server', onBase: true },
  ])('V2: a refund that waited behind the closure of its session on the $server is refused', async ({ onBase }) => {
    const session = await openSession();
    const order = await sell();
    const refund = refundFor(order, session);
    const registers = connection.rawConnection.getRepository(TallyRegister);
    const { receivedAt } = await registers.findOneByOrFail({ channelId, id: session.registerId });
    const { results, resent, queued } = await overlap(session.registerId, closure(session), refund, onBase ? base : url);
    expect((await registers.findOneByOrFail({ channelId, id: session.registerId })).receivedAt).toEqual(receivedAt);
    expect((await readOrder(order.id)).payments.flatMap(payment => payment.refunds)).toEqual([]);
    expect(queued).toBe(true);
    expect(results[0].status).toBe('applied');
    expect(results[1]).toMatchObject({ status: 'rejected', error: { code: 'no_open_session' } });
    expect(resent).toEqual([refund.id]);
  });

  it.each([
    { server: 'same server', onBase: false },
    { server: 'READ COMMITTED harness server', onBase: true },
  ])('V3: a closure that waited behind a refund on the $server deducts it from expected cash', async ({ onBase }) => {
    const session = await openSession();
    const refund = refundFor(await sell(), session);
    const close = closure(session);
    const { results, resent, queued } = await overlap(session.registerId, refund, close, onBase ? base : url);
    const row = await connection.rawConnection.getRepository(TallyRegisterClosure).findOneByOrFail({ sessionId: session.sessionId });
    expect(row.expected.cash).toBe(10000 - refund.payload.totalMinor);
    expect(queued).toBe(true);
    expect(results.map(result => result.status)).toEqual(['applied', 'applied']);
    expect(resent).toEqual([close.id]);
  });

  it('V4: a second open that waited behind the first is refused and names the open session', async () => {
    const previous = await openSession();
    await setup(closure(previous));
    const { registerId } = previous;
    const registers = connection.rawConnection.getRepository(TallyRegister);
    const { receivedAt } = await registers.findOneByOrFail({ channelId, id: registerId });
    const a = open({ registerId, sessionId: randomUUID() }), b = open({ registerId, sessionId: randomUUID() });
    const { results, resent, queued } = await overlap(registerId, a, b);
    expect((await registers.findOneByOrFail({ channelId, id: registerId })).receivedAt).toEqual(receivedAt);
    expect(await connection.rawConnection.getRepository(TallyRegisterSession).countBy({ registerId, id: Not(previous.sessionId) })).toBe(1);
    expect(queued).toBe(true);
    expect(results[0].status).toBe('applied');
    expect(results[1]).toMatchObject({ status: 'rejected', error: { code: 'register_session_already_open', data: { sessionId: a.payload.sessionId } } });
    expect(resent).toEqual([b.id]);
  });

  it('V5: two first opens of a new register: the second is refused and names the open session', async () => {
    const registerId = randomUUID();
    const a = open({ registerId, sessionId: randomUUID() }), b = open({ registerId, sessionId: randomUUID() });
    const { results, resent, queued } = await overlap(registerId, a, b);
    expect(await connection.rawConnection.getRepository(TallyRegisterSession).countBy({ registerId })).toBe(1);
    expect(queued).toBe(true);
    expect(results[0].status).toBe('applied');
    expect(results[1]).toMatchObject({ status: 'rejected', error: { code: 'register_session_already_open', data: { sessionId: a.payload.sessionId } } });
    expect(resent).toEqual([b.id]);
  });

  it('V6: a refund that waited behind the first open of its register is paid', async () => {
    const order = await sell();
    const session = { registerId: randomUUID(), sessionId: randomUUID() };
    const refund = refundFor(order, session);
    const { results, resent, queued } = await overlap(session.registerId, open(session), refund);
    expect(queued).toBe(true);
    expect(results.map(result => result.status)).toEqual(['applied', 'applied']);
    expect((await readOrder(order.id)).payments.flatMap(payment => payment.refunds)).toHaveLength(1);
    expect(resent).toEqual([refund.id]);
  });
});

it('V7: a refund on a register that was never opened is refused and leaves no register', async () => {
  const order = await sell();
  const session = { registerId: randomUUID(), sessionId: randomUUID() };
  const response = await post(base, refundFor(order, session));
  expect(response.status).toBe(200);
  expect((await response.json()).results[0]).toMatchObject({ status: 'rejected', error: { code: 'no_open_session' } });
  expect((await readOrder(order.id)).payments.flatMap(payment => payment.refunds)).toEqual([]);
  expect(await connection.rawConnection.getRepository(TallyRegister).countBy({ id: session.registerId })).toBe(0);
});

it.each([
  { name: 'its id', alias: false },
  { name: 'an alias of it', alias: true },
])('V8: an open refused because its session was taken over, named by $name, leaves no empty register (#1253)', async ({ alias }) => {
  const registerId = randomUUID(), sessionId = randomUUID();
  await setup({ ...open({ registerId, sessionId }), version: 2 });
  const namedId = alias ? randomUUID() : sessionId;
  if (alias) {
    const resumed = await setup({ ...open({ registerId, sessionId: namedId }), version: 2 });
    expect(resumed).toMatchObject({ register: { session: { id: sessionId }, resumed: { fromSessionId: namedId } } });
  }
  await setup({ ...envelope('register.session.open', {
    registerId, sessionId: randomUUID(), openedAt: at, countedFloatMinor: 10000, supersedes: sessionId,
  }), version: 2, deviceId: 'till-2' });

  const registers = connection.rawConnection.getRepository(TallyRegister);
  const unusedId = randomUUID();
  const refusal = { status: 'rejected', error: { code: 'register_session_superseded' } };
  const response = await post(base, { ...open({ registerId: unusedId, sessionId: namedId }), version: 2 });
  expect(response.status).toBe(200);
  expect((await response.json()).results[0]).toMatchObject(refusal);
  expect(await registers.countBy({ channelId, id: unusedId })).toBe(0);
  expect(await registers.countBy({ channelId, id: registerId })).toBe(1);

  const repeat = await post(base, { ...open({ registerId, sessionId: namedId }), version: 2 });
  expect(repeat.status).toBe(200);
  expect((await repeat.json()).results[0]).toMatchObject(refusal);
  expect(await registers.countBy({ channelId, id: registerId })).toBe(1);
});

it('V9: the unchanged register write of a cash movement tells no TypeORM subscriber (#1266)', async () => {
  const session = await openSession();
  const movement = envelope('register.movement.record', { movementId: randomUUID(), sessionId: session.sessionId,
    type: 'paid_in', amountMinor: 500, reason: 'float', createdAt: at });
  const events: string[] = [];
  const subscribers = connection.rawConnection.subscribers;
  const subscriber: typeof subscribers[number] = {
    listenTo: () => TallyRegister,
    beforeInsert: () => { events.push('beforeInsert'); },
    afterInsert: () => { events.push('afterInsert'); },
    beforeUpdate: () => { events.push('beforeUpdate'); },
    afterUpdate: () => { events.push('afterUpdate'); },
  };
  subscribers.push(subscriber);
  // setup expects the movement applied.
  try { await setup(movement); } finally { subscribers.splice(subscribers.indexOf(subscriber), 1); }
  expect(events).toEqual([]);
});
