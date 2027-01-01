// @vitest-environment happy-dom
import type { SyncContext } from '@tallyui/core';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { CUSTOMER_FIELD_CONFIG_QUERY, CUSTOMER_FIELD_EMPTY, customerFieldDefs, customerFieldsQuery, customerFieldValue, readCustomerFields, useCustomerFields, type CustomerFieldDef } from './customer-fields';
import type { Session } from './session';

const context: SyncContext = {
  connectorId: 'vendure', baseUrl: 'https://shop.example.com',
  headers: { Authorization: 'Bearer test-token' }, signal: new AbortController().signal,
};
const defs: CustomerFieldDef[] = [
  { name: 'taxId', label: 'Tax ID', type: 'string', list: false },
  { name: 'wholesale', label: 'Wholesale', type: 'boolean', list: false },
];
const config = { data: { globalSettings: { serverConfig: { entityCustomFields: [{ entityName: 'Customer',
  customFields: defs.map(def => ({ ...def, label: [{ languageCode: 'en', value: def.label }] })),
}] } } } };
afterEach(() => vi.unstubAllGlobals());

it('customerFieldDefs selects the Order entity when asked', () => {
  expect(customerFieldDefs([...config.data.globalSettings.serverConfig.entityCustomFields,
    { entityName: 'Order', customFields: [{ name: 'poNumber', type: 'string', list: false }] },
  ], [], 'Order')).toEqual([{ name: 'poNumber', label: 'poNumber', type: 'string', list: false }]);
});

it('customerFieldDefs keeps Customer fields in order, excludes internal, relation, struct and invalid names, and selects labels', () => {
  expect(customerFieldDefs([
    { entityName: 'ProductVariant', customFields: [{ name: 'barcode', type: 'string', list: false }] },
    { entityName: 'Customer', customFields: [
      { name: 'taxId', type: 'string', list: false, label: [{ languageCode: 'de', value: 'Steuer-ID' }, { languageCode: 'en', value: 'Tax ID' }] },
      { name: 'hidden', type: 'string', list: false, internal: true },
      { name: 'relation', type: 'relation', list: false },
      { name: 'struct', type: 'struct', list: false },
      { name: 'bad-name', type: 'string', list: false },
      { name: 'notes', type: 'text', list: true, label: [{ languageCode: 'de', value: 'Notizen' }] },
      { name: '_code2', type: 'int', list: false },
    ] },
  ], [])).toEqual([defs[0], { name: 'notes', label: 'Notizen', type: 'text', list: true }, { name: '_code2', label: '_code2', type: 'int', list: false }]);
  expect(customerFieldDefs([{ entityName: 'Product', customFields: [{ name: 'code', type: 'string', list: false }] }], [])).toEqual([]);
});

it('customerFieldDefs leaves out a field gated by a permission the role lacks; any one listed permission is enough', () => {
  const entities = [{ entityName: 'Customer', customFields: [
    { name: 'open', type: 'string', list: false },
    { name: 'empty', type: 'string', list: false, requiresPermission: [] },
    { name: 'nulled', type: 'string', list: false, requiresPermission: null },
    { name: 'anyOf', type: 'string', list: false, requiresPermission: ['SuperAdmin', 'ReadCustomer'] },
    { name: 'gated', type: 'string', list: false, requiresPermission: ['SuperAdmin'] },
  ] }];
  expect(customerFieldDefs(entities, ['ReadCustomer']).map(def => def.name)).toEqual(['open', 'empty', 'nulled', 'anyOf']);
  expect(customerFieldDefs(entities, null).map(def => def.name)).toEqual(['open', 'empty', 'nulled', 'anyOf', 'gated']);
});

it('customerFieldValue formats strings, numbers, booleans, dates, lists and empty values', () => {
  expect(customerFieldValue(defs[0], 'GB1', 'en-GB')).toBe('GB1');
  expect(customerFieldValue({ ...defs[0], type: 'int' }, 42, 'en-GB')).toBe('42');
  expect(customerFieldValue({ ...defs[0], type: 'float' }, 1.5, 'en-GB')).toBe('1.5');
  expect(customerFieldValue(defs[1], true, 'en-GB')).toBe('Yes');
  expect(customerFieldValue(defs[1], false, 'en-GB')).toBe('No');
  const date = '2026-10-15T12:00:00.000Z';
  expect(customerFieldValue({ ...defs[0], type: 'datetime' }, date, 'en-GB')).toBe('15 Oct 2026');
  expect(customerFieldValue({ ...defs[0], list: true }, ['a', 'b'], 'en-GB')).toBe('a, b');
  expect(CUSTOMER_FIELD_EMPTY).toBe('—');
  for (const raw of [null, undefined, '', []]) expect(customerFieldValue(defs[0], raw, 'en-GB')).toBe('—');
});

it('customerFieldValue formats a datetime in the locale it is given', () => {
  const def = { ...defs[0], type: 'datetime' };
  const date = '2026-10-15T12:00:00.000Z';
  expect(customerFieldValue(def, date, 'en-GB')).toBe('15 Oct 2026');
  expect(customerFieldValue(def, date, 'en-US')).toBe('Oct 15, 2026');
  expect(customerFieldValue({ ...def, list: true }, [date, date], 'en-US')).toBe('Oct 15, 2026, Oct 15, 2026');
});

it('customerFieldsQuery selects exactly the two configured fields', () => {
  expect(customerFieldsQuery(defs)).toBe('query CustomerCustomFields($id: ID!) { customer(id: $id) { id customFields { taxId wholesale } } }');
});

it('readCustomerFields POSTs the config and customer queries and returns rows in config order', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(config))
    .mockResolvedValueOnce(Response.json({ data: { customer: { id: 'c1', customFields: { wholesale: true, taxId: 'GB1' } } } }));
  vi.stubGlobal('fetch', fetch);
  expect(await readCustomerFields(context, 'c1', 'en-GB')).toEqual([
    { name: 'taxId', label: 'Tax ID', value: 'GB1' }, { name: 'wholesale', label: 'Wholesale', value: 'Yes' },
  ]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch).toHaveBeenNthCalledWith(1, `${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
    body: JSON.stringify({ query: CUSTOMER_FIELD_CONFIG_QUERY }),
  });
  expect(fetch).toHaveBeenNthCalledWith(2, `${context.baseUrl}/admin-api`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal,
    body: JSON.stringify({ query: customerFieldsQuery(defs), variables: { id: 'c1' } }),
  });
});

it('readCustomerFields formats datetime fields in the locale it is given', async () => {
  const dateConfig = { data: { globalSettings: { serverConfig: { entityCustomFields: [{ entityName: 'Customer', customFields: [
    { name: 'since', type: 'datetime', list: false, label: [{ languageCode: 'en', value: 'Since' }] },
  ] }] } } } };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(dateConfig))
    .mockResolvedValueOnce(Response.json({ data: { customer: { id: 'c1', customFields: { since: '2026-10-15T12:00:00.000Z' } } } }));
  vi.stubGlobal('fetch', fetch);
  expect(await readCustomerFields(context, 'c1', 'en-US')).toEqual([{ name: 'since', label: 'Since', value: 'Oct 15, 2026' }]);
});

it('readCustomerFields returns no rows after one fetch when there are no Customer fields', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: { globalSettings: { serverConfig: { entityCustomFields: [] } } } }));
  vi.stubGlobal('fetch', fetch);
  expect(await readCustomerFields(context, 'c1', 'en-GB')).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

const gatedConfig = { data: { globalSettings: { serverConfig: { entityCustomFields: [{ entityName: 'Customer', customFields: [
  { name: 'taxId', type: 'string', list: false, requiresPermission: ['SuperAdmin'] },
] }] } } } };

it('readCustomerFields reads the till\'s permissions from /tally/v1/info only when a field is gated, and leaves out a field the role lacks', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(gatedConfig)).mockResolvedValueOnce(Response.json({ permissions: ['ReadCustomer'] }));
  vi.stubGlobal('fetch', fetch);
  expect(await readCustomerFields(context, 'c1', 'en-GB')).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1][0]).toBe('https://shop.example.com/tally/v1/info');
  expect(fetch.mock.calls[1][1]).toEqual({ headers: context.headers, signal: context.signal });
});

it('leaves out a field the till can read but the chosen cashier cannot', async () => {
  const secretConfig = { data: { globalSettings: { serverConfig: { entityCustomFields: [{ entityName: 'Customer', customFields: [
    { name: 'secret', type: 'string', list: false, requiresPermission: ['ReadSecret'] },
  ] }] } } } };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(secretConfig)).mockResolvedValueOnce(Response.json({ permissions: ['ReadSecret'] }))
    .mockResolvedValueOnce(Response.json({ data: { customer: { id: 'c1', customFields: { secret: 'classified' } } } }));
  vi.stubGlobal('fetch', fetch);
  expect(await readCustomerFields(context, 'c1', 'en', ['TallyPosSell'])).toEqual([]);
});

it('readCustomerFields keeps a gated field the device-key till\'s role reads by /tally/v1/info', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(gatedConfig)).mockResolvedValueOnce(Response.json({ permissions: ['SuperAdmin'] }))
    .mockResolvedValueOnce(Response.json({ data: { customer: { id: 'c1', customFields: { taxId: 'GB1' } } } }));
  vi.stubGlobal('fetch', fetch);
  expect(await readCustomerFields(context, 'c1', 'en-GB')).toEqual([{ name: 'taxId', label: 'taxId', value: 'GB1' }]);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('readCustomerFields on a plugin older than #487 reads the active channel\'s permissions from Admin me', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(gatedConfig)).mockResolvedValueOnce(Response.json({ contracts: {} }))
    .mockResolvedValueOnce(Response.json({ data: {
      me: { channels: [{ id: '1', permissions: ['SuperAdmin'] }, { id: '2', permissions: ['ReadCustomer'] }] }, activeChannel: { id: '2' },
    } }));
  vi.stubGlobal('fetch', fetch);
  expect(await readCustomerFields(context, 'c1', 'en-GB')).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(fetch.mock.calls[2][1].body).toBe(JSON.stringify({ query: 'query TillPermissions { me { channels { id permissions } } activeChannel { id } }' }));
});

it('readCustomerFields keeps a gated field when the till\'s permissions cannot be read, as on a device-key till on an older plugin', async () => {
  const values = () => Response.json({ data: { customer: { id: 'c1', customFields: { taxId: 'GB1' } } } });
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(gatedConfig)).mockResolvedValueOnce(Response.json({ contracts: {} }))
    .mockResolvedValueOnce(Response.json({ data: { me: null, activeChannel: { id: '1' } },
      errors: [{ message: 'You are not currently authorized to perform this action', path: ['me'] }] }))
    .mockResolvedValueOnce(values());
  vi.stubGlobal('fetch', fetch);
  expect(await readCustomerFields(context, 'c1', 'en-GB')).toEqual([{ name: 'taxId', label: 'taxId', value: 'GB1' }]);
  expect(fetch).toHaveBeenCalledTimes(4);
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(gatedConfig)).mockResolvedValueOnce(Response.json({}, { status: 500 }))
    .mockResolvedValueOnce(Response.json({}, { status: 403 })).mockResolvedValueOnce(values()));
  expect(await readCustomerFields(context, 'c1', 'en-GB')).toEqual([{ name: 'taxId', label: 'taxId', value: 'GB1' }]);
});

it('readCustomerFields returns null for an absent customer', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json(config)).mockResolvedValueOnce(Response.json({ data: { customer: null } })));
  expect(await readCustomerFields(context, 'unknown', 'en-GB')).toBeNull();
});

it('readCustomerFields rejects GraphQL errors and HTTP 403', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ errors: [{ message: 'Forbidden' }, { message: 'Second error' }] }))
    .mockResolvedValueOnce(Response.json({}, { status: 403 })));
  await expect(readCustomerFields(context, 'c1', 'en-GB')).rejects.toThrow('Forbidden');
  await expect(readCustomerFields(context, 'c1', 'en-GB')).rejects.toThrow('HTTP 403');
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
function Probe({ session, id }: { session: Session; id: string }) { useCustomerFields(session, id, 'en-GB'); return null; }
const show = (session: Session, id: string) => step(() => root!.render(createElement(Probe, { session, id })));

it('both field reads end with their customer, their session and the sheet', async () => {
  startSilentStore();
  await show(storeA, 'c1');
  expect(stillOpen(storeA)).toHaveLength(1);
  await show(storeA, 'c2');
  expect(calls.map(call => call.signal?.aborted)).toEqual([true, false]);
  // The store's field list answers, so the customer's values are asked for.
  await calls[1].answer(config);
  expect(stillOpen(storeA)).toHaveLength(1);
  await show(storeB, 'c2');
  expect(stillOpen(storeA)).toHaveLength(0);
  expect(stillOpen(storeB)).toHaveLength(1);
  await leave();
  expect(stillOpen(storeB)).toHaveLength(0);
});
