import { beforeEach, expect, it, vi } from 'vitest';
import { clearDeviceCashier, DEVICE_CASHIER_KEY, deviceCashierPlace, loadDeviceCashier, saveDeviceCashier } from './device-cashier';
import type { KeyValueStore, Session } from './session';

const session: Session = { kind: 'api-key', url: 'https://shop.example', device: 'Counter', channelToken: 'shop',
  apiKey: 'secret-key', email: '', token: '', settings: {} as Session['settings'], stock: { trackInventory: false, outOfStockThreshold: 0 } };
const cashier = { id: 'admin-42', identifier: 'Ann@Shop.Example', name: ' Ann ', permissions: ['CreateOrder'] };
const now = new Date(0);
const chosen = { identifier: 'ann@shop.example', name: 'Ann', permissions: cashier.permissions, since: now.toISOString() };
const memory = new Map<string, string>();
const store: KeyValueStore = { getItem: key => memory.get(key) ?? null,
  setItem: (key, value) => memory.set(key, value), removeItem: key => memory.delete(key) };
beforeEach(() => memory.clear());

it('round-trips only the chosen cashier and binds the stored value to this place', () => {
  expect(saveDeviceCashier(session, cashier, now, store)).toStrictEqual(chosen);
  const place = JSON.stringify([session.url, session.channelToken, session.device]);
  expect(deviceCashierPlace(session)).toBe(place);
  expect(deviceCashierPlace({ ...session, channelToken: undefined, device: undefined })).toBe(JSON.stringify([session.url, '', '']));
  const raw = store.getItem(DEVICE_CASHIER_KEY)!;
  expect(raw).not.toContain(cashier.id);
  expect(raw).not.toContain('password');
  expect(JSON.parse(raw)).toStrictEqual({ place, ...chosen });
  expect(loadDeviceCashier(session, store)).toStrictEqual(chosen);
  store.setItem(DEVICE_CASHIER_KEY, JSON.stringify({ place, ...chosen, extra: 'discard' }));
  expect(loadDeviceCashier(session, store)).toStrictEqual(chosen);
});

it("round-trips the check's id, and drops an unclean stored id without losing the cashier", () => {
  const checkId = '3f1c1c0e-6f0b-4c43-9d5b-0a6a3d0f7b11';
  expect(saveDeviceCashier(session, { ...cashier, checkId }, now, store)).toStrictEqual({ ...chosen, checkId });
  expect(loadDeviceCashier(session, store)).toStrictEqual({ ...chosen, checkId });
  for (const unclean of ['', 'a'.repeat(256), 'a\u0000b', '\ud800', 7, null]) {
    store.setItem(DEVICE_CASHIER_KEY, JSON.stringify({ place: deviceCashierPlace(session), ...chosen, checkId: unclean }));
    expect(loadDeviceCashier(session, store)).toStrictEqual(chosen);
  }
  // A cashier chosen after one with an id never inherits it.
  saveDeviceCashier(session, cashier, now, store);
  expect(loadDeviceCashier(session, store)).toStrictEqual(chosen);
});

it.each([{ kind: 'password' }, { url: 'other' }, { channelToken: 'other' }, { device: 'other' }] as const)(
  'does not apply the choice to %j', change => {
    saveDeviceCashier(session, cashier, now, store);
    expect(loadDeviceCashier({ ...session, ...change }, store)).toBeNull();
  });

it.each(['place', 'identifier', 'name', 'permissions', 'since'])('rejects missing and ill-typed %s', field => {
  for (const value of [undefined, 1]) {
    store.setItem(DEVICE_CASHIER_KEY, JSON.stringify({ place: deviceCashierPlace(session), ...chosen, [field]: value }));
    expect(loadDeviceCashier(session, store)).toBeNull();
  }
});

it('rejects corrupt JSON, a blank identifier, non-string permissions and unreadable storage', () => {
  for (const raw of ['{', ...[{ identifier: '' }, { permissions: ['Sell', 3] }].map(fields =>
    JSON.stringify({ place: deviceCashierPlace(session), ...chosen, ...fields }))]) {
    store.setItem(DEVICE_CASHIER_KEY, raw);
    expect(loadDeviceCashier(session, store)).toBeNull();
  }
  expect(loadDeviceCashier(session, { ...store, getItem: () => { throw new Error('denied'); } })).toBeNull();
});

it('never writes for password sessions and still returns the choice if storage refuses the write', () => {
  const setItem = vi.fn(() => { throw new Error('denied'); });
  expect(saveDeviceCashier({ ...session, kind: 'password' }, cashier, now, { ...store, setItem })).toBeNull();
  expect(setItem).not.toHaveBeenCalled();
  expect(saveDeviceCashier(session, cashier, now, { ...store, setItem })).toStrictEqual(chosen);
  expect(setItem).toHaveBeenCalledTimes(1);
});

it('removes the choice and tolerates a denied removal', () => {
  saveDeviceCashier(session, cashier, now, store);
  clearDeviceCashier(store);
  expect(store.getItem(DEVICE_CASHIER_KEY)).toBeNull();
  expect(() => clearDeviceCashier({ ...store, removeItem: () => { throw new Error('denied'); } })).not.toThrow();
});
