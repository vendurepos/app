// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import type { SyncContext } from '@tallyui/core';
import { englishT, SESSION_ENDED_TEXT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import { addressEditorChange, DELETE_ADDRESS_MUTATION, readSavedAddresses, removableAddresses, removeConfirmText, removeCustomerAddress,
  SAVED_ADDRESSES_QUERY, savedAddressRole, useSavedAddresses, type SavedAddress } from './customer-address-remove';
import type { Session } from './session';

const context = { baseUrl: 'https://store.test', headers: {} } as SyncContext;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const address = (id: string, billing: boolean, shipping: boolean): SavedAddress => ({ id, street: '12 Engine Row', city: 'London', billing, shipping });
afterEach(() => vi.unstubAllGlobals());

it('reads the saved addresses in Vendure order, maps a null city to empty, gives [] for no customer and rejects a GraphQL error', async () => {
  const fetchStub = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(json({ data: { customer: { addresses: [
      { id: 'a1', streetLine1: '12 Engine Row', city: 'London', defaultBillingAddress: true, defaultShippingAddress: false },
      { id: 'a2', streetLine1: '1 Second St', city: null, defaultBillingAddress: false, defaultShippingAddress: true },
    ] } } }))
    .mockResolvedValueOnce(json({ data: { customer: null } }))
    .mockResolvedValueOnce(json({ errors: [{ message: 'boom' }] }));
  vi.stubGlobal('fetch', fetchStub);
  await expect(readSavedAddresses(context, 'c1')).resolves.toEqual([
    { id: 'a1', street: '12 Engine Row', city: 'London', billing: true, shipping: false },
    { id: 'a2', street: '1 Second St', city: '', billing: false, shipping: true },
  ]);
  expect(fetchStub.mock.calls[0][0]).toBe('https://store.test/admin-api');
  expect(JSON.parse(fetchStub.mock.calls[0][1]!.body as string)).toEqual({ query: SAVED_ADDRESSES_QUERY, variables: { id: 'c1' } });
  await expect(readSavedAddresses(context, 'c1')).resolves.toEqual([]);
  await expect(readSavedAddresses(context, 'c1')).rejects.toThrow('boom');
});

it('offers the default billing address first, then the default shipping one, and an address that is both once', () => {
  const other = address('a1', false, false), shipping = address('a2', false, true), billing = address('a3', true, false), both = address('a4', true, true);
  expect(removableAddresses([other, shipping, billing])).toEqual([billing, shipping]);
  expect(removableAddresses([other, both])).toEqual([both]);
  expect(removableAddresses([other])).toEqual([]);
});

it('names the address and says which address Vendure makes the default, or that there is none', () => {
  const both = address('a1', true, true), billing = address('a2', true, false), shipping = address('a3', false, true), other = address('a4', false, false);
  expect(removeConfirmText(both, [both], 'Ada Lovelace', englishT)).toEqual([
    "Remove 12 Engine Row, London from Ada Lovelace's account in Vendure?",
    'It is the default billing and shipping address, and the customer has no other saved address.',
  ]);
  expect(removeConfirmText(both, [both, other], 'Ada Lovelace', englishT)[1])
    .toBe("It is the default billing and shipping address, so Vendure makes the customer's oldest other saved address the default.");
  expect(removeConfirmText(billing, [billing, other], 'Ada Lovelace', englishT)[1])
    .toBe("It is the default billing address, so Vendure makes the customer's oldest other saved address the default.");
  expect(removeConfirmText(billing, [billing], 'Ada Lovelace', englishT)[1])
    .toBe('It is the default billing address, and the customer has no other saved address.');
  expect(removeConfirmText(shipping, [shipping, other], 'Ada Lovelace', englishT)[1])
    .toBe("It is the default shipping address, so Vendure makes the customer's oldest other saved address the default.");
  expect(removeConfirmText(shipping, [shipping], 'Ada Lovelace', englishT)[1])
    .toBe('It is the default shipping address, and the customer has no other saved address.');
  const noCity = { ...both, city: '' };
  expect(removeConfirmText(noCity, [noCity], 'Ada Lovelace', englishT)[0]).toBe("Remove 12 Engine Row from Ada Lovelace's account in Vendure?");
});

it('savedAddressRole names each role', () => {
  expect(savedAddressRole(address('a1', true, true), englishT)).toBe('Billing and shipping');
  expect(savedAddressRole(address('a2', true, false), englishT)).toBe('Billing');
  expect(savedAddressRole(address('a3', false, true), englishT)).toBe('Shipping');
});

it('removes one address and maps every refusal to its text', async () => {
  const fetchStub = vi.fn<typeof fetch>().mockResolvedValue(json({ data: { deleteCustomerAddress: { success: true } } }));
  vi.stubGlobal('fetch', fetchStub);
  await expect(removeCustomerAddress(context, 'a1', englishT)).resolves.toEqual({ ok: true });
  expect(fetchStub.mock.calls[0][0]).toBe('https://store.test/admin-api');
  expect(JSON.parse(fetchStub.mock.calls[0][1]!.body as string)).toEqual({ query: DELETE_ADDRESS_MUTATION, variables: { id: 'a1' } });

  const answers: [Response | Error, unknown][] = [
    [json({ errors: [{ message: 'Forbidden' }] }, 403), { error: "This till's role can't remove the store's customer addresses. Ask the store's admin to add the Delete customer permission." }],
    [json({ errors: [{ message: 'You are not currently authorized', extensions: { code: 'FORBIDDEN' } }], data: null }), { error: "This till's role can't remove the store's customer addresses. Ask the store's admin to add the Delete customer permission." }],
    [new Response('', { status: 401 }), { error: SESSION_ENDED_TEXT }],
    [json({ errors: [{ message: 'Address is in use' }] }), { error: "The store didn't remove this address, so it is still saved: Address is in use." }],
    [json({ data: { deleteCustomerAddress: { success: false } } }), { error: "The store didn't remove this address, so it is still saved. Try again." }],
    [json({ errors: [{ message: 'No Address with the id "a1" could be found', extensions: { code: 'ENTITY_NOT_FOUND' } }], data: null }), { ok: true }],
    [new TypeError('Failed to fetch'), { error: 'The till lost the store before it answered, so this address may not be removed. Close and reopen the customer to check.', unclear: true }],
    [json({ errors: [{ message: 'Address is in use' }] }, 502), { error: "The store didn't remove this address, so it is still saved: Address is in use." }],
    [json({}, 400), { error: "The store didn't remove this address, so it is still saved. Try again." }],
  ];
  for (const [answer, expected] of answers) {
    vi.stubGlobal('fetch', answer instanceof Error ? vi.fn().mockRejectedValue(answer) : vi.fn().mockResolvedValue(answer));
    await expect(removeCustomerAddress(context, 'a1', englishT)).resolves.toStrictEqual(expected);
  }
});

it('reads its lines from the catalogue', async () => {
  const keyT = ((key: string) => key) as AppT;
  const both = address('a1', true, true), billing = address('a2', true, false), shipping = address('a3', false, true);
  expect(savedAddressRole(both, keyT)).toBe('vendurepos.customer_address_remove.role_billing_shipping');
  expect(savedAddressRole(billing, keyT)).toBe('vendurepos.customer_address_remove.role_billing');
  expect(savedAddressRole(shipping, keyT)).toBe('vendurepos.customer_address_remove.role_shipping');
  expect(removeConfirmText(both, [both], 'Ada Lovelace', keyT)).toEqual([
    'vendurepos.customer_address_remove.confirm_question', 'vendurepos.customer_address_remove.last_billing_shipping',
  ]);
  expect(removeConfirmText(shipping, [shipping, billing], 'Ada Lovelace', keyT)[1]).toBe('vendurepos.customer_address_remove.next_shipping');
  const answers: [Response | Error, string, true?][] = [
    [new Response('', { status: 401 }), 'vendurepos.catalogue_notice.session_ended'],
    [json({}, 403), 'vendurepos.customer_address_remove.forbidden'],
    [json({ errors: [{ message: 'Address is in use' }] }), 'vendurepos.customer_address_remove.failed_detail'],
    [json({ data: { deleteCustomerAddress: { success: false } } }), 'vendurepos.customer_address_remove.failed_retry'],
    [new TypeError('Failed to fetch'), 'vendurepos.customer_address_remove.unreached', true],
    [new Response('', { status: 502 }), 'vendurepos.customer_address_remove.unreached', true],
    [json({}, 408), 'vendurepos.customer_address_remove.unreached', true],
    [json({}), 'vendurepos.customer_address_remove.unreached', true],
  ];
  for (const [answer, error, unclear] of answers) {
    vi.stubGlobal('fetch', answer instanceof Error ? vi.fn().mockRejectedValue(answer) : vi.fn().mockResolvedValue(answer));
    await expect(removeCustomerAddress(context, 'a1', keyT)).resolves.toStrictEqual(unclear ? { error, unclear } : { error });
  }
});

const A = { address1: '1 Way', country: 'GB' }, A2 = { address1: '2 Way', country: 'GB' }, B = { address1: '3 Road', country: 'GB' };
it.each([
  ['the billing Remove of a billing+shipping default', [address('a1', true, true)], { billing: A }, { billing: A }, {}, false, { confirm: 'a1' }],
  ['the billing Remove with a separate shipping default', [address('a1', true, false), address('a2', false, true)], { billing: A, shipping: B }, { billing: A, shipping: B }, { shipping: B }, false, { confirm: 'a1' }],
  ['the shipping-only Remove (#491 path 2)', [address('a2', false, true)], { shipping: B }, { shipping: B }, {}, false, { confirm: 'a2' }],
  ['clearing shipping to same as billing', [address('a1', true, false), address('a2', false, true)], { billing: A, shipping: B }, { billing: A, shipping: B }, { billing: A }, false, { apply: { billing: A } }],
  ['adding billing to a shipping-only customer', [address('a2', false, true)], { shipping: B }, { shipping: B }, { billing: { country: 'GB' }, shipping: B }, false, { apply: { billing: { country: 'GB' }, shipping: B } }],
  ['a Remove with no permission', [], { billing: A }, { billing: A }, {}, false, { apply: {} }],
  ['a Remove with no answered read', null, { billing: A }, { billing: A }, {}, false, 'unread'],
  ['a shipping-only Remove with no answered read', null, { shipping: B }, { shipping: B }, {}, false, 'unread'],
  ['an edit with no answered read', null, { billing: A }, { billing: A }, { billing: A2 }, false, { apply: { billing: A2 } }],
  ['adding billing with no answered read', null, { shipping: B }, { shipping: B }, { billing: { country: 'GB' }, shipping: B }, false, { apply: { billing: { country: 'GB' }, shipping: B } }],
  ['adding then removing billing with stored shipping', [address('a2', false, true)], { shipping: B }, { billing: A }, {}, false, { apply: { shipping: B } }],
  ['adding then removing billing with no answered read', null, { shipping: B }, { billing: A }, {}, false, { apply: { shipping: B } }],
  ['adding then removing billing with nothing stored', [], {}, { billing: A }, {}, false, { apply: {} }],
  ['adding then removing shipping with nothing stored and no answered read', null, {}, { shipping: B }, {}, false, { apply: {} }],
  ['adding then removing billing keeps an edited shipping', [address('a2', false, true)], { shipping: B }, { billing: A, shipping: A2 }, { shipping: A2 }, false, { apply: { shipping: A2 } }],
  ['an edit', [address('a1', true, true)], { billing: A }, { billing: A }, { billing: A2 }, false, { apply: { billing: A2 } }],
  ['an edit during a remove (#491 path 3)', [address('a1', true, true)], { billing: A }, { billing: A }, { billing: A2 }, true, 'ignore'],
  ['a Remove during a remove', [address('a1', true, true)], { billing: A }, { billing: A }, {}, true, 'ignore'],
] as const)('routes %s', (_, removable, stored, current, next, removing, expected) => {
  expect(addressEditorChange(removable ? [...removable] : null, stored, current, next, removing)).toStrictEqual(expected);
});

it('the saved addresses read ends with its customer, with its sheet, and after 10 seconds', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const signals: AbortSignal[] = [];
  vi.stubGlobal('fetch', (_url: string, init: RequestInit) => { signals.push(init.signal!); return new Promise(() => {}); });
  const session = { url: 'https://store.test', token: 't' } as Session;
  const Probe = ({ id }: { id: string }) => { useSavedAddresses(session, id, 0); return null; };
  const root = createRoot(document.createElement('div'));
  const wait = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
  const show = async (id: string) => { await act(async () => root.render(createElement(Probe, { id }))); await wait(0); };
  const ended = () => signals.map(signal => signal.aborted);
  try {
    await show('c1');
    expect(ended()).toEqual([false]);
    await show('c2');
    expect(ended()).toEqual([true, false]);
    await wait(10_000);
    expect(ended()).toEqual([true, true]);
    await show('c3');
    expect(ended()).toEqual([true, true, false]);
    await act(async () => root.unmount());
    expect(ended()).toEqual([true, true, true]);
  } finally { await act(async () => root.unmount()); vi.useRealTimers(); }
});
