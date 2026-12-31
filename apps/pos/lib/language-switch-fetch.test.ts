import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { closureRegisterNames, useClosureRegisterNames } from './closure-history';
import { useCustomerList } from './customer-list';
import { useCustomerOrders } from './customer-orders';
import { useOrderDetail } from './order-detail';
import * as history from './order-history';
import { useOrderList } from './order-list';
import type { Session } from './session';
import { useStableT } from './use-stable-t';

type Deps = readonly unknown[];
const fake = vi.hoisted(() => {
  const slots: unknown[] = [];
  let index = 0, fetchDeps: Deps[] = [], pending: (() => unknown)[] = [];
  const same = (left: Deps, right: Deps) => left.length === right.length && left.every((value, pos) => Object.is(value, right[pos]));
  function memo<Value>(make: () => Value, deps: Deps): Value {
    const pos = index++, last = slots[pos] as { deps: Deps; value: Value } | undefined;
    if (last && same(last.deps, deps)) return last.value;
    const value = make();
    slots[pos] = { deps, value };
    return value;
  }
  return {
    same, reset: () => { slots.length = 0; },
    render<Result>(hook: () => Result) {
      index = 0; fetchDeps = []; pending = [];
      const value = hook();
      return { value, fetchDeps, pending };
    },
    hooks: {
      useMemo: memo,
      useRef: (initial: unknown) => memo(() => ({ current: initial }), []),
      useState: (initial: unknown) => {
        const pos = index++;
        if (!(pos in slots)) slots[pos] = initial;
        return [slots[pos], (value: unknown) => { slots[pos] = typeof value === 'function' ? value(slots[pos]) : value; }];
      },
      useCallback: (callback: unknown, deps: Deps) => { fetchDeps.push(deps); return memo(() => callback, deps); },
      useEffect: (effect: () => unknown, deps: Deps) => { fetchDeps.push(deps); memo(() => pending.push(effect), deps); },
      useSyncExternalStore: (_: unknown, read: () => unknown) => read(),
    },
  };
});
vi.mock('react', async importOriginal => ({ ...(await importOriginal<typeof import('react')>()), ...fake.hooks }));
afterEach(() => { fake.reset(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const session: Session = { url: 'https://store.test', channelToken: 'channel-a', email: 'cashier@example.com', token: 'session-token',
  settings: { currency: 'EUR', pricesIncludeTax: true, taxRatesPpm: { default: 200000 } }, stock: { trackInventory: true, outOfStockThreshold: 0 } };
const secondT: AppT = (...args) => `second: ${englishT(...args as Parameters<AppT>)}`;

it('useStableT keeps its identity and delegates to the latest translator', () => {
  const first = fake.render(() => useStableT(englishT)).value;
  const second = fake.render(() => useStableT(secondT)).value;
  expect(first).toBe(second);
  const key = 'vendurepos.register_choice.unnamed', values = { id: 'test' };
  expect(first(key, values)).toBe(secondT(key, values));
});

it('closure register names re-word on a language switch and keep identity otherwise (#992)', () => {
  const registers = [
    { id: 'named', lastDeviceName: 'Front desk' },
    { id: '123456789', lastDeviceName: null },
  ];
  const first = fake.render(() => useClosureRegisterNames(registers, englishT)).value;
  expect(first['123456789']).toBe(closureRegisterNames(registers, englishT)['123456789']);
  expect(fake.render(() => useClosureRegisterNames(registers, englishT)).value).toBe(first);
  const second = fake.render(() => useClosureRegisterNames(registers, secondT)).value;
  expect(second['123456789']).toBe(closureRegisterNames(registers, secondT)['123456789']);
  expect(second['123456789'].startsWith('second: ')).toBe(true);
  expect(second).not.toBe(first);
});

const query = { search: '', filters: {} };
it.each([
  ['useCustomerList', (t: AppT) => useCustomerList(session, true, '', t)],
  ['useOrderList', (t: AppT) => useOrderList(session, true, query, 'UTC', t)],
  ['useCustomerOrders', (t: AppT) => useCustomerOrders(session, 'customer', t)],
  ['useOrderDetail', (t: AppT) => useOrderDetail(session, 'order', t)],
] as const)('%s keeps fetch dependencies on a language switch', (_, hook) => {
  const first = fake.render(() => hook(englishT));
  const second = fake.render(() => hook(secondT));
  expect(first.pending.length).toBeGreaterThan(0);
  expect(second.fetchDeps).toHaveLength(first.fetchDeps.length);
  first.fetchDeps.forEach((deps, index) => expect(fake.same(deps, second.fetchDeps[index])).toBe(true));
});

it('useCustomerOrders translates fetched rows with the render translator without refetching', async () => {
  const order = { id: '7', code: 'ABC7', state: 'PaymentSettled', currencyCode: 'EUR', totalWithTax: 100, totalQuantity: 1, updatedAt: '2026-09-30' };
  const fetch = vi.fn().mockResolvedValue(Response.json({ data: { customer: { orders: { items: [order], totalItems: 1 } } } }));
  vi.stubGlobal('fetch', fetch);
  const mapRow = vi.spyOn(history, 'toOrderHistoryRow');
  const render = (t: AppT) => {
    const { value, pending } = fake.render(() => useCustomerOrders(session, 'customer', t));
    pending.forEach(effect => effect());
    return value.orders?.[0]?.stateLabel;
  };
  expect(render(englishT)).toBeUndefined();
  const key = 'vendurepos.order_state.payment_settled';
  await vi.waitFor(() => expect(render(englishT)).toBe(englishT(key)));
  expect(render(secondT)).toBe(secondT(key));
  expect(mapRow).toHaveBeenLastCalledWith(order, secondT);
  expect(fetch).toHaveBeenCalledOnce();
});

it('closure history fetch dependencies exclude the translator', () => {
  const sheet = readFileSync(resolve(__dirname, 'closure-history-sheet.tsx'), 'utf8');
  const deps = sheet.match(/\bfetchChannelClosures\([^)]*\)\.then\([\s\S]*?\},\s*\[([^\]]*)\]\);/)?.[1];
  expect(deps).toBeDefined();
  expect(deps).not.toMatch(/\bt\b/);
});
