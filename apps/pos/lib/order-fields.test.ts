import type { SyncContext } from '@tallyui/core';
import { afterEach, expect, it, vi } from 'vitest';
import { orderFieldsQuery, readOrderFields } from './order-fields';

const context: SyncContext = { connectorId: 'vendure', baseUrl: 'https://shop.example.com', headers: {} };
const defs = [
  { name: 'poNumber', label: 'PO number', type: 'string', list: false },
  { name: 'gift', label: 'Gift', type: 'boolean', list: false },
];
const query = 'query OrderCustomFields($id: ID!) { order(id: $id) { id customFields { poNumber gift } } }';
const config = (customFields: unknown[]) => Response.json({ data: { globalSettings: { serverConfig: {
  entityCustomFields: [{ entityName: 'Order', customFields }],
} } } });
afterEach(() => vi.unstubAllGlobals());

it('orderFieldsQuery requests the selected fields by order id', () => {
  expect(orderFieldsQuery(defs)).toBe(query);
});

it('excludes tally, internal and permission-gated fields from the query and drops empty values but keeps false', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(config([
    ...defs.map(def => ({ ...def, label: [{ languageCode: 'en', value: def.label }] })),
    { name: 'tallyClientOrderId', type: 'string', list: false },
    { name: 'secret', type: 'string', list: false, internal: true },
    { name: 'creditNote', type: 'string', list: false, requiresPermission: ['SuperAdmin'] },
    { name: 'invoice', type: 'string', list: false, requiresPermission: ['ReadInvoice'] },
  ])).mockResolvedValueOnce(Response.json({ permissions: ['ReadInvoice'] }))
    .mockResolvedValueOnce(Response.json({ data: { order: { id: '2', customFields: { poNumber: null, gift: false } } } }));
  vi.stubGlobal('fetch', fetch);
  expect(await readOrderFields(context, '2', 'en-GB', ['ReadOrder'])).toEqual([{ name: 'gift', label: 'Gift', value: 'No' }]);
  expect(JSON.parse(fetch.mock.calls[2][1].body)).toEqual({ query, variables: { id: '2' } });
});

it('does not request the order when no store field remains', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(config([{ name: 'tallySaleAt', type: 'datetime', list: false }]));
  vi.stubGlobal('fetch', fetch);
  expect(await readOrderFields(context, '2', 'en-GB')).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('returns no fields for a missing order', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(config([{ name: 'poNumber', type: 'string', list: false }]))
    .mockResolvedValueOnce(Response.json({ data: { order: null } })));
  expect(await readOrderFields(context, 'unknown', 'en-GB')).toEqual([]);
});
