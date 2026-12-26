import { randomUUID } from 'node:crypto';
import { TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TallyPosPlugin } from '../src';
import type { TallyRegisterRead } from '../src/api/registers.controller';
import { TallyRegisterClosure } from '../src/entities/register.entities';
import { TallyCommand } from '../src/entities/tally-command.entity';
import { registerStrictErrors } from '../src/service/strict-shape';
import type { CommandResult, OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

type Session = { sessionId: string; registerId: string };
type Figures = Record<string, number>;
type Kept = Partial<Pick<TallyRegisterClosure, 'leftOut' | 'latePayments'>>;
const now = () => new Date().toISOString();
const envelope = (type: string, payload: Record<string, unknown>, version = 1) => ({
  id: randomUUID(), type, version, createdAt: now(), deviceId: 'read-till', attempt: 1, payload,
});
const closure = (session: Session, options: { counted: Figures } & Record<string, unknown>, version = 8) => envelope('register.closure.submit', {
  ...session, closureId: randomUUID(), number: 1, openedAt: now(), closedAt: now(), tillExpected: { cash: 10000 },
  periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0,
  unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '3.0.0-next.1', orderIds: [], movementIds: [], ...options,
}, version);

const late = { clientOrderId: 'late-order', clientPaymentId: 'late-payment', sessionId: 'earlier', state: 'captured' as const, amountMinor: 700 };
const both = { leftOut: { orderIds: ['left-order'], paymentIds: ['left-payment'] }, latePayments: [late] };
const id64 = 'x'.repeat(64);
const everyKind: Kept['latePayments'] = [
  { ...late, saleCount: 1, taxRates: [{ ratePpm: 250000, code: 'standard', netMinor: 400, taxMinor: 100 },
    { ratePpm: 100000, netMinor: 91, taxMinor: 9 }, { ratePpm: 0, netMinor: 100, taxMinor: 0 }] },
  { ...late, clientPaymentId: 'failed', state: 'failed', amountMinor: -500, saleCount: -1, taxRates: [{ ratePpm: 250000, netMinor: -400, taxMinor: -100 }] },
  { ...late, clientPaymentId: 'zero', amountMinor: 0, saleCount: 1, taxRates: [] },
];
// The first row's and leftOut's keys in an order no till uses, so a rebuilt object cannot pass for the stored one.
const reordered: Kept = { leftOut: { paymentIds: ['left-payment'], orderIds: ['left-order'] }, latePayments: [
  { taxRates: [{ taxMinor: 9, netMinor: 91, ratePpm: 100000 }], amountMinor: 100, saleCount: 1, state: 'captured', sessionId: 'earlier',
    clientPaymentId: 'reordered', clientOrderId: 'late-order' }, ...everyKind] };
const bytes = ({ leftOut, latePayments }: Kept) => [JSON.stringify(leftOut), JSON.stringify(latePayments)];

describe('what a closure left out and its late payments (contract 8)', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient, variantIds } = environment;
  let connection: TransactionalConnection;
  let base: string;

  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    base = await server.app.getUrl();
    await adminClient.query(parse(`mutation Create($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }`), { input: {
      code: 'card', enabled: true, handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: 'card' }] },
      translations: [{ languageCode: 'en', name: 'Card', description: '' }],
    } });
  });
  afterAll(() => server.destroy());

  const headers = () => ({ Authorization: `Bearer ${adminClient.getAuthToken()}`, 'Content-Type': 'application/json', 'X-Tally-Protocol': '1' });
  async function applied(command: unknown, status = 'applied'): Promise<CommandResult> {
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST', headers: headers(), body: JSON.stringify({ commands: [command] }) });
    expect(response.status).toBe(200);
    const result = (await response.json()).results[0];
    expect(result.status, JSON.stringify(result.error)).toBe(status);
    return result;
  }
  async function open(registerId: string = randomUUID()): Promise<Session> {
    const session = { sessionId: randomUUID(), registerId };
    await applied(envelope('register.session.open', { ...session, openedAt: now(), countedFloatMinor: 10000 }));
    return session;
  }
  async function read({ registerId, sessionId }: Session, auth: Record<string, string> = headers()) {
    const response = await fetch(`${base}/tally/v1/registers/${registerId}`, { headers: auth });
    expect(response.status).toBe(200);
    const { closures: { items } }: TallyRegisterRead = await response.json();
    return items.find(row => row.sessionId === sessionId)!;
  }
  async function get(session: Session, expected: Figures, variance: Figures) {
    const item = await read(session);
    expect(item.expected).toEqual(expected);
    expect(item.variance).toEqual(variance);
  }
  /** A till user without ApproveTallyPosVariance. */
  async function seller() {
    const { createRole } = await adminClient.query(parse(`mutation Role($input: CreateRoleInput!) { createRole(input: $input) { id } }`),
      { input: { code: 'seller', description: 'Seller', permissions: ['TallyPosSell'] } });
    const emailAddress = 'seller@till.example', password = 'till-password';
    await adminClient.query(parse(`mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }`),
      { input: { firstName: 'Till', lastName: 'Seller', emailAddress, password, roleIds: [createRole.id] } });
    const response = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${emailAddress}", password: "${password}") { __typename } }` }) });
    return { Authorization: `Bearer ${response.headers.get('vendure-auth-token')}` };
  }
  const closures = () => connection.rawConnection.getRepository(TallyRegisterClosure);
  async function kept({ sessionId }: Session, { leftOut = null, latePayments = null }: Kept) {
    const row = await closures().findOneByOrFail({ sessionId });
    expect({ leftOut: row.leftOut, latePayments: row.latePayments }).toEqual({ leftOut, latePayments });
    return row;
  }
  async function refused(command: ReturnType<typeof closure>, message: string) {
    expect((await applied(command, 'rejected')).error).toEqual({ code: 'invalid_payload', message });
    expect(await connection.rawConnection.getRepository(TallyCommand).countBy({ id: command.id })).toBe(0);
    expect(await closures().countBy({ sessionId: String(command.payload.sessionId) })).toBe(0);
  }
  async function sale(session: Session, method: 'cash' | 'external' = 'cash') {
    const command = orderCommand([{ variantId: variantIds.mug[0], unitPriceMinor: 1000, quantity: 1, taxInclusive: true }],
      [{ method, ...(method === 'external' ? { methodId: 'card' } : {}), amountMinor: 1000 }]);
    const createdAt = now();
    Object.assign(command.payload, session, { createdAt });
    const { orderId } = (await applied({ ...command, createdAt, version: 10 })).serverRefs!;
    return { orderId, clientOrderId: command.payload.clientOrderId, clientPaymentId: command.payload.payments[0].clientPaymentId };
  }

  // One cash and one card sale of 1000 each, both in orderIds.
  it.each([
    { name: 'f1: both fields are kept, and leftOut takes nothing off the store’s figures', version: 8, external: 995 },
    { name: 'f2: the same sales and counts at version 7 give the figures of f1', version: 7, external: 995 },
    { name: 'f11: an external count short by the left-out card needs no approval', version: 8, external: 0, registerApproval: { thresholdMinor: 500 } },
  ])('$name', async ({ version, external, registerApproval }) => {
    const session = await open();
    const cash = await sale(session), card = await sale(session, 'external');
    const fields = version === 8 ? { leftOut: { orderIds: [card.clientOrderId], paymentIds: [card.clientPaymentId] }, latePayments: [late] } : {};
    const saved = TallyPosPlugin.options.registerApproval;
    TallyPosPlugin.options.registerApproval = registerApproval;
    try {
      const { register } = await applied(closure(session, { orderIds: [cash.clientOrderId, card.clientOrderId], counted: { cash: 11011, external }, ...fields }, version));
      expect(register!.closure).toMatchObject({ approvalVerified: false });
    } finally {
      TallyPosPlugin.options.registerApproval = saved;
    }
    await kept(session, fields);
    await get(session, { cash: 11000, external: 1000 }, { cash: 11, external: external - 1000 });
  });

  it.each<{ name: string; fields: Kept }>([
    { name: 'f3: version 8 without the fields keeps null', fields: {} },
    { name: 'f4: empty lists are kept as empty lists', fields: { leftOut: { orderIds: [], paymentIds: [] }, latePayments: [] } },
    { name: 'f5: only leftOut', fields: { leftOut: both.leftOut } },
    { name: 'f5: only latePayments', fields: { latePayments: both.latePayments } },
    { name: 'f6: every kind of late row is kept with its signs and counts nowhere', fields: { latePayments: everyKind } },
    { name: 's2: every id may have 64 characters', fields: { leftOut: { orderIds: [id64], paymentIds: [id64] },
      latePayments: [{ ...late, clientOrderId: id64, clientPaymentId: id64, sessionId: id64 }] } },
  ])('$name', async ({ fields }) => {
    const session = await open();
    await applied(closure(session, { counted: { cash: 10011, external: 7 }, ...fields }));
    await kept(session, fields);
    await get(session, { cash: 10000 }, { cash: 11, external: 7 });
  });

  it('f7: the next closure lists the payment the first one left out, and neither external total moves', async () => {
    const a = await open();
    const { clientOrderId, clientPaymentId } = await sale(a, 'external');
    const leftOut = { orderIds: [], paymentIds: [clientPaymentId] };
    await applied(closure(a, { orderIds: [clientOrderId], counted: { cash: 10011, external: 5 }, leftOut, latePayments: [] }));
    const b = await open(a.registerId);
    const second = { leftOut: { orderIds: [], paymentIds: [] }, latePayments: [{ ...late, clientOrderId, clientPaymentId, sessionId: a.sessionId, amountMinor: 1000 }] };
    await applied(closure(b, { number: 2, counted: { cash: 9988, external: 7 }, ...second }));
    await kept(a, { leftOut, latePayments: [] });
    await kept(b, second);
    await get(a, { cash: 10000, external: 1000 }, { cash: 11, external: -995 });
    await get(b, { cash: 10000 }, { cash: -12, external: 7 });
  });

  it('f8: the held payment counts and the refund is taken off beside both fields', async () => {
    const session = await open();
    const { orderId, clientOrderId } = await sale(session);
    const clientRefundId = randomUUID();
    await applied(envelope('order.refund', { clientRefundId, orderId, ...session, createdAt: now(), lines: [], shippingMinor: 0,
      adjustmentMinor: 300, destination: 'original_method', reason: 'Returned at till', totalMinor: 300 } satisfies OrderRefundPayload));
    const v7 = { heldPayments: [{ clientPaymentId: randomUUID(), method: 'cash', amountMinor: 600 }], refundIds: [clientRefundId] };
    await applied(closure(session, { orderIds: [clientOrderId], counted: { cash: 11311 }, ...v7, ...both }));
    expect(await kept(session, both)).toMatchObject(v7);
    await get(session, { cash: 11300 }, { cash: 11 });
  });

  it('f9: a resend answers duplicate with the same result and one closure', async () => {
    const session = await open();
    const command = closure(session, { counted: { cash: 10011 }, ...both });
    const first = await applied(command);
    expect(await applied(command, 'duplicate')).toEqual({ ...first, status: 'duplicate' });
    expect(await closures().countBy({ sessionId: session.sessionId })).toBe(1);
    await kept(session, both);
    await get(session, { cash: 10000 }, { cash: 11 });
  });

  it.each([[5, 'leftOut'], [7, 'leftOut'], [7, 'latePayments']] as const)('f10: version %i refuses %s', async (version, field) => {
    await refused(closure(await open(), { counted: { cash: 10000 }, [field]: both[field] }, version),
      `${field}: requires register.closure.submit version 8, command is version ${version}`);
  });

  it.each<{ name: string; fields: Kept }>([
    { name: 'every kind of late row', fields: reordered },
    { name: 'empty lists', fields: { leftOut: { orderIds: [], paymentIds: [] }, latePayments: [] } },
  ])('r1: the register read gives both fields back byte for byte: $name', async ({ fields }) => {
    const session = await open();
    await applied(closure(session, { counted: { cash: 10011 }, ...fields }));
    expect(bytes(await read(session))).toEqual(bytes(fields));
  });

  it('r2: a caller who counts blind reads both fields and no expected or variance', async () => {
    const session = await open();
    await applied(closure(session, { counted: { cash: 10011 }, ...reordered }));
    const item = await read(session, await seller());
    expect(bytes(item)).toEqual(bytes(reordered));
    expect(item).not.toHaveProperty('expected');
    expect(item).not.toHaveProperty('variance');
  });

  it('r3: an older till’s commands never change a stored version 8 closure', async () => {
    const session = await open();
    const submit = closure(session, { counted: { cash: 10011 }, ...reordered });
    const same = async () => expect(bytes(await read(session))).toEqual(bytes(reordered));
    await applied(submit);
    await same();
    const older = closure(session, { closureId: submit.payload.closureId, counted: { cash: 10011 } }, 7);
    expect((await applied(older, 'rejected')).error).toMatchObject({ code: 'register_closure_exists' });
    await same();
    const next = { sessionId: randomUUID(), registerId: session.registerId };
    await applied(envelope('register.session.open', { ...next, openedAt: now(), countedFloatMinor: 10000 }, 7));
    await same();
    await applied(envelope('register.session.transition', { sessionId: next.sessionId, status: 'closed', at: now(), counted: { cash: 10011 } }, 7));
    await same();
    await applied(closure(next, { number: 2, counted: { cash: 10011 } }, 7));
    await same();
    expect(await read(next)).toMatchObject({ number: 2, leftOut: null, latePayments: null });
  });

  const NUL = '\u0000', long = `${id64}x`, unsafe = 2 ** 53;
  const without = (value: object, key: string) => Object.fromEntries(Object.entries(value).filter(([name]) => name !== key));
  const rate = { ratePpm: 0, netMinor: 1, taxMinor: 0 }, sold = { ...late, saleCount: 1, taxRates: [rate] };
  const rowError = 'latePayments[0]: expected clientOrderId, clientPaymentId, sessionId, state, amountMinor, and saleCount with taxRates or neither';
  const uniqueError = (index: number) => `latePayments[${index}].clientPaymentId: expected a unique non-empty string of at most 64 characters`;
  const rateError = 'latePayments[0].taxRates[0]: expected { ratePpm, code?, netMinor, taxMinor }';
  const cases = (field: string, message: string, values: unknown[]) => values.map(value => ({ field, message, value }));
  const row = (message: string, key: string, values: unknown[], from: object = late) =>
    cases('latePayments', message, values.map(value => [{ ...from, [key]: value }]));
  it.each([
    ...cases('leftOut', 'leftOut: expected exactly { orderIds, paymentIds }',
      [[], 'bad', null, { orderIds: [] }, { paymentIds: [] }, { ...both.leftOut, note: 'x' }]),
    ...['orderIds', 'paymentIds'].flatMap(key => cases('leftOut', `leftOut.${key}: expected an array of unique non-empty strings of at most 64 characters`,
      ['bad', null, [5], [''], [long], [NUL], ['a', 'a'], [['a']]].map(ids => ({ ...both.leftOut, [key]: ids })))),
    ...cases('latePayments', 'latePayments: expected an array', [{}, 'bad', null]),
    ...cases('latePayments', rowError, [[], 'bad', null, ...Object.keys(late).map(key => without(late, key)), { ...late, note: 'x' },
      without(sold, 'taxRates'), without(sold, 'saleCount')].map(value => [value])),
    ...['clientOrderId', 'sessionId'].flatMap(key =>
      row(`latePayments[0].${key}: expected a non-empty string of at most 64 characters`, key, ['', long, NUL, 5, ['a']])),
    ...row(uniqueError(0), 'clientPaymentId', ['', long, NUL, 5, ['a']]),
    ...cases('latePayments', uniqueError(1), [[late, late]]),
    ...row('latePayments[0].state: expected captured or failed', 'state', ['pending', null]),
    ...row('latePayments[0].amountMinor: expected a safe integer, not 0 without saleCount', 'amountMinor', [0, 1.5, unsafe, '700']),
    ...row('latePayments[0].saleCount: expected 1 or -1', 'saleCount', [0, 2, null], sold),
    ...row('latePayments[0].taxRates: expected an array', 'taxRates', ['bad', null], sold),
    ...row(rateError, 'taxRates', [[], 'bad', null, ...Object.keys(rate).map(key => without(rate, key)), { ...rate, note: 'x' }, { ...rate, ratePpm: -1 },
      ...Object.keys(rate).flatMap(key => [1.5, unsafe].map(value => ({ ...rate, [key]: value }))),
      ...['', NUL, 5, ['a']].map(code => ({ ...rate, code }))].map(value => [value]), sold),
    ...row(rateError.replace('taxRates[0]', 'taxRates[1]'), 'taxRates', [[rate, null]], sold),
  ])('s1: $value is refused: $message', async ({ field, value, message }) => {
    const command = closure(await open(), { counted: { cash: 10000 }, [field]: value });
    expect(registerStrictErrors(command, command.type, command.version)).toEqual([message]);
    // The command's own check refuses a NUL first.
    const nul = JSON.stringify(value).includes('\\u0000');
    await refused(command, nul ? expect.stringMatching(/^payload\.\S+: must not contain U\+0000$/) : message);
  });
});
