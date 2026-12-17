import type { ServerCapabilities, TallyConnector } from '@tallyui/core';
import { useEffect, useRef, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionContext, type Session } from './session';
import { readStoreMoney, StorePrecisionError, type StoreMoney } from './store-money';
import { storeCapabilities as convertCapabilities } from './store-wire';
// Renamed so the hook can run outside a component here, where React's hooks are mocked.
import { MIN_ORDER_CREATE, MIN_REGISTER, READ_TIMEOUT_MS, readCapabilities, refreshSaleCapabilities, retryDelayMs, useSaleSettings as saleSettingsHook, type MoneyHold, type MoneyRecheck, type SaleSettingsState } from './use-sale-settings';

vi.mock('react', async (importActual) => ({
  ...await importActual<typeof import('react')>(),
  useEffect: vi.fn(), useRef: vi.fn(), useState: vi.fn(),
}));
vi.mock('./store-money', async (importActual) => ({
  ...await importActual<typeof import('./store-money')>(), readStoreMoney: vi.fn(),
}));

const session: Session = {
  url: 'http://127.0.0.1:1', email: 'cashier@example.com', token: 'test-token',
  // Sign-in's settings carry the connector's rate names (TallyUI #334).
  settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190000 }, taxRateCodes: { default: 'Standard DE 19%' } },
  stock: { trackInventory: true, outOfStockThreshold: 2 },
};
const money = { precision: 2, currency: session.settings.currency };
// The dev store's /info (vendurepos #60), from the plugin this app ships with.
const storeCapabilities: ServerCapabilities = {
  orderCreate: 4, register: 1, taxRounding: { granularity: 'per_rate_group_items', mode: 'half_up' },
};

let states: SaleSettingsState[];
let slots: unknown[];
let effects: { deps?: readonly unknown[]; cleanup?: () => void }[];
let cursor: number, effectCursor: number;
let current: { session: Session; connector: Partial<TallyConnector> };

function render(nextSession: Session, connector: Partial<TallyConnector>, recheck?: { current: MoneyRecheck | undefined }, hold?: { current: MoneyHold | undefined }) {
  current = { session: nextSession, connector };
  cursor = effectCursor = 0;
  return saleSettingsHook(nextSession, connector as TallyConnector, recheck, hold);
}

function mount(connector: Partial<TallyConnector>) {
  return render(session, connector);
}

function unmount() {
  for (const effect of effects) effect.cleanup?.();
  effects = [];
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.mocked(readStoreMoney).mockResolvedValue(money);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  states = [];
  slots = [];
  effects = [];
  vi.mocked(useState).mockImplementation(((initial: SaleSettingsState) => {
    const index = cursor++;
    if (!(index in slots)) slots[index] = initial;
    return [slots[index], (next: SaleSettingsState | ((old: SaleSettingsState) => SaleSettingsState)) => {
      const value = typeof next === 'function' ? next(slots[index] as SaleSettingsState) : next;
      slots[index] = value;
      states.push(value);
    }];
  }) as typeof useState);
  vi.mocked(useRef).mockImplementation(((initial: unknown) => slots[cursor++] ??= { current: initial }) as typeof useRef);
  vi.mocked(useEffect).mockImplementation((effect, deps) => {
    const index = effectCursor++;
    const previous = effects[index];
    if (deps && previous?.deps?.length === deps.length && deps.every((dep, index) => Object.is(dep, previous.deps![index]))) return;
    previous?.cleanup?.();
    effects[index] = { deps, cleanup: effect() || undefined };
  });
});

afterEach(() => {
  unmount();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const ready = () => states.filter((state) => state.status === 'ready');

describe('useSaleSettings', () => {
  const exemptAnswer = { ...storeCapabilities, taxExempt: true };
  const keyed = { ...session, kind: 'api-key' as const, apiKey: 'key-A', token: '' };
  const tokenB = { ...session, token: 'token-B' };
  const keyB = { ...keyed, apiKey: 'key-B' };
  const settings = { ...session.settings, taxRounding: storeCapabilities.taxRounding };
  // A k = +2 store: JPY kept to 2 places, signed in at that precision.
  const yen = { precision: 2, currency: 'JPY' };
  const yenSession = { ...session, settings: { ...session.settings, currency: 'JPY' }, moneyPrecision: 2 };
  const yenRefusal = new StorePrecisionError(2, 'JPY', 0);
  const advertised = { ...storeCapabilities, register: 6, moneyUnits: 'store' as const };

  describe('useSaleSettings hold', () => {
    const recheck: { current: MoneyRecheck | undefined } = { current: undefined };
    const hold: { current: MoneyHold | undefined } = { current: undefined };
    const capabilities = vi.fn();

    beforeEach(async () => {
      vi.mocked(readStoreMoney).mockResolvedValue(yen);
      capabilities.mockResolvedValue(advertised);
      render(yenSession, { capabilities }, recheck, hold);
      await vi.advanceTimersByTimeAsync(0);
      expect(states.at(-1)).toMatchObject({ status: 'ready', money: yen });
    });

    it('H1 refuses rechecks and stays held when the retry reads register 5', async () => {
      hold.current!(yenRefusal);
      expect(states.at(-1)).toEqual({ status: 'store_money', reason: 'precision', attempt: 1, money: yen, lastError: yenRefusal });
      expect(await recheck.current!()).toBe(false);
      capabilities.mockResolvedValue({ ...advertised, register: 5 });
      await vi.advanceTimersByTimeAsync(retryDelayMs(1));
      expect(states.at(-1)).toMatchObject({ status: 'store_money', reason: 'precision', attempt: 2 });
    });

    it('H2 readies the till and allows rechecks when store units return', async () => {
      hold.current!(yenRefusal);
      await vi.advanceTimersByTimeAsync(retryDelayMs(1));
      expect(states.at(-1)).toMatchObject({ status: 'ready', money: yen });
      expect(await recheck.current!()).toBe(true);
    });

    it('H3 clears the hold ref and ignores a captured hold after unmount', () => {
      const holdMoney = hold.current!;
      unmount();
      expect(hold.current).toBeUndefined();
      const count = states.length;
      holdMoney(yenRefusal);
      expect(states).toHaveLength(count);
    });

    it('H4 enters store_money only once when held twice', async () => {
      hold.current!(yenRefusal);
      hold.current!(yenRefusal);
      await vi.advanceTimersByTimeAsync(0);
      expect(states.filter((state) => state.status === 'store_money')).toHaveLength(1);
    });

    it('H5 holds the current run when a refresh refuses after a same-store sign-in', async () => {
      let answer!: (value: ServerCapabilities) => void;
      const read = () => new Promise<ServerCapabilities>((resolve) => { answer = resolve; });
      const refreshing = refreshSaleCapabilities({ recheck: recheck.current, hold, read, money: { current: yen }, capabilities: { current: advertised } });
      await vi.advanceTimersByTimeAsync(0);
      capabilities.mockRejectedValue(new Error('Failed to fetch'));
      render({ ...yenSession, token: 'token-B' }, { capabilities }, recheck, hold);
      await vi.advanceTimersByTimeAsync(0);
      expect(states.at(-1)).toMatchObject({ status: 'ready' });
      answer({ ...advertised, moneyUnits: undefined });
      await refreshing;
      expect(states.at(-1)).toEqual({ status: 'store_money', reason: 'precision', attempt: 1, money: yen, lastError: expect.any(StorePrecisionError) });
    });

    it('H6 ignores a passing pre-hold attempt and runs only the hold retry', async () => {
      let reread!: (value: ServerCapabilities) => void;
      capabilities.mockReturnValueOnce(new Promise((resolve) => { reread = resolve; }));
      render({ ...yenSession, token: 'token-B' }, { capabilities }, recheck, hold);
      await vi.advanceTimersByTimeAsync(0);
      hold.current!(yenRefusal);
      expect(states.at(-1)).toMatchObject({ status: 'store_money' });
      reread(advertised);
      await vi.advanceTimersByTimeAsync(0);
      expect(states.at(-1)).toMatchObject({ status: 'store_money', reason: 'precision' });
      expect(await recheck.current!()).toBe(false);
      capabilities.mockResolvedValue({ ...advertised, register: 5 });
      const calls = capabilities.mock.calls.length;
      await vi.advanceTimersByTimeAsync(retryDelayMs(1));
      expect(capabilities.mock.calls.length).toBe(calls + 1);
    });

    it('H7 ignores a failing pre-hold attempt and runs only the hold retry', async () => {
      let reject!: (error: Error) => void;
      capabilities.mockReturnValueOnce(new Promise((_, no) => { reject = no; }));
      render({ ...yenSession, token: 'token-B' }, { capabilities }, recheck, hold);
      await vi.advanceTimersByTimeAsync(0);
      hold.current!(yenRefusal);
      expect(states.at(-1)).toMatchObject({ status: 'store_money' });
      reject(new Error('Failed to fetch'));
      await vi.advanceTimersByTimeAsync(0);
      expect(states.at(-1)).toMatchObject({ status: 'store_money', reason: 'precision', attempt: 1 });
      capabilities.mockResolvedValue({ ...advertised, register: 5 });
      const calls = capabilities.mock.calls.length;
      await vi.advanceTimersByTimeAsync(Math.max(retryDelayMs(1), retryDelayMs(2)));
      expect(capabilities.mock.calls.length).toBe(calls + 1);
    });

    it('H8 answers false and arms no cadence when a hold lands during an on-demand recheck', async () => {
      let pass!: (value: StoreMoney) => void;
      vi.mocked(readStoreMoney).mockReturnValueOnce(new Promise((resolve) => { pass = resolve; }));
      const answer = recheck.current!();
      await vi.advanceTimersByTimeAsync(0);
      capabilities.mockResolvedValue({ ...advertised, register: 5 });
      hold.current!(yenRefusal);
      pass(yen);
      expect(await answer).toBe(false);
      // Only the hold's attempt(2) retry remains; a cadence would be a second timer.
      expect(vi.getTimerCount()).toBe(1);
      await vi.advanceTimersByTimeAsync(retryDelayMs(1));
      expect(states.at(-1)).toMatchObject({ status: 'store_money', reason: 'precision', attempt: 2 });
    });
  });

  it.each([2, undefined])('readies a restored EUR session with saved precision %s', async (moneyPrecision) => {
    render({ ...session, moneyPrecision }, { capabilities: vi.fn().mockResolvedValue(storeCapabilities) });
    await vi.advanceTimersByTimeAsync(0);
    expect(ready()).toEqual([{ status: 'ready', settings, capabilities: storeCapabilities, money }]);
  });

  it('keeps the store approval threshold in cents when an EUR p2 till reaches ready', async () => {
    const capabilities = { ...storeCapabilities, moneyUnits: 'store', registerApproval: { thresholdMinor: 5000 } };
    mount({ capabilities: vi.fn().mockResolvedValue(capabilities) });
    await vi.advanceTimersByTimeAsync(0);
    expect(ready()).toEqual([{ status: 'ready', settings, money, capabilities: { ...capabilities, registerApproval: { thresholdMinor: 5000 } } }]);
  });

  it('refuses JPY at precision 2 before the plugin verdict and rechecks with backoff', async () => {
    vi.mocked(readStoreMoney).mockResolvedValue(yen);
    render(yenSession, { capabilities: vi.fn().mockResolvedValue({ orderCreate: 1 }) });
    await vi.advanceTimersByTimeAsync(0);
    for (const attempt of [1, 2, 3]) {
      expect(states.at(-1)).toEqual({ status: 'store_money', reason: 'precision', attempt, money: yen, lastError: yenRefusal });
      await vi.advanceTimersByTimeAsync(retryDelayMs(attempt) - 1);
      expect(readStoreMoney).toHaveBeenCalledTimes(attempt);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(ready()).toEqual([]);
  });

  it('readies JPY at precision 2 when the store advertises store units at register 6', async () => {
    vi.mocked(readStoreMoney).mockResolvedValue(yen);
    render(yenSession, { capabilities: vi.fn().mockResolvedValue(advertised) });
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toMatchObject({ status: 'ready', money: yen, capabilities: { moneyUnits: 'store', register: 6 } });
  });

  it('refuses JPY at precision 2 when the store advertises store units only at register 5', async () => {
    vi.mocked(readStoreMoney).mockResolvedValue(yen);
    render(yenSession, { capabilities: vi.fn().mockResolvedValue({ ...advertised, register: 5 }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({ status: 'store_money', reason: 'precision', attempt: 1, money: yen, lastError: yenRefusal });
    expect(ready()).toEqual([]);
  });

  it.each([
    ['KWD', { precision: 3, currency: 'KWD' }],
    ['EUR', { precision: 2, currency: 'USD' }],
  ] as const)('refuses a change in the saved %s session even without a capabilities read', async (currency, live) => {
    vi.mocked(readStoreMoney).mockResolvedValue(live);
    render({ ...session, settings: { ...session.settings, currency }, moneyPrecision: 2 }, {});
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toMatchObject({ status: 'store_money', reason: 'changed', attempt: 1, money: live });
    expect(ready()).toEqual([]);
  });

  it('retries a capabilities failure before reporting a precision refusal', async () => {
    const error = new Error('Failed to fetch');
    vi.mocked(readStoreMoney).mockResolvedValue(yen);
    render(yenSession, { capabilities: vi.fn().mockRejectedValue(error) });
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({ status: 'retrying', attempt: 1, lastError: error });
  });

  it.each([
    ['fails', () => Promise.reject(new Error('Failed to fetch')), 0, 'Failed to fetch'],
    ['hangs', () => new Promise<never>(() => {}), READ_TIMEOUT_MS, `No answer within ${READ_TIMEOUT_MS} ms`],
  ] as const)('retries when the money read %s', async (_, read, delay, message) => {
    vi.mocked(readStoreMoney).mockImplementationOnce(read);
    mount({});
    await vi.advanceTimersByTimeAsync(delay);
    expect(states.at(-1)).toEqual({ status: 'retrying', attempt: 1, lastError: new Error(message) });
    expect(ready()).toEqual([]);
    await vi.advanceTimersByTimeAsync(retryDelayMs(1));
    expect(states.at(-1)).toMatchObject({ status: 'ready', money });
  });

  it.each([new Error('Failed to fetch')])('retries a later money error without showing it: %s', async (error) => {
    mount({ capabilities: vi.fn().mockResolvedValue(storeCapabilities) });
    await vi.advanceTimersByTimeAsync(0);
    const count = states.length;
    vi.mocked(readStoreMoney).mockRejectedValueOnce(error);
    render(tokenB, current.connector);
    await vi.advanceTimersByTimeAsync(0);
    expect(console.warn).toHaveBeenCalledWith(expect.any(String), error);
    expect(states.slice(count)).toEqual([]);
    expect(states.at(-1)).toMatchObject({ status: 'ready', money });
    await vi.advanceTimersByTimeAsync(retryDelayMs(1));
    expect(states.slice(count)).toMatchObject([{ status: 'ready', money }]);
  });

  it('shows a precision refusal when a JPY p2 re-read stops advertising store units, and readies when it advertises again', async () => {
    vi.mocked(readStoreMoney).mockResolvedValue(yen);
    const capabilities = vi.fn().mockResolvedValueOnce(advertised).mockResolvedValueOnce(storeCapabilities).mockResolvedValue(advertised);
    render(yenSession, { capabilities });
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toMatchObject({ status: 'ready', money: yen });
    const count = states.length;
    render({ ...yenSession, token: 'token-B' }, current.connector);
    await vi.advanceTimersByTimeAsync(0);
    expect(console.warn).toHaveBeenCalledWith(expect.any(String), yenRefusal);
    const refusal = { status: 'store_money', reason: 'precision', attempt: 1, money: yen, lastError: yenRefusal };
    expect(states.slice(count)).toEqual([refusal]);
    await vi.advanceTimersByTimeAsync(retryDelayMs(1));
    expect(capabilities).toHaveBeenCalledTimes(3);
    expect(states.slice(count)).toMatchObject([refusal, { status: 'ready', money: yen }]);
  });

  it.each([
    ['re-reads on a new token while ready and swaps the capabilities in place, keeping the sale', session, tokenB],
    ['re-reads on a new device key while ready', keyed, keyB],
  ] as const)('%s', async (_, first, next) => {
    const capabilities = vi.fn().mockResolvedValueOnce(exemptAnswer).mockResolvedValue(storeCapabilities);
    render(first, { capabilities });
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({ status: 'ready', money, settings, capabilities: exemptAnswer });
    const count = states.length;
    render(next, current.connector);
    await vi.advanceTimersByTimeAsync(0);
    expect(capabilities).toHaveBeenCalledTimes(2);
    expect(capabilities.mock.calls.map(([context]) => context.headers)).toEqual([sessionContext(first).headers, sessionContext(next).headers]);
    expect(states.slice(count)).toEqual([{ status: 'ready', money, settings, capabilities: storeCapabilities }]);
    expect(ready().at(-1)!.settings).toBe(ready()[0].settings);
  });

  it('a new connector for the same store keeps the sale ready and re-reads it in place', async () => {
    const capabilities = vi.fn().mockResolvedValueOnce(exemptAnswer).mockResolvedValue(storeCapabilities);
    mount({ capabilities });
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({ status: 'ready', money, settings, capabilities: exemptAnswer });
    const count = states.length;
    render(current.session, { capabilities });
    await vi.advanceTimersByTimeAsync(0);
    expect(capabilities).toHaveBeenCalledTimes(2);
    expect(states.slice(count)).toEqual([{ status: 'ready', money, settings, capabilities: storeCapabilities }]);
  });

  it.each([
    ['keeps the old capabilities while a re-read fails, and retries it with backoff', () => Promise.reject(new Error('Failed to fetch'))],
    ['keeps the old capabilities on an inconclusive re-read', () => Promise.resolve(undefined)],
    ['keeps the old capabilities on a below-minimum re-read', () => Promise.resolve({ orderCreate: 3, register: 1 })],
  ] as const)('%s', async (_, fail) => {
    const capabilities = vi.fn().mockResolvedValueOnce(exemptAnswer).mockImplementationOnce(fail).mockResolvedValue(storeCapabilities);
    mount({ capabilities });
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({ status: 'ready', money, settings, capabilities: exemptAnswer });
    const count = states.length;
    render(tokenB, current.connector);
    await vi.advanceTimersByTimeAsync(0);
    expect(capabilities).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(retryDelayMs(1) - 1);
    expect(capabilities).toHaveBeenCalledTimes(2);
    expect(states).toHaveLength(count);
    expect(states.at(-1)).toEqual({ status: 'ready', money, settings, capabilities: exemptAnswer });
    await vi.advanceTimersByTimeAsync(1);
    expect(capabilities).toHaveBeenCalledTimes(3);
    expect(states.slice(count)).toEqual([{ status: 'ready', money, settings, capabilities: storeCapabilities }]);
  });

  it('a new credential while still retrying reads again at once', async () => {
    const capabilities = vi.fn().mockRejectedValue(new Error('Failed to fetch'));
    render(keyed, { capabilities });
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toMatchObject({ status: 'retrying', attempt: 1 });
    const count = states.length;
    render(keyB, current.connector);
    await vi.advanceTimersByTimeAsync(0);
    expect(capabilities).toHaveBeenCalledTimes(2);
    expect(capabilities.mock.calls[1][0].headers).toEqual(sessionContext(keyB).headers);
    expect(states.slice(count)).toMatchObject([{ status: 'resolving', attempt: 1 }, { status: 'retrying', attempt: 1 }]);
  });

  it('a re-render with the same session object reads nothing', async () => {
    const capabilities = vi.fn().mockResolvedValue(exemptAnswer);
    mount({ capabilities });
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toMatchObject({ status: 'ready', money });
    render(current.session, current.connector);
    render(current.session, current.connector);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(capabilities).toHaveBeenCalledTimes(1);
  });

  it('the same credential signed in again re-reads and swaps in place', async () => {
    const capabilities = vi.fn().mockResolvedValueOnce(exemptAnswer).mockResolvedValue(storeCapabilities);
    mount({ capabilities });
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({ status: 'ready', money, settings, capabilities: exemptAnswer });
    const count = states.length;
    render({ ...session }, current.connector);
    await vi.advanceTimersByTimeAsync(0);
    expect(capabilities).toHaveBeenCalledTimes(2);
    expect(states.slice(count)).toEqual([{ status: 'ready', money, settings, capabilities: storeCapabilities }]);
  });

  it('a late answer for an older sign-in is dropped', async () => {
    let resolveOlder!: (answer: ServerCapabilities) => void;
    const pending = new Promise<ServerCapabilities>((resolve) => { resolveOlder = resolve; });
    const capabilities = vi.fn().mockResolvedValueOnce(exemptAnswer).mockReturnValueOnce(pending).mockResolvedValue(storeCapabilities);
    mount({ capabilities });
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({ status: 'ready', money, settings, capabilities: exemptAnswer });
    render(tokenB, current.connector);
    await vi.advanceTimersByTimeAsync(0);
    render({ ...session, token: 'token-C' }, current.connector);
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({ status: 'ready', money, settings, capabilities: storeCapabilities });
    const count = states.length;
    resolveOlder(exemptAnswer);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(states).toHaveLength(count);
    expect(capabilities).toHaveBeenCalledTimes(3);
  });

  it('a failed read for an older sign-in does not retry after a newer one', async () => {
    const capabilities = vi.fn().mockResolvedValueOnce(exemptAnswer).mockRejectedValueOnce(new Error('Failed to fetch')).mockResolvedValue(storeCapabilities);
    mount({ capabilities });
    await vi.advanceTimersByTimeAsync(0);
    render(tokenB, current.connector);
    await vi.advanceTimersByTimeAsync(0);
    render({ ...session, token: 'token-C' }, current.connector);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(capabilities).toHaveBeenCalledTimes(3);
    expect(states.at(-1)).toEqual({ status: 'ready', money, settings, capabilities: storeCapabilities });
  });

  it('unmount with a read in flight sets nothing and reads no more', async () => {
    let finish!: (answer: ServerCapabilities) => void;
    const pending = new Promise<ServerCapabilities>((resolve) => { finish = resolve; });
    const capabilities = vi.fn().mockReturnValue(pending);
    mount({ capabilities });
    await vi.advanceTimersByTimeAsync(0);
    const count = states.length;
    unmount();
    finish(exemptAnswer);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(capabilities).toHaveBeenCalledTimes(1);
    expect(states).toHaveLength(count);
    expect(ready()).toEqual([]);
  });

  it('a re-read with a new tax rounding replaces the settings', async () => {
    const taxRounding: ServerCapabilities['taxRounding'] = { granularity: 'per_line_items', mode: 'half_up' };
    const capabilities = vi.fn().mockResolvedValueOnce(exemptAnswer).mockResolvedValue({ ...storeCapabilities, taxRounding });
    mount({ capabilities });
    await vi.advanceTimersByTimeAsync(0);
    const firstSettings = ready()[0].settings;
    render(tokenB, current.connector);
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toMatchObject({ status: 'ready', money, settings: { taxRounding } });
    expect(ready().at(-1)!.settings).not.toBe(firstSettings);
  });

  it('a different store resolves afresh', async () => {
    mount({ capabilities: vi.fn().mockResolvedValue(exemptAnswer) });
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toMatchObject({ status: 'ready', money });
    const count = states.length;
    render({ ...session, url: 'http://127.0.0.1:2' }, current.connector);
    expect(states.slice(count)).toContainEqual({ status: 'resolving', attempt: 1 });
  });

  it('a connector without a capabilities read stays ready across a new credential', async () => {
    mount({});
    await vi.advanceTimersByTimeAsync(0);
    const firstReady = states.findIndex((state) => state.status === 'ready');
    expect(firstReady).toBeGreaterThanOrEqual(0);
    render(tokenB, current.connector);
    await vi.advanceTimersByTimeAsync(0);
    for (const state of states.slice(firstReady)) expect(state).toEqual({ status: 'ready', money, settings: session.settings, capabilities: undefined });
  });

  it.each([
    ['rejects', () => Promise.reject(new Error('Failed to fetch'))],
    ['comes back inconclusive', () => Promise.resolve(undefined)],
  ])('waits and retries when the capabilities read %s, never readying on the default rounding', async (_, fail) => {
    const capabilities = vi.fn().mockImplementationOnce(fail).mockResolvedValue(storeCapabilities);
    mount({ capabilities });
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toMatchObject([{ status: 'resolving', attempt: 1 }, { status: 'retrying', attempt: 1 }]);
    expect(ready()).toEqual([]);
    await vi.advanceTimersByTimeAsync(retryDelayMs(1));
    expect(capabilities).toHaveBeenCalledTimes(2);
    expect(ready()).toEqual([{
      status: 'ready', money, settings: { ...session.settings, taxRounding: storeCapabilities.taxRounding }, capabilities: storeCapabilities,
    }]);
    // Once ready, nothing is read again.
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(capabilities).toHaveBeenCalledTimes(2);
    expect(states.at(-1)).toMatchObject({ status: 'ready', money });
  });

  it.each([
    ['no plugin (a 404 /info)', { orderCreate: 1 }],
    ['an older plugin', { orderCreate: 3, register: 1, taxRounding: storeCapabilities.taxRounding }],
    // A sale needs an open register session, synced to the plugin (vendurepos #79).
    ['a plugin without register commands', { orderCreate: 4, taxRounding: storeCapabilities.taxRounding }],
    ['a plugin at register 0', { orderCreate: 4, register: 0, taxRounding: storeCapabilities.taxRounding }],
  ])('never readies a store with %s, and shows the plugin notice across its retries', async (_, below) => {
    const capabilities = vi.fn().mockResolvedValue(below);
    mount({ capabilities });
    await vi.advanceTimersByTimeAsync(0);
    for (const attempt of [1, 2, 3, 4]) {
      expect(capabilities).toHaveBeenCalledTimes(attempt);
      expect(states.at(-1)).toEqual({ status: 'plugin', attempt, capabilities: below });
      await vi.advanceTimersByTimeAsync(retryDelayMs(attempt));
    }
    expect(ready()).toEqual([]);
    // Updated on the store, the plugin is picked up by the next retry.
    capabilities.mockResolvedValue(storeCapabilities);
    await vi.advanceTimersByTimeAsync(retryDelayMs(5));
    expect(states.at(-1)).toMatchObject({ status: 'ready', money, capabilities: { orderCreate: MIN_ORDER_CREATE, register: MIN_REGISTER } });
  });

  it('gives the default rounding only to a connector that declares no capabilities read', async () => {
    mount({});
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toEqual({ status: 'ready', money, settings: session.settings, capabilities: undefined });
  });

  it('times out a hung read and retries it', async () => {
    let firstSignal: AbortSignal | undefined;
    const capabilities = vi.fn()
      .mockImplementationOnce(({ signal }: { signal: AbortSignal }) => { firstSignal = signal; return new Promise(() => {}); })
      .mockResolvedValue(storeCapabilities);
    mount({ capabilities });
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
    expect(states).toMatchObject([{ status: 'resolving' }]);
    await vi.advanceTimersByTimeAsync(1);
    expect(firstSignal!.aborted).toBe(true);
    expect(states.at(-1)).toMatchObject({ status: 'retrying', attempt: 1 });
    await vi.advanceTimersByTimeAsync(retryDelayMs(1));
    expect(capabilities).toHaveBeenCalledTimes(2);
    expect(states.at(-1)).toMatchObject({ status: 'ready', money, settings: { taxRounding: storeCapabilities.taxRounding } });
  });

  it('backs off 1 s, 2 s, 4 s … capped at 30 s, and stops at unmount', async () => {
    expect([1, 2, 3, 4, 5, 6, 7, 20].map(retryDelayMs)).toEqual([1, 2, 4, 8, 16, 30, 30, 30].map((s) => s * 1000));
    const capabilities = vi.fn().mockRejectedValue(new Error('Failed to fetch'));
    mount({ capabilities });
    await vi.advanceTimersByTimeAsync(0);
    for (const [attempt, seconds] of [[1, 1], [2, 2], [3, 4], [4, 8], [5, 16], [6, 30], [7, 30]]) {
      expect(capabilities).toHaveBeenCalledTimes(attempt);
      expect(states.at(-1)).toMatchObject({ status: 'retrying', attempt });
      await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
      expect(capabilities).toHaveBeenCalledTimes(attempt);
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(capabilities).toHaveBeenCalledTimes(8);
    unmount();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(capabilities).toHaveBeenCalledTimes(8);
    expect(ready()).toEqual([]);
  });
});

describe('money re-check after ready', () => {
  const signedIn = { ...session, moneyPrecision: 2 };
  const ref = { current: undefined as MoneyRecheck | undefined };
  const capabilities = vi.fn();
  const usd = { ...money, currency: 'USD' };
  const initial = [
    { status: 'resolving', attempt: 1 },
    { status: 'ready', money, capabilities: storeCapabilities, settings: { ...session.settings, taxRounding: storeCapabilities.taxRounding } },
  ];

  beforeEach(() => {
    capabilities.mockResolvedValue(storeCapabilities);
  });
  const start = () => render(signedIn, { capabilities }, ref);

  it('checks only money at each backoff interval, including after the cap', async () => {
    start();
    await vi.advanceTimersByTimeAsync(0);
    for (const count of [1, 2, 3]) {
      await vi.advanceTimersByTimeAsync(retryDelayMs(count) - 1);
      expect(readStoreMoney).toHaveBeenCalledTimes(count);
      await vi.advanceTimersByTimeAsync(1);
      expect(readStoreMoney).toHaveBeenCalledTimes(count + 1);
    }
    let remaining = 600_000, calls = 4;
    while (retryDelayMs(calls) <= remaining) remaining -= retryDelayMs(calls++);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(readStoreMoney).toHaveBeenCalledTimes(calls);
    expect(capabilities).toHaveBeenCalledTimes(1);
    expect(states).toEqual(initial);
  });

  it.each([
    ['a live precision change', signedIn, { ...money, precision: 3 }],
    ['a live currency change', signedIn, usd],
    ['a live precision change to a session saved without its precision', session, { ...money, precision: 3 }],
  ] as const)('reports %s as changed and stops reading', async (_, signedInAs, live) => {
    render(signedInAs, { capabilities }, ref);
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(readStoreMoney).mockResolvedValueOnce(live);
    const mismatch = { status: 'store_money', attempt: 1, reason: 'changed', money: live };
    await vi.advanceTimersByTimeAsync(retryDelayMs(1));
    expect(states).toEqual([...initial, mismatch]);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(states).toEqual([...initial, mismatch]);
    expect(readStoreMoney).toHaveBeenCalledTimes(2);
    expect(capabilities).toHaveBeenCalledTimes(1);
  });

  it('keeps ready and the cadence after a rejected read and a timed-out read', async () => {
    start();
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(readStoreMoney).mockRejectedValueOnce(new Error('Failed to fetch')).mockImplementationOnce(() => new Promise(() => {}));
    await vi.advanceTimersByTimeAsync(retryDelayMs(1));
    expect(readStoreMoney).toHaveBeenCalledTimes(2);
    expect(console.warn).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(retryDelayMs(2) + READ_TIMEOUT_MS);
    expect(readStoreMoney).toHaveBeenCalledTimes(3);
    expect(console.warn).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(retryDelayMs(3));
    expect(readStoreMoney).toHaveBeenCalledTimes(4);
    expect(states).toEqual(initial);
  });

  it.each(['currency change', 'capabilities failure'])('same-credential sign-in with a %s', async (result) => {
    start();
    await vi.advanceTimersByTimeAsync(0);
    if (result === 'currency change') vi.mocked(readStoreMoney).mockResolvedValueOnce(usd);
    else capabilities.mockRejectedValueOnce(new Error('Failed to fetch'));
    render({ ...signedIn }, current.connector, ref);
    await vi.advanceTimersByTimeAsync(0);
    const expected = result === 'currency change' ? [...initial, { status: 'store_money', reason: 'changed', attempt: 1, money: usd }] : initial;
    expect(states).toEqual(expected);
    expect(readStoreMoney).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(retryDelayMs(1));
    expect(states).toEqual([...expected, initial[1]]);
    expect(readStoreMoney).toHaveBeenCalledTimes(3);
    expect(capabilities).toHaveBeenCalledTimes(3);
  });

  it('re-checks on demand, retaining one cadence after a match', async () => {
    start();
    await vi.advanceTimersByTimeAsync(retryDelayMs(1) - 1);
    await expect(ref.current!()).resolves.toBe(true);
    expect(readStoreMoney).toHaveBeenCalledTimes(2);
    expect(states).toEqual(initial);
    await vi.advanceTimersByTimeAsync(retryDelayMs(2) - 1);
    expect(readStoreMoney).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(readStoreMoney).toHaveBeenCalledTimes(3);
    expect(states).toEqual(initial);
  });

  it('returns false on an on-demand mismatch and stops the cadence', async () => {
    start();
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(readStoreMoney).mockResolvedValueOnce(usd);
    await expect(ref.current!()).resolves.toBe(false);
    const expected = [...initial, { status: 'store_money', reason: 'changed', attempt: 1, money: usd }];
    expect(states).toEqual(expected);
    await expect(ref.current!()).resolves.toBe(false);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(readStoreMoney).toHaveBeenCalledTimes(2);
    expect(states).toEqual(expected);
  });

  it('returns false when the cadence refuses the store during an on-demand read', async () => {
    start();
    await vi.advanceTimersByTimeAsync(0);
    let finishCadence!: (answer: typeof money) => void;
    vi.mocked(readStoreMoney).mockImplementationOnce(() => new Promise((resolve) => { finishCadence = resolve; }));
    await vi.advanceTimersByTimeAsync(retryDelayMs(1));
    let finishOnDemand!: (answer: typeof money) => void;
    vi.mocked(readStoreMoney).mockImplementationOnce(() => new Promise((resolve) => { finishOnDemand = resolve; }));
    const pending = ref.current!();
    await vi.advanceTimersByTimeAsync(0);
    const signal = vi.mocked(readStoreMoney).mock.calls[2][0].signal;
    finishCadence(usd);
    await vi.advanceTimersByTimeAsync(0);
    await expect(pending).resolves.toBe(false);
    expect(signal!.aborted).toBe(true);
    finishOnDemand(money);
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual([...initial, { status: 'store_money', reason: 'changed', attempt: 1, money: usd }]);
  });

  it("returns false when a keep re-run's attempt refuses the store during an on-demand read", async () => {
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(states).toEqual(initial);
    let finishAttempt!: (answer: typeof money) => void;
    let finishOnDemand!: (answer: typeof money) => void;
    vi.mocked(readStoreMoney)
      .mockImplementationOnce(() => new Promise((resolve) => { finishAttempt = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishOnDemand = resolve; }));
    const tokenB = { ...signedIn, token: 'token-B' };
    render(tokenB, current.connector, ref);
    await vi.advanceTimersByTimeAsync(0);
    const pending = ref.current!();
    await vi.advanceTimersByTimeAsync(0);
    finishAttempt(usd);
    await vi.advanceTimersByTimeAsync(0);
    expect(states.at(-1)).toMatchObject({ status: 'store_money', reason: 'changed', attempt: 1, money: usd });
    finishOnDemand(money);
    await vi.advanceTimersByTimeAsync(0);
    expect(await pending).toBe(false);
  });

  it('returns false without reading after a cadence mismatch', async () => {
    start();
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(readStoreMoney).mockResolvedValueOnce(usd);
    await vi.advanceTimersByTimeAsync(retryDelayMs(1));
    await expect(ref.current!()).resolves.toBe(false);
    expect(readStoreMoney).toHaveBeenCalledTimes(2);
  });

  it('returns true when unmount aborts an on-demand read without a refusal', async () => {
    start();
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(readStoreMoney).mockImplementationOnce(() => new Promise(() => {}));
    const pending = ref.current!();
    await vi.advanceTimersByTimeAsync(0);
    const signal = vi.mocked(readStoreMoney).mock.calls[1][0].signal;
    unmount();
    await expect(pending).resolves.toBe(true);
    expect(signal!.aborted).toBe(true);
    expect(states).toEqual(initial);
  });

  it('returns true on an on-demand read failure, without changing state', async () => {
    start();
    await vi.advanceTimersByTimeAsync(0);
    vi.mocked(readStoreMoney).mockRejectedValueOnce(new Error('Failed to fetch'));
    await expect(ref.current!()).resolves.toBe(true);
    expect(readStoreMoney).toHaveBeenCalledTimes(2);
    expect(states).toEqual(initial);
  });

  it('reads nothing on demand while resolving or retrying', async () => {
    const error = new Error('Failed to fetch');
    let reject!: (error: Error) => void;
    capabilities.mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }));
    start();
    await expect(ref.current!()).resolves.toBe(true);
    expect(states).toEqual([initial[0]]);
    expect(readStoreMoney).toHaveBeenCalledTimes(1);
    reject(error);
    await vi.advanceTimersByTimeAsync(0);
    await expect(ref.current!()).resolves.toBe(true);
    expect(readStoreMoney).toHaveBeenCalledTimes(1);
    expect(states).toEqual([initial[0], { status: 'retrying', attempt: 1, lastError: error }]);
  });

  it('cancels the cadence at unmount', async () => {
    start();
    await vi.advanceTimersByTimeAsync(0);
    unmount();
    await vi.advanceTimersByTimeAsync(300_000);
    expect(readStoreMoney).toHaveBeenCalledTimes(1);
    expect(states).toEqual(initial);
    expect(ref.current).toBeUndefined();
  });

  it('aborts an in-flight re-check and ignores its late mismatch', async () => {
    start();
    await vi.advanceTimersByTimeAsync(0);
    let finish!: (answer: typeof money) => void;
    vi.mocked(readStoreMoney).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    await vi.advanceTimersByTimeAsync(retryDelayMs(1));
    const signal = vi.mocked(readStoreMoney).mock.calls[1][0].signal;
    unmount();
    expect(signal!.aborted).toBe(true);
    finish(usd);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(readStoreMoney).toHaveBeenCalledTimes(2);
    expect(states).toEqual(initial);
  });
});

describe('refreshSaleCapabilities', () => {
  const answer: ServerCapabilities = { ...storeCapabilities, orderCreate: 6, moneyUnits: 'store', register: 6, registerApproval: { thresholdMinor: 5000 } };
  const yen = { precision: 2, currency: 'JPY' };

  it('clears money on mismatch without reading or replacing capabilities', async () => {
    const read = vi.fn().mockResolvedValue(answer);
    const units = { current: money }, capabilities = { current: storeCapabilities };
    await refreshSaleCapabilities({ recheck: async () => false, read, money: units, capabilities });
    expect(units.current).toBeUndefined();
    expect(capabilities.current).toBe(storeCapabilities);
    expect(read).not.toHaveBeenCalled();
  });

  it('converts the capabilities using the checked money', async () => {
    const capabilities = { current: storeCapabilities };
    await refreshSaleCapabilities({ recheck: async () => true, read: async () => answer, money: { current: yen }, capabilities });
    expect(capabilities.current).toEqual(convertCapabilities(answer, yen));
  });

  it('keeps capabilities for a below-minimum read without a re-check', async () => {
    const capabilities = { current: storeCapabilities };
    const read = vi.fn().mockResolvedValue({ ...answer, orderCreate: 3 });
    await refreshSaleCapabilities({ recheck: undefined, read, money: { current: money }, capabilities });
    expect(read).toHaveBeenCalledTimes(1);
    expect(capabilities.current).toBe(storeCapabilities);
  });

  it('uses the raw read without money', async () => {
    const capabilities = { current: storeCapabilities };
    await refreshSaleCapabilities({ recheck: async () => true, read: async () => answer, money: { current: undefined }, capabilities });
    expect(capabilities.current).toBe(answer);
  });

  it('R1 clears yen money and keeps capabilities when store units are no longer advertised', async () => {
    const units = { current: yen }, capabilities = { current: storeCapabilities };
    const read = async () => ({ ...answer, moneyUnits: undefined });
    const hold = vi.fn();
    await refreshSaleCapabilities({ recheck: async () => true, hold: { current: hold }, read, money: units, capabilities });
    expect(hold).toHaveBeenCalledExactlyOnceWith(expect.any(StorePrecisionError));
    expect(hold.mock.calls[0][0]).toMatchObject(yen);
    expect(units.current).toBeUndefined();
    expect(capabilities.current).toBe(storeCapabilities);
  });

  it('R2 clears yen money and keeps capabilities when the register drops to 5', async () => {
    const units = { current: yen }, capabilities = { current: storeCapabilities };
    const read = async () => ({ ...answer, register: 5 });
    const hold = vi.fn();
    await refreshSaleCapabilities({ recheck: async () => true, hold: { current: hold }, read, money: units, capabilities });
    expect(hold).toHaveBeenCalledExactlyOnceWith(expect.any(StorePrecisionError));
    expect(hold.mock.calls[0][0]).toMatchObject(yen);
    expect(units.current).toBeUndefined();
    expect(capabilities.current).toBe(storeCapabilities);
  });

  it('R3 refreshes capabilities at k = 0 without advertised store units', async () => {
    const units = { current: money }, capabilities = { current: storeCapabilities };
    const answerWithoutUnits = { ...answer, moneyUnits: undefined };
    const hold = vi.fn();
    await refreshSaleCapabilities({ recheck: async () => true, hold: { current: hold }, read: async () => answerWithoutUnits, money: units, capabilities });
    expect(hold).not.toHaveBeenCalled();
    expect(capabilities.current).toEqual(convertCapabilities(answerWithoutUnits, money));
    expect(units.current).toBe(money);
  });

  it('R4 keeps yen money and refreshes capabilities at register 6 with store units', async () => {
    const units = { current: yen }, capabilities = { current: storeCapabilities };
    const hold = vi.fn();
    await refreshSaleCapabilities({ recheck: async () => true, hold: { current: hold }, read: async () => answer, money: units, capabilities });
    expect(hold).not.toHaveBeenCalled();
    expect(capabilities.current).toEqual(convertCapabilities(answer, yen));
    expect(units.current).toBe(yen);
  });

  it('R5 drops an answer read under another session key when no money is held', async () => {
    const capabilities = { current: storeCapabilities };
    let key = 'A';
    const read = async () => { key = 'B'; return answer; };
    await refreshSaleCapabilities({ recheck: undefined, read, money: { current: undefined }, capabilities, startedKey: key, currentKey: () => key });
    expect(capabilities.current).toBe(storeCapabilities);
  });

  it('R6 drops a stale answer that would fail the store-units guard, without holding', async () => {
    const units = { current: yen }, capabilities = { current: storeCapabilities };
    const hold = vi.fn();
    let key = 'A';
    const read = async () => { key = 'B'; return { ...answer, moneyUnits: undefined }; };
    await refreshSaleCapabilities({ recheck: undefined, hold: { current: hold }, read, money: units, capabilities, startedKey: key, currentKey: () => key });
    expect(hold).not.toHaveBeenCalled();
    expect(units.current).toBe(yen);
    expect(capabilities.current).toBe(storeCapabilities);
  });

  it('R7 writes the answer when the session key is unchanged', async () => {
    const capabilities = { current: storeCapabilities };
    await refreshSaleCapabilities({ recheck: undefined, read: async () => answer, money: { current: undefined }, capabilities, startedKey: 'A', currentKey: () => 'A' });
    expect(capabilities.current).toBe(answer);
  });
});

describe('readCapabilities, the outbox refresh', () => {
  it('rejects a read that has not settled within READ_TIMEOUT_MS, and aborts it', async () => {
    let signal: AbortSignal | undefined;
    const capabilities = vi.fn(({ signal: given }: { signal: AbortSignal }) => { signal = given; return new Promise(() => {}); });
    const read = readCapabilities(session, { capabilities } as unknown as TallyConnector);
    const settled = vi.fn();
    read.catch(settled);
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(new Error(`No answer within ${READ_TIMEOUT_MS} ms`));
    expect(signal!.aborted).toBe(true);
  });
});
