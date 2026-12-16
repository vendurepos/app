import { randomUUID } from 'node:crypto';
import { Channel, Order, RequestContextService, TransactionalConnection, User } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { POS_TILL_PERMISSIONS } from '../src/config/pos-till-role';
import { TallyCashierCheck } from '../src/entities/cashier-check.entity';
import { attemptIdentifier } from '../src/service/attempt-identifier';
import { verifyCashierCheck } from '../src/service/cashier-attribution';
import type { CommandResult, OrderRefundPayload } from '../src/vendored/commands';
import { createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const password = 'secret-password';
type Headers = Record<string, string>;
type Cashier = { username: string; adminId: string };
type ReadOrder = {
  id: string; shippingWithTax: number;
  lines: Array<{ id: string; quantity: number; proratedLinePriceWithTax: number; proratedUnitPriceWithTax: number }>;
  customFields: { tallyCashierRef: string | null; tallyCashierAdministratorId: string | null; tallyCashierCheckId: string | null };
  totalWithTax: number; payments: Array<{ amount: number; refunds: Array<{ id: string; metadata: Record<string, unknown> }> }>;
  history: { items: Array<{ isPublic: boolean; data: { note: string } }> };
};

describe('order.create cashier attribution', () => {
  const environment = createPluginTestEnvironment({ authOptions: { tokenMethod: ['bearer', 'api-key'] } });
  const { server, adminClient, variantIds, decode } = environment;
  let base: string;
  let connection: TransactionalConnection;
  let channel: { id: string; token: string; defaultTaxZone: { id: string } };
  let session: { registerId: string; sessionId: string };
  let keyA: Headers, keyB: Headers, bearer: Headers;
  let cashier: Cashier, deletedCashier: Cashier, demotedCashier: Cashier;
  let demotedRole: string;

  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    connection = server.app.get(TransactionalConnection);
    channel = (await adminClient.query(parse('query { activeChannel { id token defaultTaxZone { id } } }'))).activeChannel;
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
  async function role(permissions: string[], channelIds = [channel.id]): Promise<string> {
    const { createRole } = await adminClient.query(parse(`mutation Role($input: CreateRoleInput!) { createRole(input: $input) { id } }`),
      { input: { code: `cashier-${randomUUID()}`, description: 'test', permissions, channelIds } });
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
  function sale({ createdAt: saleTime = new Date(), ...fields }: { cashierRef?: string; cashierCheckId?: unknown; createdAt?: Date } = {}, version = 15,
    extraLines: Parameters<typeof orderCommand>[0] = []) {
    const command = orderCommand([{ variantId: variantIds.mug[0], quantity: 1, unitPriceMinor: 800 }, ...extraLines]);
    const createdAt = saleTime.toISOString();
    return { ...command, createdAt, version, payload: { ...command.payload, createdAt, ...session, cashierRef: cashier.username, ...fields } };
  }
  async function readOrder(id: string) {
    const { order } = await adminClient.query<{ order: ReadOrder }>(parse(`query Order($id: ID!) { order(id: $id) {
      id shippingWithTax lines { id quantity proratedLinePriceWithTax proratedUnitPriceWithTax }
      customFields { tallyCashierRef tallyCashierAdministratorId tallyCashierCheckId } totalWithTax payments { amount refunds { id metadata } }
      history(options: { filter: { type: { eq: "ORDER_NOTE" } } }) { items { data isPublic } }
    } }`), { id });
    return order;
  }
  async function sell(command: ReturnType<typeof sale>, headers = keyA) {
    const result = await post(command, headers);
    expect(result).toMatchObject({ status: 'applied' });
    return { result, order: await readOrder(result.serverRefs!.orderId) };
  }
  const cashierNotes = (order: ReadOrder) => order.history.items.map(item => item.data.note).filter(note => note.startsWith('Cashier check '));
  async function expectVerified(cashierCheckId: string, fields: { cashierRef?: string; createdAt?: Date } = {}, adminId = cashier.adminId) {
    const { cashierRef = cashier.username } = fields;
    const { result, order } = await sell(sale({ cashierCheckId, ...fields }));
    expect(result).not.toHaveProperty('warnings');
    expect(order.customFields).toEqual({ tallyCashierRef: cashierRef, tallyCashierAdministratorId: String(decode(adminId)), tallyCashierCheckId: cashierCheckId });
    expect(cashierNotes(order)).toEqual([]);
  }
  async function expectRefused(cashierCheckId: string, reason: string, fields: { cashierRef?: string; createdAt?: Date } = {}, headers = keyA) {
    const command = sale({ cashierCheckId, ...fields });
    const { cashierRef } = command.payload;
    const { result, order } = await sell(command, headers);
    expect(result.warnings).toEqual([{ code: 'cashier_check_refused', cashierCheckId, reason }]);
    expect(order.customFields).toEqual({ tallyCashierRef: cashierRef ?? null, tallyCashierAdministratorId: null, tallyCashierCheckId: null });
    const note = `Cashier check ${cashierCheckId} was refused (${reason}); the sale is recorded under the till's cashier ${cashierRef ?? '(none)'} only.`;
    expect(cashierNotes(order)).toEqual([note]);
    expect(order.history.items.find(item => item.data.note === note)?.isPublic).toBe(false);
    return { command, result, order };
  }

  it('attributes a verified sale to the cashier administrator', async () => {
    await expectVerified(await verified());
  });

  it('attributes a verified v15 sale that also carries custom-line virtual and downloadable flags', async () => {
    const cashierCheckId = await verified();
    const custom = { name: 'Gift card', taxStatus: 'none', virtual: true, downloadable: true } as const;
    const { result, order } = await sell(sale({ cashierCheckId }, 15, [{ custom, quantity: 1, unitPriceMinor: 500, ratePpm: 0 }]));
    expect(order.customFields).toMatchObject({ tallyCashierAdministratorId: String(decode(cashier.adminId)), tallyCashierCheckId: cashierCheckId });
    expect(result.warnings ?? []).not.toContainEqual(expect.objectContaining({ code: 'cashier_check_refused' }));
  });

  it('verifyCashierCheck refuses an unparseable sale time as expired', async () => {
    const id = await verified();
    const row = await checks().findOneByOrFail({ id });
    const ctx = await server.app.get(RequestContextService).create({
      apiType: 'admin', channelOrToken: new Channel({ id: row.channelId }), user: new User({ id: row.requestedBy }),
    });
    const input = { cashierCheckId: id, cashierRef: cashier.username };
    expect(await verifyCashierCheck(connection, ctx, { ...input, createdAt: new Date().toISOString() }))
      .toEqual({ administratorId: String(decode(cashier.adminId)), checkId: id });
    for (const createdAt of ['', 'not a date']) {
      expect(await verifyCashierCheck(connection, ctx, { ...input, createdAt })).toEqual({ refused: 'expired' });
    }
  });

  it('matches cashierRef without regard to case', async () => {
    await expectVerified(await verified(), { cashierRef: cashier.username.toUpperCase() });
  });

  it.each([-(12 * 60 - 1), 4])('accepts a check with a verification offset of %i minutes', async minutes => {
    const id = await verified();
    await checks().update(id, { verifiedAt: new Date(Date.now() + minutes * 60_000) });
    await expectVerified(id);
  });

  it('accepts an offline sale sent hours later when its createdAt is inside the window', async () => {
    const id = await verified();
    const now = Date.now();
    await checks().update(id, { verifiedAt: new Date(now - 20 * 3_600_000) });
    await expectVerified(id, { createdAt: new Date(now - 19 * 3_600_000) });
  });

  it('refuses a sale whose createdAt is before the window even when sent right after the check', async () => {
    const id = await verified();
    const now = Date.now();
    await checks().update(id, { verifiedAt: new Date(now) });
    await expectRefused(id, 'expired', { createdAt: new Date(now - 6 * 3_600_000) });
  });

  it('records a sale with an unknown check', async () => {
    await expectRefused(randomUUID(), 'unknown');
  });

  it('treats a failed password check as unknown', async () => {
    expect((await check({ username: cashier.username, password: 'wrong-password' })).status).toBe(401);
    const row = await checks().findOneOrFail({ where: { targetIdentifier: attemptIdentifier(cashier.username) }, order: { createdAt: 'DESC' } });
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

  it('refuses attribution when the cashier can sell only in another channel', async () => {
    const zone = channel.defaultTaxZone.id;
    const { createChannel } = await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) { createChannel(input: $input) { ... on Channel { id } } }`),
      { input: { code: 'cashier-other', token: 'cashier-other-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
        defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: zone, defaultShippingZoneId: zone } });
    const roleId = await role(['TallyPosSell', 'CreateOrder'], [channel.id, createChannel.id]);
    const account = await admin(roleId);
    const id = await verified(account);
    const { updateRole } = await adminClient.query(parse(`mutation Update($input: UpdateRoleInput!) { updateRole(input: $input) { channels { id } } }`),
      { input: { id: roleId, channelIds: [createChannel.id] } });
    expect(updateRole.channels).toEqual([{ id: createChannel.id }]);
    await expectRefused(id, 'administrator_gone', { cashierRef: account.username });
  });

  it("matches cashierRef against the cashier's identifier at sale time", async () => {
    const account = await admin(await role(['TallyPosSell']));
    const id = await verified(account);
    const emailAddress = `${randomUUID()}@staff.example`;
    await adminClient.query(parse(`mutation Update($input: UpdateAdministratorInput!) { updateAdministrator(input: $input) { id } }`),
      { input: { id: account.adminId, emailAddress } });
    await expectRefused(id, 'cashier_mismatch', { cashierRef: account.username });
    await expectVerified(id, { cashierRef: emailAddress }, account.adminId);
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

  it.each([15, 14, 13])('applies v%i sales without a check id or attribution', async version => {
    const { result, order } = await sell(sale({}, version));
    expect(result).not.toHaveProperty('warnings');
    expect(order.customFields).toEqual({ tallyCashierRef: cashier.username, tallyCashierAdministratorId: null, tallyCashierCheckId: null });
    expect(cashierNotes(order)).toEqual([]);
  });

  it.each([14, 13])('rejects a v%i check id without writing an order', async version => {
    const command = sale({ cashierCheckId: await verified() }, version);
    expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
      message: expect.stringContaining(`cashierCheckId: requires order.create version 15, command is version ${version}`) } });
    expect(await connection.rawConnection.getRepository(Order).countBy({ customFields: { tallyClientOrderId: command.payload.clientOrderId } })).toBe(0);
  });

  it.each(['', 'x'.repeat(256), 42])('rejects malformed v15 cashierCheckId %j', async cashierCheckId => {
    const command = sale({ cashierCheckId });
    expect(await post(command)).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
      message: expect.stringContaining('cashierCheckId: expected a non-empty string of at most 255 characters') } });
    expect(await connection.rawConnection.getRepository(Order).countBy({ customFields: { tallyClientOrderId: command.payload.clientOrderId } })).toBe(0);
  });

  it.each([64, 65, 255])('warns unknown for an unknown v15 cashierCheckId of %i characters', async length => {
    await expectRefused('k'.repeat(length), 'unknown');
  });

  it('warns unknown for a single-space v15 cashierCheckId', async () => {
    await expectRefused(' ', 'unknown');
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

  function refundFor(order: ReadOrder, overrides: Partial<OrderRefundPayload> & { cashierCheckId?: unknown } = {}, refunded: Record<string, number> = {}) {
    const createdAt = new Date().toISOString();
    const payload = {
      clientRefundId: randomUUID(), orderId: order.id, ...session, cashierRef: cashier.username, createdAt,
      lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })),
      shippingMinor: order.shippingWithTax, adjustmentMinor: 0, destination: 'original_method' as const, reason: 'Returned at till',
      ...overrides,
    };
    return { id: randomUUID(), type: 'order.refund', version: 3, createdAt, deviceId: 'refund-till', attempt: 1,
      payload: { ...payload, totalMinor: overrides.totalMinor ?? payload.lines.reduce((sum, line) => {
        const item = order.lines.find(item => item.id === line.orderLineId)!;
        if (item.quantity === 0) return sum;
        const before = refunded[line.orderLineId] ?? 0;
        return sum + Math.round((before + line.quantity) * item.proratedLinePriceWithTax / item.quantity)
          - Math.round(before * item.proratedLinePriceWithTax / item.quantity);
      }, 0)
        + payload.shippingMinor + payload.adjustmentMinor } };
  }

  function expectRefundMetadata(order: ReadOrder, attribution?: { cashierAdministratorId: string; cashierCheckId: string }) {
    const refunds = order.payments.flatMap(payment => payment.refunds);
    expect(refunds.length).toBeGreaterThan(0);
    for (const { metadata } of refunds) {
      if (attribution) expect(metadata).toMatchObject(attribution);
      else {
        expect(metadata).not.toHaveProperty('cashierAdministratorId');
        expect(metadata).not.toHaveProperty('cashierCheckId');
      }
    }
  }

  async function expectRefusedRefund(cashierCheckId: string, reason: string, cashierRef = cashier.username, headers = keyA) {
    const { order } = await sell(sale());
    const command = refundFor(order, { cashierCheckId, cashierRef });
    const result = await post(command, headers);
    expect(result.status).toBe('applied');
    expect(result.warnings).toEqual([{ code: 'cashier_check_refused', cashierCheckId, reason }]);
    const updated = await readOrder(order.id);
    expectRefundMetadata(updated);
    const note = `Cashier check ${cashierCheckId} was refused (${reason}) for refund ${command.payload.clientRefundId}; it is recorded under the till's cashier ${cashierRef} only.`;
    expect(cashierNotes(updated)).toEqual([note]);
    expect(updated.history.items.find(item => item.data.note === note)?.isPublic).toBe(false);
    return { command, result, note };
  }

  it('R1 attributes every refund to the verified administrator', async () => {
    const { order } = await sell(sale());
    const cashierCheckId = await verified();
    const result = await post(refundFor(order, { cashierCheckId }));
    expect(result.status).toBe('applied');
    expect(result).not.toHaveProperty('warnings');
    const updated = await readOrder(order.id);
    expectRefundMetadata(updated, { cashierAdministratorId: String(decode(cashier.adminId)), cashierCheckId });
    expect(cashierNotes(updated)).toEqual([]);
  });

  it('R4 applies a refund with an unknown check', async () => {
    await expectRefusedRefund(randomUUID(), 'unknown');
  });

  it.each([65, 255])('R4b applies a refund with an unknown check id of %i characters', async length => {
    await expectRefusedRefund('k'.repeat(length), 'unknown');
  });

  it('R7 applies a refund under a different key', async () => {
    await expectRefusedRefund(await verified(), 'other_key', cashier.username, keyB);
  });

  it('R9 applies a refund with a check from another channel', async () => {
    const id = await verified();
    await checks().update(id, { channelId: '999999' });
    await expectRefusedRefund(id, 'other_channel');
  });

  it('R10 applies a refund after the verified administrator is deleted', async () => {
    const account = await admin(await role(['TallyPosSell']));
    const id = await verified(account);
    const { deleteAdministrator } = await adminClient.query(parse(`mutation Delete($id: ID!) { deleteAdministrator(id: $id) { result } }`),
      { id: account.adminId });
    expect(deleteAdministrator.result).toBe('DELETED');
    await expectRefusedRefund(id, 'administrator_gone', account.username);
  });

  it('R12 applies a refund with a mismatched cashier', async () => {
    await expectRefusedRefund(await verified(), 'cashier_mismatch', 'another@staff.example');
  });

  it('R14 applies a refund after its check expires', async () => {
    const id = await verified();
    await checks().update(id, { verifiedAt: new Date(Date.now() - (12 * 60 + 1) * 60_000) });
    await expectRefusedRefund(id, 'expired');
  });

  it.each([['R16', 3], ['R17', 2]] as const)('%s applies a v%i refund without a check', async (_row, version) => {
    const { order } = await sell(sale());
    const result = await post({ ...refundFor(order), version });
    expect(result.status).toBe('applied');
    expect(result).not.toHaveProperty('warnings');
    const updated = await readOrder(order.id);
    expectRefundMetadata(updated);
    expect(cashierNotes(updated)).toEqual([]);
  });

  it('R18 rejects a v2 refund with a check id without writing a refund', async () => {
    const { order } = await sell(sale());
    expect(await post({ ...refundFor(order, { cashierCheckId: await verified() }), version: 2 })).toMatchObject({ status: 'rejected',
      error: { code: 'invalid_payload', message: expect.stringContaining('cashierCheckId: unknown field for order.refund version 2') } });
    expect((await readOrder(order.id)).payments.flatMap(payment => payment.refunds)).toEqual([]);
  });

  it.each(['', 'x'.repeat(256), 42])('R19 rejects malformed refund cashierCheckId %j', async cashierCheckId => {
    const { order } = await sell(sale());
    expect(await post(refundFor(order, { cashierCheckId }))).toMatchObject({ status: 'rejected', error: { code: 'invalid_payload',
      message: 'cashierCheckId: expected a non-empty string of at most 255 characters' } });
    expect((await readOrder(order.id)).payments.flatMap(payment => payment.refunds)).toEqual([]);
  });

  it('R20 replays a refused refund check without a second note', async () => {
    const { command, result, note } = await expectRefusedRefund(randomUUID(), 'unknown');
    expect(await post(command)).toEqual({ ...result, status: 'duplicate' });
    expect(cashierNotes(await readOrder(command.payload.orderId))).toEqual([note]);
  });

  it('R21 refunds the same total by method with a refused check as without a check', async () => {
    const { result: refused } = await expectRefusedRefund(randomUUID(), 'unknown');
    const { order } = await sell(sale());
    const unchecked = await post(refundFor(order));
    expect(unchecked.status).toBe('applied');
    expect(unchecked.refund!.totalMinor).toBe(refused.refund!.totalMinor);
    expect(unchecked.refund!.byMethod).toEqual(refused.refund!.byMethod);
  });
});
