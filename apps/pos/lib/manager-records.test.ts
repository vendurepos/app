import { addPosRefundCollection, mintUuid, recordRegisterFact, registerFactsLogger, releaseRefund, type PosRefund } from '@tallyui/pos';
import { Storage } from 'happy-dom';
import { createRxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { clearLogEntries, logEntries } from './log-buffer';
import { installLogSinks } from './logging';
import { MANAGER_RECORD_PREFIX } from './manager-records';

const at = '2026-12-24T09:00:00.000Z';
const actor = { id: 'manager-1', name: 'Sam' };
const common = {
  actor, sessionId: 'B', registerId: 'r1', orderId: 'order-1', amountMinor: 952, currency: 'EUR',
  reason: 'Checked with the store. '.repeat(12),
};
const refund = {
  ...common, kind: 'refund-released', refundId: 'refund-1', commandId: 'command-1', refundSessionId: 'A', storeReason: 'timeout',
} as const;
const payment = {
  ...common, kind: 'payment-released', legId: 'leg-1', legSessionId: 'A', legStatus: 'pending',
  check: 'not_possible', paymentIntentId: 'intent-1', cashierRef: 'cashier-1',
} as const;

beforeEach(() => {
  vi.stubGlobal('localStorage', new Storage());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  clearLogEntries();
  installLogSinks();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  { fact: refund, operationId: 'refund1', message: 'Refund released by a manager without an answer from the store' },
  { fact: payment, operationId: 'leg1', message: 'Card payment released by a manager without an answer from the provider' },
])('r1: keeps the full $fact.kind fact on this till', ({ fact, operationId, message }) => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(at));
  recordRegisterFact(fact);
  expect(localStorage.length).toBe(1);
  const key = localStorage.key(0)!;
  expect(MANAGER_RECORD_PREFIX).toBe('vendurepos.manager_record.');
  expect(key.startsWith(`${MANAGER_RECORD_PREFIX}${Date.parse(at)}.`)).toBe(true);
  const { kind, actor, ...context } = fact;
  expect(JSON.parse(localStorage.getItem(key)!)).toEqual({
    at, message, actor, terminal: { operationId }, context: { type: `register.${kind}`, ...context },
  });
});

it('r2: two releases of the same refund at the same time keep separate records', () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse(at));
  recordRegisterFact(refund);
  const key = localStorage.key(0)!;
  const first = localStorage.getItem(key);
  recordRegisterFact({ ...refund, reason: 'Checked again' });
  expect(localStorage.length).toBe(2);
  expect(localStorage.getItem(key)).toBe(first);
});

it.each(['missing', 'getter throws', 'setItem throws', 'getItem throws', 'read-back differs'])(
  'r3: storage %s stops the log before the console and sync log', (failure) => {
    const fail = () => { throw new Error('Storage unavailable'); };
    if (failure === 'missing') vi.stubGlobal('localStorage', undefined);
    if (failure === 'getter throws') Object.defineProperty(globalThis, 'localStorage', { get: fail });
    if (failure === 'setItem throws') vi.spyOn(Storage.prototype, 'setItem').mockImplementation(fail);
    if (failure === 'getItem throws') vi.spyOn(Storage.prototype, 'getItem').mockImplementation(fail);
    if (failure === 'read-back differs') vi.spyOn(Storage.prototype, 'getItem').mockReturnValue('different');
    expect(() => recordRegisterFact(refund)).toThrow();
    expect(console.warn).not.toHaveBeenCalled();
    expect(logEntries()).toHaveLength(0);
  },
);

it('r4: other register facts and warnings leave broken storage alone', () => {
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Full'); });
  recordRegisterFact({ kind: 'sale-autosave-failed', sessionId: 'B', registerId: 'r1', orderId: 'order-1', error: 'failed' });
  registerFactsLogger.warn('unrelated warning');
  expect(write).not.toHaveBeenCalled();
  expect(localStorage.length).toBe(0);
});

it('r5: installing twice keeps one record per release', () => {
  installLogSinks();
  recordRegisterFact(payment);
  expect(localStorage.length).toBe(1);
});

it('r6: releaseRefund leaves the refund pending when its manager record cannot be kept', async () => {
  const database = await createRxDatabase({
    name: `manager-records-${mintUuid()}`, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }), multiInstance: false,
  });
  try {
    const refunds = await addPosRefundCollection(database);
    const { refundId: id, commandId, orderId, registerId, refundSessionId: sessionId, amountMinor, reason } = refund;
    const pending: PosRefund = {
      id, commandId, orderId, registerId, sessionId, status: 'pending', createdAt: at, updatedAt: at,
      envelope: { id: commandId, type: 'order.refund', version: 1, createdAt: at, deviceId: 'd1', attempt: 1, payload: {
        clientRefundId: id, orderId, registerId, sessionId, createdAt: at, lines: [{ orderLineId: 'L1', quantity: 1, restock: true }],
        totalMinor: amountMinor, shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Damaged',
      } },
    };
    await refunds.insert(pending);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('Full'); });
    const result = await releaseRefund({ refunds, id, commandId, reason, approvedBy: actor.id, approvedByName: actor.name });
    expect(result).toMatchObject({ released: false, reason: 'not_recorded' });
    expect((await refunds.findOne(id).exec())!.toJSON()).toEqual(pending);
  } finally {
    await database.close();
  }
});
