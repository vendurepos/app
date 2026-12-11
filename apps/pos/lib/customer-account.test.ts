import type { SyncContext } from '@tallyui/core';
import { afterEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { CUSTOMER_ACCOUNT_QUERY, customerAccountStatus, customerAccountText, readCustomerAccount } from './customer-account';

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
