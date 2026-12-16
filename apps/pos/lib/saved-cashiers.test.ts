import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { KeyValueStore, Session } from './session';
import {
  administratorName, cashierStoreKey, clearHandOverPrefill, clearSavedCashiers, forgetCashier, HAND_OVER_PREFILL_KEY, loadHandOverPrefill,
  MAX_SAVED_CASHIERS, nameCashier, recordCashier, recordCheckedCashier, SAVED_CASHIERS_KEY, savedCashiers, saveHandOverPrefill,
} from './saved-cashiers';

const memory = new Map<string, string>();
const store: KeyValueStore = {
  getItem: key => memory.get(key) ?? null,
  setItem: (key, value) => memory.set(key, value),
  removeItem: key => memory.delete(key),
};
const session: Session = { url: 'https://shop.example', email: 'Ann@Shop.example', token: 'tok-secret',
  settings: {} as Session['settings'], stock: { trackInventory: false, outOfStockThreshold: 0 } };
const first = new Date(0), later = new Date(1000);
beforeEach(() => memory.clear());
afterEach(() => vi.unstubAllGlobals());

it('adds a checked cashier to the same list, most recent first', () => {
  recordCashier(session, first, store);
  recordCheckedCashier(session, '  lee@shop.example ', ' Lee ', later, store);
  expect(savedCashiers(session, store)).toEqual([
    { email: 'lee@shop.example', name: 'Lee', lastSignedInAt: later.toISOString() },
    { email: session.email, lastSignedInAt: first.toISOString() },
  ]);
});

it('replaces a checked cashier across email cases, retaining the old name only for a blank new one', () => {
  recordCheckedCashier(session, session.email, 'Ann', first, store);
  const email = session.email.toLowerCase();
  recordCheckedCashier(session, email, '  ', later, store);
  expect(savedCashiers(session, store)).toEqual([{ email, name: 'Ann', lastSignedInAt: later.toISOString() }]);
  recordCheckedCashier(session, email, 'Ann Lee', later, store);
  expect(savedCashiers(session, store)).toEqual([{ email, name: 'Ann Lee', lastSignedInAt: later.toISOString() }]);
});

it('forgets a cashier across email cases and keeps the others and other channels', () => {
  const other = { ...session, channelToken: 'b' };
  const ann = { email: session.email, name: 'Ann', lastSignedInAt: first.toISOString() };
  const bo = { email: 'bo@shop.example', name: 'Bo', lastSignedInAt: later.toISOString() };
  store.setItem(SAVED_CASHIERS_KEY, JSON.stringify({
    [cashierStoreKey(session)]: [ann, bo, { ...ann, email: ` ${ann.email.toUpperCase()} ` }],
    [cashierStoreKey(other)]: [ann],
  }));
  forgetCashier(session, ` ${ann.email.toLowerCase()} `, store);
  expect(savedCashiers(session, store)).toEqual([bo]);
  expect(savedCashiers(other, store)).toEqual([ann]);
});

it('drops the place when its last cashier is forgotten, and writes nothing for an unknown email', () => {
  recordCashier(session, first, store);
  const tracked = { ...store, setItem: vi.fn(store.setItem), removeItem: vi.fn(store.removeItem) };
  forgetCashier(session, 'unknown@shop.example', tracked);
  expect(tracked.setItem).not.toHaveBeenCalled();
  expect(tracked.removeItem).not.toHaveBeenCalled();
  forgetCashier(session, session.email, store);
  expect(JSON.parse(store.getItem(SAVED_CASHIERS_KEY) ?? '{}')).toEqual({});
});

it("clears one store's list, keeps other stores, and removes the key when none is left", () => {
  const other = { ...session, url: 'https://other.example' };
  recordCashier(session, first, store);
  recordCashier(other, later, store);
  clearSavedCashiers(session, store);
  expect(Object.keys(JSON.parse(store.getItem(SAVED_CASHIERS_KEY)!))).toEqual([cashierStoreKey(other)]);
  expect(savedCashiers(other, store)).toEqual([{ email: other.email, lastSignedInAt: later.toISOString() }]);
  const tracked = { ...store, setItem: vi.fn(store.setItem), removeItem: vi.fn(store.removeItem) };
  clearSavedCashiers(session, tracked);
  expect(tracked.setItem).not.toHaveBeenCalled();
  expect(tracked.removeItem).not.toHaveBeenCalled();
  clearSavedCashiers(other, store);
  expect(store.getItem(SAVED_CASHIERS_KEY)).toBeNull();
});

it('writes nothing for a blank checked identifier', () => {
  recordCheckedCashier(session, '  ', 'Ann', first, store);
  expect(memory.size).toBe(0);
});

it('caps the list of checked cashiers by sign-in time', () => {
  for (let index = MAX_SAVED_CASHIERS; index >= 0; index--) {
    recordCheckedCashier(session, `${index}@shop.example`, '', new Date(index), store);
  }
  const list = savedCashiers(session, store);
  expect(list).toHaveLength(MAX_SAVED_CASHIERS);
  expect(list.at(-1)?.email).toBe('1@shop.example');
});

it('records only the password cashier email and sign-in time', () => {
  recordCashier(session, first, store);
  expect(savedCashiers(session, store)).toEqual([{ email: session.email, lastSignedInAt: first.toISOString() }]);
  const raw = store.getItem(SAVED_CASHIERS_KEY);
  expect(raw).not.toContain('tok-secret');
  expect(raw).not.toContain('token');
});

it('does not record a device key', () => {
  recordCashier({ ...session, kind: 'api-key', apiKey: 'key-secret', email: '' }, first, store);
  expect(store.getItem(SAVED_CASHIERS_KEY)).toBeNull();
});

it('updates a returning cashier with the latest email spelling and time, keeping the name', () => {
  recordCashier(session, first, store);
  nameCashier(session, session.email.toUpperCase(), ' Ann Lee ', store);
  recordCashier({ ...session, email: ' ann@shop.example ' }, later, store);
  expect(savedCashiers(session, store)).toEqual([{ email: 'ann@shop.example', name: 'Ann Lee', lastSignedInAt: later.toISOString() }]);
});

it('returns the most recent cashier first', () => {
  recordCashier(session, first, store);
  recordCashier({ ...session, email: 'lee@shop.example' }, later, store);
  expect(savedCashiers(session, store).map(entry => entry.email)).toEqual(['lee@shop.example', session.email]);
});

it('keeps separate lists per channel', () => {
  const other = { ...session, email: 'lee@shop.example', channelToken: 'b' };
  recordCashier(session, first, store);
  recordCashier(other, later, store);
  expect(savedCashiers(session, store).map(entry => entry.email)).toEqual([session.email]);
  expect(savedCashiers(other, store).map(entry => entry.email)).toEqual([other.email]);
});

it('drops the oldest cashier when the list is full', () => {
  for (let index = 0; index <= MAX_SAVED_CASHIERS; index++) {
    recordCashier({ ...session, email: `${index}@shop.example` }, new Date(index), store);
  }
  const entries = savedCashiers(session, store);
  expect(entries).toHaveLength(MAX_SAVED_CASHIERS);
  expect(entries.map(entry => entry.email)).not.toContain('0@shop.example');
});

it('ignores unreadable data and strips unrecognised entry fields', () => {
  store.setItem(SAVED_CASHIERS_KEY, 'not json');
  expect(savedCashiers(session, store)).toEqual([]);
  store.setItem(SAVED_CASHIERS_KEY, JSON.stringify({ [cashierStoreKey(session)]: [{ email: 'x@y', lastSignedInAt: 't', token: 'leak' }] }));
  expect(savedCashiers(session, store)).toEqual([{ email: 'x@y', lastSignedInAt: 't' }]);
});

it('ignores blank names', () => {
  recordCashier(session, first, store);
  nameCashier(session, session.email, '  ', store);
  expect(savedCashiers(session, store)[0].name).toBeUndefined();
});

it('reads the active administrator name and tolerates GraphQL and network failures', async () => {
  const context = { connectorId: 'vendure', baseUrl: session.url, headers: {}, signal: new AbortController().signal };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ data: { activeAdministrator: { firstName: 'Ann', lastName: 'Lee' } } }))
    .mockResolvedValueOnce(Response.json({ errors: [{}] })).mockRejectedValueOnce(new Error('offline'));
  vi.stubGlobal('fetch', fetch);
  expect(await administratorName(context)).toBe('Ann Lee');
  expect(fetch).toHaveBeenCalledWith(`${context.baseUrl}/admin-api`, expect.objectContaining({ method: 'POST', body: expect.stringContaining('activeAdministrator') }));
  expect(await administratorName(context)).toBeUndefined();
  expect(await administratorName(context)).toBeUndefined();
});

it('saves only hand-over fields, clears them, and requires a store URL', () => {
  saveHandOverPrefill({ url: 'u', email: 'e', password: 'p' } as never, store);
  expect(loadHandOverPrefill(store)).toEqual({ url: 'u', email: 'e' });
  expect(JSON.parse(store.getItem(HAND_OVER_PREFILL_KEY)!)).toEqual({ url: 'u', email: 'e' });
  clearHandOverPrefill(store);
  expect(loadHandOverPrefill(store)).toBeNull();
  store.setItem(HAND_OVER_PREFILL_KEY, JSON.stringify({ email: 'e' }));
  expect(loadHandOverPrefill(store)).toBeNull();
});
