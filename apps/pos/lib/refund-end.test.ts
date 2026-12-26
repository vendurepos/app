import type { OrderRefundWire } from '@tallyui/core';
import type { PosRefund } from '@tallyui/pos';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { approvalFailureText } from './manager-approval';
import { readRefundReleaseAdvertised, refundEndFailureText, refundReleaseAdvertised, requestRefundApproval, requestRefundRelease } from './refund-end';
import { sessionContext, type Session } from './session';

const session = { url: 'https://shop.example.com', token: 'till-token', channelToken: 'chan' } as Session;
const createdAt = '2026-12-24T14:05:00.000Z';
const envelope: PosRefund['envelope'] = {
  id: 'command-1', type: 'order.refund', version: 3, deviceId: 'd1', attempt: 1, createdAt,
  payload: {
    clientRefundId: 'refund-1', orderId: 'order-1', registerId: 'r1', sessionId: 's1', cashierRef: 'sam', cashierCheckId: 'check-1',
    lines: [], shippingMinor: 0, adjustmentMinor: 500, totalMinor: 500, destination: 'original_method', reason: 'Damaged', createdAt,
  },
};
const credentials = { releasedBy: 'lee', username: 'manager', password: ' test-password ' };
const input = { envelope, ...credentials };
const release = { commandId: 'command-1', clientRefundId: 'refund-1', releasedBy: 'lee', approvedBy: '7', approvedByName: 'Mo', releasedAt: createdAt };
const fetchMock = vi.fn<typeof fetch>();
beforeEach(() => { vi.stubGlobal('fetch', fetchMock.mockReset()); });
afterEach(() => { vi.unstubAllGlobals(); });

it('requires a positive integer refundRelease version', () => {
  for (const v of [1, 2]) expect(refundReleaseAdvertised({ refundRelease: { v } })).toBe(true);
  for (const flag of [{ v: 0 }, { v: 1.5 }, { v: '1' }, true, null, []]) expect(refundReleaseAdvertised({ refundRelease: flag })).toBe(false);
});

it('q1 returns the manager and Stripe status for the matching release', async () => {
  fetchMock.mockResolvedValue(Response.json({ release }));
  expect(await requestRefundRelease(session, input)).toEqual({ ok: true, approvedBy: '7', approvedByName: 'Mo', unread: false });
});

it('b1, b2 distinguishes the advertised version, no feature and an unreadable store', async () => {
  for (const v of [undefined, 0, -1, 1.5, '2', 1, 2, 3]) {
    fetchMock.mockResolvedValueOnce(Response.json({ refundRelease: { v } }));
    expect(await readRefundReleaseAdvertised(session)).toBe(typeof v === 'number' && [1, 2, 3].includes(v) ? v : 0);
  }
  fetchMock.mockRejectedValueOnce(new Error('offline'));
  expect(await readRefundReleaseAdvertised(session)).toBeNull();
});

it.each([
  ['b3', true, 'not_readable'], ['b3 repeat', false, 'not_readable'],
  ['b4', false, 'nothing_paid'], ['b4', false, 'no_card'], ['b4', false, undefined], ['b5', true, 'nothing_paid'],
] as const)('%s uses the returned Stripe status for confirmed=%s stripe=%s', async (_, confirmed, stripe) => {
  fetchMock.mockResolvedValueOnce(Response.json({ release: { ...release, stripe } }));
  const flag = confirmed ? { unreadConfirmed: true as const } : {};
  expect(await requestRefundRelease(session, { ...input, ...flag })).toEqual({
    ok: true, approvedBy: '7', approvedByName: 'Mo', unread: stripe === 'not_readable',
  });
  expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body))).toEqual({ refundRelease: envelope, ...credentials, ...flag });
});

it('b14 rejects a malformed or mismatched 200 even with a known error code', async () => {
  const refundInDoubt = { orderId: 'order-1', totalMinor: 500, givenUpMinor: 200 };
  const approval = { ...refundInDoubt, approvedBy: '7', approvedByName: 'Mo' };
  for (const change of [{ orderId: 'other' }, { totalMinor: 501 }, { givenUpMinor: 201 }, { approvedBy: ' ' },
    { approvedBy: 7 }, { approvedByName: null }, ...Object.keys(approval).map(key => ({ [key]: undefined }))]) {
    fetchMock.mockResolvedValueOnce(Response.json({ refundApproval: { ...approval, ...change }, code: 'approval_forbidden' }));
    expect(await requestRefundApproval(session, { refundInDoubt, refundedBy: 'lee', username: 'manager', password: 'secret' }))
      .toEqual({ ok: false, code: 'failed' });
  }
});

it('q2 refuses a different, incomplete or unreadable release even with a known error code', async () => {
  const changes = [{ commandId: 'other' }, { clientRefundId: 'other' }, { approvedBy: '' }, { approvedBy: '  ' },
    ...Object.keys(release).map(key => ({ [key]: undefined }))];
  for (const change of changes) {
    fetchMock.mockResolvedValueOnce(Response.json({ release: { ...release, ...change }, code: 'approval_forbidden' }));
    expect(await requestRefundRelease(session, input)).toEqual({ ok: false, code: 'failed' });
  }
  fetchMock.mockResolvedValueOnce(new Response('not json'));
  expect(await requestRefundRelease(session, input)).toEqual({ ok: false, code: 'failed' });
});

it.each([
  [409, 'refund_mismatch', 'mismatch'], [409, 'refund_recorded', 'recorded'], [409, 'refund_paid', 'paid'],
  [409, 'refund_unreadable', 'unreadable'], [503, 'refund_busy', 'busy'],
] as const)('q3 keeps %i %s and uses its refund text', async (status, code, key) => {
  fetchMock.mockResolvedValue(Response.json({ code }, { status }));
  expect(await requestRefundRelease(session, input)).toEqual({ ok: false, code });
  expect(refundEndFailureText(code, englishT)).toBe(englishT(`vendurepos.refund_end.${key}`));
});

it.each([
  [401, 'approval_invalid_credentials', 'invalid_credentials'], [403, 'approval_forbidden', 'forbidden'],
  [429, 'approval_rate_limited', 'rate_limited'], [404, 'approval_request_unknown', 'request_unknown'],
  [401, 'unknown', 'session_ended'], [403, undefined, 'session_ended'], [500, 'refund_paid', 'failed'],
] as const)('q4 maps %i %s as for parked sales', async (status, code, expected) => {
  fetchMock.mockResolvedValue(Response.json({ code }, { status }));
  expect(await requestRefundRelease(session, input)).toEqual({ ok: false, code: expected });
  const text = expected === 'forbidden' ? englishT('vendurepos.refund_end.forbidden')
    : expected === 'failed' || expected === 'request_unknown' ? englishT('vendurepos.refund_end.failed') : approvalFailureText(expected, englishT);
  expect(refundEndFailureText(expected, englishT)).toBe(text);
});

it('q4 reports no answer as unreachable', async () => {
  fetchMock.mockRejectedValue(new Error('offline'));
  expect(await requestRefundRelease(session, input)).toEqual({ ok: false, code: 'store_unreachable' });
});

it.each([true, false])('q5 sends the exact refund command with stored wire %s', async withWire => {
  const wire = { ...envelope.payload, adjustmentMinor: 50000, totalMinor: 50000 } as unknown as OrderRefundWire;
  fetchMock.mockResolvedValue(Response.json({ release }));
  await requestRefundRelease(session, { ...credentials, envelope: withWire ? { ...envelope, wire } : envelope });
  expect(fetchMock).toHaveBeenCalledOnce();
  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toBe(`${session.url}/tally/v1/register-approvals`);
  expect(options?.method).toBe('POST');
  expect(options?.headers).toEqual({ ...sessionContext(session).headers, 'content-type': 'application/json' });
  expect(JSON.parse(String(options?.body))).toEqual({ refundRelease: withWire ? { ...envelope, payload: wire } : envelope, ...credentials });
});
