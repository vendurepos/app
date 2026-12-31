import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { CommandResult, OrderRefundEnvelope, RegisterCommandEnvelope, ServerCapabilities } from '@tallyui/core';
import { createOrderBuilder, finalizeOrder, toOrderCreateEnvelope } from '@tallyui/pos';
import { afterEach, expect, it, vi } from 'vitest';
import { orderTransport } from './order-transport';
import type { Session } from './session';
import type { StoreMoney } from './store-money';
import { storeCapabilities, storeOrderTransport, storeRefundTransport, storeRegisterTransport } from './store-wire';

const session: Session = {
  url: 'http://127.0.0.1:3200/', email: 'cashier@example.com', token: 'test-token',
  settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 190000 } },
  stock: { trackInventory: true, outOfStockThreshold: 2 },
};
const caps: ServerCapabilities = { orderCreate: 5, register: 6, moneyUnits: 'store' };
const sameUnits = [{ currency: 'EUR', precision: 2 }, { currency: 'JPY', precision: 0 }];
const stamp = { version: 6, createdAt: '2026-09-30T17:00:00.000Z', deviceId: 'device-1', attempt: 1 };
const movement = { ...stamp, id: 'movement-1', type: 'register.movement.record', payload: {
  movementId: 'movement-1', sessionId: 'session-1', type: 'paid_in', amountMinor: 125, reason: 'float', createdAt: stamp.createdAt,
} } satisfies RegisterCommandEnvelope;
const open = { ...stamp, id: 'open-1', type: 'register.session.open', payload: {
  sessionId: 'session-1', registerId: 'register-1', openedAt: stamp.createdAt, countedFloatMinor: 300, expectedFloatMinor: 290,
} } satisfies RegisterCommandEnvelope;

function orderEnvelope(currency: string) {
  const builder = createOrderBuilder({ currency, taxContext: { getTaxRatePpm: () => 190000, pricesIncludeTax: false } });
  builder.addLine({ productId: 'mug', variantId: '11', name: 'Mug', sku: 'TALLY-MUG', unitPrice: { amount: 800, currency } });
  builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
  const order = finalizeOrder(builder.getSnapshot(), { registerId: 'register-1', cashierRef: 'cashier' });
  return toOrderCreateEnvelope(order, 'device-1', 1, { maxVersion: 5 });
}

function captureRequests(results: CommandResult[]) {
  const bodies: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
    bodies.push(String(init.body));
    return new Response(JSON.stringify({ results }), { status: 200 });
  }));
  return bodies;
}

afterEach(() => { vi.unstubAllGlobals(); });

it.each(sameUnits)('keeps order bytes and results unchanged for $currency p$precision', async (money) => {
  const command = orderEnvelope(money.currency);
  const results: CommandResult[] = [{ id: command.id, status: 'applied', serverRefs: { orderId: 'server-1', totalMinor: 952 } }];
  const bodies = captureRequests(results);
  const bare = await orderTransport(session).send([command]);
  expect(bare).toEqual({ kind: 'results', results });
  expect(await storeOrderTransport(() => session, () => money).send([command])).toEqual(bare);
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
});

it.each(sameUnits)('keeps register bytes and results unchanged for $currency p$precision', async (money) => {
  const batch = [movement, open];
  const results: CommandResult[] = batch.map(({ id }) => ({ id, status: 'applied' }));
  const bodies = captureRequests(results);
  const bare = await orderTransport(session).send(batch);
  expect(bare).toEqual({ kind: 'results', results });
  expect(await storeRegisterTransport(() => session, () => money, () => caps).send(batch)).toEqual(bare);
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toBe(bodies[0]);
});

it('reads order precision at send time and converts both the request and its result', async () => {
  const command = orderEnvelope('JPY');
  const serverRefs = { orderId: 'server-1', totalMinor: 95200 };
  const bodies = captureRequests([{ id: command.id, status: 'applied', serverRefs }]);
  let money: StoreMoney | undefined;
  const transport = storeOrderTransport(() => session, () => money);
  await expect(transport.send([command])).rejects.toThrow('The store money has not been read');
  expect(bodies).toHaveLength(0);
  money = { currency: 'JPY', precision: 0 };
  await transport.send([command]);
  expect(JSON.parse(bodies[0]).commands[0].payload.totalMinor).toBe(952);
  money = { currency: 'JPY', precision: 2 };
  expect(await transport.send([command])).toEqual({ kind: 'results', results: [
    { id: command.id, status: 'applied', serverRefs: { ...serverRefs, totalMinor: 952 } },
  ] });
  expect(JSON.parse(bodies[1]).commands[0].payload).toMatchObject({
    totalMinor: 95200, lines: [{ unitPriceMinor: 80000 }], payments: [{ amountMinor: 95200 }],
  });
});

it('reads register precision at send time and converts only when store money units are advertised', async () => {
  const bodies = captureRequests([{ id: movement.id, status: 'applied' }]);
  let money: StoreMoney | undefined;
  let capabilities = caps;
  const transport = storeRegisterTransport(() => session, () => money, () => capabilities);
  await expect(transport.send([movement])).rejects.toThrow('The store money has not been read');
  expect(bodies).toHaveLength(0);
  money = { currency: 'JPY', precision: 0 };
  await transport.send([movement]);
  money = { currency: 'JPY', precision: 2 };
  await transport.send([movement]);
  capabilities = { orderCreate: 5, register: 6 };
  await transport.send([movement]);
  expect(bodies.map((body) => JSON.parse(body).commands[0].payload.amountMinor)).toEqual([125, 12500, 125]);
});

it('converts the approval threshold for JPY p2 and keeps the same capabilities object for EUR p2', () => {
  const capabilities = { ...caps, registerApproval: { thresholdMinor: 50000 } };
  expect(storeCapabilities(capabilities, { currency: 'JPY', precision: 2 }).registerApproval?.thresholdMinor).toBe(500);
  expect(storeCapabilities(capabilities, { currency: 'EUR', precision: 2 })).toBe(capabilities);
});

const refund: OrderRefundEnvelope = { ...stamp, id: 'refund-1', type: 'order.refund', version: 1, payload: {
  clientRefundId: 'rf-1', orderId: 'order-1', lines: [{ orderLineId: 'L1', quantity: 1, restock: true }],
  totalMinor: 952, shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Damaged',
  registerId: 'register-1', sessionId: 'session-1', createdAt: stamp.createdAt,
} };

it('keeps EUR p2 refund results unchanged and reads JPY p2 refund amounts in yen', async () => {
  const leg = { id: 'rf-1', paymentId: 'p1', totalMinor: 95200, state: 'Settled' };
  const result: CommandResult = { id: refund.id, status: 'applied', refund: { totalMinor: 95200, byMethod: { cash: 95200 }, refunds: [leg] } };
  captureRequests([result]);
  expect(await storeRefundTransport(session, { currency: 'EUR', precision: 2 }).send([refund])).toEqual({ kind: 'results', results: [result] });
  expect(await storeRefundTransport(session, { currency: 'JPY', precision: 2 }).send([refund])).toEqual({ kind: 'results', results: [
    { ...result, refund: { totalMinor: 952, byMethod: { cash: 952 }, refunds: [{ ...leg, totalMinor: 952 }] } },
  ] });
});

it('reads amount_mismatch in ISO units', async () => {
  const error = { code: 'amount_mismatch', message: 'Different total', data: { expectedMinor: 95200, serverMinor: 95300 } };
  const result: CommandResult = { id: refund.id, status: 'rejected', error };
  captureRequests([result]);
  const transport = storeRefundTransport(session, { currency: 'JPY', precision: 2 });
  expect(await transport.send([refund])).toEqual({ kind: 'results', results: [
    { ...result, error: { ...error, data: { expectedMinor: 952, serverMinor: 953 } } },
  ] });
});

it('passes a non-results refund outcome through', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 401 })));
  const transport = storeRefundTransport(session, { currency: 'JPY', precision: 2 });
  expect(await transport.send([refund])).toEqual({ kind: 'unauthorized' });
});

it('builds wires only for fresh refunds and displays the total in ISO units', () => {
  const sheet = readFileSync(resolve(__dirname, 'refund-sheet.tsx'), 'utf8');
  expect(sheet).toContain('precision: sessionMoneyPrecision(session)');
  expect(sheet).toContain('storeRefundTransport(session, units)');
  expect(sheet).toContain('refundWire({ ...sessionContext(session), signal, capabilities }, envelope, units)');
  expect(sheet).toContain('send(() => resend, false)');
  expect(sheet).toContain('money(draftTotalMinor(order, draft, units.precision))');
  expect(sheet).toContain('refundOrderMatches(order)');
  expect(sheet).toContain('testID="refund-reload"');
  expect(sheet).not.toContain('orderTransport(');
});

it('keeps the open register session in the screen, not in the refund sheet (#595)', () => {
  const till = readFileSync(resolve(__dirname, '../components/till-screen.tsx'), 'utf8');
  expect(till).toContain('useOpenSessionId(register.session)');
  expect(till).toContain('openSessionId={openSessionId}');
});

it('holds catalogue sync and the money panels only for a store-money refusal', () => {
  const till = readFileSync(resolve(__dirname, '../components/till-screen.tsx'), 'utf8');
  expect(till).toContain('useCatalogue(session, moneyHeld)');
  expect(till).toContain("useEffect(() => setMoneyHeld(saleSettings.status === 'store_money'), [saleSettings.status])");
  expect(till).toContain('testID="panel-store-money"');
  expect(till).toContain('healthOpen ? panelStoreMoney ?? <StoreHealthPanel');
  const catalogue = readFileSync(resolve(__dirname, 'use-catalogue.ts'), 'utf8');
  expect(catalogue).toMatch(/}, \[session, connector, generation,[^\]]*\bhold\b[^\]]*\]\)/);
});

it('uses the store converters in both outboxes, the capabilities refresh and the sale settings read', () => {
  const till = readFileSync(resolve(__dirname, '../components/till-screen.tsx'), 'utf8');
  expect(till).toContain('storeOrderTransport(');
  expect(till).toContain('storeRegisterTransport(');
  expect(till).toContain('storeOrderTransport(() => sessionRef.current, () => storeMoney.current)');
  expect(till).toContain('holdClosuresForOrders(storeRegisterTransport(() => sessionRef.current, () => storeMoney.current, () => capabilities.current)');
  expect(till).toContain('moneyPrecision={sessionMoneyPrecision(session)}');
  expect(readFileSync(resolve(__dirname, 'catalogue.ts'), 'utf8')).toContain('moneyPrecision: sessionMoneyPrecision(session)');
  expect(till).toContain('refreshCapabilities: () => refreshSaleCapabilities(');
  expect(till).toContain('startedKey: sessionKey(sessionRef.current), currentKey: () => sessionKey(sessionRef.current)');
  expect(till).not.toContain('orderTransport(');
  expect(readFileSync(resolve(__dirname, 'use-sale-settings.ts'), 'utf8')).toContain('storeCapabilities(');
});
