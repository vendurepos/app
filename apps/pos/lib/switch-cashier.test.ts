import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { loadHandOverPrefill } from './saved-cashiers';
import type { KeyValueStore } from './session';
import { forgetCashierLabel, handToRows, parkedByAnother, parkForSignOut, parkForSwitch, saleToPark, switchCashier } from './switch-cashier';

const memory = new Map<string, string>();
const store: KeyValueStore = {
  getItem: key => memory.get(key) ?? null,
  setItem: (key, value) => memory.set(key, value),
  removeItem: key => memory.delete(key),
};
const prefill = { url: 'https://shop.example', channelToken: 'shop', email: 'bob@x' };
beforeEach(() => memory.clear());

describe('forgetCashierLabel (#1072)', () => {
  it.each([
    ['Ann Lee', 'ann@x.test', 'Forget Ann Lee (ann@x.test) on this device'],
    ['ann@x.test', 'ann@x.test', 'Forget ann@x.test on this device'],
    ['ANN@x.test ', 'ann@x.test', 'Forget ANN@x.test  on this device'],
  ])('labels the row for %s / %s', (name, email, expected) => {
    expect(forgetCashierLabel(englishT, name, email)).toBe(expected);
  });

  it('distinguishes two cashiers named Sam', () => {
    expect(forgetCashierLabel(englishT, 'Sam', 'a@x.test')).toBe('Forget Sam (a@x.test) on this device');
    expect(forgetCashierLabel(englishT, 'Sam', 'b@x.test')).toBe('Forget Sam (b@x.test) on this device');
  });
});

it('keeps saved order, omits the current cashier and counts only matching stamped carts', () => {
  const lastSignedInAt = new Date(0).toISOString();
  const rows = handToRows([
    { email: 'carol@x', lastSignedInAt }, { email: 'ann@x', lastSignedInAt },
    { email: 'bob@x', name: 'Bob', lastSignedInAt },
  ], ' ANN@x ', [{ parkedBy: ' Bob@x ' }, { parkedBy: 'bob@x' }, { parkedBy: undefined }, { parkedBy: 'dan@x' }]);
  expect(rows).toEqual([
    { email: 'carol@x', name: 'carol@x', openCarts: 0 },
    { email: 'bob@x', name: 'Bob', openCarts: 2 },
  ]);
});

it("a sale in this till's Parked list but not in the cashier's own waits for the cashier who parked it", () => {
  const parked = [{ id: 'a' }, { id: 'b' }];
  const mine = [{ id: 'b' }];
  expect(parkedByAnother(parked, mine, 'a')).toBe(true);
  expect(parkedByAnother(parked, mine, 'b')).toBe(false);
  expect(parkedByAnother(parked, mine, 'new')).toBe(false);
  expect(parkedByAnother(parked, parked, 'a')).toBe(false);
});

it('parks only sales with at least one line, fee or shipping line', () => {
  expect(saleToPark(null)).toBe(false);
  expect(saleToPark({ order: { lineItems: [], fees: [], shipping: [] } } as never)).toBe(false);
  expect(saleToPark({ order: { lineItems: [] } } as never)).toBe(false);
  expect(saleToPark({ order: { lineItems: [{}] } } as never)).toBe(true);
  expect(saleToPark({ order: { lineItems: [], fees: [{}] } } as never)).toBe(true);
  expect(saleToPark({ order: { lineItems: [], shipping: [{}] } } as never)).toBe(true);
});

it.each([null, undefined])('does not require a sale to park (%s)', async sale => {
  expect(await parkForSwitch(sale)).toBeNull();
});

it('calls park once for an empty sale and ignores a refusal or error', async () => {
  const park = vi.fn(async () => 'There is nothing to park');
  expect(await parkForSwitch({ order: { lineItems: [] }, park })).toBeNull();
  expect(park).toHaveBeenCalledTimes(1);
  const throwingPark = vi.fn(async () => { throw new Error('boom'); });
  expect(await parkForSwitch({ order: { lineItems: [] }, park: throwingPark })).toBeNull();
  expect(throwingPark).toHaveBeenCalledTimes(1);
});

it('skips only an empty sale while switching', async () => {
  const park = vi.fn(async () => 'Payment pending');
  expect(await parkForSwitch({ order: { lineItems: [] }, switching: true, park })).toBeNull();
  expect(park).not.toHaveBeenCalled();
  expect(await parkForSwitch({ order: { lineItems: [{} as never] }, switching: true, park })).toBe('Payment pending');
  expect(park).toHaveBeenCalledTimes(1);
});

it.each([null, 'Payment pending'])('parks a sale with a line once and returns the result (%s)', async result => {
  const park = vi.fn(async () => result);
  expect(await parkForSwitch({ order: { lineItems: [{} as never] }, park })).toBe(result);
  expect(park).toHaveBeenCalledTimes(1);
});

it('returns the error message when parking throws', async () => {
  const park = async () => { throw new Error('boom'); };
  expect(await parkForSwitch({ order: { lineItems: [{} as never] }, park })).toBe('boom');
});

describe('parkForSignOut (#831)', () => {
  const sale = { order: { lineItems: [{} as never] }, switching: false };
  afterEach(() => { vi.useRealTimers(); });

  it('allows sign-out without a sale', async () => {
    expect(await parkForSignOut(null)).toBeNull();
  });

  it('does not park during a hung switch', async () => {
    const park = vi.fn(async () => null);
    expect(await parkForSignOut({ ...sale, switching: true, park })).toBeNull();
    expect(park).not.toHaveBeenCalled();
  });

  it.each([null, 'Payment pending'])('parks once and returns the result (%s)', async result => {
    const park = vi.fn(async () => result);
    expect(await parkForSignOut({ ...sale, park })).toBe(result);
    expect(park).toHaveBeenCalledTimes(1);
  });

  it('returns the error message when parking rejects', async () => {
    const park = async () => { throw new Error('boom'); };
    expect(await parkForSignOut({ ...sale, park })).toBe('boom');
  });

  it('calls park once for an empty sale and ignores its refusal', async () => {
    const park = vi.fn(async () => 'There is nothing to park');
    expect(await parkForSignOut({ order: { lineItems: [] }, switching: false, park })).toBeNull();
    expect(park).toHaveBeenCalledTimes(1);
  });

  it('allows sign-out at maxMs when parking never settles', async () => {
    vi.useFakeTimers();
    const park = () => new Promise<null>(() => {});
    const settled = vi.fn();
    const maxMs = 1000;
    void parkForSignOut({ ...sale, park }, maxMs).then(settled);
    await vi.advanceTimersByTimeAsync(maxMs - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(null);
  });

  it('waits for a normal park to finish before allowing sign-out', async () => {
    vi.useFakeTimers();
    const park = () => new Promise<null>(resolve => setTimeout(() => resolve(null), 500));
    const settled = vi.fn();
    void parkForSignOut({ ...sale, park }).then(settled);
    await vi.advanceTimersByTimeAsync(499);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(null);
  });

  it('clears the timer when parking refuses in time', async () => {
    vi.useFakeTimers();
    const park = async () => 'Payment pending';
    expect(await parkForSignOut({ ...sale, park })).toBe('Payment pending');
    expect(vi.getTimerCount()).toBe(0);
  });
});

it('calls park once for an empty sale, ignores its refusal, saves the prefill and signs out once', async () => {
  const park = vi.fn(async () => 'There is nothing to park'), signOut = vi.fn();
  expect(await switchCashier({ sale: { order: { lineItems: [] }, park }, prefill, signOut }, store)).toBeNull();
  expect(park).toHaveBeenCalledTimes(1);
  expect(loadHandOverPrefill(store)).toEqual(prefill);
  expect(signOut).toHaveBeenCalledTimes(1);
});

it('finishes parking before saving the prefill and signing out', async () => {
  const calls: string[] = [];
  const park = async () => {
    await Promise.resolve();
    expect(loadHandOverPrefill(store)).toBeNull();
    calls.push('park');
    return null;
  };
  const signOut = () => {
    expect(loadHandOverPrefill(store)).toEqual(prefill);
    calls.push('signOut');
  };
  expect(await switchCashier({ sale: { order: { lineItems: [{} as never] }, park }, prefill, signOut }, store)).toBeNull();
  expect(calls).toEqual(['park', 'signOut']);
});

it('waits for sign-out to finish before resolving the switch', async () => {
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const signOut = vi.fn(() => pending);
  const resolved = vi.fn();
  const switching = switchCashier({ sale: null, prefill, signOut }, store).then(resolved);
  await Promise.resolve();
  await Promise.resolve();
  expect(signOut).toHaveBeenCalledTimes(1);
  expect(resolved).not.toHaveBeenCalled();
  finish();
  await switching;
  expect(resolved).toHaveBeenCalledWith(null);
});

it('returns a parking refusal without prefill or sign-out', async () => {
  const refusal = 'Finish or cancel the payment before parking the sale';
  const sale = { order: { lineItems: [{} as never] }, park: async () => refusal };
  const signOut = vi.fn();
  expect(await switchCashier({ sale, prefill, signOut }, store)).toBe(refusal);
  expect(signOut).not.toHaveBeenCalled();
  expect(loadHandOverPrefill(store)).toBeNull();
});

it('returns the parking error message without prefill or sign-out', async () => {
  const sale = { order: { lineItems: [{} as never] }, park: async () => { throw new Error('boom'); } };
  const signOut = vi.fn();
  expect(await switchCashier({ sale, prefill, signOut }, store)).toBe('boom');
  expect(signOut).not.toHaveBeenCalled();
  expect(loadHandOverPrefill(store)).toBeNull();
});
