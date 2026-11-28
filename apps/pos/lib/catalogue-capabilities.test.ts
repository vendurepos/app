import { createVendureConnector } from '@tallyui/connector-vendure';
import { ConnectorUnauthorizedError, type SyncContext } from '@tallyui/core';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { catalogueConnector } from './catalogue';
import type { Session } from './session';

vi.mock('./storage', () => ({ createStorage: () => getRxStorageMemory() }));

const session: Session = {
  url: 'https://shop.example.com', email: 'till@example.com', token: 'session-token', channelToken: 'channel-token',
  settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 0 } },
  stock: { trackInventory: false, outOfStockThreshold: 0 },
};
const context: SyncContext = { connectorId: 'vendure', baseUrl: 'https://shop.example.com', headers: { Authorization: 'Bearer session-token' }, signal: new AbortController().signal };
const INFO = {
  contracts: { 'order.create': [1, 10, 11], 'order.refund': [1], register: [1] },
  taxRounding: { granularity: 'per_rate_group_items', mode: 'half_up' },
  coupons: true,
};
const fetchMock = vi.fn<typeof fetch>();
const read = () => catalogueConnector(session).capabilities!(context);

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("catalogueConnector capabilities (connector-vendure's /info read)", () => {
  it('D1: reads /info once and passes through advertised cash rounding and charge tax mode', async () => {
    fetchMock.mockResolvedValue(Response.json({ ...INFO, cashRounding: { v: 1 }, chargeTaxMode: { v: 1 } }));
    expect(await read()).toMatchObject({ orderCreate: 11, orderRefund: 1, register: 1, coupons: true, cashRounding: true, chargeTaxMode: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://shop.example.com/tally/v1/info');
    expect(init).toMatchObject({ method: 'GET', headers: context.headers, signal: context.signal });
  });

  it('D2: omits cash rounding and charge tax mode when not advertised', async () => {
    fetchMock.mockResolvedValue(Response.json(INFO));
    const capabilities = await read();
    expect(capabilities).not.toHaveProperty('cashRounding');
    expect(capabilities).not.toHaveProperty('chargeTaxMode');
    expect(capabilities).toMatchObject({ orderCreate: 11 });
  });

  it.each([
    ['both true', { taxExempt: true, taxExemptCoupons: true }],
    ['taxExempt true, taxExemptCoupons false', { taxExempt: true, taxExemptCoupons: false }],
    ['taxExempt true alone', { taxExempt: true }],
  ] as const)('D3: removes the tax-exempt keys when /info sends %s', async (_, taxKeys) => {
    const body = { ...INFO, ...taxKeys, cashRounding: { v: 1 } };
    fetchMock.mockImplementation(async () => Response.json(body));
    const capabilities = await read();
    expect(capabilities).not.toHaveProperty('taxExempt');
    expect(capabilities).not.toHaveProperty('taxExemptCoupons');
    expect(capabilities).toMatchObject({ cashRounding: true, orderCreate: 11, coupons: true });
    const plain = await createVendureConnector({}).capabilities!(context);
    expect(plain).toMatchObject({ taxExempt: true });
    const { taxExempt: _taxExempt, taxExemptCoupons: _taxExemptCoupons, ...rest } = plain!;
    expect(capabilities).toEqual(rest);
  });

  it.each([
    ['HTTP 500', () => Promise.resolve(new Response(null, { status: 500 }))],
    ['network failure', () => Promise.reject(new TypeError('Network request failed'))],
  ] as const)('D4: returns undefined on %s', async (_, fetchResult) => {
    fetchMock.mockImplementation(fetchResult);
    expect(await read()).toBeUndefined();
  });

  it('D5: a 404 advertises only order.create 1', async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 404 }));
    expect(await read()).toEqual({ orderCreate: 1 });
  });

  it('D6: a 401 from a signed-out session propagates the unauthorized error', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ data: { activeAdministrator: null } }));
    await expect(read()).rejects.toBeInstanceOf(ConnectorUnauthorizedError);
  });

  it('keeps every other connector member as the connector built it', () => {
    const plain = createVendureConnector({});
    const wrapped = catalogueConnector(session);
    expect(Object.keys(wrapped).sort()).toEqual(Object.keys(plain).sort());
    expect(wrapped.auth).toBe(plain.auth);
    expect(wrapped.discountsAreTaxedRows).toBe(true);
    expect(wrapped.capabilities).not.toBe(plain.capabilities);
  });
});
