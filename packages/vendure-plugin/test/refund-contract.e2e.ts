import { Channel, Injector, Order, Payment, PaymentMethod, RequestContext } from '@vendure/core';
import { assert, beforeEach, expect, it } from 'vitest';
import {
  markTallyRoute, tallyPaymentHandler, tallyRefundMethod, TALLY_PAYMENT_METHOD_CODE, withTallyRefund,
} from '../src/config/strategies';
import type { TallyRefundContext } from '../src/config/strategies';
import { parseCommandResult } from '../src/vendored/command-result';
import { refundPayloadErrors } from '../src/vendored/refund-payload-shape';
import { deriveSessionFigures } from '../src/vendored/register-figures';

let ctx: RequestContext;
beforeEach(() => {
  ctx = new RequestContext({
    apiType: 'custom', isAuthorized: true, authorizedAsOwnerOnly: false, channel: new Channel({ id: 1 }),
  });
});
const refund: TallyRefundContext = {
  clientRefundId: 'r-1', registerId: 'reg-1', sessionId: 's-1', cashierRef: 'c-1', destination: 'original_method',
  lines: [{ orderLineId: '7', quantity: 1 }],
};
const payment = Object.assign(new Payment({ id: 'p-1' }), { metadata: { tender: { method: 'card', amountMinor: 500 } } });
const input = { paymentId: 'p-1', lines: [], shipping: 0, adjustment: 0, amount: 500, reason: 'Returned item' };
const order = new Order({ id: 'o-1' });
const method = new PaymentMethod({ code: TALLY_PAYMENT_METHOD_CODE });

it('createRefund settles a till refund with its metadata', async () => {
  withTallyRefund(markTallyRoute(ctx), refund);
  const expected = { state: 'Settled', metadata: {
    tallyClientRefundId: 'r-1', tallyRegisterId: 'reg-1', tallySessionId: 's-1', tallyCashierRef: 'c-1',
    tallyDestination: 'original_method', tallyMethod: 'card', tallyLines: [{ orderLineId: '7', quantity: 1 }],
  } };
  expect(await tallyPaymentHandler.createRefund(ctx, input, 500, order, payment, [], method)).toEqual(expected);
  expect(await tallyPaymentHandler.createRefund(ctx.copy(), input, 500, order, payment, [], method)).toEqual(expected);
});

it('a cash refund leaves as cash, and no cashier key without a cashierRef', async () => {
  withTallyRefund(markTallyRoute(ctx), {
    clientRefundId: 'r-1', registerId: 'reg-1', sessionId: 's-1', destination: 'cash', lines: [],
  });
  const result = await tallyPaymentHandler.createRefund(ctx, input, 500, order, payment, [], method);
  assert(result && result.metadata);
  expect(result.metadata.tallyMethod).toBe('cash');
  expect(result.metadata.tallyLines).toEqual([]);
  expect('tallyCashierRef' in result.metadata).toBe(false);
});

it('a refund returning cash rounding records it after tallyLines, and none when it is 0 (TallyUI ADR-094)', async () => {
  withTallyRefund(markTallyRoute(ctx), { ...refund, cashRoundingMinor: -2 });
  const result = await tallyPaymentHandler.createRefund(ctx, input, 500, order, payment, [], method);
  assert(result && result.metadata);
  expect(result.metadata.tallyCashRoundingMinor).toBe(-2);
  expect(Object.keys(result.metadata).slice(-2)).toEqual(['tallyLines', 'tallyCashRoundingMinor']);
  withTallyRefund(markTallyRoute(ctx), { ...refund, cashRoundingMinor: 0 });
  const none = await tallyPaymentHandler.createRefund(ctx, input, 500, order, payment, [], method);
  assert(none && none.metadata);
  expect('tallyCashRoundingMinor' in none.metadata).toBe(false);
});

it('outside a till refund, createRefund settles without metadata', async () => {
  const refundOnly = withTallyRefund(ctx.copy(), { ...refund, lines: [] });
  const routeOnly = markTallyRoute(ctx.copy());
  // No active transaction and no stored refunds.
  const connection = { getRepository: () => ({ manager: {}, find: async () => [] }) };
  await tallyPaymentHandler.init(new Injector({ get: () => connection } as unknown as ConstructorParameters<typeof Injector>[0]));
  const paid = Object.assign(new Payment({ id: 'p-1', amount: 500, state: 'Settled' }), { metadata: payment.metadata });
  for (const context of [refundOnly, routeOnly, ctx]) {
    expect(await tallyPaymentHandler.createRefund(context, input, 500, order, paid, [], method))
      .toEqual({ state: 'Settled' });
  }
});

it.each(['Created', 'Authorized', 'Declined', 'Error', 'Cancelled'] as const)('outside a till refund, createRefund of a payment that is %s fails (#1278)', async state => {
  const connection = { getRepository: () => ({ manager: {}, find: async () => [] }) };
  await tallyPaymentHandler.init(new Injector({ get: () => connection } as unknown as ConstructorParameters<typeof Injector>[0]));
  const unsettled = Object.assign(new Payment({ id: 'p-1', amount: 500, state }), { metadata: payment.metadata });
  expect(await tallyPaymentHandler.createRefund(ctx, input, 500, order, unsettled, [], method)).toEqual({ state: 'Failed', metadata: {
    tallyRefundError: `refund_payment_not_settled: this payment is ${state}; nothing was refunded on this payment. Reload the order and check its other payments` } });
});

it('tallyRefundMethod falls back to the tally-pos code when the payment has no tender method', () => {
  for (const metadata of [undefined, {}, { tender: {} }, { tender: { method: '' } }, { tender: { method: 42 } }]) {
    expect(tallyRefundMethod('original_method', Object.assign(new Payment({}), { metadata }))).toBe(TALLY_PAYMENT_METHOD_CODE);
  }
});

const payload = {
  ...refund, orderId: 'o-1', clientOrderId: 'co-1', lines: [{ orderLineId: 'ol-1', quantity: 1, restock: true }],
  shippingMinor: 0, adjustmentMinor: 0, totalMinor: 500, reason: 'Returned item', createdAt: '2026-10-07T10:00:00Z',
};

it('the vendored refund shape accepts a valid v1 payload and names a bad one', () => {
  expect(refundPayloadErrors(payload)).toEqual([]);
  expect(refundPayloadErrors({ ...payload, extra: 1 })).toEqual(['extra: unknown field for order.refund version 1']);
  expect(refundPayloadErrors({ ...payload, lines: [...payload.lines, ...payload.lines] }))
    .toEqual(expect.arrayContaining([expect.stringContaining('unique in lines')]));
});

it('order.refund v2: cashRoundingMinor is a non-zero safe integer, only at version 2', () => {
  const rounded = { ...payload, cashRoundingMinor: -2 };
  expect(refundPayloadErrors(rounded, 2)).toEqual([]);
  expect(refundPayloadErrors(payload, 2)).toEqual([]);
  expect(refundPayloadErrors(rounded, 1)).toEqual(['cashRoundingMinor: unknown field for order.refund version 1']);
  expect(refundPayloadErrors(rounded)).toEqual(['cashRoundingMinor: unknown field for order.refund version 1']);
  for (const cashRoundingMinor of [0, 1.5]) {
    expect(refundPayloadErrors({ ...payload, cashRoundingMinor }, 2)).toEqual(['cashRoundingMinor: expected a non-zero safe integer']);
  }
  expect(refundPayloadErrors({ ...payload, extra: 1 }, 2)).toEqual(['extra: unknown field for order.refund version 2']);
});

it('the vendored parser accepts an applied refund result and refuses one whose byMethod does not sum', () => {
  const result = { id: 'cmd-1', status: 'applied', refund: {
    totalMinor: 500, byMethod: { card: 500 },
    refunds: [{ id: 'refund-1', paymentId: 'p-1', totalMinor: 500, state: 'Settled' }],
  } };
  expect(parseCommandResult(result)).toEqual(result);
  expect(() => parseCommandResult({ ...result, refund: { ...result.refund, byMethod: { card: 499 } } }))
    .toThrow('Invalid refund.byMethod');
});

it('the vendored figures lower expected per method by the refunds', () => {
  expect(deriveSessionFigures({
    countedFloatMinor: 1000,
    orders: [{ payments: [{ method: 'cash', amountMinor: 500 }, { method: 'card', amountMinor: 700 }] }],
    movements: [], refunds: [{ byMethod: { cash: 200 } }, { byMethod: { card: 300 } }],
  })).toEqual({ expected: { cash: 1300, card: 400 }, salesCount: 1, refundsTotalMinor: 500 });
});
