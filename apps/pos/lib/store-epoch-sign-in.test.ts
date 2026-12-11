import { beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { logout } from './logout';
import type { KeyValueStore, Session } from './session';
import { settleStoreEpoch, storeEpochKey } from './store-epoch';
import { settleSignIn, signInAgainRefusal } from './store-epoch-sign-in';

vi.mock(import('./store-epoch'), async (original) => ({ ...await original(), settleStoreEpoch: vi.fn() }));
vi.mock('./logout', () => ({ logout: vi.fn() }));

const session: Session = {
  url: 'https://store.example', email: 'cashier@example.com', token: 'new-token',
  settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190000 } },
  stock: { trackInventory: true, outOfStockThreshold: 2 },
};
const signedIn = { session, storeEpoch: 'current' };
const platform = 'web';
const readCapabilities = vi.fn();
let kv: KeyValueStore;
beforeEach(() => {
  vi.clearAllMocks();
  const records = new Map<string, string>();
  kv = {
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => { records.set(key, value); },
    removeItem: key => { records.delete(key); },
  };
});

it('signs in with no notice when the epoch is unchanged', async () => {
  vi.mocked(settleStoreEpoch).mockResolvedValueOnce({ kind: 'unchanged' });
  expect(await settleSignIn(signedIn, englishT, { platform, kv, readCapabilities })).toEqual({ ok: true, notice: null });
  expect(settleStoreEpoch).toHaveBeenCalledWith(session, signedIn.storeEpoch, { platform, kv, readCapabilities });
});

it('signs in with the waiting notice and its count', async () => {
  for (const [unsent, notice] of [
    [1, 'The store changed since this till last signed in. 1 record on this till still needs sending or attention; the till refreshes at the first sign-in after it is settled.'],
    [3, 'The store changed since this till last signed in. 3 records on this till still need sending or attention; the till refreshes at the first sign-in after they are settled.'],
  ] as const) {
    vi.mocked(settleStoreEpoch).mockResolvedValueOnce({ kind: 'waiting', unsent });
    expect(await settleSignIn(signedIn, englishT, { platform, kv, readCapabilities })).toEqual({ ok: true, notice });
  }
});

it('signs in with the refreshed notice after a clear', async () => {
  vi.mocked(settleStoreEpoch).mockResolvedValueOnce({ kind: 'cleared' });
  expect(await settleSignIn(signedIn, englishT, { platform, kv, readCapabilities })).toEqual({
    ok: true, notice: 'The store changed since this till last signed in, so the till refreshed its copy of the store.',
  });
});

it('keeps the cashier on sign-in when the clear fails, and logs the new token out', async () => {
  vi.mocked(settleStoreEpoch).mockRejectedValueOnce(new Error('database busy'));
  expect(await settleSignIn(signedIn, englishT, { platform, kv, readCapabilities })).toEqual({
    ok: false, error: 'The store changed since this till last signed in, and the till could not refresh its copy: database busy. Try signing in again.',
  });
  expect(logout).toHaveBeenCalledWith(session);
});

it('passes an absent epoch through', async () => {
  vi.mocked(settleStoreEpoch).mockResolvedValueOnce({ kind: 'unchanged' });
  expect(await settleSignIn({ session }, englishT, { platform, kv, readCapabilities })).toEqual({ ok: true, notice: null });
  expect(settleStoreEpoch).toHaveBeenCalledWith(session, undefined, { platform, kv, readCapabilities });
});

it('refuses SignInAgain when the epoch changed, and logs the new token out', () => {
  const device: Session = { ...session, kind: 'api-key', apiKey: 'device-key' };
  const key = storeEpochKey(device);
  kv.setItem(key, 'previous');
  expect(signInAgainRefusal({ ...signedIn, session: device }, englishT, kv)).toBe('The store changed since this till signed in. Sign out, then sign in again; anything still needing sending or attention stays on this till.');
  expect(logout).toHaveBeenCalledWith(device);
  expect(kv.getItem(key)).toBe('previous');
});

it('allows SignInAgain when the epoch is unchanged, unknown or absent', () => {
  const key = storeEpochKey(session);
  expect(signInAgainRefusal(signedIn, englishT, kv)).toBeNull();
  expect(kv.getItem(key)).toBeNull();
  kv.setItem(key, signedIn.storeEpoch);
  expect(signInAgainRefusal(signedIn, englishT, kv)).toBeNull();
  expect(signInAgainRefusal({ session }, englishT, kv)).toBeNull();
  expect(kv.getItem(key)).toBe(signedIn.storeEpoch);
  expect(logout).not.toHaveBeenCalled();
});
