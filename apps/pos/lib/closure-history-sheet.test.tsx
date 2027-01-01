// @vitest-environment happy-dom
import type { VendureMoneyUnits } from '@tallyui/connector-vendure';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ClosureList } from './closure-history-sheet';
import type { Session } from './session';

vi.mock('react-native', () => ({ Platform: { OS: 'web' }, ScrollView: 'div' }));
vi.mock('@tallyui/components', () => ({ Text: () => null, useT: () => (key: string) => key }));

it('waits for units and refetches closures only when a unit field changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetch = vi.fn(async () => new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const session = { url: 'https://store.test', token: 't' } as Session;
  const props = { active: true, session, closures: null, registerId: 'reg', storeKey: 'key', store: 'Store',
    currency: 'JPY', timezone: 'UTC', blind: false, ownSession: null };
  const root = createRoot(document.createElement('div'));
  const render = (units: VendureMoneyUnits | null) => act(async () => root.render(createElement(ClosureList, { ...props, units })));
  const units = { precision: 2, currency: 'JPY', capabilities: { moneyUnits: 'store' as const } };
  try {
    await render(null);
    expect(fetch).not.toHaveBeenCalled();
    await render(units);
    expect(fetch).toHaveBeenCalledTimes(1);
    await render({ ...units, capabilities: { ...units.capabilities } });
    expect(fetch).toHaveBeenCalledTimes(1);
    await render({ ...units, precision: 3 });
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
});

it('closing the list ends the registers read and every closures read, which have no time limit', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const calls: { path: string; signal: AbortSignal; answer(body: unknown): void }[] = [];
  vi.stubGlobal('fetch', (url: string, init: RequestInit) => new Promise(resolve => {
    calls.push({ path: url.replace('https://store.test/tally/v1/', ''), signal: init.signal!, answer: body => resolve(new Response(JSON.stringify(body))) });
  }));
  const session = { url: 'https://store.test', token: 't' } as Session;
  const units: VendureMoneyUnits = { precision: 2, currency: 'JPY', capabilities: { moneyUnits: 'store' } };
  const root = createRoot(document.createElement('div'));
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const show = async (active: boolean) => {
    await act(async () => root.render(createElement(ClosureList, { active, session, units, closures: null, registerId: 'reg', storeKey: 'key', store: 'Store',
      currency: 'JPY', timezone: 'UTC', blind: false, ownSession: null })));
    await wait(0);
  };
  const seen = () => calls.map(call => [call.path, call.signal.aborted]);
  try {
    await show(true);
    expect(seen()).toEqual([['registers', false]]);
    await show(false);
    expect(seen()).toEqual([['registers', true]]);
    await show(true);
    calls[1].answer({ items: [{ id: 'r1' }, { id: 'r2' }] });
    await wait(11_000);
    expect(seen().slice(2)).toEqual([['registers/r1?take=100', false], ['registers/r2?take=100', false]]);
    await show(false);
    expect(seen().slice(2)).toEqual([['registers/r1?take=100', true], ['registers/r2?take=100', true]]);
  } finally { act(() => root.unmount()); vi.useRealTimers(); vi.unstubAllGlobals(); }
});
