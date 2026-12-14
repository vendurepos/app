import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Session } from './session';
import { keepKnownAnswer, readCashierCheckAdvertised } from './use-cashier-check';

const device: Session = {
  kind: 'api-key', apiKey: 'device-key', url: 'https://shop.example', channelToken: 'shop', email: '', token: '',
  settings: { currency: 'GBP', pricesIncludeTax: true, taxRatesPpm: { default: 0 } }, stock: { trackInventory: true, outOfStockThreshold: 0 },
};
const fetch = vi.fn<typeof globalThis.fetch>();
beforeEach(() => vi.stubGlobal('fetch', fetch.mockReset()));
afterEach(() => { vi.unstubAllGlobals(); });

it('does not request info for a password session', async () => {
  expect(await readCashierCheckAdvertised({ ...device, kind: 'password' })).toBe(false);
  expect(fetch).not.toHaveBeenCalled();
});

it('reads the advertised capability with the device and channel headers', async () => {
  const { signal } = new AbortController();
  fetch.mockResolvedValue(Response.json({ cashierCheck: { v: 1 } }));
  expect(await readCashierCheckAdvertised(device, signal)).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledWith(`${device.url}/tally/v1/info`, {
    headers: { 'vendure-api-key': 'device-key', 'vendure-token': 'shop' }, signal,
  });
});

it.each([
  ['missing capability', Response.json({})],
  ['500', Response.json({ cashierCheck: { v: 1 } }, { status: 500 })],
  ['invalid JSON', new Response('not json')],
] as const)('returns false for %s', async (_label, response) => {
  fetch.mockResolvedValue(response);
  expect(await readCashierCheckAdvertised(device)).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('returns null (unknown) without retrying a rejected fetch', async () => {
  fetch.mockRejectedValue(new Error('offline'));
  expect(await readCashierCheckAdvertised(device)).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  [true, null, true],
  [false, null, false],
  [null, null, null],
  [true, false, false],
  [false, true, true],
  [null, true, true],
] as const)('updates the known answer from %s with probe result %s to %s', (previous, result, expected) => {
  expect(keepKnownAnswer(previous, result)).toBe(expected);
});
