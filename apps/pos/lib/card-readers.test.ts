import { createPaymentDriverRegistry } from '@tallyui/pos';
import { afterEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { CARD_READER_KEY, CARD_READERS_TIMEOUT_MS, fetchCardReaders, loadCardReader, readerChoices, saveCardReader, subscribeCardReader, syncCardReader } from './card-readers';
import { createPaymentDrivers } from './payment-drivers';
import { type KeyValueStore, type Session } from './session';

const session: Session = { url: 'https://store.test', channelToken: 'channel-1', email: 'cashier@example.com', token: 'test-token',
  settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 0 } }, stock: { trackInventory: true, outOfStockThreshold: 2 } };
const key = `${CARD_READER_KEY}:${session.url}|channel-1`;
const front = { id: 'tmr_1', label: 'Front' };
const back = { id: 'tmr_2', label: 'Back' };

function memoryStore(): KeyValueStore {
  const values = new Map<string, string>();
  return { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => { values.set(key, value); }, removeItem: (key) => { values.delete(key); } };
}

afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it('r1: round-trips the choice per store and channel; clears and rejects malformed choices', () => {
  const store = memoryStore();
  saveCardReader(session, front, store);
  expect(store.getItem(key)).toBe(JSON.stringify(front));
  expect(loadCardReader(session, store)).toEqual(front);
  expect(loadCardReader({ ...session, channelToken: 'channel-2' }, store)).toBeNull();
  expect(loadCardReader({ ...session, url: 'https://other.test' }, store)).toBeNull();
  saveCardReader(session, null, store);
  expect(store.getItem(key)).toBeNull();
  for (const raw of ['x', '{}', '{"id":"","label":"a"}', '{"id":"tmr_1"}']) {
    store.setItem(key, raw);
    expect(loadCardReader(session, store)).toBeNull();
  }
});

it('r2: notifies after save and clear, with a stable stored snapshot between writes', () => {
  const store = memoryStore();
  const listener = vi.fn(() => store.getItem(key));
  const unsubscribe = subscribeCardReader(listener);
  saveCardReader(session, front, store);
  expect(listener).toHaveBeenCalledTimes(1);
  expect(listener).toHaveLastReturnedWith(JSON.stringify(front));
  expect(store.getItem(key)).toBe(store.getItem(key));
  expect(loadCardReader(session, store)).toEqual(loadCardReader(session, store));
  saveCardReader(session, null, store);
  expect(listener).toHaveBeenCalledTimes(2);
  expect(listener).toHaveLastReturnedWith(null);
  unsubscribe();
  saveCardReader(session, back, store);
  expect(listener).toHaveBeenCalledTimes(2);
});

it('f1: posts the method with session headers and maps only valid readers and fields', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({ readers: [
    { ...front, status: 'online', deviceType: 'x' }, { id: '', label: 'bad' }, { id: back.id, label: null, status: 'unknown' }, 42,
  ] }));
  vi.stubGlobal('fetch', fetch);
  expect(await fetchCardReaders(session, ['stripe-a'])).toEqual({ ok: true, readers: [
    { ...front, status: 'online' }, { id: back.id, label: null, status: null },
  ] });
  expect(fetch.mock.calls).toEqual([[`${session.url}/tally/v1/terminal/readers`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token', 'vendure-token': 'channel-1' },
    body: JSON.stringify({ methodId: 'stripe-a' }), signal: expect.any(AbortSignal) }]]);
});

it('f2: returns the refusal message or null for malformed and unreachable replies', async () => {
  const message = 'Card reader payments are not set up';
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ code: 'method_unusable', message }, { status: 409 }))
    .mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502 }))
    .mockResolvedValueOnce(new Response(null, { status: 401 }))
    .mockRejectedValueOnce(new TypeError('unreachable'))
    .mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal('fetch', fetch);
  for (const expected of [message, null, null, null, null]) {
    expect(await fetchCardReaders(session, ['stripe-a'])).toEqual({ ok: false, message: expected });
  }
});

it('f2: the request timer also aborts a pending body read', async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>(async (_url, init) => new Response(new ReadableStream({
    start(controller) { init!.signal!.addEventListener('abort', () => controller.error(new Error('aborted'))); },
  }))));
  const pending = fetchCardReaders(session, ['stripe-a']);
  await vi.advanceTimersByTimeAsync(CARD_READERS_TIMEOUT_MS);
  expect(await pending).toEqual({ ok: false, message: null });
});

it('f3: reads each method in order, first id wins, and a later refusal fails the whole list', async () => {
  const first = () => Response.json({ readers: [front] });
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(first())
    .mockResolvedValueOnce(Response.json({ readers: [{ ...front, label: 'duplicate' }, { ...back, status: 'offline' }] }))
    .mockResolvedValueOnce(first()).mockResolvedValueOnce(Response.json({ message: 'refused' }, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const methods = ['stripe-a', 'stripe-b'];
  expect(await fetchCardReaders(session, methods)).toEqual({ ok: true, readers: [{ ...front, status: null }, { ...back, status: 'offline' }] });
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(init!.body as string).methodId)).toEqual(methods);
  expect(await fetchCardReaders(session, methods)).toEqual({ ok: false, message: 'refused' });
});

it('c1: shows none first, listed statuses, and a missing choice without claiming an unloaded list is empty', () => {
  const none = { id: null, label: 'No card reader', status: null };
  const listed = [{ ...front, status: 'online' }, { ...back, status: 'offline' }, { id: 'tmr_3', label: null, status: null }] as const;
  const rows = [none, { ...front, status: 'Online' }, { ...back, status: 'Offline' }, { id: 'tmr_3', label: 'tmr_3', status: null }];
  const missing = { id: 'tmr_4', label: 'Side' };
  expect(readerChoices(null, null, englishT)).toEqual([none]);
  expect(readerChoices(listed, null, englishT)).toEqual(rows);
  expect(readerChoices(listed, front, englishT)).toEqual(rows);
  expect(readerChoices(listed, missing, englishT)).toEqual([...rows, { ...missing, status: 'Not listed by the store' }]);
  expect(readerChoices(null, missing, englishT)).toEqual([none, { ...missing, status: null }]);
});

it('s1: holds only the remembered reader, without reconnecting it or requiring a Stripe driver', async () => {
  const registry = createPaymentDrivers({ context: () => ({ connectorId: 'vendure', baseUrl: session.url, headers: {} }),
    liveOrder: () => ({ id: 'order-1', payments: [] }) });
  const driver = registry.get('stripe_terminal')!;
  const connect = vi.spyOn(driver, 'connect');
  const disconnect = vi.spyOn(driver, 'disconnect');
  syncCardReader(registry, null);
  expect(driver.status$.get()).toEqual({ connection: 'disconnected', reader: null });
  expect(connect).not.toHaveBeenCalled();
  expect(disconnect).not.toHaveBeenCalled();
  syncCardReader(registry, front);
  expect(connect).toHaveBeenCalledWith({ ...front, transport: 'network' }, null);
  expect(driver.status$.get()).toEqual({ connection: 'connected', reader: { ...front, transport: 'network' } });
  syncCardReader(registry, { ...front });
  expect(connect).toHaveBeenCalledTimes(1);
  syncCardReader(registry, back);
  expect(driver.status$.get()).toEqual({ connection: 'connected', reader: { ...back, transport: 'network' } });
  syncCardReader(registry, null);
  expect(disconnect).toHaveBeenCalledOnce();
  await disconnect.mock.results[0].value;
  expect(driver.status$.get()).toEqual({ connection: 'disconnected', reader: null });
  const empty = createPaymentDriverRegistry();
  expect(() => syncCardReader(empty, front)).not.toThrow();
  expect(empty.list()).toEqual([]);
});
