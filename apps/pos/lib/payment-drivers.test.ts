import { driverForMethod } from '@tallyui/pos';
import { afterEach, expect, it, vi } from 'vitest';
import { createPaymentDrivers } from './payment-drivers';
import { parseTenderMethods } from './tender-methods';
import { terminalLegStore, type TerminalLegStore } from './terminal-legs';

const baseUrl = 'https://store.test';
const [method, manual] = parseTenderMethods({ paymentMethods: [
  { code: 'stripe-terminal', kind: 'card', name: 'Reader', capture: { mode: 'server', provider: 'stripe_terminal' } },
  { code: 'card-terminal', kind: 'card', name: 'Manual card' },
] }, 10)!;
const drivers = (payments: { id: string; methodId: string }[], legs?: TerminalLegStore) => createPaymentDrivers({ legs,
  context: () => ({ connectorId: 'vendure', baseUrl, headers: {} }), liveOrder: () => ({ id: 'order-1', payments }),
});
afterEach(() => vi.unstubAllGlobals());

it('p1: resolves the parsed Stripe method to a server driver and the manual card to none', () => {
  const registry = drivers([]);
  expect(driverForMethod(registry, method)).toMatchObject({ provider: 'stripe_terminal', captureModes: ['server'] });
  expect(driverForMethod(registry, manual)).toBeUndefined();
});

it('p2: collects with the input method before the new leg is in the rendered sale', async () => {
  const driver = driverForMethod(drivers([]), method)!;
  await driver.connect!({ id: 'tmr_X', label: 'Front', transport: 'network' }, null);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ paymentIntentId: 'pi_1', state: 'authorized' }));
  vi.stubGlobal('fetch', fetch);
  const input: Parameters<typeof driver.collect>[0] = { legId: 'leg-1', amountMinor: 1250, currency: 'USD', method,
    transport: 'network', handoff: null, tipEligibleMinor: null };
  expect((await driver.collect(input)).outcome).toBe('captured');
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(`${baseUrl}/tally/v1/terminal/collect`);
  expect(JSON.parse(init!.body as string)).toStrictEqual({ readerId: 'tmr_X', methodId: 'stripe-terminal', clientOrderId: 'order-1',
    amountMinor: 1250, currency: 'USD', clientPaymentId: 'leg-1' });
});

it('p3: voids a reloaded leg using its live method and the connected reader', async () => {
  const driver = driverForMethod(drivers([{ id: 'leg-9', methodId: 'stripe-terminal' }]), method)!;
  await driver.connect!({ id: 'tmr_Y', label: 'Front', transport: 'network' }, null);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ paymentIntentId: 'pi_9', state: 'cancelled' }));
  vi.stubGlobal('fetch', fetch);
  expect(await driver.void!({ legId: 'leg-9', providerRefs: { paymentIntentId: 'pi_9' }, amountMinor: 1250, currency: 'USD' })).toEqual({ ok: true });
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(`${baseUrl}/tally/v1/terminal/cancel`);
  expect(JSON.parse(init!.body as string)).toStrictEqual({ methodId: 'stripe-terminal', readerId: 'tmr_Y', paymentIntentId: 'pi_9', clientPaymentId: 'leg-9' });
});

it('uses the held leg’s reader for status after rebuilding the registry', async () => {
  const legs = terminalLegStore({ url: baseUrl });
  const first = driverForMethod(drivers([], legs), method)!;
  await first.connect!({ id: 'tmr_X', label: 'Front', transport: 'network' }, null);
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ paymentIntentId: 'pi_1', state: 'authorized' }));
  vi.stubGlobal('fetch', fetch);
  const input = { legId: 'held', amountMinor: 1250, currency: 'USD', transport: 'network' } as const;
  await first.collect({ ...input, method, handoff: null, tipEligibleMinor: null });
  const second = driverForMethod(drivers([], terminalLegStore({ url: baseUrl })), method)!;
  await second.settle!({ ...input, providerRefs: { paymentIntentId: 'pi_1' } });
  const [url, init] = fetch.mock.calls[1];
  expect(url).toBe(`${baseUrl}/tally/v1/terminal/status`);
  expect(JSON.parse(init!.body as string)).toStrictEqual({ methodId: 'stripe-terminal', readerId: 'tmr_X', paymentIntentId: 'pi_1', clientPaymentId: 'held' });
});
