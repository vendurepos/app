// @vitest-environment happy-dom
import type { VendureMoneyUnits } from '@tallyui/connector-vendure';
import type { ServerCapabilities } from '@tallyui/core';
import { deriveDrawerTerms, type useRegisterSession } from '@tallyui/pos';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useApprovalSheet } from './approval-sheet';
import type { Session } from './session';

const props: Record<string, any> = {};
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@tallyui/components', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) => open ? children : null,
  DialogContent: ({ children }: { children: ReactNode }) => children,
  DialogTitle: ({ children }: { children: ReactNode }) => children,
  Input: ({ children }: { children: ReactNode }) => children,
  Label: () => null,
  Button: (button: { testID: string; disabled?: boolean; children: ReactNode }) => {
    props[button.testID] = button;
    return createElement('button', { 'data-testid': button.testID, disabled: button.disabled }, button.children);
  },
  InputField: (field: { testID: string }) => {
    props[field.testID] = field;
    return createElement('input', { 'data-testid': field.testID });
  },
  Text: ({ testID, children }: { testID?: string; children: ReactNode }) => createElement('span', { 'data-testid': testID }, children),
  useT: () => (key: string) => key,
}));

const session = { url: 'https://shop.example.com', token: 't', channelToken: 'chan' } as Session;
const capabilities = { orderCreate: 5, register: 3, registerApproval: { thresholdMinor: 500 } } as ServerCapabilities;
const closureApprovalInput = vi.fn<ReturnType<typeof useRegisterSession>['actions']['closureApprovalInput']>();
const register = { liveAtStore: true, session: { id: 'sess-1' }, expected: { cash: 10000, external: 2000 }, actions: { closureApprovalInput } } as unknown as ReturnType<typeof useRegisterSession>;
const JPY_P2 = { precision: 2, currency: 'JPY', capabilities: { moneyUnits: 'store' } } as const;
const EUR = { precision: 2, currency: 'EUR', capabilities: undefined };
let approve: ReturnType<typeof useApprovalSheet>['approve'];
let approving: ReturnType<typeof useApprovalSheet>['approving'];
let reapprove: ReturnType<typeof useApprovalSheet>['reapprove'];
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Host({ units, till = register, caps = capabilities }: { units: VendureMoneyUnits; till?: typeof register; caps?: ServerCapabilities }) {
  const sheet = useApprovalSheet({ session, capabilities: caps, register: till, units });
  approve = sheet.approve;
  approving = sheet.approving;
  reapprove = sheet.reapprove;
  return sheet.dialog;
}

beforeEach(() => {
  closureApprovalInput.mockReset();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(() => {
  act(() => root?.unmount());
  vi.unstubAllGlobals();
  for (const key of Object.keys(props)) delete props[key];
});

async function openSheet(info: object | Promise<object>, units: VendureMoneyUnits, status = 200, till = register, caps = capabilities,
  leaveOut?: { saleId: string; amountMinor: number }[]) {
  const posts: unknown[] = [];
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === `${session.url}/tally/v1/info` && (init?.method ?? 'GET') === 'GET') return Response.json(await info, { status });
    if (url === `${session.url}/tally/v1/register-approvals` && init?.method === 'POST') {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ approval: 'proof', approvedBy: '7', approvedByName: 'Mo Manager' });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal('fetch', fetch);
  await act(async () => root.render(createElement(Host, { units, till, caps })));
  const beforeApproval = approving;
  let pending!: ReturnType<typeof approve>;
  await act(async () => { pending = approve({ counted: { cash: 9000, external: 2500 }, leaveOut }); });
  return { pending, posts, fetch, beforeApproval };
}

async function submit() {
  act(() => {
    props['approver-username'].onChangeText('manager');
    props['approver-password'].onChangeText('pw-secret');
  });
  await act(async () => { props['approver-confirm'].onPress(); });
}

it('keeps approving true from the store info read through manager sign-in', async () => {
  let answerInfo!: (info: object) => void;
  const info = new Promise<object>((resolve) => { answerInfo = resolve; });
  const { pending, beforeApproval, fetch } = await openSheet(info, EUR);
  expect(beforeApproval).toBe(false);
  expect(fetch).toHaveBeenCalledOnce();
  expect(container.childElementCount).toBe(0);
  expect(approving).toBe(true);
  await act(async () => { answerInfo({}); });
  expect(container.querySelector('[data-testid="approver-username"]')).not.toBeNull();
  expect(approving).toBe(true);
  await submit();
  await expect(pending).resolves.toMatchObject({ approvedBy: '7' });
  expect(approving).toBe(false);
});

it('clears approving when the sheet is cancelled', async () => {
  const { pending } = await openSheet({}, EUR);
  expect(approving).toBe(true);
  await act(async () => { props['approver-cancel'].onPress(); });
  await expect(pending).resolves.toBeNull();
  expect(approving).toBe(false);
});

it('leaves approving false while a reapproval sheet is open', async () => {
  await act(async () => root.render(createElement(Host, { units: EUR })));
  act(() => { void reapprove({ sessionId: 'sess-1', closureId: 'closure-1', code: 'register_approval_required', variance: { cash: 600 }, liveAtStore: true }); });
  expect(container.querySelector('[data-testid="approver-username"]')).not.toBeNull();
  expect(approving).toBe(false);
});

it.each(['register_approval_invalid', 'register_approval_required'] as const)('A5. reapprove after a 404 for %s', async (code) => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ code: 'approval_request_unknown' }, { status: 404 }))
    .mockResolvedValueOnce(Response.json({ approval: 'proof', approvedBy: '7', approvedByName: 'Mo Manager' }));
  vi.stubGlobal('fetch', fetch);
  await act(async () => root.render(createElement(Host, { units: EUR })));
  const needed = { sessionId: 'sess-1', closureId: 'closure-1', code, variance: { cash: 600 }, liveAtStore: true };
  let pending!: ReturnType<typeof reapprove>;
  act(() => { pending = reapprove(needed); });
  await submit();
  const credentials = { sessionId: needed.sessionId, username: 'manager', password: 'pw-secret' };
  const byId = { ...credentials, closureId: needed.closureId };
  const posts = fetch.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  if (code === 'register_approval_invalid') {
    expect(posts).toEqual([byId, { ...credentials, variance: needed.variance }]);
    await expect(pending).resolves.toEqual({ approvedBy: '7', approval: 'proof' });
  } else {
    expect(posts).toEqual([byId]);
    expect(container.querySelector('[data-testid="approver-error"]')?.textContent).toBe('vendurepos.manager_approval.request_unknown');
  }
});

it('an advertised store gets the counted figures in store units, and the till keeps its own variance', async () => {
  const { pending, posts } = await openSheet({ registerApprovalCounted: { v: 1 } }, JPY_P2);
  await submit();
  expect(posts).toEqual([{ sessionId: 'sess-1', counted: { cash: 900000, external: 250000 }, username: 'manager', password: 'pw-secret' }]);
  await expect(pending).resolves.toEqual({ approvedBy: '7', approvedByName: 'Mo Manager', approval: 'proof', approvedVariance: { cash: -1000, external: 500 } });
});

const at7 = { ...capabilities, register: 7 };
const countedForm = { registerApprovalCounted: { v: 1 } };
const credentials = { sessionId: 'sess-1', username: 'manager', password: 'pw-secret' };
const signed = { approvedBy: '7', approvedByName: 'Mo Manager', approval: 'proof', approvedVariance: { cash: -1000, external: 500 } };

it('s1: register 7 posts held payments in store units and returns the original amounts and opening variance', async () => {
  const payment = { clientPaymentId: 'p1', method: 'cash', amountMinor: 904 };
  closureApprovalInput.mockResolvedValue({ variance: { cash: 1 }, refundIds: ['r1', 'r2'], heldPayments: [payment] });
  const { pending, posts } = await openSheet(countedForm, JPY_P2, 200, register, at7);
  expect(closureApprovalInput).toHaveBeenCalledExactlyOnceWith({ cash: 9000, external: 2500 }, { leaveOut: undefined });
  await submit();
  expect(posts).toEqual([{ ...credentials, counted: { cash: 900000, external: 250000 },
    refundIds: ['r1', 'r2'], heldPayments: [{ ...payment, amountMinor: 90400 }] }]);
  await expect(pending).resolves.toEqual({ ...signed, approvedRefundIds: ['r1', 'r2'], approvedHeldPayments: [{ ...payment, amountMinor: 904 }] });
});

it.each([true, false])('s2: register 7 preserves whether empty lists were supplied (%s)', async (supplied) => {
  const lists = supplied ? { refundIds: [], heldPayments: [] } : {};
  closureApprovalInput.mockResolvedValue({ variance: {}, ...lists });
  const { pending, posts } = await openSheet(countedForm, EUR, 200, register, at7);
  await submit();
  expect(posts).toStrictEqual([{ ...credentials, counted: { cash: 9000, external: 2500 }, ...lists }]);
  await expect(pending).resolves.toStrictEqual(supplied ? { ...signed, approvedRefundIds: [], approvedHeldPayments: [] } : signed);
});

it('s3: register 5 approves counted figures without reading or returning lists', async () => {
  const { pending, posts } = await openSheet(countedForm, EUR, 200, register, { ...capabilities, register: 5 });
  await submit();
  expect(closureApprovalInput).not.toHaveBeenCalled();
  expect(posts).toEqual([{ ...credentials, counted: { cash: 9000, external: 2500 } }]);
  await expect(pending).resolves.toStrictEqual(signed);
});

it('s4: register 7 without the counted form approves the variance without reading lists', async () => {
  const { posts } = await openSheet({}, EUR, 200, register, at7);
  await submit();
  expect(closureApprovalInput).not.toHaveBeenCalled();
  expect(posts).toEqual([{ ...credentials, variance: { cash: -1000, external: 500 } }]);
});

it('s5: the approval read leaves out the same sales as the close', async () => {
  const leaveOut = [{ saleId: 'sale-1', amountMinor: 904 }];
  closureApprovalInput.mockResolvedValue({ variance: {} });
  await openSheet(countedForm, EUR, 200, register, at7, leaveOut);
  expect(closureApprovalInput).toHaveBeenCalledExactlyOnceWith({ cash: 9000, external: 2500 }, { leaveOut });
});

it('s6: a failed list read rejects approval without opening a sheet or posting', async () => {
  const error = new Error('read failed');
  closureApprovalInput.mockRejectedValue(error);
  let answerInfo!: (info: object) => void;
  const info = new Promise<object>((resolve) => { answerInfo = resolve; });
  const { pending, posts } = await openSheet(info, EUR, 200, register, at7);
  await act(async () => {
    answerInfo(countedForm);
    await expect(pending).rejects.toBe(error);
  });
  expect(posts).toEqual([]);
  expect(container.childElementCount).toBe(0);
  expect(approving).toBe(false);
});

it("a store without the counted form at the currency's own precision gets the variance, as before", async () => {
  const { posts } = await openSheet({}, EUR);
  await submit();
  expect(posts).toEqual([{ sessionId: 'sess-1', variance: { cash: -1000, external: 500 }, username: 'manager', password: 'pw-secret' }]);
});

it("m5: a store without the counted form gets the variance without the late refund, and the till keeps its own", async () => {
  const terms = deriveDrawerTerms({ session: { id: 'sess-1', countedFloatMinor: 10952 }, movements: [],
    ledgerRowsBySession: [{ session_id: 'sess-1', status: 'captured', kind: 'external', method_id: 'external', amountMinor: 2000 }],
    refunds: [{ status: 'applied', sessionId: 'sess-0', appliedSessionId: 'sess-1', result: { byMethod: { cash: 952 } } }] } as never);
  expect(terms.expected).toEqual(register.expected);
  const { pending, posts } = await openSheet({}, EUR, 200, { ...register, terms });
  await submit();
  expect(posts).toEqual([{ sessionId: 'sess-1', variance: { cash: -1952, external: 500 }, username: 'manager', password: 'pw-secret' }]);
  await expect(pending).resolves.toEqual({ approvedBy: '7', approvedByName: 'Mo Manager', approval: 'proof', approvedVariance: { cash: -1000, external: 500 } });
});

it('a scaled store without the counted form refuses with a plain reason and posts nothing', async () => {
  const { pending, fetch } = await openSheet({}, JPY_P2);
  expect(container.querySelector('[data-testid="approver-refused"]')?.textContent).toBe('vendurepos.approval_sheet.precision_unsupported');
  expect(container.querySelector('[data-testid="approver-confirm"]')).toBeNull();
  expect(container.querySelector('[data-testid="approver-username"]')).toBeNull();
  act(() => { props['approver-cancel'].onPress(); });
  await expect(pending).resolves.toBeNull();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${session.url}/tally/v1/info`]);
});

it('a scaled store whose info read fails says the store could not be reached, not that the plugin is old', async () => {
  const { pending, fetch } = await openSheet({}, JPY_P2, 500);
  expect(container.querySelector('[data-testid="approver-unreachable"]')?.textContent).toBe('vendurepos.approval_sheet.store_unreachable');
  expect(container.querySelector('[data-testid="approver-refused"]')).toBeNull();
  expect(container.querySelector('[data-testid="approver-confirm"]')).toBeNull();
  act(() => { props['approver-cancel'].onPress(); });
  await expect(pending).resolves.toBeNull();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([`${session.url}/tally/v1/info`]);
});

it('unmounting during the info read resolves null and opens nothing', async () => {
  let answerInfo!: (info: object) => void;
  const info = new Promise<object>((resolve) => { answerInfo = resolve; });
  const { pending } = await openSheet(info, JPY_P2);
  act(() => { root.unmount(); root = null; });
  await act(async () => { answerInfo({ registerApprovalCounted: { v: 1 } }); });
  await expect(pending).resolves.toBeNull();
  expect(container.childElementCount).toBe(0);
});
