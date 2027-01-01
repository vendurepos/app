// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { ConnectorUnauthorizedError, CustomerServiceError, type SyncContext } from '@tallyui/core';
import { englishT, SESSION_ENDED_TEXT } from './__fixtures__/app-t-en';
import type { AppT } from './app-strings';
import type { CustomerRow } from './customer-list';
import type { updateVendureCustomer } from '@tallyui/connector-vendure';
import { ADDRESS_FIELDS_QUERY, addressEditorValue, addressPatch, readAddressCustomFields,
  customerAccess, customerFormValues, customerInput, customerPatch, customerSaveError, readCustomerAddresses, saveCustomer, useCustomerAccess, useCustomerAddresses } from './customer-edit';
import type { Session } from './session';

const context = { baseUrl: 'https://store.test', headers: {} } as SyncContext;
const row: CustomerRow = { id: 'c1', firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: null,
  billingAddress: [], groups: [], createdAt: '2026-01-01T00:00:00.000Z' };
const values = customerFormValues(row);
const raw = { __typename: 'Customer', id: row.id, firstName: row.firstName, lastName: row.lastName, emailAddress: row.email, phoneNumber: null, addresses: [] };
const conflict = { __typename: 'EmailAddressConflictError', errorCode: 'EMAIL_ADDRESS_CONFLICT_ERROR', message: 'The email address is not available.' };
afterEach(() => vi.unstubAllGlobals());

it('prefills only the form fields, with no address and an empty null phone', () => {
  expect(values).toEqual({ firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com', phone: '', address: '' });
  expect(customerFormValues(null)).toEqual({ firstName: '', lastName: '', email: '', phone: '', address: '' });
});
it('patches only changed, trimmed fields, including clearing a phone', () => {
  expect(customerPatch(row, { ...values, firstName: ' Ada ', lastName: ' King ', phone: ' ' }, englishT)).toEqual({ lastName: 'King' });
  expect(customerPatch(row, values, englishT)).toEqual({});
  expect(customerPatch({ ...row, phone: '123' }, values, englishT)).toEqual({ phone: '' });
  expect(customerPatch(row, { ...values, firstName: ' ', email: ' new@example.com ', phone: ' 456 ' }, englishT))
    .toEqual({ firstName: '', email: 'new@example.com', phone: '456' });
  expect(customerPatch(row, { ...values, email: ' ' }, englishT)).toEqual({ error: "Enter the customer's email address." });
});
it('trims create fields, omits an empty phone and requires email', () => {
  expect(customerInput({ firstName: ' Ada ', lastName: ' Lovelace ', email: ' ada@example.com ', phone: ' ', address: ' ignored ' }, englishT))
    .toEqual({ firstName: 'Ada', lastName: 'Lovelace', email: 'ada@example.com' });
  expect(customerInput({ ...values, firstName: ' ', lastName: ' ', phone: ' 123 ' }, englishT))
    .toEqual({ firstName: '', lastName: '', email: row.email, phone: '123' });
  expect(customerInput({ ...values, email: ' ' }, englishT)).toEqual({ error: "Enter the customer's email address." });
});
it('reads its lines from the catalogue', () => {
  const keyT = ((key: string) => key) as AppT;
  expect(customerInput({ ...values, email: ' ' }, keyT)).toEqual({ error: 'vendurepos.customer_edit.email_required' });
  expect(customerSaveError(new CustomerServiceError('network', 'x'), keyT)).toBe('vendurepos.customer_edit.save_unknown');
  expect(customerSaveError(new CustomerServiceError('server', 'x'), keyT)).toBe('vendurepos.customer_edit.save_unknown');
  expect(customerSaveError(new Error('x'), keyT)).toBe('vendurepos.customer_edit.save_unknown');
  expect(customerSaveError(new ConnectorUnauthorizedError('x', 403), keyT)).toBe('vendurepos.customer_edit.save_forbidden');
  expect(customerSaveError(new ConnectorUnauthorizedError('x', 401), keyT)).toBe('vendurepos.catalogue_notice.session_ended');
  const shared = { billing: { address1: '12 Engine Row', city: 'London', country: 'GB' }, shipping: { address1: '12 Engine Row', city: 'London', country: 'GB' } };
  expect(addressPatch(shared, { billing: undefined }, keyT)).toEqual({ error: 'vendurepos.customer_edit.address_remove' });
  expect(addressPatch(shared, { billing: { city: 'Leeds' } }, keyT)).toEqual({ error: 'vendurepos.customer_edit.address_required' });
});
it('creates once with trimmed variables and returns the store customer', async () => {
  const fetchStub = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ data: { createCustomer: raw } })));
  vi.stubGlobal('fetch', fetchStub);
  await expect(saveCustomer(context, null, { ...values, firstName: ' ada ', lastName: ' Lovelace ', email: ' ada@example.com ', phone: ' ' }, englishT))
    .resolves.toEqual({ customer: { id: row.id, name: 'Ada Lovelace', firstName: 'Ada', lastName: 'Lovelace', email: row.email } });
  expect(fetchStub).toHaveBeenCalledTimes(1);
  const request = JSON.parse(fetchStub.mock.calls[0][1]!.body as string);
  expect(request.query).toContain('createCustomer(');
  expect(request.variables).toEqual({ input: { emailAddress: row.email, firstName: 'ada', lastName: 'Lovelace' } });
});
it('returns the store reason when create is refused', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { createCustomer: conflict } }))));
  await expect(saveCustomer(context, null, values, englishT)).resolves.toEqual({ error: conflict.message });
});
it('edits only the changed field, without any address mutation', async () => {
  const fetchStub = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customer: raw } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { updateCustomer: { ...raw, lastName: 'King' } } })));
  vi.stubGlobal('fetch', fetchStub);
  await expect(saveCustomer(context, row, { ...values, lastName: ' King ' }, englishT)).resolves.toMatchObject({ customer: { lastName: 'King' } });
  expect(fetchStub).toHaveBeenCalledTimes(2);
  const requests = fetchStub.mock.calls.map(call => JSON.parse(call[1]!.body as string));
  expect(requests[0].query).toContain('query Addresses');
  expect(requests[1].query).toContain('updateCustomer(');
  expect(requests[1].variables).toEqual({ input: { id: row.id, lastName: 'King' } });
  expect(requests.filter(request => /mutation/.test(request.query))).toHaveLength(1);
  expect(requests.some(request => /(?:create|update)CustomerAddress/.test(request.query))).toBe(false);
});
it('returns the store reason when edit is refused', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customer: raw } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { updateCustomer: conflict } }))));
  await expect(saveCustomer(context, row, { ...values, email: 'taken@example.com' }, englishT)).resolves.toEqual({ error: conflict.message });
});
it.each([[403, "This till's role can't add or change the store's customers. Ask the store's admin to add the Create customer and Update customer permissions."], [401, SESSION_ENDED_TEXT]] as const)('maps HTTP %s on save', async (status, error) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('', { status })));
  await expect(saveCustomer(context, null, values, englishT)).resolves.toEqual({ error });
});
const saveUnknown = "The store didn't answer clearly, so this customer may already be saved. Close this customer and check the list before you save again.";
it.each([null, 500, 408, 200])('reports an unclear customer create or change for %s without a usable answer', async status => {
  for (const target of [null, row]) {
    const stub = vi.fn<typeof fetch>();
    if (target) stub.mockResolvedValueOnce(new Response(JSON.stringify({ data: { customer: raw } })));
    if (status === null) stub.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    else stub.mockResolvedValueOnce(new Response('{}', { status }));
    vi.stubGlobal('fetch', stub);
    await expect(saveCustomer(context, target, { ...values, lastName: 'King' }, englishT))
      .resolves.toStrictEqual({ error: saveUnknown, unclear: true });
    expect(stub).toHaveBeenCalledTimes(target ? 2 : 1);
  }
});
it.each([[200, 'boom'], [400, '400: boom']] as const)('shows the refusal without the connector prefix for HTTP %i', async (status, reason) => {
  for (const target of [null, row]) {
    const stub = vi.fn<typeof fetch>();
    if (target) stub.mockResolvedValueOnce(new Response(JSON.stringify({ data: { customer: raw } })));
    vi.stubGlobal('fetch', stub.mockResolvedValueOnce(new Response(JSON.stringify({ errors: [{ message: 'boom' }] }), { status })));
    await expect(saveCustomer(context, target, { ...values, firstName: 'Ann', lastName: 'King' }, englishT))
      .resolves.toStrictEqual({ error: `The store didn't save this customer: ${reason}.` });
  }
});
it('warns that the fields may be saved when the store refuses the address', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customers: { totalItems: 1, items: [raw] } } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customer: raw } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { updateCustomer: { ...raw, lastName: 'King' } } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ errors: [{ message: 'Bad postcode' }] }))));
  const edited = { billing: { address1: '5 Mill Lane', country: 'GB' } };
  await expect(saveCustomer(context, row, { ...values, lastName: 'King' }, englishT, { stored: {}, edited })).resolves.toStrictEqual({
    error: 'The store refused a part of this change: Bad postcode. Another part may be saved. Close this customer and open it again to check.', unclear: true });
});
it('maps API errors and unknown errors, and preserves arbitrary store refusals', () => {
  expect(customerSaveError(new CustomerServiceError('server', 'Vendure API error: 500'), englishT)).toBe(saveUnknown);
  expect(customerSaveError(new CustomerServiceError('invalid', 'A different store reason'), englishT)).toBe('A different store reason');
  expect(customerSaveError(new Error('unknown'), englishT)).toBe(saveUnknown);
});
it('makes no request for an empty edit patch or missing email', async () => {
  const fetchStub = vi.fn();
  vi.stubGlobal('fetch', fetchStub);
  await expect(saveCustomer(context, row, values, englishT)).resolves.toEqual({ error: 'Nothing to save.' });
  for (const target of [row, null]) {
    await expect(saveCustomer(context, target, { ...values, email: ' ' }, englishT)).resolves.toEqual({ error: "Enter the customer's email address." });
  }
  expect(fetchStub).not.toHaveBeenCalled();
});
// #487: /tally/v1/info answers `info`; Admin me (a plugin older than #487) answers `me`.
const byUrl = (info: unknown, me?: unknown) => vi.fn<typeof fetch>(async input =>
  new Response(JSON.stringify(String(input).endsWith('/tally/v1/info') ? info : me), { status: 200 }));
it.each([
  [['CreateCustomer'], { create: true, update: false, remove: false }],
  [['CreateCustomer', 'UpdateCustomer', 'DeleteCustomer'], { create: true, update: true, remove: true }],
  [[], { create: false, update: false, remove: false }],
] as const)("reads customer permissions %j from /tally/v1/info, as a device-key till does", async (permissions, expected) => {
  const fetchStub = byUrl({ permissions }, { errors: [{ message: 'Forbidden' }], data: { me: null } });
  vi.stubGlobal('fetch', fetchStub);
  await expect(customerAccess(context)).resolves.toEqual(expected);
  expect(fetchStub).toHaveBeenCalledTimes(1);
  expect(String(fetchStub.mock.calls[0][0])).toBe('https://store.test/tally/v1/info');
});
it.each([
  [['CreateCustomer'], 'active', { create: true, update: false, remove: false }],
  [['CreateCustomer', 'UpdateCustomer'], 'active', { create: true, update: true, remove: false }],
  [['CreateCustomer', 'UpdateCustomer'], 'other', { create: false, update: false, remove: false }],
] as const)('on an older plugin reads customer permissions %s only on the active channel (%s)', async (permissions, id, expected) => {
  const fetchStub = byUrl({ contracts: {} }, { data: { me: { channels: [{ id, permissions }] }, activeChannel: { id: 'active' } } });
  vi.stubGlobal('fetch', fetchStub);
  await expect(customerAccess(context)).resolves.toEqual(expected);
  expect(JSON.parse(fetchStub.mock.calls[1][1]!.body as string).query)
    .toBe('query TillPermissions { me { channels { id permissions } } activeChannel { id } }');
});
it('grants no access when neither /info nor Admin me answers: GraphQL errors, HTTP failures or a rejected fetch', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response(JSON.stringify({ contracts: {} })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ errors: [{ message: 'boom' }] })))
    .mockResolvedValueOnce(new Response('', { status: 500 }))
    .mockResolvedValueOnce(new Response('', { status: 403 }))
    .mockRejectedValue(new TypeError('Failed to fetch')));
  for (let i = 0; i < 3; i++) await expect(customerAccess(context)).resolves.toEqual({ create: false, update: false, remove: false });
});
it('offers only the customer actions both the cashier and the till hold', async () => {
  vi.stubGlobal('fetch', byUrl({ permissions: ['CreateCustomer', 'UpdateCustomer', 'DeleteCustomer'] }));
  await expect(customerAccess(context, ['UpdateCustomer'])).resolves.toEqual({ create: false, update: true, remove: false });
});
it('grants remove only for DeleteCustomer on the active channel', async () => {
  vi.stubGlobal('fetch', byUrl({}, { data: { me: { channels: [{ id: 'active', permissions: ['DeleteCustomer'] }] }, activeChannel: { id: 'active' } } }));
  await expect(customerAccess(context)).resolves.toEqual({ create: false, update: false, remove: true });
  vi.stubGlobal('fetch', byUrl({}, { data: { me: { channels: [{ id: 'other', permissions: ['DeleteCustomer'] }] }, activeChannel: { id: 'active' } } }));
  await expect(customerAccess(context)).resolves.toEqual({ create: false, update: false, remove: false });
});

// A full stored billing address and a different shipping address, as Vendure's customers list answers them.
const billingRaw = { id: 'b1', fullName: 'Ada Lovelace', company: 'Engines Ltd', streetLine1: '12 Engine Row', streetLine2: 'Flat 2', city: 'London',
  province: 'Greater London', postalCode: 'N1 9GU', country: { code: 'GB' }, phoneNumber: '+44 20 7946 0000', defaultBillingAddress: true, defaultShippingAddress: false };
const shippingRaw = { id: 's1', fullName: 'Ada King', company: 'Analytical Works', streetLine1: '1 Dock Road', streetLine2: 'Unit 3', city: 'Bristol',
  province: 'Avon', postalCode: 'BS1 1AA', country: { code: 'GB' }, phoneNumber: '+44 117 496 0000', defaultBillingAddress: false, defaultShippingAddress: true };
type PatchInput = Parameters<typeof updateVendureCustomer>[2];
function storeStub(addresses: Record<string, unknown>[]) {
  const fetchStub = vi.fn<typeof fetch>(async (_url, init) => {
    const { query } = JSON.parse(init!.body as string);
    const name = /^\s*(?:query|mutation) (\w+)/.exec(query)![1];
    const data = name === 'List' ? { customers: { totalItems: 1, items: [{ ...raw, createdAt: '2026-01-01T00:00:00.000Z', addresses }] } }
      : name === 'Addresses' ? { customer: { ...raw, addresses } } : name === 'Create' ? { createCustomer: raw }
      : name === 'CreateAddress' ? { createCustomerAddress: { id: 'n1' } } : { updateCustomerAddress: { id: 'x' } };
    return new Response(JSON.stringify({ data }));
  });
  vi.stubGlobal('fetch', fetchStub);
  return () => fetchStub.mock.calls.map(call => JSON.parse(call[1]!.body as string) as { query: string; variables: Record<string, any> });
}
const writes = (requests: { query: string; variables: Record<string, any> }[]) => requests.filter(request => /^\s*mutation/.test(request.query));
it('round trip: editing only the billing city writes billing whole with only the city changed, and never touches shipping', async () => {
  const requests = storeStub([billingRaw, shippingRaw]);
  const stored = (await readCustomerAddresses(context, row.id))!;
  const edited = addressEditorValue(stored);
  expect(edited.shipping).toEqual(stored.shipping);
  const patch: PatchInput | { error: string } = addressPatch(stored, { ...edited, billing: { ...edited.billing, city: 'Cambridge' } }, englishT);
  expect(patch).toEqual({ billing: { ...stored.billing, city: 'Cambridge' } });
  expect('shipping' in patch).toBe(false);
  await expect(saveCustomer(context, row, values, englishT, { stored, edited: { ...edited, billing: { ...edited.billing, city: 'Cambridge' } } }))
    .resolves.toMatchObject({ customer: { id: row.id } });
  const { id, defaultBillingAddress: _b, defaultShippingAddress: _s, country, ...rest } = billingRaw;
  expect(writes(requests())).toEqual([{ query: expect.stringContaining('updateCustomerAddress'),
    variables: { input: { ...rest, id, countryCode: country.code, city: 'Cambridge' } } }]);
});
it('sends a cleared field as cleared and keeps every other field', () => {
  const stored = { billing: { firstName: 'Ada Lovelace', address1: '12 Engine Row', address2: 'Flat 2', city: 'London', country: 'GB' } };
  const { address2: _cleared, ...billing } = stored.billing;
  expect(addressPatch(stored, { billing }, englishT)).toEqual({ billing: { ...stored.billing, address2: '' } });
});
it('gives a customer with no address a billing address only, and an untouched or empty one none', async () => {
  const billing = { address1: '5 Mill Lane', city: 'Leeds', country: 'GB', email: 'not-stored@example.com' };
  expect(addressPatch({}, { billing }, englishT)).toEqual({ billing: { address1: '5 Mill Lane', city: 'Leeds', country: 'GB' } });
  expect(addressPatch({}, { billing: {} }, englishT)).toEqual({});
  const requests = storeStub([]);
  await expect(saveCustomer(context, null, values, englishT, { stored: {}, edited: { billing } })).resolves.toMatchObject({ customer: { id: row.id } });
  const [create, address, ...more] = writes(requests());
  expect(create.query).toContain('createCustomer(');
  expect(address.variables).toEqual({ customerId: row.id, input: { fullName: '', company: '', streetLine1: '5 Mill Lane', streetLine2: '', city: 'Leeds',
    province: '', postalCode: '', countryCode: 'GB', phoneNumber: '', defaultBillingAddress: true } });
  expect(more).toEqual([]);
});
const addressUnknown = 'The customer was added, but the address may not be saved. Close this customer, then open it from the list to check.';
const forbidden = JSON.stringify({ errors: [{ message: 'Forbidden', extensions: { code: 'FORBIDDEN' } }] });
const signedIn = JSON.stringify({ data: { activeAdministrator: { id: '1' } } });
const saveForbidden = "This till's role can't add or change the store's customers. Ask the store's admin to add the Create customer and Update customer permissions.";
const refusals = [[403, signedIn, saveForbidden], [401, JSON.stringify({ data: { activeAdministrator: null } }), SESSION_ENDED_TEXT]] as const;
const sharedDefault = { ...billingRaw, defaultShippingAddress: true };
const singleRefusal = { error: "The store didn't save this customer: Too busy." };
async function refusingStore(addresses: typeof billingRaw[], mutation: string, probe?: string) {
  const customer = { ...raw, createdAt: row.createdAt, addresses };
  const requests: Parameters<typeof writes>[0] = [];
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (_url, init) => {
    const request = JSON.parse(init!.body as string);
    requests.push(request);
    const query: string = request.query;
    if (query.includes('activeAdministrator')) return new Response(probe);
    if (query.includes(`${mutation}(`)) return new Response(probe ? forbidden : JSON.stringify({ errors: [{ message: 'Too busy' }] }));
    const data = query.includes('query List') ? { customers: { totalItems: 1, items: [customer] } }
      : query.includes('createCustomer(') ? { createCustomer: raw }
      : query.includes('query Addresses') ? { customer } : { createCustomerAddress: { id: 'n1' } };
    return new Response(JSON.stringify({ data }));
  }));
  const stored = (await readCustomerAddresses(context, row.id))!;
  return { stored, mutations: () => writes(requests).map(request => request.query) };
}
it.each(['billing', 'shipping'] as const)('reports a partial save when removing the shared %s flag is refused', async kind => {
  const { stored, mutations } = await refusingStore([sharedDefault], 'updateCustomerAddress');
  const edited = { ...stored, [kind]: { ...stored[kind], city: 'Bath' } };
  await expect(saveCustomer(context, row, values, englishT, { stored, edited })).resolves.toStrictEqual({
    error: 'The store refused a part of this change: Too busy. Another part may be saved. Close this customer and open it again to check.',
    unclear: true,
  });
  expect(mutations()).toStrictEqual([expect.stringContaining('createCustomerAddress('), expect.stringContaining('updateCustomerAddress(')]);
});
it.each(refusals)('marks a shared shipping change as unclear on %i after creating the address', async (_, probe, error) => {
  const { stored, mutations } = await refusingStore([sharedDefault], 'updateCustomerAddress', probe);
  const edited = { ...stored, shipping: { ...stored.shipping, city: 'Bath' } };
  await expect(saveCustomer(context, row, values, englishT, { stored, edited })).resolves.toStrictEqual({ error, unclear: true });
  expect(mutations()).toStrictEqual([expect.stringContaining('createCustomerAddress('), expect.stringContaining('updateCustomerAddress(')]);
});
it('reports a clear refusal when changing a separate shipping address', async () => {
  const { stored, mutations } = await refusingStore([billingRaw, shippingRaw], 'updateCustomerAddress');
  const edited = { ...stored, shipping: { ...stored.shipping, city: 'Bath' } };
  await expect(saveCustomer(context, row, values, englishT, { stored, edited })).resolves.toStrictEqual(singleRefusal);
  expect(mutations()).toStrictEqual([expect.stringContaining('updateCustomerAddress(')]);
});
it('reports a clear refusal when adding the first billing address to a customer with no addresses', async () => {
  const { stored, mutations } = await refusingStore([], 'createCustomerAddress');
  const edited = { billing: { address1: '5 Mill Lane', country: 'GB' } };
  await expect(saveCustomer(context, row, values, englishT, { stored, edited })).resolves.toStrictEqual(singleRefusal);
  expect(mutations()).toStrictEqual([expect.stringContaining('createCustomerAddress(')]);
});
it('reports a clear refusal when changing the only stored billing address', async () => {
  const { stored, mutations } = await refusingStore([billingRaw], 'updateCustomerAddress');
  const edited = { billing: { ...stored.billing, city: 'Bath' } };
  await expect(saveCustomer(context, row, values, englishT, { stored, edited })).resolves.toStrictEqual(singleRefusal);
  expect(mutations()).toStrictEqual([expect.stringContaining('updateCustomerAddress(')]);
});
it('reports a clear refusal when only the last name changes and the shared address stays the same', async () => {
  const { stored, mutations } = await refusingStore([sharedDefault], 'updateCustomer');
  await expect(saveCustomer(context, row, { ...values, lastName: 'King' }, englishT, { stored, edited: stored })).resolves.toStrictEqual(singleRefusal);
  expect(mutations()).toStrictEqual([expect.stringContaining('updateCustomer(')]);
});
it.each(refusals)('marks a change as unclear on %i when the fields precede the refused address', async (_, probe, error) => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customers: { totalItems: 1, items: [raw] } } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customer: raw } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { updateCustomer: { ...raw, lastName: 'King' } } })))
    .mockResolvedValueOnce(new Response(forbidden))
    .mockResolvedValueOnce(new Response(probe)));
  const edited = { billing: { address1: '5 Mill Lane', country: 'GB' } };
  await expect(saveCustomer(context, row, { ...values, lastName: 'King' }, englishT, { stored: {}, edited }))
    .resolves.toStrictEqual({ error, unclear: true });
});
it('reports a 403 without uncertainty for a fields-only change', async () => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customer: raw } })))
    .mockResolvedValueOnce(new Response(forbidden))
    .mockResolvedValueOnce(new Response(signedIn)));
  await expect(saveCustomer(context, row, { ...values, lastName: 'King' }, englishT)).resolves.toStrictEqual({ error: saveForbidden });
});
it.each(['billing', 'shipping'])('reports uncertainty when clearing the shared %s flag is refused after creating the customer', async kind => {
  const { mutations } = await refusingStore([sharedDefault], 'updateCustomerAddress');
  const edited = { [kind]: { address1: '5 Mill Lane', country: 'GB' } };
  await expect(saveCustomer(context, null, values, englishT, { stored: {}, edited })).resolves.toStrictEqual({ error: addressUnknown, unclear: true });
  expect(mutations()).toStrictEqual([expect.stringContaining('createCustomer('), expect.stringContaining('createCustomerAddress('),
    expect.stringContaining('updateCustomerAddress(')]);
});
it.each(refusals)('reports uncertainty on %i when clearing the shared billing flag after creating the customer', async (_, probe) => {
  const { mutations } = await refusingStore([sharedDefault], 'updateCustomerAddress', probe);
  const edited = { billing: { address1: '5 Mill Lane', country: 'GB' } };
  await expect(saveCustomer(context, null, values, englishT, { stored: {}, edited })).resolves.toStrictEqual({ error: addressUnknown, unclear: true });
  expect(mutations()).toStrictEqual([expect.stringContaining('createCustomer('), expect.stringContaining('createCustomerAddress('),
    expect.stringContaining('updateCustomerAddress(')]);
});
const addedWithoutAddress = "The customer was added without the address. Edit the customer to add it. The store didn't save this customer: Too busy.";
it('explains a refused billing change after creating a customer with separate defaults', async () => {
  const { mutations } = await refusingStore([billingRaw, shippingRaw], 'updateCustomerAddress');
  const edited = { billing: { address1: '5 Mill Lane', country: 'GB' } };
  await expect(saveCustomer(context, null, values, englishT, { stored: {}, edited })).resolves.toStrictEqual({ error: addedWithoutAddress, unclear: true });
  expect(mutations()).toStrictEqual([expect.stringContaining('createCustomer('), expect.stringContaining('updateCustomerAddress(')]);
});
it('explains a refused list read after creating the customer and sends no address mutation', async () => {
  const stub = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { createCustomer: { ...raw, id: 'created-7' } } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ errors: [{ message: 'Too busy' }] })));
  vi.stubGlobal('fetch', stub);
  const edited = { billing: { address1: '5 Mill Lane', country: 'GB' } };
  await expect(saveCustomer(context, null, values, englishT, { stored: {}, edited })).resolves.toStrictEqual({ error: addedWithoutAddress, unclear: true });
  expect(stub).toHaveBeenCalledTimes(2);
  expect(JSON.parse(stub.mock.calls[0][1]!.body as string).query).toContain('createCustomer(');
  expect(JSON.parse(stub.mock.calls[1][1]!.body as string).query).toContain('query List');
  expect(JSON.parse(stub.mock.calls[1][1]!.body as string).variables).toStrictEqual({
    options: { filter: { id: { eq: 'created-7' } }, take: 1 },
  });
});
it.each(refusals)('explains a %i on the only address after creating the customer', async (_, probe, reason) => {
  vi.stubGlobal('fetch', vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { createCustomer: raw } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customers: { totalItems: 1, items: [raw] } } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customer: raw } })))
    .mockResolvedValueOnce(new Response(forbidden))
    .mockResolvedValueOnce(new Response(probe)));
  const edited = { billing: { address1: '5 Mill Lane', country: 'GB' } };
  await expect(saveCustomer(context, null, values, englishT, { stored: {}, edited })).resolves.toStrictEqual({
    error: `The customer was added without the address. Edit the customer to add it. ${reason}`, unclear: true });
});
it('reports only address uncertainty on a 403 on the second address after creating the customer', async () => {
  const stub = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { createCustomer: raw } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customers: { totalItems: 1, items: [raw] } } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customer: raw } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { createCustomerAddress: { id: 'a1' } } })))
    .mockResolvedValueOnce(new Response(forbidden))
    .mockResolvedValueOnce(new Response(signedIn));
  vi.stubGlobal('fetch', stub);
  const edited = { billing: { address1: '5 Mill Lane', country: 'GB' }, shipping: { address1: '6 Mill Lane', country: 'GB' } };
  await expect(saveCustomer(context, null, values, englishT, { stored: {}, edited })).resolves.toStrictEqual({ error: addressUnknown, unclear: true });
  expect(stub).toHaveBeenCalledTimes(6);
});
it('reports the create and an unclear address when the store stops answering', async () => {
  const stub = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { createCustomer: raw } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customers: { totalItems: 1, items: [raw] } } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customer: raw } })))
    .mockRejectedValue(new TypeError('Failed to fetch'));
  vi.stubGlobal('fetch', stub);
  const billing = { address1: '5 Mill Lane', city: 'Leeds', country: 'GB' };
  await expect(saveCustomer(context, null, values, englishT, { stored: {}, edited: { billing } })).resolves.toStrictEqual({
    error: addressUnknown, unclear: true });
  expect(JSON.parse(stub.mock.calls[0][1]!.body as string).query).toContain('createCustomer(');
  stub.mockReset()
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { createCustomer: raw } })))
    .mockRejectedValue(new TypeError('Failed to fetch'));
  const keyT = ((key: string) => key) as AppT;
  await expect(saveCustomer(context, null, values, keyT, { stored: {}, edited: { billing } })).resolves.toStrictEqual({
    error: 'vendurepos.customer_edit.address_unknown', unclear: true });
});
it.each([1, 2])('reports a refusal on the last of %i addresses after creating the customer', async count => {
  const stub = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { createCustomer: raw } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customers: { totalItems: 1, items: [raw] } } })))
    .mockResolvedValueOnce(new Response(JSON.stringify({ data: { customer: raw } })));
  if (count === 2) stub.mockResolvedValueOnce(new Response(JSON.stringify({ data: { createCustomerAddress: { id: 'a1' } } })));
  vi.stubGlobal('fetch', stub.mockResolvedValueOnce(new Response(JSON.stringify({ errors: [{ message: 'Bad postcode' }] }))));
  const billing = { address1: '5 Mill Lane', country: 'GB' };
  const edited = count === 1 ? { billing } : { billing, shipping: { ...billing, address1: '6 Mill Lane' } };
  const error = count === 1 ? "The customer was added without the address. Edit the customer to add it. The store didn't save this customer: Bad postcode." : addressUnknown;
  await expect(saveCustomer(context, null, values, englishT, { stored: {}, edited })).resolves.toStrictEqual({ error, unclear: true });
  expect(stub).toHaveBeenCalledTimes(3 + count);
});
it('follows billing for a shipping address shown as Same as billing, and refuses an incomplete or removed address before any request', async () => {
  const shared = { billing: { address1: '12 Engine Row', city: 'London', country: 'GB' }, shipping: { address1: '12 Engine Row', city: 'London', country: 'GB' } };
  const edited = addressEditorValue(shared);
  expect(edited).toEqual({ billing: shared.billing, shipping: undefined });
  const billing = { ...shared.billing, city: 'Cambridge' };
  expect(addressPatch(shared, { ...edited, billing }, englishT)).toEqual({ billing, shipping: billing });
  const fetchStub = vi.fn();
  vi.stubGlobal('fetch', fetchStub);
  for (const target of [row, null]) {
    await expect(saveCustomer(context, target, values, englishT, { stored: target ? shared : {}, edited: { billing: { city: 'Leeds' } } }))
      .resolves.toEqual({ error: 'An address needs its first address line and its country.' });
  }
  await expect(saveCustomer(context, row, values, englishT, { stored: shared, edited: { billing: undefined } })).resolves.toEqual({ error: "The till can't remove a saved address. Change it, or remove it in Vendure." });
  expect(fetchStub).not.toHaveBeenCalled();
});

const config = (Address: { name: string }[]) => new Response(JSON.stringify({ data: { globalSettings: { serverConfig: { customFieldConfig: { Address } } } } }));
it('reads the names of the Address custom fields', async () => {
  const fetchStub = vi.fn<typeof fetch>().mockResolvedValueOnce(config([{ name: 'gateCode' }])).mockResolvedValueOnce(config([]));
  vi.stubGlobal('fetch', fetchStub);
  await expect(readAddressCustomFields(context)).resolves.toEqual(['gateCode']);
  await expect(readAddressCustomFields(context)).resolves.toEqual([]);
  expect(fetchStub.mock.calls[0][0]).toBe('https://store.test/admin-api');
  expect(JSON.parse(fetchStub.mock.calls[0][1]!.body as string).query).toBe(ADDRESS_FIELDS_QUERY);
});
it('the custom-field config read rejects on an HTTP error, a GraphQL error and no connection', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(new Response('', { status: 500 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ errors: [{ message: 'Cannot query field' }] })))
    .mockRejectedValueOnce(new TypeError('Failed to fetch')));
  for (const message of ['HTTP 500', 'Cannot query field', 'Failed to fetch']) await expect(readAddressCustomFields(context)).rejects.toThrow(message);
});
it('re-reads the addresses before an address write, and writes nothing when they changed or the read fails', async () => {
  const live = [billingRaw, shippingRaw];
  const requests = storeStub(live);
  const stored = (await readCustomerAddresses(context, row.id))!;
  const edited = { ...addressEditorValue(stored), billing: { ...stored.billing, city: 'Cambridge' } };
  await expect(saveCustomer(context, row, values, englishT, { stored, edited })).resolves.toMatchObject({ customer: { id: row.id } });
  expect(requests().filter(request => /^\s*query List\b/.test(request.query))).toHaveLength(2);
  expect(writes(requests())).toHaveLength(1);
  live[0] = { ...billingRaw, city: 'Oxford' };
  const before = requests().length;
  await expect(saveCustomer(context, row, { ...values, lastName: 'King' }, englishT, { stored, edited })).resolves.toEqual({ error: "This customer's addresses changed in Vendure. Close the sheet and open it again." });
  expect(writes(requests().slice(before))).toEqual([]);
  const failing = vi.fn().mockResolvedValue(new Response('', { status: 500 }));
  vi.stubGlobal('fetch', failing);
  await expect(saveCustomer(context, row, values, englishT, { stored, edited })).resolves.toEqual({ error: "This customer's addresses changed in Vendure. Close the sheet and open it again." });
  expect(failing).toHaveBeenCalledTimes(1);
});
const inputOf = (address: typeof billingRaw) => {
  const { id: _id, defaultBillingAddress: _b, defaultShippingAddress: _s, country, ...rest } = address;
  return { ...rest, countryCode: country.code };
};
it('round trip: a shipping-only edit writes shipping whole and never sends billing', async () => {
  const requests = storeStub([billingRaw, shippingRaw]);
  const stored = (await readCustomerAddresses(context, row.id))!;
  const edited = addressEditorValue(stored);
  await expect(saveCustomer(context, row, values, englishT, { stored, edited: { ...edited, shipping: { ...edited.shipping, city: 'Bath' } } }))
    .resolves.toMatchObject({ customer: { id: row.id } });
  expect(writes(requests())).toEqual([{ query: expect.stringContaining('updateCustomerAddress'),
    variables: { input: { id: shippingRaw.id, ...inputOf(shippingRaw), city: 'Bath' } } }]);
});
it('round trip: one shared address with billing edited and shipping Same as billing keeps every stored input but the city', async () => {
  const sharedRaw = { ...billingRaw, defaultShippingAddress: true };
  const requests = storeStub([sharedRaw]);
  const stored = (await readCustomerAddresses(context, row.id))!;
  const edited = addressEditorValue(stored);
  expect(edited.shipping).toBeUndefined();
  await expect(saveCustomer(context, row, values, englishT, { stored, edited: { ...edited, billing: { ...edited.billing, city: 'Cambridge' } } }))
    .resolves.toMatchObject({ customer: { id: row.id } });
  const inputs = { ...inputOf(sharedRaw), city: 'Cambridge' };
  // connector-vendure: billing moves to a new address, the shared one loses its billing flag, then takes the shipping write.
  expect(writes(requests())).toEqual([
    { query: expect.stringContaining('createCustomerAddress'), variables: { customerId: row.id, input: { ...inputs, defaultBillingAddress: true } } },
    { query: expect.stringContaining('updateCustomerAddress'), variables: { input: { id: sharedRaw.id, defaultBillingAddress: false } } },
    { query: expect.stringContaining('updateCustomerAddress'), variables: { input: { id: sharedRaw.id, ...inputs } } },
  ]);
});
it('round trip: a cleared field goes through the connector as cleared, the rest as stored', async () => {
  const requests = storeStub([billingRaw, shippingRaw]);
  const stored = (await readCustomerAddresses(context, row.id))!;
  const edited = addressEditorValue(stored);
  await expect(saveCustomer(context, row, values, englishT, { stored, edited: { ...edited, billing: { ...edited.billing, address2: '' } } }))
    .resolves.toMatchObject({ customer: { id: row.id } });
  expect(writes(requests())).toEqual([{ query: expect.stringContaining('updateCustomerAddress'),
    variables: { input: { id: billingRaw.id, ...inputOf(billingRaw), streetLine2: '' } } }]);
});

// app#1476: the hook rendered for real, against a store that answers only when told to.
type Call = { url: string; query: string; signal?: AbortSignal | null; answered?: true; answer(body: unknown): Promise<void> };
let calls: Call[];
let root: { render(node: unknown): void; unmount(): void } | undefined;
const step = (run: () => void, ms = 0) => act(async () => { run(); await vi.advanceTimersByTimeAsync(ms); });
const wait = (ms: number) => step(() => {}, ms);
const leave = () => step(() => root!.unmount());
/** The requests to that store that are neither answered nor ended. */
const stillOpen = (store: { url: string }) => calls.filter(call => call.url.startsWith(store.url) && !call.answered && !call.signal?.aborted);
function startSilentStore() {
  calls = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', (url: string, { signal, body }: RequestInit) => new Promise((resolve, reject) => {
    const stop = () => reject(signal?.reason);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop);
    const call: Call = { url, query: body ? JSON.parse(body as string).query : '', signal, answer: data => step(() => { call.answered = true; resolve({ ok: true, status: 200, json: async () => data }); }) };
    calls.push(call);
  }));
  root = createRoot(document.createElement('div'));
}
afterEach(() => { if (root) act(() => root!.unmount()); root = undefined; vi.useRealTimers(); });
const storeA = { url: 'https://a.test', token: 'a' } as Session, storeB = { url: 'https://b.test', token: 'b' } as Session;
let access: ReturnType<typeof useCustomerAccess>;
function Probe({ session }: { session: Session }) { access = useCustomerAccess(session); return null; }
const show = (session: Session) => step(() => root!.render(createElement(Probe, { session })));

it('both customer access reads end with their session and on unmount', async () => {
  startSilentStore();
  await show(storeA);
  expect(stillOpen(storeA)).toHaveLength(1);
  // An older plugin names no permissions, so the till asks Admin me.
  await calls[0].answer({ contracts: {} });
  expect(stillOpen(storeA)).toHaveLength(1);
  await show(storeB);
  expect(stillOpen(storeA)).toHaveLength(0);
  expect(stillOpen(storeB)).toHaveLength(1);
  await leave();
  expect(stillOpen(storeB)).toHaveLength(0);
});

it('a slow store keeps its customer buttons: an answer after 11 seconds still counts', async () => {
  startSilentStore();
  await show(storeA);
  await wait(11_000);
  expect(access).toEqual({ create: false, update: false, remove: false });
  await calls[0].answer({ permissions: ['CreateCustomer', 'UpdateCustomer'] });
  expect(access).toEqual({ create: true, update: true, remove: false });
});

// app#1497: the address reads of the customer sheet.
let addresses: ReturnType<typeof useCustomerAddresses>;
function Sheet({ session, open, customerId }: { session: Session; open: boolean; customerId: string | null }) {
  addresses = useCustomerAddresses(session, open, customerId, 0);
  return null;
}
const sheet = (session: Session, open: boolean, customerId: string | null = row.id) => step(() => root!.render(createElement(Sheet, { session, open, customerId })));
const queryName = (call: Call) => call.query.match(/^\s*query (\w+)/)![1];
const openQueries = (store: Session) => stillOpen(store).map(queryName).sort();
const answerQuery = (store: Session, name: string, data: unknown) => stillOpen(store).find(call => queryName(call) === name)!.answer({ data });
const answerSheet = async (store: Session) => {
  await answerQuery(store, 'List', { customers: { items: [{ ...raw, addresses: [billingRaw] }], totalItems: 1 } });
  await answerQuery(store, 'Countries', { countries: { items: [{ code: 'DE', name: 'Germany' }] } });
};
const noCustomFields = { globalSettings: { serverConfig: { customFieldConfig: { Address: [] } } } };
const germany = [{ value: 'DE', label: 'Germany' }];

it('closing the customer sheet ends its own two reads, and the next sheet still gets the shared one', async () => {
  startSilentStore();
  const store = { url: 'https://shared.test', token: 's' } as Session;
  await sheet(store, true);
  expect(openQueries(store)).toEqual(['AddressCustomFields', 'Countries', 'List']);
  await sheet(store, false);
  expect(openQueries(store)).toEqual(['AddressCustomFields']);
  await sheet(store, true, 'c2');
  // Five requests in all: the second sheet did not ask for the custom fields again.
  expect(calls).toHaveLength(5);
  await answerSheet(store);
  expect(addresses).toEqual({ stored: null });
  await answerQuery(store, 'AddressCustomFields', noCustomFields);
  expect(addresses.countries).toEqual(germany);
  expect(addresses.stored?.billing?.city).toBe(billingRaw.city);
});

it('the customer sheet reads, the shared one too, end after 10 seconds, and the next sheet asks again', async () => {
  startSilentStore();
  const store = { url: 'https://slow.test', token: 's' } as Session;
  await sheet(store, true);
  await wait(9_999);
  expect(openQueries(store)).toEqual(['AddressCustomFields', 'Countries', 'List']);
  await wait(1);
  expect(openQueries(store)).toEqual([]);
  await sheet(store, false);
  await sheet(store, true);
  expect(openQueries(store)).toEqual(['AddressCustomFields', 'Countries', 'List']);
  await answerSheet(store);
  await answerQuery(store, 'AddressCustomFields', noCustomFields);
  expect(addresses.countries).toEqual(germany);
});

// app#1502: a store that did not answer is not a store that keeps extra address fields.
const failQuery = (store: Session, name: string) => stillOpen(store).find(call => queryName(call) === name)!.answer({ errors: [{ message: 'Refused' }] });
const newStore = () => ({ url: 'https://unread.test', token: 's' }) as Session;

it('address settings that cannot be read lock the addresses as unread, not as kept in Vendure', async () => {
  startSilentStore();
  const store = newStore();
  await sheet(store, true);
  await answerSheet(store);
  await failQuery(store, 'AddressCustomFields');
  expect(addresses).toEqual({ stored: null, unread: true });
});

it('address settings that cannot be read lock the addresses of a new customer as unread too', async () => {
  startSilentStore();
  const store = newStore();
  await sheet(store, true, null);
  expect(openQueries(store)).toEqual(['AddressCustomFields', 'Countries']);
  await answerQuery(store, 'Countries', { countries: { items: [] } });
  await failQuery(store, 'AddressCustomFields');
  expect(addresses).toEqual({ stored: null, unread: true });
});

it('address settings with one field lock the addresses as kept in Vendure, not as unread', async () => {
  startSilentStore();
  const store = newStore();
  await sheet(store, true);
  await answerSheet(store);
  await answerQuery(store, 'AddressCustomFields', { globalSettings: { serverConfig: { customFieldConfig: { Address: [{ name: 'gateCode' }] } } } });
  expect(addresses).toEqual({ stored: null, inVendure: true });
});

it("a customer's addresses that cannot be read are unread", async () => {
  startSilentStore();
  const store = newStore();
  await sheet(store, true);
  await answerQuery(store, 'AddressCustomFields', noCustomFields);
  await answerQuery(store, 'Countries', { countries: { items: [] } });
  expect(addresses).toEqual({ stored: null });
  await failQuery(store, 'List');
  expect(addresses).toEqual({ stored: null, unread: true });
});

it('addresses are unread after ten seconds without an answer', async () => {
  startSilentStore();
  await sheet(newStore(), true);
  await wait(9_999);
  expect(addresses).toEqual({ stored: null });
  await wait(1);
  expect(addresses).toEqual({ stored: null, unread: true });
});

it('a sheet closed before its reads end says nothing about its addresses', async () => {
  startSilentStore();
  const store = newStore();
  await sheet(store, true);
  await wait(5_000);
  await sheet(store, false);
  expect(addresses).toEqual({ stored: null });
  await wait(5_000);
  expect(openQueries(store)).toEqual([]);
  expect(addresses).toEqual({ stored: null });
});

it('the address editor still comes, without a list, when only the countries cannot be read', async () => {
  startSilentStore();
  const store = newStore();
  await sheet(store, true);
  await failQuery(store, 'Countries');
  await answerQuery(store, 'List', { customers: { items: [{ ...raw, addresses: [billingRaw] }], totalItems: 1 } });
  await answerQuery(store, 'AddressCustomFields', noCustomFields);
  expect(addresses.stored?.billing?.city).toBe(billingRaw.city);
  expect(addresses.countries).toBeUndefined();
  expect(addresses.unread).toBeUndefined();
});
