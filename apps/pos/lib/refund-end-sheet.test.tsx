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
    InputField: control, Button: control, Text: control, useT: () => (key: string) => key,
  };
});

const session = { url: 'https://shop.example.com', token: 't', channelToken: 'chan' } as Session;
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
let root: ReturnType<typeof createRoot>;

function Host() {
  const sheet = useRefundEndSheet({ session, cashierRef: 'lee' });
  approve = sheet.approve;
  return sheet.dialog;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', fetchMock.mockReset());
  root = createRoot(document.createElement('div'));
  act(() => root.render(createElement(Host)));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  for (const key of Object.keys(props)) delete props[key];
});

async function openSheet() {
  fetchMock.mockResolvedValueOnce(Response.json({ refundRelease: { v: 1 } }));
  let pending!: ReturnType<typeof approve>;
  await act(async () => { pending = approve(envelope); });
  expect(props.dialog.open).toBe(true);
  return { pending };
}

async function submit() {
  act(() => {
    props['refund-approver-username'].onChangeText(' manager ');
    props['refund-approver-password'].onChangeText(' secret ');
  });
  expect(props['refund-approver-confirm'].disabled).toBe(false);
  await act(async () => { props['refund-approver-confirm'].onPress(); });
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
  await expect(pending).resolves.toEqual(manager);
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
  await expect(pending).resolves.toEqual(manager);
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
