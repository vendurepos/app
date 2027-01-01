// @vitest-environment happy-dom
import type { SyncContext } from '@tallyui/core';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { CUSTOMER_ACCOUNT_QUERY, customerAccountStatus, customerAccountText, readCustomerAccount, useCustomerAccount } from './customer-account';
import type { Session } from './session';

const context: SyncContext = {
  connectorId: 'vendure', baseUrl: 'https://shop.example.com',
  headers: { Authorization: 'Bearer test-token' }, signal: new AbortController().signal,
};
afterEach(() => vi.unstubAllGlobals());

it('customerAccountStatus distinguishes guests, verified and unverified registrations', () => {
  expect(customerAccountStatus(null)).toBe('guest');
  expect(customerAccountStatus({ verified: true })).toBe('verified');
  expect(customerAccountStatus({ verified: false })).toBe('unverified');
});

it('customerAccountText reads each status from the catalogue', () => {
  const keyT = ((key: string) => key) as AppT;
  expect(customerAccountText('guest', englishT)).toBe('Guest');
  expect(customerAccountText('verified', englishT)).toBe('Registered · email verified');
  expect(customerAccountText('unverified', englishT)).toBe('Registered · not verified');
  expect(customerAccountText('guest', keyT)).toBe('vendurepos.customer_account.guest');
  expect(customerAccountText('verified', keyT)).toBe('vendurepos.customer_account.verified');
  expect(customerAccountText('unverified', keyT)).toBe('vendurepos.customer_account.unverified');
});

it('readCustomerAccount POSTs the account query for that customer and answers guest, verified, or null for an absent customer', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: { customer: { id: 'c7', user: null } } }));
  vi.stubGlobal('fetch', fetch);
  expect(await readCustomerAccount(context, 'c7')).toBe('guest');
  expect(fetch).toHaveBeenCalledExactlyOnceWith(`${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
    body: JSON.stringify({ query: CUSTOMER_ACCOUNT_QUERY, variables: { id: 'c7' } }),
  });
  fetch.mockResolvedValueOnce(Response.json({ data: { customer: { id: 'c3', user: { id: 'u3', verified: true } } } }))
    .mockResolvedValueOnce(Response.json({ data: { customer: null } }));
  expect(await readCustomerAccount(context, 'c3')).toBe('verified');
  expect(await readCustomerAccount(context, 'nobody')).toBeNull();
});

it('readCustomerAccount rejects GraphQL errors and HTTP 403', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ errors: [{ message: 'Forbidden' }] }))
    .mockResolvedValueOnce(Response.json({}, { status: 403 })));
  await expect(readCustomerAccount(context, 'c1')).rejects.toThrow('Forbidden');
  await expect(readCustomerAccount(context, 'c1')).rejects.toThrow('HTTP 403');
});

// app#1476: the hook rendered for real, against a store that answers only when told to.
type Call = { url: string; signal?: AbortSignal | null; answered?: true; answer(body: unknown): Promise<void> };
let calls: Call[];
let root: { render(node: unknown): void; unmount(): void } | undefined;
const step = (run: () => void, ms = 0) => act(async () => { run(); await vi.advanceTimersByTimeAsync(ms); });
const leave = () => step(() => root!.unmount());
/** The requests to that store that are neither answered nor ended. */
const stillOpen = (store: { url: string }) => calls.filter(call => call.url.startsWith(store.url) && !call.answered && !call.signal?.aborted);
function startSilentStore() {
  calls = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', (url: string, { signal }: RequestInit) => new Promise((resolve, reject) => {
    const stop = () => reject(signal?.reason);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop);
    const call: Call = { url, signal, answer: data => step(() => { call.answered = true; resolve({ ok: true, status: 200, json: async () => data }); }) };
    calls.push(call);
  }));
  root = createRoot(document.createElement('div'));
}
afterEach(() => { if (root) act(() => root!.unmount()); root = undefined; vi.useRealTimers(); });
const storeA = { url: 'https://a.test', token: 'a' } as Session, storeB = { url: 'https://b.test', token: 'b' } as Session;
function Probe({ session, id }: { session: Session; id: string }) { useCustomerAccount(session, id); return null; }
const show = (session: Session, id: string) => step(() => root!.render(createElement(Probe, { session, id })));

it('the account read ends with its customer, its session and the sheet', async () => {
  startSilentStore();
  await show(storeA, 'c1');
  expect(stillOpen(storeA)).toHaveLength(1);
  await show(storeA, 'c2');
  expect(calls.map(call => call.signal?.aborted)).toEqual([true, false]);
  await show(storeB, 'c2');
  expect(stillOpen(storeA)).toHaveLength(0);
  expect(stillOpen(storeB)).toHaveLength(1);
  await leave();
  expect(stillOpen(storeB)).toHaveLength(0);
});
