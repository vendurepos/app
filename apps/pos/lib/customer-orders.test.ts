import { afterEach, expect, it, vi } from 'vitest';
import { CUSTOMER_ORDERS_TAKE, loadCustomerOrders } from './customer-orders';
import { englishT } from './__fixtures__/app-t-en';
import type { Session } from './session';

const session = { url: 'https://shop.example.com', email: 'till@example.com', token: 'test-token', moneyPrecision: 2, settings: { currency: 'JPY' }, stock: { trackInventory: true, outOfStockThreshold: 0 } } as Session;
afterEach(() => vi.unstubAllGlobals());

it.each([2, 9])('loadCustomerOrders converts JPY or reports unreadable amounts at precision %i', async moneyPrecision => {
  const items = [{ id: '7', code: 'ABC7', currencyCode: 'JPY', totalWithTax: 123400 }];
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ data: { customer: { orders: { items, totalItems: 1 } } } })));
  const result = await loadCustomerOrders({ ...session, moneyPrecision }, 'c1', englishT);
  if (moneyPrecision === 2) expect(result).toEqual({ orders: [{ ...items[0], totalWithTax: 1234 }] });
  else expect(result).toEqual({ notice: { text: "This store's order amounts can't be read, so they aren't shown.", retry: false } });
});

it("loadCustomerOrders reads that customer's 5 newest orders and returns the items", async () => {
  const items = [{ id: '7', code: 'ABC7' }, { id: '3', code: 'ABC3' }];
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ data: { customer: { orders: { items, totalItems: 2 } } } }));
  vi.stubGlobal('fetch', fetch);
  expect(await loadCustomerOrders(session, 'c1', englishT)).toEqual({ orders: items });
  expect(CUSTOMER_ORDERS_TAKE).toBe(5);
  expect(fetch).toHaveBeenCalledOnce();
  const { variables } = JSON.parse(fetch.mock.calls[0][1].body);
  expect(variables.customerId).toBe('c1');
  expect(variables.options).toMatchObject({ skip: 0, take: 5, sort: { orderPlacedAt: 'DESC', id: 'DESC' } });
});

it('loadCustomerOrders answers a 403 with the forbidden notice', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({}, { status: 403 })));
  expect(await loadCustomerOrders(session, 'c1', englishT)).toEqual({ notice: { text: "This till can't read the store's orders: its role lacks the Read order permission. Ask the store's admin to add it.", retry: false } });
});

it('loadCustomerOrders answers a network error with the failed notice and a retry', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValueOnce(new TypeError('Failed to fetch')));
  expect(await loadCustomerOrders(session, 'c1', englishT)).toEqual({ notice: { text: "Can't load the store's orders.", retry: true } });
});
