// @vitest-environment happy-dom
import { driverForMethod, PaymentStateUnknownError } from '@tallyui/pos';
import { Window } from 'happy-dom';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createPaymentDrivers, usePaymentDrivers } from './payment-drivers';
import { UNKNOWN_READER_ID } from './server-terminal-client';
import type { Session } from './session';
import { parseTenderMethods } from './tender-methods';
import { terminalLegStore, type TerminalLegStore } from './terminal-legs';

const baseUrl = 'https://store.test';
const [method, manual] = parseTenderMethods({ paymentMethods: [
  { code: 'stripe-terminal', kind: 'card', name: 'Reader', capture: { mode: 'server', provider: 'stripe_terminal' } },
  { code: 'card-terminal', kind: 'card', name: 'Manual card' },
] }, 10)!;
const drivers = (payments: { id: string; methodId: string }[], legs?: TerminalLegStore, find?: boolean) => createPaymentDrivers({ legs, find,
  context: () => ({ connectorId: 'vendure', baseUrl, headers: {} }), liveOrder: () => ({ id: 'order-1', payments }),
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
beforeEach(() => { vi.stubGlobal('localStorage', new Window().localStorage); });
afterEach(() => {
  localStorage.clear();
  vi.unstubAllGlobals();
});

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

it('p3: a reloaded leg with no record: Check sends nothing and stays held; Void cancels under UNKNOWN_READER_ID, never the connected reader', async () => {
  const registry = drivers([{ id: 'leg-9', methodId: 'stripe-terminal' }]);
  const driver = driverForMethod(registry, method)!;
  await driver.connect!({ id: 'tmr_Y', label: 'Front', transport: 'network' }, null);
  expect(registry.readerKnown('leg-9')).toBe(false);
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  const input = { legId: 'leg-9', providerRefs: { paymentIntentId: 'pi_9' }, amountMinor: 1250, currency: 'USD', transport: 'network' } as const;
  await expect(driver.settle!(input)).rejects.toMatchObject({ code: 'payment_state_unknown' });
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(Response.json({ paymentIntentId: 'pi_9', state: 'cancelled' }));
  expect(await driver.void!(input)).toStrictEqual({ ok: true });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(`${baseUrl}/tally/v1/terminal/cancel`);
  expect(JSON.parse(init!.body as string)).toStrictEqual({ methodId: 'stripe-terminal', readerId: UNKNOWN_READER_ID, paymentIntentId: 'pi_9', clientPaymentId: 'leg-9' });
  expect(init!.body).not.toContain('tmr_Y');
});

it('p4: with no reader connected, Void on a record-less leg still cancels the PaymentIntent', async () => {
  const driver = driverForMethod(drivers([{ id: 'leg-9', methodId: 'stripe-terminal' }]), method)!;
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ paymentIntentId: 'pi_9', state: 'cancelled' }));
  vi.stubGlobal('fetch', fetch);
  expect(await driver.void!({ legId: 'leg-9', providerRefs: { paymentIntentId: 'pi_9' }, amountMinor: 1250, currency: 'USD' })).toEqual({ ok: true });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(`${baseUrl}/tally/v1/terminal/cancel`);
  expect(JSON.parse(init!.body as string)).toStrictEqual({ methodId: 'stripe-terminal', readerId: UNKNOWN_READER_ID, paymentIntentId: 'pi_9', clientPaymentId: 'leg-9' });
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

const restored = { legId: '019681cc-58a0-7000-8000-000000000001', providerRefs: {}, amountMinor: 950, currency: 'EUR', transport: 'network' } as const;

it('d1: lookup settles a restored leg with the store amount and intent', async () => {
  const driver = driverForMethod(drivers([{ id: restored.legId, methodId: method.id }], undefined, true), method)!;
  expect(driver.capabilities.lookup).toBe(true);
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ paymentIntentId: 'pi_9', state: 'authorized', amountMinor: 900 }));
  vi.stubGlobal('fetch', fetch);
  await expect(driver.settle!(restored)).resolves.toMatchObject({ outcome: 'captured', amountMinor: 900, providerRefs: { paymentIntentId: 'pi_9' } });
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(`${baseUrl}/tally/v1/terminal/find`);
  expect(init?.method).toBe('POST');
  expect(JSON.parse(init!.body as string)).toStrictEqual({ clientPaymentId: restored.legId });
});

it('d2: without find, a restored leg stays unknown without contacting the store', async () => {
  const driver = driverForMethod(drivers([{ id: restored.legId, methodId: method.id }]), method)!;
  expect(driver.capabilities.lookup).not.toBe(true);
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal('fetch', fetch);
  await expect(driver.settle!(restored)).rejects.toBeInstanceOf(PaymentStateUnknownError);
  expect(fetch).not.toHaveBeenCalled();
});

it('h1: usePaymentDrivers settles with the saved reader after remounting', async () => {
  const session: Session = { url: baseUrl, channelToken: 'pos', email: 'cashier@example.com', token: 'test-token',
    settings: { currency: 'USD', pricesIncludeTax: false, taxRatesPpm: { default: 0 } },
    stock: { trackInventory: true, outOfStockThreshold: 2 } };
  const order = { id: 'order-1', payments: [] };
  let registry!: ReturnType<typeof usePaymentDrivers>;
  function Probe() {
    registry = usePaymentDrivers(session, () => order);
    return null;
  }
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json({ paymentIntentId: 'pi_1', state: 'authorized' }));
  vi.stubGlobal('fetch', fetch);
  const input = { legId: 'held', amountMinor: 1250, currency: 'USD', transport: 'network' } as const;
  const firstRoot = createRoot(document.createElement('div'));
  await act(async () => firstRoot.render(createElement(Probe)));
  const first = driverForMethod(registry, method)!;
  await first.connect!({ id: 'tmr_X', label: 'Front', transport: 'network' }, null);
  expect((await first.collect({ ...input, method, handoff: null, tipEligibleMinor: null })).outcome).toBe('captured');
  act(() => firstRoot.unmount());

  expect(terminalLegStore(session).load(input.legId)).toEqual({ methodId: method.id, readerId: 'tmr_X' });
  const secondRoot = createRoot(document.createElement('div'));
  await act(async () => secondRoot.render(createElement(Probe)));
  const second = driverForMethod(registry, method)!;
  await second.settle!({ ...input, providerRefs: { paymentIntentId: 'pi_1' } });
  act(() => secondRoot.unmount());
  const [url, init] = fetch.mock.calls[1];
  expect(url).toBe(`${baseUrl}/tally/v1/terminal/status`);
  expect(JSON.parse(init!.body as string)).toStrictEqual({ methodId: method.id, readerId: 'tmr_X', paymentIntentId: 'pi_1', clientPaymentId: input.legId });
});

it('h2: usePaymentDrivers reads the live order through the getter at call time', async () => {
  const session: Session = { url: baseUrl, channelToken: 'pos', email: 'cashier@example.com', token: 'test-token',
    settings: { currency: 'USD', pricesIncludeTax: false, taxRatesPpm: { default: 0 } },
    stock: { trackInventory: true, outOfStockThreshold: 2 } };
  let current: { id: string; payments: { id: string; methodId: string }[] } = { id: 'order-1', payments: [] };
  let registry!: ReturnType<typeof usePaymentDrivers>;
  function Probe() {
    registry = usePaymentDrivers(session, () => current);
    return null;
  }
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ paymentIntentId: 'pi_1', state: 'authorized' }))
    .mockResolvedValueOnce(Response.json({ paymentIntentId: 'pi_9', state: 'cancelled' }));
  vi.stubGlobal('fetch', fetch);
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Probe)));
  current = { id: 'order-2', payments: [{ id: 'leg-9', methodId: method.id }] };
  const driver = driverForMethod(registry, method)!;
  await driver.connect!({ id: 'tmr_X', label: 'Front', transport: 'network' }, null);
  const input = { legId: 'leg-1', amountMinor: 1250, currency: 'USD', transport: 'network' } as const;
  expect((await driver.collect({ ...input, method, handoff: null, tipEligibleMinor: null })).outcome).toBe('captured');
  const [collectUrl, collectInit] = fetch.mock.calls[0];
  expect(collectUrl).toBe(`${baseUrl}/tally/v1/terminal/collect`);
  expect(collectInit?.method).toBe('POST');
  expect(JSON.parse(collectInit!.body as string)).toMatchObject({ clientOrderId: 'order-2' });

  expect(await driver.void!({ legId: 'leg-9', providerRefs: { paymentIntentId: 'pi_9' }, amountMinor: 1250, currency: 'USD' })).toStrictEqual({ ok: true });
  act(() => root.unmount());
  expect(fetch).toHaveBeenCalledTimes(2);
  const [cancelUrl, cancelInit] = fetch.mock.calls[1];
  expect(cancelUrl).toBe(`${baseUrl}/tally/v1/terminal/cancel`);
  expect(cancelInit?.method).toBe('POST');
  expect(JSON.parse(cancelInit!.body as string)).toStrictEqual({ methodId: method.id, readerId: UNKNOWN_READER_ID, paymentIntentId: 'pi_9', clientPaymentId: 'leg-9' });
});

it('h3: usePaymentDrivers rebuilds the drivers when find flips', async () => {
  const session: Session = { url: baseUrl, channelToken: 'pos', email: 'cashier@example.com', token: 'test-token',
    settings: { currency: 'USD', pricesIncludeTax: false, taxRatesPpm: { default: 0 } },
    stock: { trackInventory: true, outOfStockThreshold: 2 } };
  const order = { id: 'order-1', payments: [] };
  let registry!: ReturnType<typeof usePaymentDrivers>;
  function Probe({ find }: { find: boolean }) {
    registry = usePaymentDrivers(session, () => order, find);
    return null;
  }
  const root = createRoot(document.createElement('div'));
  await act(async () => root.render(createElement(Probe, { find: false })));
  const first = registry;
  expect(driverForMethod(first, method)!.capabilities.lookup).not.toBe(true);
  await act(async () => root.render(createElement(Probe, { find: true })));
  expect(driverForMethod(registry, method)!.capabilities.lookup).toBe(true);
  expect(registry).not.toBe(first);
  act(() => root.unmount());
});

it.each([
  ['U1: a PaymentIntent Stripe already cancelled', 200, { paymentIntentId: 'pi_7', state: 'cancelled' }, { ok: true }],
  ['U2: a captured PaymentIntent', 409, { code: 'already_captured', message: 'taken', paymentIntentId: 'pi_7' }, { ok: false, reason: 'already_captured' }],
  ['U3: a PaymentIntent a sale recorded', 409, { code: 'payment_recorded', message: 'recorded', paymentIntentId: 'pi_7' }, { ok: false, reason: 'payment_recorded' }],
  // The plugin answers 404 for a PaymentIntent with no record (terminal.service.ts refusal(404, 'unknown_payment')).
  ['U5: a PaymentIntent the store has no record of', 404, { code: 'unknown_payment', message: 'no record', paymentIntentId: 'pi_7' }, { ok: false, reason: 'unknown_payment' }],
  ['U6: a cancel the provider declined', 200, { paymentIntentId: 'pi_7', state: 'declined' }, { ok: false, reason: 'declined' }],
])('%s: Void from a fresh driver after a reload gives the store’s cancel answer', async (_name, status, body, expected) => {
  terminalLegStore({ url: baseUrl }).save('leg-7', { methodId: 'stripe-terminal', readerId: 'tmr_X' });
  const driver = driverForMethod(drivers([], terminalLegStore({ url: baseUrl })), method)!;
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(body, { status }));
  vi.stubGlobal('fetch', fetch);
  expect(await driver.void!({ legId: 'leg-7', providerRefs: { paymentIntentId: 'pi_7' }, amountMinor: 1250, currency: 'USD' })).toStrictEqual(expected);
  expect(fetch).toHaveBeenCalledTimes(1);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(`${baseUrl}/tally/v1/terminal/cancel`);
  expect(JSON.parse(init!.body as string)).toStrictEqual({ methodId: 'stripe-terminal', readerId: 'tmr_X', paymentIntentId: 'pi_7', clientPaymentId: 'leg-7' });
});

it('U4: a store that fails the cancel with a 500 and a code never answers ok from a fresh driver', async () => {
  const driver = driverForMethod(drivers([{ id: 'leg-7', methodId: 'stripe-terminal' }]), method)!;
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ code: 'internal_error', message: 'boom' }, { status: 500 }));
  vi.stubGlobal('fetch', fetch);
  const answer = await driver.void!({ legId: 'leg-7', providerRefs: { paymentIntentId: 'pi_7' }, amountMinor: 1250, currency: 'USD' })
    .catch((error: unknown) => ({ ok: false as const, reason: String(error) }));
  expect(answer.ok).not.toBe(true);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0][0]).toBe(`${baseUrl}/tally/v1/terminal/cancel`);
});
