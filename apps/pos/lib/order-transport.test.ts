import { createVendureConnector } from '@tallyui/connector-vendure';
import type { CommandEnvelope } from '@tallyui/core';
import { addEntryToCart, catalogueEntries, createOrderBuilder, finalizeOrder, toOrderCreateEnvelope } from '@tallyui/pos';
import { afterEach, expect, it, vi } from 'vitest';
import { orderTransport } from './order-transport';
import type { Session } from './session';

const session: Session = {
  url: 'http://127.0.0.1:3200/', email: 'cashier@example.com', token: 'test-token',
  settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190000 } },
  stock: { trackInventory: true, outOfStockThreshold: 2 },
};
const command = { id: 'command-1', type: 'order.create', version: 4 } as never;

afterEach(() => { vi.unstubAllGlobals(); });

/** Sends one command through the session's transport and returns the request the fake fetch saw. */
async function sentRequest(signedIn: Session, sent: CommandEnvelope = command) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ results: [] }), { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await orderTransport(signedIn).send([sent]);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  return { url, method: init.method, headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) };
}

it("posts the commands to the store's /tally/v1/commands with the session's bearer token", async () => {
  const request = await sentRequest(session);
  expect(request).toMatchObject({ url: 'http://127.0.0.1:3200/tally/v1/commands', method: 'POST', body: { commands: [command] } });
  expect(request.headers).toMatchObject({ 'X-Tally-Protocol': expect.any(String), Authorization: 'Bearer test-token' });
  expect(request.headers).not.toHaveProperty('vendure-token');
});

it("adds the channel's vendure-token when the session has one", async () => {
  const request = await sentRequest({ ...session, channelToken: 'channel-token' });
  expect(request.headers).toMatchObject({ Authorization: 'Bearer test-token', 'vendure-token': 'channel-token' });
});

it('a session getter is read at each send, so a new token is used without a new transport', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ results: [] }), { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  let current = session;
  const transport = orderTransport(() => current);
  await transport.send([command]);
  expect(fetch.mock.calls[0][1].headers).toMatchObject({ Authorization: 'Bearer test-token' });
  current = { ...session, token: 'new-token' };
  await transport.send([command]);
  expect(fetch.mock.calls[1][1].headers).toMatchObject({ Authorization: 'Bearer new-token' });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it('removes an unsupported order.create version below the net-discount minimum', async () => {
  const result = { id: 'command-1', status: 'rejected', error: {
    code: 'unsupported_version', message: 'Too old', data: { orderCreate: 3, other: 'x' },
  } };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ results: [result] }), { status: 200 })));

  expect(await orderTransport(session).send([command])).toEqual({ kind: 'results', results: [{
    id: 'command-1', status: 'rejected', error: {
      code: 'unsupported_version', message: 'Too old', data: { other: 'x' },
    },
  }] });
});

it.each([4, 5])('keeps an advertised order.create version of %i', async (version) => {
  const result = { id: 'command-1', status: 'rejected', error: {
    code: 'unsupported_version', message: 'Unsupported', data: { orderCreate: version },
  } };
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ results: [result] }), { status: 200 })));

  expect(await orderTransport(session).send([command])).toEqual({ kind: 'results', results: [result] });
});

it('keeps applied results and other rejection codes unchanged', async () => {
  const results = [
    { id: 'command-1', status: 'applied', error: { code: 'unsupported_version', message: 'Applied', data: { orderCreate: 1 } } },
    { id: 'command-2', status: 'rejected', error: { code: 'invalid_payload', message: 'Invalid', data: { orderCreate: 1 } } },
  ];
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ results }), { status: 200 })));

  expect(await orderTransport(session).send([command])).toEqual({ kind: 'results', results });
});

/** What TallyUI sends on Retry of a finished cash sale that the store refused only for its time. */
function retriedSale() {
  const products = [{ id: 'mug', name: 'Mug', variants: [{ id: '11', name: 'Mug', sku: 'MUG', price: 800, currencyCode: 'EUR', enabled: true, trackInventory: 'FALSE', taxCategory: { id: '1' } }] }];
  const traits = createVendureConnector({ pricesIncludeTax: false }).traits.product;
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { getTaxRatePpm: () => 190_000, pricesIncludeTax: false } });
  addEntryToCart(builder, catalogueEntries(products, traits)[0], traits, 'EUR');
  builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
  const order = finalizeOrder(builder.getSnapshot(), { registerId: 'register-1', cashierRef: 'cashier', capabilities: { orderCreate: 17, register: 3 } });
  const sendAt = new Date(Date.parse(order.createdAt) + 3_600_000).toISOString();
  return { createdAt: order.createdAt, sendAt, envelope: toOrderCreateEnvelope({ ...order, sendAt }, 'device-1', 1, { maxVersion: 17 }) };
}

it('m1: a sale sent with Retry after a time refusal goes without the first-time meta entry', async () => {
  const { createdAt, sendAt, envelope } = retriedSale();
  const firstTime = [{ key: 'Till clock at sale', value: createdAt }];
  expect(envelope.version).toBe(12);
  expect(envelope.payload.meta).toEqual(firstTime);

  const [sent] = (await sentRequest(session, envelope)).body.commands;
  const { meta: _meta, ...payload } = envelope.payload;
  expect(sent.payload).not.toHaveProperty('meta');
  expect(sent).toEqual({ ...envelope, payload });
  expect(sent).toMatchObject({ version: 12, createdAt: sendAt, payload: { createdAt: sendAt } });
  expect(envelope.payload.meta).toEqual(firstTime);
});

it('m2: another meta entry beside the first time stays in the request', async () => {
  const { envelope } = retriedSale();
  const other = { key: 'reference', value: 'ABC' };
  const [sent] = (await sentRequest(session, { ...envelope, payload: { ...envelope.payload, meta: [other, ...envelope.payload.meta!] } })).body.commands;
  expect(sent.payload.meta).toEqual([other]);
});

it.each([
  ['an order.create with only other meta entries', 'order.create', 'reference'],
  ['a command of another type with the entry', 'order.update', 'Till clock at sale'],
] as const)('m3: %s goes out unchanged', async (_name, type, key) => {
  const sent = { ...retriedSale().envelope, type, payload: { note: 'Gift', meta: [{ key, value: 'ABC' }] } } as CommandEnvelope;
  expect((await sentRequest(session, sent)).body.commands).toEqual([sent]);
});
