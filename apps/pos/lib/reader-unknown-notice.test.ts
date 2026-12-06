import { expect, it, vi } from 'vitest';
import { readerUnknownLegIds } from './reader-unknown-notice';

vi.mock('@tallyui/components', () => ({ Text: () => null }));

const held = { id: 'L', method: 'external', amountMinor: 1250, status: 'pending', captureMode: 'server', paymentIntentId: 'pi_1' } as const;

it.each([
  ['held', {}, false, false, ['L']],
  ['known reader', {}, true, false, []],
  ['no PaymentIntent', { paymentIntentId: undefined }, false, false, []],
  ['empty PaymentIntent', { paymentIntentId: '' }, false, false, []],
  ['manual', { captureMode: 'manual' }, false, false, []],
  ['captured', { status: 'captured' }, false, false, []],
  ['voided', { status: 'voided' }, false, false, []],
  ['failed', { status: 'failed' }, false, false, []],
  ['locked', { locked: true }, false, false, []],
  ['reopened', { reopened: true }, false, false, []],
  ['partial', { partial: { chargedMinor: 500, status: 'captured', providerRefs: {} } }, false, false, []],
  ['after close', {}, false, true, []],
] as const)('n1: %s', (_label, fields, known, afterClose, expected) => {
  const order = { payments: [{ ...held, ...fields }], afterClose: afterClose ? { payments: [{ id: 'L' }] } : undefined };
  expect(readerUnknownLegIds(order, () => known)).toEqual(expected);
});

it('n2: only the held split leg without a reader record needs the notice', () => {
  const payments = [{ ...held, id: 'A', paymentIntentId: 'pi_A' }, { ...held, id: 'B', paymentIntentId: 'pi_B' }];
  expect(readerUnknownLegIds({ payments }, id => id === 'A')).toEqual(['B']);
});
