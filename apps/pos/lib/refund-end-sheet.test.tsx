// @vitest-environment happy-dom
import type { PosRefund } from '@tallyui/pos';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useRefundEndSheet } from './refund-end-sheet';
import type { Session } from './session';

const props: Record<string, any> = {};
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@tallyui/components', () => {
  const children = (p: { children: ReactNode }) => p.children;
  const control = (p: { testID?: string; children?: ReactNode }) => {
    if (p.testID) props[p.testID] = p;
    return p.children ?? null;
  };
  return {
    Dialog: (p: { open: boolean; children: ReactNode }) => {
      props.dialog = p;
      return p.open ? p.children : null;
    },
    DialogContent: children, DialogTitle: control, Input: children, Label: children,
    InputField: control, Button: control, Text: control, useT: () => (key: string, values?: object) => values ? key + JSON.stringify(values) : key,
  };
});

const session = { url: 'https://shop.example.com', token: 't', channelToken: 'chan', moneyPrecision: 2 } as Session;
const createdAt = '2026-12-24T14:05:00.000Z';
const envelope: PosRefund['envelope'] = {
  id: 'command-1', type: 'order.refund', version: 2, deviceId: 'd1', attempt: 1, createdAt,
  payload: {
    clientRefundId: 'refund-1', orderId: 'order-1', registerId: 'r1', sessionId: 's1', cashierRef: 'sam',
    lines: [], shippingMinor: 0, adjustmentMinor: 500, totalMinor: 500, destination: 'original_method', reason: 'Damaged', createdAt,
  },
};
const manager = { approvedBy: '7', approvedByName: 'Mo' };
const release = { ...manager, commandId: 'command-1', clientRefundId: 'refund-1', releasedBy: 'lee', releasedAt: createdAt };
const fetchMock = vi.fn<typeof fetch>();
let approve: ReturnType<typeof useRefundEndSheet>['approve'];
let approveDoubt: ReturnType<typeof useRefundEndSheet>['approveDoubt'];
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Host({ currency = 'EUR' }: { currency?: string }) {
  const sheet = useRefundEndSheet({ session, cashierRef: 'lee', currency });
  approve = sheet.approve;
  approveDoubt = sheet.approveDoubt;
  return sheet.dialog;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', fetchMock.mockReset());
  container = document.createElement('div');
  root = createRoot(container);
  act(() => root.render(createElement(Host)));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  for (const key of Object.keys(props)) delete props[key];
});

async function openSheet(v = 1) {
  fetchMock.mockResolvedValueOnce(Response.json({ refundRelease: { v } }));
  let pending!: ReturnType<typeof approve>;
  await act(async () => { pending = approve(envelope); });
  expect(props.dialog.open).toBe(true);
  return { pending };
}

async function submit(twice = false) {
  act(() => {
    props['refund-approver-username'].onChangeText(' manager ');
    props['refund-approver-password'].onChangeText(' secret ');
  });
  expect(props['refund-approver-confirm'].disabled).toBe(false);
  await act(async () => {
    props['refund-approver-confirm'].onPress();
    if (twice) props['refund-approver-confirm'].onPress();
  });
}

it.each([
  ['h1', 503, {}, 'vendurepos.manager_approval.store_unreachable'],
  ['h2', 200, {}, 'vendurepos.refund_end.plugin_old'],
  ['h2', 200, { refundRelease: { v: 0 } }, 'vendurepos.refund_end.plugin_old'],
] as const)('%s rejects before sign-in for info %i %j', async (_, status, info, message) => {
  fetchMock.mockResolvedValueOnce(Response.json(info, { status }));
  await expect(approve(envelope)).rejects.toThrow(new Error(message));
  expect(fetchMock).toHaveBeenCalledOnce();
  expect(fetchMock.mock.calls[0][0]).toBe(`${session.url}/tally/v1/info`);
  expect(props.dialog.open).toBe(false);
  expect(props['refund-approver-username']).toBeUndefined();
});

it('h3 sends the cashier and manager credentials, closes and returns the manager', async () => {
  const { pending } = await openSheet();
  expect(props['refund-approver-title'].children).toBe('vendurepos.refund_end.title');
  expect(props['refund-approver-password'].secureTextEntry).toBe(true);
  act(() => { props['refund-approver-password'].onChangeText(' secret '); });
  expect(props['refund-approver-confirm'].disabled).toBe(true);
  fetchMock.mockResolvedValueOnce(Response.json({ release }));
  await submit();
  expect(JSON.parse(String(fetchMock.mock.calls[1][1]?.body))).toEqual({
    refundRelease: envelope, releasedBy: 'lee', username: 'manager', password: ' secret ',
  });
  await expect(pending).resolves.toEqual({ ...manager, unread: false });
  expect(props.dialog.open).toBe(false);
  await openSheet();
  expect(props['refund-approver-password'].value).toBe('');
});

it('h4 shows the refusal, clears the password and allows a second sign-in', async () => {
  const { pending } = await openSheet();
  fetchMock.mockResolvedValueOnce(Response.json({ code: 'refund_busy', message: ' secret ' }, { status: 503 }));
  await submit();
  expect(props.dialog.open).toBe(true);
  expect(props['refund-approver-error']).toMatchObject({ role: 'alert', children: 'vendurepos.refund_end.busy' });
  expect(props['refund-approver-password'].value).toBe('');
  expect(props['refund-approver-confirm'].disabled).toBe(true);
  fetchMock.mockResolvedValueOnce(Response.json({ release }));
  await submit();
  await expect(pending).resolves.toEqual({ ...manager, unread: false });
});

it.each(['cancel', 'close', 'unmount'])('h5 aborts on %s and ignores a late release', async action => {
  const { pending } = await openSheet();
  let finish!: (response: Response) => void;
  fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  await submit();
  expect(props['refund-approver-confirm'].disabled).toBe(true);
  const signal = fetchMock.mock.calls[1][1]?.signal;
  expect(signal?.aborted).toBe(false);
  act(() => {
    if (action === 'cancel') props['refund-approver-cancel'].onPress();
    else if (action === 'close') props.dialog.onOpenChange(false);
    else root.unmount();
  });
  expect(signal?.aborted).toBe(true);
  await expect(pending).resolves.toBeNull();
  if (action !== 'unmount') {
    expect(props.dialog.open).toBe(false);
    await openSheet();
    act(() => { props['refund-approver-password'].onChangeText('new password'); });
  }
  await act(async () => { finish(Response.json({ release })); });
  if (action !== 'unmount') {
    expect(props.dialog.open).toBe(true);
    expect(props['refund-approver-password'].value).toBe('new password');
  }
});

it('h5 unmount during the info read aborts it and opens nothing', async () => {
  let finish!: (response: Response) => void;
  fetchMock.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  const pending = approve(envelope);
  act(() => root.unmount());
  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  finish(Response.json({ refundRelease: { v: 1 } }));
  await expect(pending).resolves.toBeNull();
  expect(props['refund-approver-username']).toBeUndefined();
});

async function unreadable(v = 2) {
  const { pending } = await openSheet(v);
  fetchMock.mockResolvedValueOnce(Response.json({ code: 'refund_unreadable' }, { status: 409 }));
  await submit();
  expect(JSON.parse(String(fetchMock.mock.calls.at(-1)![1]?.body))).not.toHaveProperty('unreadConfirmed');
  expect(props['refund-approver-password'].value).toBe('');
  expect(props['refund-approver-confirm'].disabled).toBe(true);
  return { pending };
}

it('b1 v1 keeps the unreadable line without offering a second step', async () => {
  await unreadable(1);
  expect(props['refund-approver-error'].children).toBe('vendurepos.refund_end.unreadable');
  expect(container.textContent).not.toContain('unread_confirm');
});

it.each([2, 3])('b2 v%i warns with the ISO refund amount and offers a second sign-in', async v => {
  await unreadable(v);
  expect(container.textContent).toContain('vendurepos.refund_end.unread_warning{"amount":"€5.00"}');
  expect(container.textContent).toContain('vendurepos.refund_end.unread_confirm');
  expect(props['refund-approver-error']).toBeUndefined();
});

it.each(['not_readable', 'nothing_paid'])('b3, b5, b8 two immediate presses make one confirmed request and use %s', async stripe => {
  const { pending } = await unreadable();
  fetchMock.mockResolvedValueOnce(Response.json({ release: { ...release, stripe } }));
  await submit(true);
  expect(fetchMock).toHaveBeenCalledTimes(3);
  expect(JSON.parse(String(fetchMock.mock.calls[2][1]?.body))).toEqual({
    refundRelease: envelope, releasedBy: 'lee', username: 'manager', password: ' secret ', unreadConfirmed: true,
  });
  await expect(pending).resolves.toEqual({ ...manager, unread: stripe === 'not_readable' });
  expect(props.dialog.open).toBe(false);
});

it.each([
  [409, 'refund_mismatch', 'refund_end.mismatch'], [409, 'refund_paid', 'refund_end.paid'],
  [409, 'refund_recorded', 'refund_end.recorded'], [503, 'refund_busy', 'refund_end.busy'],
  [401, 'approval_invalid_credentials', 'manager_approval.invalid_credentials'], [403, 'approval_forbidden', 'refund_end.forbidden'],
  [429, 'approval_rate_limited', 'manager_approval.rate_limited'], [0, '', 'manager_approval.store_unreachable'],
] as const)('b6 second step failure %i %s leaves the refund held', async (status, code, key) => {
  const { pending } = await unreadable();
  if (status) fetchMock.mockResolvedValueOnce(Response.json({ code }, { status }));
  else fetchMock.mockRejectedValueOnce(new Error('offline'));
  await submit();
  expect(props.dialog.open).toBe(true);
  expect(props['refund-approver-error'].children).toBe(`vendurepos.${key}`);
  expect(props['refund-approver-password'].value).toBe('');
  expect(container.textContent?.includes('unread_confirm')).toBe(status !== 409);
  fetchMock.mockRejectedValueOnce(new Error('offline'));
  await submit();
  expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body)).unreadConfirmed).toBe(status === 409 ? undefined : true);
  act(() => props.dialog.onOpenChange(false));
  await expect(pending).resolves.toBeNull();
});

it('b7 closing after the warning starts the next sign-in at the first step', async () => {
  const { pending } = await unreadable();
  act(() => props['refund-approver-cancel'].onPress());
  await expect(pending).resolves.toBeNull();
  await openSheet(2);
  expect(container.textContent).not.toContain('unread_confirm');
  fetchMock.mockResolvedValueOnce(Response.json({ release }));
  await submit();
  expect(JSON.parse(String(fetchMock.mock.calls[3][1]?.body))).not.toHaveProperty('unreadConfirmed');
});

const doubt = { orderId: 'order-1', totalMinor: 95200, givenUpMinor: 100000 };
it('b11, b16 shows ISO yen, posts the exact raw doubt without info and returns only a matching approval', async () => {
  act(() => root.render(createElement(Host, { currency: 'JPY' })));
  let pending!: ReturnType<typeof approveDoubt>;
  act(() => { pending = approveDoubt(doubt); });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(props['refund-approver-title'].children).toBe('vendurepos.refund_end.doubt_title');
  expect(container.textContent).toContain('vendurepos.refund_end.doubt_intro{"amount":"¥1,000","total":"¥952"}');
  expect(container.textContent).toContain('vendurepos.refund_end.doubt_confirm');
  expect(props['refund-approver-password'].value).toBe('');
  fetchMock.mockResolvedValueOnce(Response.json({ refundApproval: { ...doubt, ...manager, expiresAt: createdAt } }));
  await submit();
  expect(fetchMock).toHaveBeenCalledOnce();
  const [url, options] = fetchMock.mock.calls[0];
  expect(url).toBe(`${session.url}/tally/v1/register-approvals`);
  expect(options?.method).toBe('POST');
  expect(JSON.parse(String(options?.body))).toEqual({ refundInDoubt: doubt, refundedBy: 'lee', username: 'manager', password: ' secret ' });
  await expect(pending).resolves.toMatchObject(manager);
  expect(props.dialog.open).toBe(false);
});

it.each([
  ['b13', 409, 'refund_approval_not_needed', 'refund_end.doubt_not_needed'],
  ['b14', 404, 'approval_order_unknown', 'refund_end.doubt_failed'],
  ['b14', 401, 'approval_invalid_credentials', 'manager_approval.invalid_credentials'],
  ['b14', 403, 'approval_forbidden', 'refund_end.doubt_forbidden'],
  ['b14', 429, 'approval_rate_limited', 'manager_approval.rate_limited'],
  ['b14', 503, 'unavailable', 'refund_end.doubt_failed'], ['b14', 0, '', 'manager_approval.store_unreachable'],
] as const)('%s approval failure %i %s clears the password and grants nothing', async (_, status, code, key) => {
  let pending!: ReturnType<typeof approveDoubt>;
  act(() => { pending = approveDoubt(doubt); });
  if (status) fetchMock.mockResolvedValueOnce(Response.json({ code, message: ' secret ' }, { status }));
  else fetchMock.mockRejectedValueOnce(new Error('offline'));
  await submit();
  expect(props['refund-approver-error'].children).toBe(`vendurepos.${key}`);
  expect(props['refund-approver-password'].value).toBe('');
  expect(props.dialog.open).toBe(true);
  act(() => props.dialog.onOpenChange(false));
  await expect(pending).resolves.toBeNull();
});
