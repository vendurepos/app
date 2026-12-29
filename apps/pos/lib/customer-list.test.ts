import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it, vi } from 'vitest';
import { ConnectorUnauthorizedError, type SyncContext } from '@tallyui/core';
import { englishT, SESSION_ENDED_TEXT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { DEFAULT_CUSTOMER_SORT, nextCustomerSort, customerListNotice, customerListOptions,
  customerGroupsText, customersReadable, isWalkIn, listVendureCustomerPage, toCustomerRow, WALK_IN_EMAIL, type VendureCustomerListItem } from './customer-list';
import { READ_TIMEOUT_MS } from './use-sale-settings';

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

it("the till's walk-in email is the plugin's", () => {
  const constants = readFileSync(fileURLToPath(new URL('../../../packages/vendure-plugin/src/service/constants.ts', import.meta.url).href), 'utf8');
  expect(constants).toContain(`WALK_IN_EMAIL = '${WALK_IN_EMAIL}'`);
});

it('knows the walk-in by either email field', () => {
  expect(isWalkIn({ email: WALK_IN_EMAIL })).toBe(true);
  expect(isWalkIn({ emailAddress: WALK_IN_EMAIL })).toBe(true);
  expect(isWalkIn({ email: 'ada@example.com', emailAddress: 'ada@example.com' })).toBe(false);
  expect(isWalkIn(null)).toBe(false);
  expect(isWalkIn(undefined)).toBe(false);
});

it('lists the first page by last name and excludes the walk-in customer', () => {
  expect(customerListOptions('', 0)).toEqual({ skip: 0, take: 25, sort: { lastName: 'ASC' },
    filter: { emailAddress: { notEq: 'walk-in@vendurepos.invalid' } } });
});

it('trims search across names, email and phone while excluding the walk-in customer', () => {
  expect(customerListOptions('  mead ', 25)).toEqual({ skip: 25, take: 25, sort: { lastName: 'ASC' }, filter: {
    emailAddress: { notEq: 'walk-in@vendurepos.invalid' },
    _or: [{ firstName: { contains: 'mead' } }, { lastName: { contains: 'mead' } },
      { emailAddress: { contains: 'mead' } }, { phoneNumber: { contains: 'mead' } }],
  } });
});

it('passes the selected sort to the store for the first page and a searched next page', () => {
  expect(customerListOptions('', 0, { field: 'createdAt', dir: 'DESC' })).toEqual({ skip: 0, take: 25, sort: { createdAt: 'DESC' },
    filter: { emailAddress: { notEq: 'walk-in@vendurepos.invalid' } } });
  expect(customerListOptions('ada', 25, { field: 'emailAddress', dir: 'ASC' }).sort).toEqual({ emailAddress: 'ASC' });
});

it('defaults to last name ascending and toggles only the current column', () => {
  expect(DEFAULT_CUSTOMER_SORT).toEqual({ field: 'lastName', dir: 'ASC' });
  expect(nextCustomerSort({ field: 'lastName', dir: 'ASC' }, 'lastName')).toEqual({ field: 'lastName', dir: 'DESC' });
  expect(nextCustomerSort({ field: 'lastName', dir: 'DESC' }, 'lastName')).toEqual({ field: 'lastName', dir: 'ASC' });
  expect(nextCustomerSort({ field: 'lastName', dir: 'DESC' }, 'firstName')).toEqual({ field: 'firstName', dir: 'ASC' });
  expect(nextCustomerSort({ field: 'firstName', dir: 'ASC' }, 'createdAt')).toEqual({ field: 'createdAt', dir: 'ASC' });
});

const customer: VendureCustomerListItem = { id: 'c1', firstName: 'Ada', lastName: 'Lovelace',
  emailAddress: 'ada@example.com', phoneNumber: '1234', createdAt: '2026-02-03T10:00:00.000Z' };

it('uses the flagged billing address and drops empty address parts', () => {
  expect(toCustomerRow({ ...customer, addresses: [
    { fullName: 'Other', streetLine1: 'Other street', defaultBillingAddress: false },
    { fullName: 'Ada Lovelace', company: '', streetLine1: '12 Engine Row', streetLine2: '', city: 'London',
      province: null, postalCode: 'N1 9GU', country: { code: 'GB' }, defaultBillingAddress: true },
  ] })).toEqual({ id: 'c1', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '1234',
    createdAt: customer.createdAt, billingAddress: ['12 Engine Row', 'London N1 9GU, GB'], groups: [] });
});

it('joins a second street line and keeps the country alone when the town is empty', () => {
  expect(toCustomerRow({ ...customer, addresses: [
    { streetLine1: 'Bombe Works', streetLine2: '7 Enigma Lane', city: '', province: null, postalCode: '',
      country: { code: 'GB' }, defaultBillingAddress: true },
  ] }).billingAddress).toEqual(['Bombe Works, 7 Enigma Lane', 'GB']);
});

it('does not fall back to another address and maps missing strings and phone', () => {
  expect(toCustomerRow({ id: 'c2', createdAt: customer.createdAt, addresses: [
    { fullName: 'Other', streetLine1: 'Other street', defaultBillingAddress: false },
  ] })).toEqual({ id: 'c2', firstName: '', lastName: '', email: '', phone: null,
    createdAt: customer.createdAt, billingAddress: [], groups: [] });
});

it('maps group names in name order and shows them as read-only text, or none', () => {
  const row = toCustomerRow({ ...customer, groups: [{ id: 'g2', name: 'Trade' }, { id: 'g1', name: 'Coffee club' }] });
  expect(row.groups).toEqual(['Coffee club', 'Trade']);
  expect(toCustomerRow(customer).groups).toEqual([]);
  expect(toCustomerRow({ ...customer, groups: null }).groups).toEqual([]);
  expect(customerGroupsText(row)).toBe('Coffee club, Trade');
  expect(customerGroupsText({ ...row, groups: [] })).toBeNull();
  expect(customerGroupsText(null)).toBeNull();
});

it('asks for the customer group ids and names in the list items', async () => {
  const fetchStub = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: { customers: { totalItems: 0, items: [] } } })));
  vi.stubGlobal('fetch', fetchStub);
  await listVendureCustomerPage({ baseUrl: 'https://store.test', headers: {} } as SyncContext, customerListOptions('', 0));
  const request = JSON.parse(fetchStub.mock.calls[0][1]!.body as string);
  expect(request.query).toMatch(/items\s*\{[^{}]*groups\s*\{\s*id\s+name\s*\}/);
});

it('maps an HTTP 200 GraphQL FORBIDDEN error to unauthorized status 403', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ errors: [
    { message: 'You are not currently authorized', extensions: { code: 'FORBIDDEN' } },
  ] }), { status: 200 })));
  const request = listVendureCustomerPage({ baseUrl: 'https://store.test', headers: {} } as SyncContext, customerListOptions('', 0));
  await expect(request).rejects.toBeInstanceOf(ConnectorUnauthorizedError);
  await expect(request).rejects.toMatchObject({ status: 403, message: 'You are not currently authorized' });
});

it('a role without Read customer gets no Customers door and no customer data', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ errors: [
    { message: 'You are not currently authorized', extensions: { code: 'FORBIDDEN' } },
  ] }), { status: 200 })));
  await expect(customersReadable({ baseUrl: 'https://store.test', headers: {} } as SyncContext)).resolves.toBe(false);
});

it('the readability probe asks for no customers', async () => {
  const fetchStub = vi.fn<typeof fetch>(async () => new Response(JSON.stringify({ data: { customers: { totalItems: 8, items: [] } } }), { status: 200 }));
  vi.stubGlobal('fetch', fetchStub);
  await expect(customersReadable({ baseUrl: 'https://store.test', headers: {} } as SyncContext)).resolves.toBe(true);
  expect(fetchStub).toHaveBeenCalledTimes(1);
  expect(JSON.parse(fetchStub.mock.calls[0][1]!.body as string).variables.options.take).toBe(0);
});

it('an ended session or a failure keeps the door', async () => {
  for (const status of [401, 500]) {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status })));
    await expect(customersReadable({ baseUrl: 'https://store.test', headers: {} } as SyncContext)).resolves.toBe(true);
  }
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('offline')));
  await expect(customersReadable({ baseUrl: 'https://store.test', headers: {} } as SyncContext)).resolves.toBe(true);
});

/** Starts the check under fake timers; `result` stays undefined for as long as it is pending. */
function startCheck(fetchStub: unknown) {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchStub);
  const check: { result?: boolean; done: Promise<void> } = {
    done: customersReadable({ baseUrl: 'https://store.test', headers: {} } as SyncContext).then(result => { check.result = result; }),
  };
  return check;
}

it('a check the store never answers keeps the door at the limit and aborts its request', async () => {
  const fetchStub = vi.fn<typeof fetch>(() => new Promise(() => {}));
  const check = startCheck(fetchStub);
  await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
  const signal = fetchStub.mock.calls[0][1]!.signal!;
  expect(check.result).toBeUndefined();
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(check.result).toBe(true);
  expect(signal.aborted).toBe(true);
});

it('an answer whose body never arrives keeps the door at the limit', async () => {
  const check = startCheck(async () => ({ status: 200, ok: true, json: () => new Promise(() => {}) }) as Response);
  await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
  expect(check.result).toBeUndefined();
  await vi.advanceTimersByTimeAsync(1);
  expect(check.result).toBe(true);
});

it('a refusal just before the limit still hides the door', async () => {
  const refusal = { status: 200, ok: true, json: async () => ({ errors: [{ message: 'no', extensions: { code: 'FORBIDDEN' } }] }) } as Response;
  const check = startCheck(() => new Promise(resolve => setTimeout(() => resolve(refusal), READ_TIMEOUT_MS - 1)));
  await vi.advanceTimersByTimeAsync(READ_TIMEOUT_MS - 1);
  expect(check.result).toBe(false);
});

it('an answer in time leaves no timer behind', async () => {
  const check = startCheck(async () => ({ status: 200, ok: true, json: async () => ({ data: { customers: { totalItems: 0, items: [] } } }) }) as Response);
  expect(vi.getTimerCount()).toBe(1);
  await check.done;
  expect(check.result).toBe(true);
  expect(vi.getTimerCount()).toBe(0);
});

it('distinguishes a missing permission, an ended session and a retryable failure', () => {
  expect(customerListNotice(new ConnectorUnauthorizedError('forbidden', 403), englishT)).toEqual({ text: "This till can't read the store's customers: its role lacks the Read customer permission. Ask the store's admin to add it.", retry: false });
  expect(customerListNotice(new ConnectorUnauthorizedError('unauthorized', 401), englishT)).toEqual({ text: SESSION_ENDED_TEXT, retry: false });
  expect(customerListNotice(new Error('x'), englishT)).toEqual({ text: "Can't load the store's customers.", retry: true });
});

it('reads its notices from the catalogue', () => {
  const keyT = ((key: string) => key) as AppT;
  expect(customerListNotice(new ConnectorUnauthorizedError('forbidden', 403), keyT)).toEqual({ text: 'vendurepos.customer_list.forbidden', retry: false });
  expect(customerListNotice(new ConnectorUnauthorizedError('unauthorized', 401), keyT)).toEqual({ text: 'vendurepos.catalogue_notice.session_ended', retry: false });
  expect(customerListNotice(new Error('x'), keyT)).toEqual({ text: 'vendurepos.customer_list.failed', retry: true });
});
