import { randomUUID } from 'node:crypto';
import { Order, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { POS_TILL_PERMISSIONS } from '../src/config/pos-till-role';
import { TallyCashierCheck } from '../src/entities/cashier-check.entity';
import type { CommandResult } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const password = 'secret-password';
type Headers = Record<string, string>;
type Cashier = { username: string; adminId: string };
type ReadOrder = {
  customFields: { tallyCashierRef: string | null; tallyCashierAdministratorId: string | null; tallyCashierCheckId: string | null };
  totalWithTax: number; payments: Array<{ amount: number }>; history: { items: Array<{ data: { note: string } }> };
};

describe('order.create cashier attribution', () => {
  const environment = createPluginTestEnvironment({ authOptions: { tokenMethod: ['bearer', 'api-key'] } });
  const { server, adminClient, variantIds, decode } = environment;
  let base: string;
  let connection: TransactionalConnection;
  let channel: { id: string; token: string };
  let session: { registerId: string; sessionId: string };
  let keyA: Headers, keyB: Headers, bearer: Headers;
  let cashier: Cashier, deletedCashier: Cashier, demotedCashier: Cashier;
  let demotedRole: string;

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    connection = server.app.get(TransactionalConnection);
    channel = (await adminClient.query(parse('query { activeChannel { id token } }'))).activeChannel;
    await adminClient.query(parse(`mutation Stock($input: [UpdateProductVariantInput!]!) {
      updateProductVariants(input: $input) { id }
    }`), { input: [{ id: variantIds.mug[0], stockOnHand: 1000 }] });
    const tillRole = await role([...POS_TILL_PERMISSIONS, 'TallyPosRefund']);
    keyA = await key(tillRole);
    keyB = await key(tillRole);
    const sellRole = await role(['TallyPosSell']);
    cashier = await admin(sellRole);
    deletedCashier = await admin(sellRole);
    demotedRole = await role(['TallyPosSell']);
    demotedCashier = await admin(demotedRole);
    bearer = await tokenWith(['TallyPosSell', 'TallyPosRefund']);
    session = await openSession();
  });
  afterAll(() => server.destroy());

  const checks = () => connection.rawConnection.getRepository(TallyCashierCheck);
  async function role(permissions: string[]): Promise<string> {
    const { createRole } = await adminClient.query(parse(`mutation Role($input: CreateRoleInput!) { createRole(input: $input) { id } }`),
      { input: { code: `cashier-${randomUUID()}`, description: 'test', permissions, channelIds: [channel.id] } });
    return createRole.id;
  }
  async function admin(roleId: string): Promise<Cashier> {
    const username = `${randomUUID()}@staff.example`;
    const { createAdministrator } = await adminClient.query(parse(`mutation Admin($input: CreateAdministratorInput!) {
      createAdministrator(input: $input) { id } }`),
    { input: { firstName: 'First', lastName: 'Last', emailAddress: username, password, roleIds: [roleId] } });
    return { username, adminId: createAdministrator.id };
  }
  async function key(roleId: string): Promise<Headers> {
    const { createApiKey } = await adminClient.query(parse(`mutation Key($input: CreateApiKeyInput!) { createApiKey(input: $input) { apiKey } }`),
      { input: { roleIds: [roleId], translations: [{ languageCode: 'en', name: 'Cashier test till' }] } });
    expect(createApiKey.apiKey).toEqual(expect.any(String));
    return { 'vendure-token': channel.token, 'vendure-api-key': createApiKey.apiKey };
  }
  async function tokenWith(permissions: string[]): Promise<Headers> {
    const { username } = await admin(await role(permissions));
    const response = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation Login($username: String!, $password: String!) {
        login(username: $username, password: $password) { ... on CurrentUser { id } } }`, variables: { username, password } }) });
    expect((await response.json()).data.login).toMatchObject({ id: expect.any(String) });
    const token = response.headers.get('vendure-auth-token');
    expect(token).toBeTruthy();
    return { Authorization: `Bearer ${token}`, 'vendure-token': channel.token };
  }
  async function check(body: { username: string; password: string }) {
    const response = await fetch(`${base}/tally/v1/cashier-checks`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...keyA },
      body: JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  }
  async function verified(account = cashier): Promise<string> {
    const result = await check({ username: account.username, password });
    expect(result.status).toBe(200);
    expect(result.body.checkId).toEqual(expect.any(String));
    return result.body.checkId;
  }
  async function post(command: unknown, headers = keyA): Promise<CommandResult> {
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Tally-Protocol': '1', ...headers }, body: JSON.stringify({ commands: [command] }) });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  async function openSession() {
    const ids = { registerId: randomUUID(), sessionId: randomUUID() };
    const createdAt = new Date().toISOString();
    expect(await post({ id: randomUUID(), type: 'register.session.open', version: 1, createdAt, deviceId: 'vp1-device', attempt: 1,
      payload: { ...ids, openedAt: createdAt, countedFloatMinor: 0 } })).toMatchObject({ status: 'applied' });
    return ids;
  }
  function sale(fields: { cashierRef?: string; cashierCheckId?: unknown } = {}, version = 14) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }]);
    const createdAt = new Date().toISOString();
    return { ...command, createdAt, version, payload: { ...command.payload, createdAt, ...session, cashierRef: cashier.username, ...fields } };
  }
  async function readOrder(id: string) {
    const { order } = await adminClient.query<{ order: ReadOrder }>(parse(`query Order($id: ID!) { order(id: $id) {
      customFields { tallyCashierRef tallyCashierAdministratorId tallyCashierCheckId } totalWithTax payments { amount }
      history(options: { filter: { type: { eq: "ORDER_NOTE" } } }) { items { data } }
    } }`), { id });
    return order;
  }
  async function sell(command: ReturnType<typeof sale>, headers = keyA) {
    const result = await post(command, headers);
    expect(result).toMatchObject({ status: 'applied' });
    return { result, order: await readOrder(result.serverRefs!.orderId) };
  }
  const cashierNotes = (order: ReadOrder) => order.history.items.map(item => item.data.note).filter(note => note.startsWith('Cashier check '));
  async function expectVerified(cashierCheckId: string, cashierRef = cashier.username) {
    const { result, order } = await sell(sale({ cashierCheckId, cashierRef }));
    expect(result).not.toHaveProperty('warnings');
    expect(order.customFields).toEqual({ tallyCashierRef: cashierRef, tallyCashierAdministratorId: String(decode(cashier.adminId)), tallyCashierCheckId: cashierCheckId });
    expect(cashierNotes(order)).toEqual([]);
  }
  async function expectRefused(cashierCheckId: string, reason: string, fields: { cashierRef?: string } = {}, headers = keyA) {
    const command = sale({ cashierCheckId, ...fields });
    const { cashierRef } = command.payload;
    const { result, order } = await sell(command, headers);
    expect(result.warnings).toEqual([{ code: 'cashier_check_refused', cashierCheckId, reason }]);
    expect(order.customFields).toEqual({ tallyCashierRef: cashierRef ?? null, tallyCashierAdministratorId: null, tallyCashierCheckId: null });
    expect(cashierNotes(order)).toEqual([`Cashier check ${cashierCheckId} was refused (${reason}); the sale is recorded under the till's cashier ${cashierRef ?? '(none)'} only.`]);
    return { command, result, order };
  }

  it('attributes a verified sale to the cashier administrator', async () => {
    await expectVerified(await verified());
  });

  it('matches cashierRef without regard to case', async () => {
    await expectVerified(await verified(), cashier.username.toUpperCase());
  });

  it.each([-(12 * 60 - 1), 4])('accepts a check with a verification offset of %i minutes', async minutes => {
    const id = await verified();
    await checks().update(id, { verifiedAt: new Date(Date.now() + minutes * 60_000) });
    await expectVerified(id);
  });

  it('records a sale with an unknown check', async () => {
    await expectRefused(randomUUID(), 'unknown');
  });

  it('treats a failed password check as unknown', async () => {
    expect((await check({ username: cashier.username, password: 'wrong-password' })).status).toBe(401);
    const row = await checks().findOneOrFail({ where: { targetIdentifier: cashier.username }, order: { createdAt: 'DESC' } });
    expect(row.verifiedAt).toBeNull();
    await expectRefused(row.id, 'unknown');
  });

  it('treats a verified check missing its administrator id as unknown', async () => {
    const id = await verified();
    await checks().update(id, { administratorId: null });
    await expectRefused(id, 'unknown');
  });

  it('refuses attribution under a different till key', async () => {
    await expectRefused(await verified(), 'other_key', {}, keyB);
  });

  it('refuses attribution under a password session', async () => {
    await expectRefused(await verified(), 'other_key', {}, bearer);
  });

  it('refuses attribution from a different channel', async () => {
    const id = await verified();
    await checks().update(id, { channelId: '999999' });
    await expectRefused(id, 'other_channel');
  });

  it('refuses attribution after the cashier administrator is deleted', async () => {
    const id = await verified(deletedCashier);
    const { deleteAdministrator } = await adminClient.query(parse(`mutation Delete($id: ID!) { deleteAdministrator(id: $id) { result } }`),
      { id: deletedCashier.adminId });
    expect(deleteAdministrator.result).toBe('DELETED');
    await expectRefused(id, 'administrator_gone', { cashierRef: deletedCashier.username });
  });

  it('refuses attribution after the cashier loses permission to sell', async () => {
    const id = await verified(demotedCashier);
    await adminClient.query(parse(`mutation Update($input: UpdateRoleInput!) { updateRole(input: $input) { id } }`),
      { input: { id: demotedRole, permissions: ['ReadCatalog'] } });
    await expectRefused(id, 'administrator_gone', { cashierRef: demotedCashier.username });
  });

  it('refuses attribution when cashierRef identifies someone else', async () => {
    await expectRefused(await verified(), 'cashier_mismatch', { cashierRef: 'another@staff.example' });
  });

  it('refuses attribution when cashierRef is absent', async () => {
    await expectRefused(await verified(), 'cashier_mismatch', { cashierRef: undefined });
  });

  it.each([-(12 * 60 + 1), 6])('refuses an expired check with a verification offset of %i minutes', async minutes => {
    const id = await verified();
    await checks().update(id, { verifiedAt: new Date(Date.now() + minutes * 60_000) });
    await expectRefused(id, 'expired');
  });

  it.each([14, 13])('applies v%i sales without a check id or attribution', async version => {
    const { result, order } = await sell(sale({}, version));
    expect(result).not.toHaveProperty('warnings');
    expect(order.customFields).toEqual({ tallyCashierRef: cashier.username, tallyCashierAdministratorId: null, tallyCashierCheckId: null });
    expect(cashierNotes(order)).toEqual([]);
  });

  it('rejects a v13 check id without writing an order', async () => {
    const command = sale({ cashierCheckId: await verified() }, 13);
    expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
      message: expect.stringContaining('cashierCheckId: requires order.create version 14, command is version 13') } });
    expect(await connection.rawConnection.getRepository(Order).countBy({ customFields: { tallyClientOrderId: command.payload.clientOrderId } })).toBe(0);
  });

  it.each(['', 'x'.repeat(65), 42])('rejects malformed v14 cashierCheckId %j', async cashierCheckId => {
    expect(await post(sale({ cashierCheckId }))).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
      message: expect.stringContaining('cashierCheckId: expected a non-empty string of at most 64 characters') } });
  });

  it('replays a refused check result without writing another cashier note', async () => {
    const { command, result, order } = await expectRefused(randomUUID(), 'unknown');
    expect(await post(command)).toEqual({ ...result, status: 'duplicate' });
    expect(cashierNotes(await readOrder(result.serverRefs!.orderId))).toEqual(cashierNotes(order));
  });

  it('records the same sale total and payment amounts with a refused check as without a check', async () => {
    const { order: refused } = await expectRefused(randomUUID(), 'unknown');
    const { order: unchecked } = await sell(sale());
    expect(refused.totalWithTax).toBe(unchecked.totalWithTax);
    expect(refused.payments).toEqual(unchecked.payments);
  });
});
