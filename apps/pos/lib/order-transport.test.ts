import { createVendureConnector } from '@tallyui/connector-vendure';
import type { CommandEnvelope } from '@tallyui/core';
import { addEntryToCart, catalogueEntries, createOrderBuilder, finalizeOrder, toOrderCreateEnvelope } from '@tallyui/pos';
import { afterEach, expect, it, vi } from 'vitest';
import { orderTransport } from './order-transport';
import type { Session } from './session';
import { READ_TIMEOUT_MS } from './use-sale-settings';

const session: Session = {
  url: 'http://127.0.0.1:3200/', email: 'cashier@example.com', token: 'test-token',
  settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190000 } },
  stock: { trackInventory: true, outOfStockThreshold: 2 },
};
const command = { id: 'command-1', type: 'order.create', version: 4 } as never;

afterEach(() => { vi.unstubAllGlobals(); });

const infoUrl = 'http://127.0.0.1:3200/tally/v1/info';
const commandsUrl = 'http://127.0.0.1:3200/tally/v1/commands';
const listed = { tillClockAtSale: { v: 1 } };

/** Returns the one command request, optionally answering a preceding /info read. */
async function sentRequest(signedIn: Session, sent: CommandEnvelope | CommandEnvelope[] = command, info?: () => Promise<Response>) {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => new Response(JSON.stringify({ results: [] }), { status: 200 }));
  if (info) fetch.mockImplementationOnce(info);
  vi.stubGlobal('fetch', fetch);
  await orderTransport(signedIn).send(Array.isArray(sent) ? sent : [sent]);
  expect(fetch).toHaveBeenCalledTimes(info ? 2 : 1);
  if (info) expect(fetch.mock.calls[0][0]).toBe(infoUrl);
  const [url, init] = fetch.mock.calls[info ? 1 : 0];
  expect(url).toBe(commandsUrl);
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

it('m1: Retry after a time refusal omits the first time for a store that does not list it', async () => {
  const { createdAt, sendAt, envelope } = retriedSale();
  const firstTime = [{ key: 'Till clock at sale', value: createdAt }];
  expect(envelope.version).toBe(12);
  expect(envelope.payload.meta).toEqual(firstTime);

  const [sent] = (await sentRequest(session, envelope, async () => Response.json({}))).body.commands;
  const { meta: _meta, ...payload } = envelope.payload;
  expect(sent.payload).not.toHaveProperty('meta');
  expect(sent).toEqual({ ...envelope, payload });
  expect(sent).toMatchObject({ version: 12, createdAt: sendAt, payload: { createdAt: sendAt } });
  expect(envelope.payload.meta).toEqual(firstTime);
});

it('m2: another meta entry beside the first time stays in the request to a store that does not list it', async () => {
  const { envelope } = retriedSale();
  const other = { key: 'reference', value: 'ABC' };
  const sale = { ...envelope, payload: { ...envelope.payload, meta: [other, ...envelope.payload.meta!] } };
  const [sent] = (await sentRequest(session, sale, async () => Response.json({}))).body.commands;
  expect(sent.payload.meta).toEqual([other]);
});

it.each([
  ['an order.create with only other meta entries', 'order.create', 'reference'],
  ['a command of another type with the entry', 'order.update', 'Till clock at sale'],
] as const)('m3: %s goes out unchanged', async (_name, type, key) => {
  const sent = { ...retriedSale().envelope, type, payload: { note: 'Gift', meta: [{ key, value: 'ABC' }] } } as CommandEnvelope;
  expect((await sentRequest(session, sent)).body.commands).toEqual([sent]);
});

it("A1: reads /info with the session's bearer token and keeps the first time for version 1", async () => {
  const { envelope } = retriedSale();
  const info = vi.fn(async () => Response.json(listed));
  const request = await sentRequest(session, envelope, info);
  expect(info).toHaveBeenCalledWith(infoUrl, expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer test-token' }) }));
  expect(request.body.commands).toEqual([envelope]);
});

it.each([
  ['missing field', {}], ['null field', { tillClockAtSale: null }], ['boolean field', { tillClockAtSale: true }],
  ['array field', { tillClockAtSale: [] }], ['version 2', { tillClockAtSale: { v: 2 } }],
  ['string version', { tillClockAtSale: { v: '1' } }], ['null body', null], ['array body', []],
] as const)('A2: sends without the first time for a %s', async (_name, body) => {
  const { envelope } = retriedSale();
  const { meta: _meta, ...payload } = envelope.payload;
  const request = await sentRequest(session, envelope, async () => Response.json(body));
  expect(request.body.commands).toEqual([{ ...envelope, payload }]);
});

it.each([
  ['returns 404', async () => Response.json(listed, { status: 404 })],
  ['returns 500', async () => Response.json(listed, { status: 500 })],
  ['returns invalid JSON', async () => new Response('not JSON')],
  ['rejects', async () => { throw new Error('Offline'); }],
] as const)('A3: sends without the first time when /info %s', async (_name, info) => {
  const { envelope } = retriedSale();
  const { meta: _meta, ...payload } = envelope.payload;
  const request = await sentRequest(session, envelope, info);
  expect(request.body.commands).toEqual([{ ...envelope, payload }]);
});

it('A4: sends without the first time when the /info deadline expires', async () => {
  const { envelope } = retriedSale();
  const { meta: _meta, ...payload } = envelope.payload;
  vi.useFakeTimers();
  try {
    const request = sentRequest(session, envelope, () => new Promise<Response>(() => {}));
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(infoUrl, expect.anything());
    await vi.advanceTimersByTimeAsync(1);
    expect((await request).body.commands).toEqual([{ ...envelope, payload }]);
  } finally {
    vi.useRealTimers();
  }
});

it('A5: keeps the first time then removes it after a plugin rollback', async () => {
  const { envelope } = retriedSale();
  const { meta: _meta, ...payload } = envelope.payload;
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ results: [] }))
    .mockResolvedValueOnce(Response.json(listed)).mockResolvedValueOnce(Response.json({ results: [] }))
    .mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const transport = orderTransport(session);
  await transport.send([envelope]);
  await transport.send([envelope]);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([infoUrl, commandsUrl, infoUrl, commandsUrl]);
  expect(JSON.parse(String(fetch.mock.calls[1][1].body)).commands).toEqual([envelope]);
  expect(JSON.parse(String(fetch.mock.calls[3][1].body)).commands).toEqual([{ ...envelope, payload }]);
});

it('A7: reads /info once and sends both retried sales unchanged', async () => {
  const batch = [retriedSale().envelope, retriedSale().envelope];
  const request = await sentRequest(session, batch, async () => Response.json(listed));
  expect(request.body.commands).toEqual(batch);
});
