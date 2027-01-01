// @vitest-environment happy-dom
import type { RefundNeedsAdminNoticeProps } from '@tallyui/components';
import type { OrderRefundEnvelope, OrderRefundWire, ServerCapabilities } from '@tallyui/core';
import { addPosRefundCollection, mintUuid, releaseRefund, type PosRefund, type PosRefundCollection, type RegisterSession } from '@tallyui/pos';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { createRxDatabase, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { RefundSheet, useOpenSessionId } from './refund-sheet';
import type { Session } from './session';
import { buildRefundEnvelope, sendTillRefund, type RefundAttempt, type TillOrder } from './till-refund';

const props: Record<string, any> = {};
const approve = vi.fn();
const approveDoubt = vi.fn();
const onReload = vi.fn();
const notice = (): RefundNeedsAdminNoticeProps => props.notice;
vi.mock('@tallyui/pos', async (original) => {
  const pos = await original<typeof import('@tallyui/pos')>();
  return { ...pos, releaseRefund: vi.fn(pos.releaseRefund) };
});
vi.mock('./refund-end-sheet', () => ({ useRefundEndSheet: () => ({
  approve, approveDoubt, dialog: createElement('div', { 'data-testid': 'approval-dialog' }),
}) }));
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@tallyui/components', () => {
  const Box = ({ testID, children }: { testID?: string; children?: ReactNode }) => createElement('div', { 'data-testid': testID }, children);
  return {
    HStack: Box, VStack: Box, Input: Box, Label: Box, Text: Box, Switch: Box,
    parsePrice: (text: string, currency: string) => Math.round(Number(text) * (currency === 'JPY' ? 1 : 100)),
    RefundNeedsAdminNotice: (input: RefundNeedsAdminNoticeProps) => {
      props.notice = input;
      return createElement(Box, { testID: 'notice' });
    },
    InputField: (field: { testID: string; value: string; onChangeText(text: string): void }) => {
      props[field.testID] = field;
      return createElement(Box, { testID: field.testID });
    },
    Button: (button: { testID: string; disabled?: boolean; children: ReactNode }) => {
      props[button.testID] = button;
      return createElement('button', { 'data-testid': button.testID, disabled: button.disabled }, button.children);
    },
  };
});
vi.mock('./sign-in-again', () => ({ SignInAgain: () => createElement('div', { 'data-testid': 'sign-in-again' }) }));
vi.mock('./use-app-t', () => ({ useAppT: () => englishT }));
vi.mock('./till-refund', async (original) => ({ ...await original<typeof import('./till-refund')>(), sendTillRefund: vi.fn() }));

const NOW = '2026-12-24T09:00:00.000Z';
const euroSession = { url: 'https://shop.example.com', token: 't', channelToken: 'chan', email: 'sam@example.com', moneyPrecision: 2, settings: { currency: 'EUR' } } as unknown as Session;
const euroOrder = {
  id: 'order-1', code: 'ABC123', state: 'PaymentSettled', orderPlacedAt: NOW, updatedAt: NOW, currencyCode: 'EUR',
  totalQuantity: 2, total: 1600, totalWithTax: 1904, customer: null, active: false,
  lines: [{ id: 'L1', quantity: 2, orderPlacedQuantity: 2, proratedUnitPrice: 800, proratedUnitPriceWithTax: 952, proratedLinePrice: 1600,
    proratedLinePriceWithTax: 1904, taxRate: 19, productVariant: { id: 'v1', name: 'Mug', sku: 'MUG' }, unitPrice: 800, unitPriceWithTax: 952,
    linePrice: 1600, linePriceWithTax: 1904, discountedLinePrice: 1600, discountedLinePriceWithTax: 1904, discounts: [] }],
  shippingLines: [], surcharges: [], subTotal: 1600, subTotalWithTax: 1904, shipping: 0, shippingWithTax: 0, taxSummary: [], discounts: [], couponCodes: [],
  payments: [{ id: 'p1', method: 'cash', amount: 1904, state: 'Settled', transactionId: '', createdAt: NOW, metadata: { tender: { method: 'cash' } }, refunds: [] }],
  customFields: { tallyClientOrderId: 'client-1' },
} as unknown as TillOrder;
let session: Session;
let capabilities: ServerCapabilities;
let order: TillOrder;
let stale: boolean | undefined;
const register = (id: string, status: string) => ({ id, status, register_id: 'r1' }) as unknown as RegisterSession;
// The refund made in session A, whose answer was lost.
const envelope = buildRefundEnvelope(euroOrder, { quantities: { L1: 1 }, reason: 'Damaged', restock: true },
  { sessionId: 'A', registerId: 'r1', deviceId: 'd1', cashierRef: 'sam' }, 2, { id: 'command-1', clientRefundId: 'refund-1', now: NOW });
const pending: PosRefund = { id: 'refund-1', commandId: 'command-1', orderId: 'order-1', sessionId: 'A', registerId: 'r1', envelope,
  status: 'pending', createdAt: NOW, updatedAt: NOW };

let database: RxDatabase;
let refunds: PosRefundCollection;
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let answer: (attempt: RefundAttempt) => void;
const onRefunded = vi.fn();
beforeEach(async () => {
  onRefunded.mockReset();
  approve.mockReset();
  approveDoubt.mockReset();
  onReload.mockReset();
  vi.mocked(releaseRefund).mockClear();
  session = euroSession;
  capabilities = { orderRefund: 1 } as ServerCapabilities;
  order = euroOrder;
  stale = undefined;
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  database = await createRxDatabase({ name: `refund-sheet-${mintUuid()}`, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }), multiInstance: false });
  refunds = await addPosRefundCollection(database);
  await refunds.insert(pending);
  container = document.createElement('div');
  root = createRoot(container);
  vi.mocked(sendTillRefund).mockReset().mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
});
afterEach(async () => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  for (const key of Object.keys(props)) delete props[key];
  await database.close();
});

const all = (testID: string) => Array.from(container.querySelectorAll(`[data-testid="${testID}"]`));
/** The screen around the sheet: it stays mounted when the sheet is left. */
function Host({ registerSession, sheet }: { registerSession: RegisterSession | null; sheet: boolean }) {
  const openSessionId = useOpenSessionId(registerSession);
  return sheet ? createElement(RefundSheet, { order, stale, session, cashierRef: 'sam', refunds, registerSession, openSessionId, deviceId: 'd1', capabilities,
    onRefunded, onReload }) : null;
}
async function show(registerSession: RegisterSession | null, sheet = true) {
  await act(async () => root.render(createElement(Host, { registerSession, sheet })));
}
/** Opens the order: the sheet finds the pending refund in the collection. */
async function open(registerSession: RegisterSession | null) {
  await show(registerSession);
  await act(async () => { await vi.waitFor(() => expect(container.textContent).toContain("The store hasn't answered the last refund")); });
}
async function press() {
  await act(async () => { props['refund-send-again'].onPress(); });
  expect(sendTillRefund).toHaveBeenCalledOnce();
  return vi.mocked(sendTillRefund).mock.calls[0][5]!;
}

it.each([['no register session', null], ['a counting register', register('A', 'counting')], ['a closed register', register('A', 'closed')]] as const)(
  's1, s2: with %s the waiting refund stays, and the sheet asks for an open register instead of sending', async (_, registerSession) => {
    await open(registerSession);
    expect(all('refund-send-again')).toEqual([]);
    expect(all('refund-needs-register').map((node) => node.textContent)).toEqual([englishT('vendurepos.refund_sheet.needs_register')]);
    expect(all('refund-message')).toHaveLength(1);
    expect(all('refund-start')).toEqual([]);
    expect(sendTillRefund).not.toHaveBeenCalled();
    expect((await refunds.findOne('refund-1').exec())!.toJSON()).toEqual(pending);
  });

it('s3: opening the register brings the button back, and it sends the same refund', async () => {
  await open(null);
  expect(all('refund-send-again')).toEqual([]);
  await show(register('B', 'open'));
  expect(all('refund-send-again')).toHaveLength(1);
  expect(all('refund-needs-register')).toEqual([]);
  await press();
  const sent = vi.mocked(sendTillRefund).mock.calls[0][2] as OrderRefundEnvelope;
  expect(sent).toEqual(envelope);
  expect([sent.id, sent.payload.clientRefundId]).toEqual(['command-1', 'refund-1']);
  await act(async () => answer({ kind: 'pending', record: pending }));
});

it.each([
  ['s4: another open session', register('C', 'open'), 'C'], ['s4: a counting session', register('B', 'counting'), 'B'],
  ['s5: a closed session', register('B', 'closed'), undefined], ['s5: no session', null, undefined],
] as const)('%s by the time the answer comes: the refund is given the session of that moment', async (_, later, expected) => {
  await open(register('B', 'open'));
  const openSessionId = await press();
  expect(openSessionId()).toBe('B');
  await show(later);
  expect(openSessionId()).toBe(expected);
  await act(async () => answer({ kind: 'pending', record: pending }));
});

it('s6: the sheet is left before the answer comes: the refund is still given the session of that moment', async () => {
  await open(register('B', 'open'));
  const openSessionId = await press();
  await show(register('B', 'open'), false);
  expect(all('refund-sheet')).toEqual([]);
  await show(register('C', 'open'), false);
  expect(openSessionId()).toBe('C');
  await show(register('C', 'closed'), false);
  expect(openSessionId()).toBeUndefined();
  await act(async () => answer({ kind: 'pending', record: pending }));
});

const sent = () => vi.mocked(sendTillRefund).mock.calls.map(call => call[2]);
const texts = (id: string) => all(id).map(node => node.textContent);
const question = '€10.00 of this sale was already refunded in Stripe. Refund another €9.52?';

async function refuse(foundRefundsMinor: number) {
  const last = sent().at(-1)!;
  const error = { code: 'found_refunds_unconfirmed', message: 'Confirm', data: { foundRefundsMinor } };
  const record: PosRefund = { ...pending, status: 'rejected', commandId: last.id, id: last.payload.clientRefundId, envelope: last, error };
  // The till stores the refusal before the sheet gets it.
  await refunds.incrementalUpsert(record);
  await act(async () => answer({ kind: 'answered', record, outcome: { kind: 'rejected', error } }));
}

async function ask(foundRefundsMinor = 1000) {
  capabilities = { orderCreate: 1, orderRefund: 4 };
  const v4 = buildRefundEnvelope(order, { quantities: { L1: 1 }, reason: 'Damaged', restock: true },
    { sessionId: 'A', registerId: 'r1', deviceId: 'd1', cashierRef: 'sam' }, 2, { id: 'command-1', clientRefundId: 'refund-1', now: NOW }, 4);
  await (await refunds.findOne(pending.id).exec())!.incrementalPatch({ envelope: v4 });
  await open(register('A', 'open'));
  await press();
  expect(sent()).toEqual([v4]);
  await refuse(foundRefundsMinor);
}

async function confirm(twice = false) {
  await act(async () => {
    props['refund-correction-confirm'].onPress();
    if (twice) props['refund-correction-confirm'].onPress();
  });
}

it('h1: one question replaces the resend, and yes sends one new refund with the found figure', async () => {
  await ask();
  expect(texts('refund-message')).toEqual([question]);
  expect(texts('refund-correction-confirm')).toEqual(['Refund €9.52']);
  expect(texts('refund-correction-cancel')).toEqual(['Cancel']);
  for (const id of ['refund-send-again', 'refund-start', 'refund-form']) expect(all(id)).toEqual([]);
  expect(sendTillRefund).toHaveBeenCalledOnce();
  await confirm();
  expect(sendTillRefund).toHaveBeenCalledTimes(2);
  const [first, yes] = sent();
  expect(yes).toMatchObject({ version: 4, payload: { totalMinor: 952, foundRefundsMinor: 1000 } });
  expect(yes.id).not.toBe(first.id);
  expect(yes.payload.clientRefundId).not.toBe(first.payload.clientRefundId);
});

it('h2: no clears the question and both buttons and brings back the start button without sending', async () => {
  await ask();
  expect(texts('refund-message')).toEqual([question]);
  await act(async () => { props['refund-correction-cancel'].onPress(); });
  for (const id of ['refund-message', 'refund-correction-confirm', 'refund-correction-cancel']) expect(all(id)).toEqual([]);
  expect(sendTillRefund).toHaveBeenCalledOnce();
  expect(all('refund-start')).toHaveLength(1);
});

it('h3: two presses of yes before a render send only once', async () => {
  await ask();
  await confirm(true);
  expect(sendTillRefund).toHaveBeenCalledTimes(2);
  expect(sent()[1].payload).toHaveProperty('foundRefundsMinor', 1000);
});

it('h4: a higher total asks again and the next yes sends the new figure with new ids', async () => {
  await ask();
  await confirm();
  await refuse(1200);
  expect(texts('refund-message')).toEqual(['€12.00 of this sale was already refunded in Stripe. Refund another €9.52?']);
  expect(sendTillRefund).toHaveBeenCalledTimes(2);
  await confirm();
  expect(sendTillRefund).toHaveBeenCalledTimes(3);
  expect(sent()[1].payload).toHaveProperty('foundRefundsMinor', 1000);
  expect(sent()[2].payload).toHaveProperty('foundRefundsMinor', 1200);
  expect(new Set(sent().map(command => command.id)).size).toBe(3);
  expect(new Set(sent().map(command => command.payload.clientRefundId)).size).toBe(3);
});

it('h5: yen at precision 2 shows the ISO amount and sends the raw figure', async () => {
  session = { ...session, settings: { ...session.settings, currency: 'JPY' }, moneyPrecision: 2 };
  order = { ...order, currencyCode: 'JPY', total: 160000, totalWithTax: 190400,
    lines: order.lines.map(line => ({ ...line, proratedLinePrice: 160000, proratedLinePriceWithTax: 190400 })),
    payments: order.payments!.map(payment => ({ ...payment, amount: 190400 })) };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ data: { order } })));
  await ask(100000);
  expect(texts('refund-message')).toEqual(['¥1,000 of this sale was already refunded in Stripe. Refund another ¥952?']);
  expect(texts('refund-correction-confirm')).toEqual(['Refund ¥952']);
  await confirm();
  expect(sendTillRefund).toHaveBeenCalledTimes(2);
  expect(vi.mocked(sendTillRefund).mock.calls[1][3]).toMatchObject({ totalMinor: 95200, foundRefundsMinor: 100000 });
});

it('h6: refund_recorded closes the form and clears the quantity and reason', async () => {
  await (await refunds.findOne(pending.id).exec())!.remove();
  capabilities = { orderCreate: 1, orderRefund: 4 };
  await show(register('A', 'open'));
  await act(async () => { props['refund-start'].onPress(); });
  await act(async () => {
    props['refund-qty-L1'].onChangeText('1');
    props['refund-reason'].onChangeText('Damaged');
  });
  expect(all('refund-form')).toHaveLength(1);
  await act(async () => { props['refund-submit'].onPress(); });
  expect(sendTillRefund).toHaveBeenCalledOnce();
  await refuse(1000);
  await confirm();
  const last = sent()[1];
  const record: PosRefund = { ...pending, status: 'rejected', commandId: last.id, id: last.payload.clientRefundId, envelope: last };
  await act(async () => answer({ kind: 'answered', record, outcome: { kind: 'rejected', error: {
    code: 'refund_recorded', message: 'Recorded', data: { refundedMinor: 300 },
  } } }));
  expect(texts('refund-message')).toEqual(['Stripe already paid back €3.00 of this €9.52 refund. Nothing more was refunded now. Check whether the customer got the other €6.52 before you refund it.']);
  for (const id of ['refund-form', 'refund-correction-confirm', 'refund-correction-cancel', 'refund-send-again']) expect(all(id)).toEqual([]);
  expect(all('refund-start')).toHaveLength(1);
  expect(onRefunded).toHaveBeenCalledOnce();
  expect(sendTillRefund).toHaveBeenCalledTimes(2);
  await act(async () => { props['refund-start'].onPress(); });
  expect(props['refund-qty-L1'].value).toBe('');
  expect(props['refund-reason'].value).toBe('');
});

const manager = { approvedBy: '7', approvedByName: 'Mo' };
const heldError = (reason: string) => ({ code: 'needs_admin', message: 'Check the payment', data: { reason } });
const held: PosRefund = { ...pending, error: heldError('session_closed') };

async function openHeld(registerSession: RegisterSession | null = register('B', 'open'), reason = 'session_closed') {
  await (await refunds.findOne(pending.id).exec())!.incrementalPatch({ error: heldError(reason) });
  await show(registerSession);
  await act(async () => { await vi.waitFor(() => expect(all('notice')).toHaveLength(1)); });
}

it('m1: the notice shows the stored reason and message in place of the ordinary pending controls', async () => {
  await openHeld();
  expect(notice()).toMatchObject({ reason: 'session_closed', message: 'Check the payment' });
  expect(all('refund-sheet')[0].querySelector('[data-testid="approval-dialog"]')).toBeTruthy();
  for (const id of ['refund-message', 'refund-send-again', 'refund-start']) expect(all(id)).toEqual([]);
});

it('m2: held_at_stripe keeps the detail in the app warning alone', async () => {
  await openHeld(register('B', 'open'), 'held_at_stripe');
  expect(notice().reason).toBe('held_at_stripe');
  expect(notice().message).toBeUndefined();
  expect(texts('refund-message')).toEqual([englishT('vendurepos.till_refund.held_at_stripe', { detail: 'Check the payment' })]);
});

it('m3: a needs_admin answer and unknown or refused resends show the record returned each time', async () => {
  await open(register('B', 'open'));
  expect(all('notice')).toEqual([]);
  await press();
  await act(async () => answer({ kind: 'answered', record: held, outcome: {
    kind: 'needs_admin', reason: 'session_closed', message: 'Check the payment',
  } }));
  expect(all('notice')).toHaveLength(1);
  expect(notice().reason).toBe('session_closed');
  for (const outcome of [{ kind: 'unknown', reason: 'transport_error' }, { kind: 'refused', status: 403, reason: 'forbidden' }] as const) {
    await act(async () => { notice().onCheckAgain!(); });
    const record = { ...held, error: { ...heldError('payment_failed'), message: outcome.kind } };
    await act(async () => answer({ kind: 'answered', record, outcome }));
    expect(all('notice')).toHaveLength(1);
    expect(notice()).toMatchObject({ reason: 'payment_failed', message: outcome.kind });
    for (const id of ['refund-message', 'refund-send-again', 'refund-start']) expect(all(id)).toEqual([]);
  }
});

it('m4: unauthorized shows the sign-in prompt alongside the notice', async () => {
  await openHeld();
  await act(async () => { notice().onCheckAgain!(); });
  await act(async () => answer({ kind: 'answered', record: held, outcome: { kind: 'unauthorized' } }));
  expect(texts('refund-message')).toEqual([englishT('vendurepos.till_refund.unauthorized')]);
  expect(all('sign-in-again')).toHaveLength(1);
  expect(all('notice')).toHaveLength(1);
  expect(all('refund-send-again')).toEqual([]);
});

it('m5: Check again sends the stored envelope with both original ids', async () => {
  await openHeld();
  await act(async () => { notice().onCheckAgain!(); });
  expect(sent()).toEqual([envelope]);
  await act(async () => answer({ kind: 'pending', record: held }));
  expect(all('notice')).toHaveLength(1);
});

it('m6: without an open register a manager can still end the refund', async () => {
  await openHeld(null);
  expect(notice().onCheckAgain).toBeUndefined();
  expect(all('refund-needs-register')).toHaveLength(1);
  expect(notice().release?.approve).toBeTypeOf('function');
  expect(notice().release?.onRelease).toBeTypeOf('function');
});

it('m7, m8, b4: the store ends the held refund first, the till records it and the next refund uses two new ids', async () => {
  await (await refunds.findOne(pending.id).exec())!.remove();
  await show(register('A', 'open'));
  const submit = async () => {
    await act(async () => {
      props['refund-qty-L1'].onChangeText('1');
      props['refund-reason'].onChangeText('Damaged');
    });
    await act(async () => { props['refund-submit'].onPress(); });
  };
  await act(async () => { props['refund-start'].onPress(); });
  await submit();
  const first = sent()[0];
  const wire = { ...first.payload, totalMinor: 95200 } as unknown as OrderRefundWire;
  const record = { ...held, commandId: first.id, id: first.payload.clientRefundId, envelope: { ...first, wire } };
  await refunds.insert(record);
  await act(async () => answer({ kind: 'answered', record, outcome: {
    kind: 'needs_admin', reason: 'session_closed', message: 'Check the payment',
  } }));
  const release = notice().release!;
  expect(release).toMatchObject({ refundId: record.id, amount: '€9.52', orderReference: 'ABC123' });
  approve.mockResolvedValue(manager);
  const approved = await release.approve!();
  expect(approved).toEqual(manager);
  expect(approve.mock.calls[0][0]).toBe(record.envelope);
  expect(releaseRefund).not.toHaveBeenCalled();
  await show(register('B', 'open'));
  const reason = 'No payment found';
  await act(async () => { expect(await release.onRelease({ reason, ...approved! })).toMatchObject({ released: true }); });
  expect(releaseRefund).toHaveBeenCalledOnce();
  expect(releaseRefund).toHaveBeenCalledWith({ refunds, id: record.id, commandId: first.id, reason, ...manager,
    sessionId: 'B', registerId: 'd1', currency: 'EUR' });
  expect((await refunds.findOne(record.id).exec())!.toJSON()).toMatchObject({
    status: 'rejected', error: { code: 'released_by_manager', data: { ...manager, reason } },
  });
  expect(onReload).toHaveBeenCalledOnce();
  expect(texts('refund-message')).toEqual([englishT('vendurepos.refund_sheet.ended')]);
  for (const id of ['notice', 'refund-form', 'refund-send-again']) expect(all(id)).toEqual([]);
  expect(all('refund-start')).toHaveLength(1);
  await act(async () => { props['refund-start'].onPress(); });
  expect(props['refund-qty-L1'].value).toBe('');
  expect(props['refund-reason'].value).toBe('');
  await submit();
  expect(sent()).toHaveLength(2);
  expect(sent()[1].id).not.toBe(first.id);
  expect(sent()[1].payload.clientRefundId).not.toBe(first.payload.clientRefundId);
});

it.each(['refused', 'cancelled'])('m9: approval %s leaves the refund pending and the notice open', async (outcome) => {
  await openHeld();
  const release = notice().release!;
  if (outcome === 'refused') {
    approve.mockRejectedValue(new Error('Refused'));
    await expect(release.approve!()).rejects.toThrow('Refused');
  } else {
    approve.mockResolvedValue(null);
    expect(await release.approve!()).toBeNull();
  }
  expect(releaseRefund).not.toHaveBeenCalled();
  expect((await refunds.findOne(held.id).exec())!.toJSON()).toEqual(held);
  expect(all('notice')).toHaveLength(1);
  expect(all('refund-start')).toEqual([]);
});

it('m10: a local refusal goes back to the notice and leaves the sheet unchanged', async () => {
  await openHeld();
  approve.mockResolvedValue(manager);
  const release = notice().release!;
  const approved = await release.approve!();
  await act(async () => {
    expect(await release.onRelease({ reason: '', ...approved! })).toEqual({ released: false, reason: 'empty_reason' });
  });
  expect((await refunds.findOne(held.id).exec())!.toJSON()).toEqual(held);
  expect(onReload).not.toHaveBeenCalled();
  expect(all('notice')).toHaveLength(1);
  for (const id of ['refund-start', 'refund-form', 'refund-message', 'refund-send-again']) expect(all(id)).toEqual([]);
});

it.each([['b3', true], ['b5', false]] as const)('%s records the release and remembers the store answer across the notice callbacks', async (_, unread) => {
  await openHeld();
  approve.mockResolvedValue({ ...manager, unread });
  const release = notice().release!;
  const { approvedBy, approvedByName } = (await release.approve!())!;
  await show(register('B', 'open'));
  await act(async () => { await release.onRelease({ reason: 'Reviewed', approvedBy, approvedByName }); });
  expect(releaseRefund).toHaveBeenCalledOnce();
  expect((await refunds.findOne(held.id).exec())!.toJSON()).toMatchObject({
    status: 'rejected', error: { code: 'released_by_manager' },
  });
  expect(texts('refund-message')).toEqual([unread ? englishT('vendurepos.refund_sheet.ended_unread', { amount: '€9.52' })
    : englishT('vendurepos.refund_sheet.ended')]);
  expect(all('notice')).toEqual([]);
  expect(sendTillRefund).not.toHaveBeenCalled();
});

it('b9 Check again on a release elsewhere makes no claim about Stripe', async () => {
  await openHeld();
  await act(async () => { notice().onCheckAgain!(); });
  const error = { code: 'released_by_manager', message: 'Released' };
  await act(async () => answer({ kind: 'answered', record: { ...pending, status: 'rejected', error },
    outcome: { kind: 'rejected', released: true, error } }));
  expect(all('notice')).toEqual([]);
  expect(texts('refund-message')).toEqual([englishT('vendurepos.till_refund.ended_by_manager')]);
});

async function requireApproval(givenUpMinor: unknown) {
  const last = sent().at(-1)!;
  const error = { code: 'refund_approval_required', message: 'Store text', data: { orderId: order.id, givenUpMinor, refunds: [] } };
  const record: PosRefund = { ...pending, status: 'rejected', commandId: last.id, id: last.payload.clientRefundId, envelope: last, error };
  await act(async () => answer({ kind: 'answered', record, outcome: { kind: 'rejected', error, released: true } }));
}

async function newRefund() {
  await (await refunds.findOne(pending.id).exec())!.remove();
  await show(register('A', 'open'));
  await act(async () => { props['refund-start'].onPress(); });
  await act(async () => {
    props['refund-qty-L1'].onChangeText('1');
    props['refund-reason'].onChangeText('Damaged');
  });
  await act(async () => { props['refund-submit'].onPress(); });
  expect(sendTillRefund).toHaveBeenCalledOnce();
}

it('b10, b11 waits for another press with the same form values and new ids', async () => {
  await newRefund();
  await requireApproval(500);
  expect(texts('refund-message')).toEqual([englishT('vendurepos.till_refund.approval_required', { amount: '€5.00' })]);
  expect(texts('refund-ask-manager')).toEqual(['Ask a manager']);
  approveDoubt.mockResolvedValue(manager);
  await act(async () => { await props['refund-ask-manager'].onPress(); });
  expect(approveDoubt).toHaveBeenCalledWith({ orderId: 'order-1', totalMinor: 952, givenUpMinor: 500 });
  expect(texts('refund-message')).toEqual(['Mo approved this refund. Press Refund within 15 minutes.']);
  expect(all('refund-ask-manager')).toEqual([]);
  expect(props['refund-qty-L1'].value).toBe('1');
  expect(props['refund-reason'].value).toBe('Damaged');
  expect(sendTillRefund).toHaveBeenCalledOnce();
  await act(async () => { props['refund-submit'].onPress(); });
  expect(sendTillRefund).toHaveBeenCalledTimes(2);
  expect(sent()[1].id).not.toBe(sent()[0].id);
  expect(sent()[1].payload.clientRefundId).not.toBe(sent()[0].payload.clientRefundId);
});

it('b11 closed sheet keeps the approval request and the same amount', async () => {
  await newRefund();
  await requireApproval(500);
  approveDoubt.mockResolvedValue(null);
  await act(async () => { await props['refund-ask-manager'].onPress(); });
  expect(approveDoubt).toHaveBeenCalledOnce();
  expect(texts('refund-message')).toEqual([englishT('vendurepos.till_refund.approval_required', { amount: '€5.00' })]);
  expect(texts('refund-ask-manager')).toEqual(['Ask a manager']);
  expect(sendTillRefund).toHaveBeenCalledOnce();
});

it('b12 another amount refused asks again with the new total', async () => {
  await newRefund();
  await requireApproval(500);
  approveDoubt.mockResolvedValue(manager);
  await act(async () => { await props['refund-ask-manager'].onPress(); });
  await act(async () => { props['refund-qty-L1'].onChangeText('2'); });
  await act(async () => { props['refund-submit'].onPress(); });
  await requireApproval(600);
  expect(texts('refund-message')).toEqual([englishT('vendurepos.till_refund.approval_required', { amount: '€6.00' })]);
  expect(texts('refund-ask-manager')).toEqual(['Ask a manager']);
  await act(async () => { await props['refund-ask-manager'].onPress(); });
  expect(approveDoubt).toHaveBeenLastCalledWith({ orderId: 'order-1', totalMinor: 1904, givenUpMinor: 600 });
  expect(sendTillRefund).toHaveBeenCalledTimes(2);
});

it('b11 ignores an approval that arrives after changing orders', async () => {
  await newRefund();
  await requireApproval(500);
  let finish!: (value: typeof manager) => void;
  approveDoubt.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  act(() => { void props['refund-ask-manager'].onPress(); });
  order = { ...order, id: 'order-2' };
  await show(register('A', 'open'));
  await act(async () => { finish(manager); });
  expect(all('refund-message')).toEqual([]);
  expect(all('refund-ask-manager')).toEqual([]);
  expect(sendTillRefund).toHaveBeenCalledOnce();
});

it('b15 Check again replaces the held notice with the approval request', async () => {
  await openHeld();
  await act(async () => { notice().onCheckAgain!(); });
  await requireApproval(500);
  expect(all('notice')).toEqual([]);
  expect(texts('refund-message')).toEqual([englishT('vendurepos.till_refund.approval_required', { amount: '€5.00' })]);
  expect(texts('refund-ask-manager')).toEqual(['Ask a manager']);
  await act(async () => { props['refund-start'].onPress(); });
  expect(all('refund-ask-manager')).toEqual([]);
});

it.each([undefined, 0, -1, 0.5, '500', Number.MAX_SAFE_INTEGER + 1])('b17 refuses givenUpMinor %s without asking a manager', async raw => {
  await newRefund();
  await requireApproval(raw);
  expect(texts('refund-message')).toEqual([englishT('vendurepos.till_refund.refused_code', { code: 'refund_approval_required' })]);
  expect(all('refund-ask-manager')).toEqual([]);
});

const AS_AMOUNT = 'This item cannot be refunded by quantity: a refund failed or the order was changed after the sale. If it was not paid back, refund it under Other amount.';
const CHECK_REFUNDS = 'An item may be missing here. This order was edited in the dashboard, or a refund failed. Check its refunds, then use Other amount.';
const UNCERTAIN = "Part of this item was refunded in the store's dashboard. Check the order there before refunding more.";
const STOCK_BY_HAND = 'An amount does not put the item back in stock. Check its stock, and correct it by hand if needed.';
type Count = NonNullable<TillOrder['refundItemsLeft']>[number];
const countOf = (row: Partial<Count>): Count => ({ orderLineId: 'L1', quantityLeft: 2, uncertain: false, quantity: 2, lineTotalWithTax: 1904,
  cancelled: 0, refundAsAmount: false, discountQuantity: 2, ...row });
const print = { ...euroOrder.lines[0], id: 'L2', quantity: 1, orderPlacedQuantity: 1, proratedLinePrice: 4097, proratedLinePriceWithTax: 4875,
  productVariant: { id: 'v2', name: 'Print', sku: 'PRINT' } };
const paid = (amount: number, refundedMinor: number) => [{ ...euroOrder.payments![0], amount, refunds: [{ id: 'rf-1', total: refundedMinor, items: 0,
  shipping: 0, adjustment: refundedMinor, state: 'Settled', reason: 'Paid back', metadata: {}, lines: [] }] }];
/** The form, opened on the mug order with the store's count and these changes. */
async function openForm(changes: Partial<TillOrder>) {
  order = { ...euroOrder, ...changes };
  await (await refunds.findOne(pending.id).exec())!.remove();
  await show(register('A', 'open'));
  await act(async () => { props['refund-start'].onPress(); });
  expect(all('refund-form')).toHaveLength(1);
}

it.each<[string, Partial<Count>, string[]]>([
  ['some left with the mark: to check the refunds', { quantityLeft: 1, refundAsAmount: true }, [CHECK_REFUNDS]],
  ['some left and uncertain: to check the dashboard', { quantityLeft: 1, uncertain: true }, [UNCERTAIN]],
  ['some left with the mark and uncertain: both', { quantityLeft: 1, refundAsAmount: true, uncertain: true }, [CHECK_REFUNDS + UNCERTAIN]],
  ['one cancelled and no mark: nothing', { quantityLeft: 1, quantity: 1, lineTotalWithTax: 952, cancelled: 1 }, []],
])('the note of a line, %s', async (_, row, notes) => {
  await openForm({ refundItemsLeft: [countOf(row)] });
  expect(texts('refund-form')[0]).toContain('Mug1 left to refund');
  expect(texts('refund-note-L1')).toEqual(notes);
  expect(all('refund-qty-L1')).toHaveLength(1);
});

it('a line with no count has no note', async () => {
  await openForm({});
  expect(texts('refund-form')[0]).toContain('Mug2 left to refund');
  expect(all('refund-note-L1')).toEqual([]);
});

it.each([false, true])('a marked line with 0 left says to refund it as an amount, without a quantity or the restock switch (uncertain: %s)', async uncertain => {
  await openForm({ refundItemsLeft: [countOf({ quantityLeft: 0, refundAsAmount: true, uncertain })] });
  expect(texts('refund-form')[0]).toContain(`Mug${AS_AMOUNT}${STOCK_BY_HAND}`);
  expect(texts('refund-note-L1')).toEqual([AS_AMOUNT + STOCK_BY_HAND]);
  for (const id of ['refund-qty-L1', 'refund-restock']) expect(all(id)).toEqual([]);
});

it.each<[string, Partial<Count>, Partial<TillOrder>]>([
  ['with the mark and no money left', { quantityLeft: 0, refundAsAmount: true }, { payments: paid(6779, 6779) }],
  ['only uncertain', { quantityLeft: 0, uncertain: true }, { payments: paid(6779, 0) }],
  ['only cancelled', { quantityLeft: 0, quantity: 0, lineTotalWithTax: 0, cancelled: 2 }, { payments: paid(6779, 0) }],
])('a line with 0 left stays hidden: %s', async (_, row, changes) => {
  await openForm({ ...changes, lines: [...euroOrder.lines, print],
    refundItemsLeft: [countOf(row), countOf({ orderLineId: 'L2', quantityLeft: 1, quantity: 1, lineTotalWithTax: 4875, discountQuantity: 1 })] });
  expect(texts('refund-form')[0]).toContain('Print');
  expect(texts('refund-form')[0]).not.toContain('Mug');
  for (const id of ['refund-note-L1', 'refund-qty-L1']) expect(all(id)).toEqual([]);
});

it('ba8: items alone above the money left are refused in the form, and nothing is sent', async () => {
  await openForm({
    lines: [{ ...euroOrder.lines[0], quantity: 1, proratedLinePrice: 840, proratedLinePriceWithTax: 1000 }, print], payments: paid(6375, 1000),
    refundItemsLeft: [countOf({ quantityLeft: 1, quantity: 1, lineTotalWithTax: 1000, cancelled: 1 }),
      countOf({ orderLineId: 'L2', quantityLeft: 1, quantity: 1, lineTotalWithTax: 4875, discountQuantity: 1 })],
    surcharges: [{ id: 'S1', description: 'POS discount', sku: 'TALLY-DISCOUNT', price: -420, priceWithTax: -500 }],
    tallyDiscounts: [{ id: 'S1', priceWithTax: -500 }],
    customFields: { ...euroOrder.customFields!, tallySnapshot: JSON.stringify({ lineDiscounts: { L1: 'S1' } }) },
  });
  await act(async () => {
    props['refund-qty-L1'].onChangeText('1');
    props['refund-qty-L2'].onChangeText('1');
    props['refund-reason'].onChangeText('Damaged');
  });
  expect(texts('refund-total')).toEqual(['Only €53.75 is left to refund at the till.']);
  expect(props['refund-submit'].disabled).toBe(true);
  expect(sendTillRefund).not.toHaveBeenCalled();
  await act(async () => { props['refund-qty-L1'].onChangeText('0'); });
  expect(texts('refund-total')).toEqual(['Refund €48.75']);
  expect(props['refund-submit'].disabled).toBe(false);
});

it.each([[true, 71400], [undefined, 95200]] as const)('in yen at precision 2 the wire is priced with the count only when the store has it (%s)', async (refundItemsLeft, totalMinor) => {
  session = { ...session, settings: { ...session.settings, currency: 'JPY' }, moneyPrecision: 2 };
  capabilities = { orderCreate: 1, orderRefund: 4, ...(refundItemsLeft && { refundItemsLeft }) };
  const yen = { ...euroOrder, currencyCode: 'JPY', lines: euroOrder.lines.map(line => ({ ...line, proratedLinePrice: 160000, proratedLinePriceWithTax: 190400 })),
    payments: euroOrder.payments!.map(payment => ({ ...payment, amount: 190400 })) };
  const rows = [countOf({ quantityLeft: 2, lineTotalWithTax: 142800 })];
  const fetch = vi.fn(async (_url: string, _init: { body: string }) => Response.json({ data: { order: yen, tallyRefundItemsLeft: rows } }));
  vi.stubGlobal('fetch', fetch);
  await openForm({ ...yen, ...(refundItemsLeft && { refundItemsLeft: rows }) });
  await act(async () => {
    props['refund-qty-L1'].onChangeText('1');
    props['refund-reason'].onChangeText('Damaged');
  });
  await act(async () => { props['refund-submit'].onPress(); });
  expect(fetch.mock.calls.map(([, init]) => JSON.parse(init.body).query.includes('tallyRefundItemsLeft'))).toEqual([refundItemsLeft === true]);
  expect(vi.mocked(sendTillRefund).mock.calls[0][3]).toMatchObject({ totalMinor });
});

async function setStale(value: boolean) {
  stale = value;
  await show(register('A', 'open'));
}

it('a stale order disables the start and submit buttons until it is read again', async () => {
  await (await refunds.findOne(pending.id).exec())!.remove();
  await setStale(true);
  expect(props['refund-start'].disabled).toBe(true);
  await setStale(false);
  expect(props['refund-start'].disabled).toBe(false);
  await act(async () => { props['refund-start'].onPress(); });
  await act(async () => {
    props['refund-qty-L1'].onChangeText('1');
    props['refund-reason'].onChangeText('Damaged');
  });
  await setStale(true);
  expect([props['refund-submit'].disabled, props['refund-cancel'].disabled]).toEqual([true, false]);
  await setStale(false);
  expect(props['refund-submit'].disabled).toBe(false);
  expect([props['refund-qty-L1'].value, props['refund-reason'].value]).toEqual(['1', 'Damaged']);
  await act(async () => { props['refund-submit'].onPress(); });
  expect(sendTillRefund).toHaveBeenCalledOnce();
});

it('a stale order disables the yes to a correction, and not its cancel, until it is read again', async () => {
  await ask();
  await setStale(true);
  expect([props['refund-correction-confirm'].disabled, props['refund-correction-cancel'].disabled]).toEqual([true, false]);
  await setStale(false);
  expect(props['refund-correction-confirm'].disabled).toBe(false);
  await confirm();
  expect(sendTillRefund).toHaveBeenCalledTimes(2);
});

it('a stale order leaves Send again on: it is the same refund', async () => {
  stale = true;
  await open(register('A', 'open'));
  expect(props['refund-send-again'].disabled).toBe(false);
  await press();
  expect(sent()).toEqual([envelope]);
});

it('a refund on its way when the order goes stale is not sent twice, and its answer lands in the same sheet', async () => {
  capabilities = { orderCreate: 1, orderRefund: 4 };
  await newRefund();
  const first = props['refund-submit'].onPress;
  const again = async () => {
    expect(props['refund-submit'].disabled).toBe(true);
    expect(all('refund-start')).toEqual([]);
    await act(async () => { first(); props['refund-submit'].onPress(); });
    expect(sendTillRefund).toHaveBeenCalledOnce();
  };
  await again();
  await setStale(true);
  await again();
  order = { ...euroOrder };
  await setStale(false);
  await again();
  await refuse(1000);
  expect(texts('refund-message')).toEqual([question]);
  expect(all('refund-correction-confirm')).toHaveLength(1);
  expect(sendTillRefund).toHaveBeenCalledOnce();
});

const byHand = (amount: number) => ({ ...euroOrder.payments![0], id: 'p2', amount, metadata: {} });
/** One mug at €22.78 and €5.98 of shipping: €28.76. */
const partElsewhere: Partial<TillOrder> = { totalWithTax: 2876, shippingWithTax: 598,
  lines: [{ ...euroOrder.lines[0], quantity: 1, orderPlacedQuantity: 1, proratedUnitPriceWithTax: 2278, proratedLinePriceWithTax: 2278 }] };
async function refundTheMug() {
  await act(async () => {
    props['refund-qty-L1'].onChangeText('1');
    props['refund-reason'].onChangeText('Damaged');
  });
}

it('c1: a sale paid at the till alone says nothing of the dashboard', async () => {
  await openForm({});
  expect(all('refund-form')).toHaveLength(1);
  expect(all('refund-elsewhere')).toEqual([]);
});

it("c2: the form names what was not paid at the till, and stops at the till's own payment", async () => {
  await openForm({ ...partElsewhere, payments: [{ ...euroOrder.payments![0], amount: 2277 }, byHand(599)] });
  await refundTheMug();
  expect(texts('refund-total')).toEqual(['Only €22.77 is left to refund at the till.']);
  expect(props['refund-submit'].disabled).toBe(true);
  expect(texts('refund-elsewhere')).toEqual(["€5.99 of what is left to refund was not paid at the till. Refund that part in the store's dashboard."]);
  expect(all('refund-form')[0].firstElementChild).toBe(all('refund-elsewhere')[0]);
});

it('c6: with nothing paid at the till the form says so, and nothing can be sent', async () => {
  await openForm({ ...partElsewhere, payments: [byHand(2876)] });
  await refundTheMug();
  expect(props['refund-submit'].disabled).toBe(true);
  expect(texts('refund-elsewhere')).toEqual(["€28.76 of what is left to refund was not paid at the till. Refund that part in the store's dashboard."]);
  expect(sendTillRefund).not.toHaveBeenCalled();
});

const ELSEWHERE = "€5.99 of what is left to refund was not paid at the till. Refund that part in the store's dashboard.";
/** The till's payment with this much paid back, for the mug or as an amount alone. */
const tillPaid = (amount: number, refundedMinor: number, mug = true) => ({ ...euroOrder.payments![0], amount,
  refunds: [{ ...paid(amount, refundedMinor)[0].refunds[0], lines: mug ? [{ orderLineId: 'L1', quantity: 1 }] : [] }] });
/** w1: the mug and all of the till's money refunded, €5.99 left elsewhere. */
const leftElsewhere: Partial<TillOrder> = { ...partElsewhere, payments: [tillPaid(2277, 2277), byHand(599)] };

it.each<[string, Partial<TillOrder>, RegisterSession | null, 'the button' | 'the sentence' | 'nothing']>([
  ['w1: only money paid elsewhere is left', leftElsewhere, register('A', 'open'), 'the sentence'],
  ['w2: that money refunded too', { ...partElsewhere, payments: [tillPaid(2277, 2277), { ...tillPaid(599, 599, false), id: 'p2', metadata: {} }] },
    register('A', 'open'), 'nothing'],
  ['w3: paid at the till only, all refunded', { ...partElsewhere, payments: [tillPaid(2876, 2876)] }, register('A', 'open'), 'nothing'],
  ['w4: an item left', { ...partElsewhere, payments: [tillPaid(2277, 2277, false), byHand(599)] }, register('A', 'open'), 'the button'],
  ['w4: money of the till left', { ...partElsewhere, payments: [tillPaid(2277, 2276), byHand(599)] }, register('A', 'open'), 'the button'],
  ['w5: w1 with the register closed', leftElsewhere, register('A', 'closed'), 'the sentence'],
  ['w5: w1 with no register session', leftElsewhere, null, 'the sentence'],
])('%s', async (_, changes, registerSession, shown) => {
  order = { ...euroOrder, ...changes };
  await (await refunds.findOne(pending.id).exec())!.remove();
  await show(registerSession);
  expect(all('refund-sheet')).toHaveLength(1);
  expect(texts('refund-elsewhere')).toEqual(shown === 'the sentence' ? [ELSEWHERE] : []);
  expect(all('refund-start')).toHaveLength(shown === 'the button' ? 1 : 0);
  expect(all('refund-needs-register')).toEqual([]);
});

it('w6: a refund waiting to be sent again keeps its own words', async () => {
  order = { ...euroOrder, ...leftElsewhere };
  await open(register('A', 'open'));
  expect(all('refund-send-again')).toHaveLength(1);
  for (const id of ['refund-elsewhere', 'refund-start']) expect(all(id)).toEqual([]);
});

it('w6: an open correction question keeps its own words', async () => {
  await ask();
  order = { ...euroOrder, ...leftElsewhere };
  await show(register('A', 'open'));
  expect(all('refund-correction-confirm')).toHaveLength(1);
  for (const id of ['refund-elsewhere', 'refund-start']) expect(all(id)).toEqual([]);
});

/** app#1468: a yen order at a store that keeps 2 decimals, with this much left at the till. */
function yenLeft(amount: number, more: Partial<TillOrder> = {}): Partial<TillOrder> {
  session = { ...session, settings: { ...session.settings, currency: 'JPY' }, moneyPrecision: 2 };
  return { currencyCode: 'JPY', payments: [{ ...euroOrder.payments![0], amount }], ...more };
}

it('d1: with ¥666.67 left the form names ¥666, refuses ¥667 and sends ¥666', async () => {
  const changes = yenLeft(66667);
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: { order: { ...euroOrder, ...changes } } })));
  await openForm(changes);
  await act(async () => {
    props['refund-adjustment'].onChangeText('667');
    props['refund-reason'].onChangeText('Damaged');
  });
  expect(texts('refund-total')).toEqual(['Only ¥666 is left to refund at the till.']);
  expect(props['refund-submit'].disabled).toBe(true);
  await act(async () => { props['refund-adjustment'].onChangeText('666'); });
  expect(props['refund-submit'].disabled).toBe(false);
  await act(async () => { props['refund-submit'].onPress(); });
  expect(sent().map(({ payload }) => payload.totalMinor)).toEqual([666]);
});

it('d2: the shipping hint stops at the money left, and all of the shipping less an amount can still be sent', async () => {
  await openForm({ shippingWithTax: 500, payments: [{ ...euroOrder.payments![0], amount: 300 }] });
  expect(texts('refund-form')[0]).toContain('Up to €3.00');
  await act(async () => {
    props['refund-shipping'].onChangeText('5.00');
    props['refund-adjustment'].onChangeText('-2.00');
    props['refund-reason'].onChangeText('Damaged');
  });
  expect(props['refund-submit'].disabled).toBe(false);
  await act(async () => { props['refund-submit'].onPress(); });
  expect(sent().map(({ payload }) => payload)).toMatchObject([{ shippingMinor: 500, adjustmentMinor: -200, totalMinor: 300 }]);
});

it.each([['d3: no button', 0, 0], ['d4: the button, for 0.67 of shipping', 67, 1]] as const)(
  '0.67 yen left, no item, %s', async (_, shippingWithTax, buttons) => {
  order = { ...euroOrder, ...yenLeft(67, { shippingWithTax, refundItemsLeft: [countOf({ quantityLeft: 0 })] }) };
  await (await refunds.findOne(pending.id).exec())!.remove();
  await show(register('A', 'open'));
  expect(all('refund-sheet')).toHaveLength(1);
  expect(all('refund-start')).toHaveLength(buttons);
});

it('d5: with 0.67 yen left an item is not sent to Other amount, which has nothing to give', async () => {
  await openForm(yenLeft(67, { shippingWithTax: 67, refundItemsLeft: [countOf({ quantityLeft: 0, refundAsAmount: true })] }));
  expect(all('refund-form')).toHaveLength(1);
  expect(all('refund-note-L1')).toEqual([]);
});

it.each([
  ['¥667.00 left, all of the ¥667.10 shipping', 66700, 66710, ['667', ''], '¥666', ['666', '']],
  ['¥666.10 left, all of the ¥333.49 shipping and an amount', 66610, 33349, ['333', '333'], '¥665', ['333', '332']],
] as const)('d6: %s: the refusal names a figure the form then accepts (#1484)', async (_, left, shippingWithTax, typed, named, fits) => {
  const type = ([shipping, amount]: readonly [string, string]) => act(async () => {
    props['refund-shipping'].onChangeText(shipping);
    props['refund-adjustment'].onChangeText(amount);
    props['refund-reason'].onChangeText('Damaged');
  });
  await openForm(yenLeft(left, { shippingWithTax }));
  await type(typed);
  expect(texts('refund-total')).toEqual([`Only ${named} is left to refund at the till.`]);
  expect(props['refund-submit'].disabled).toBe(true);
  await type(fits);
  expect(props['refund-submit'].disabled).toBe(false);
});

it('d7: a draft well over the ¥666.10 left still names ¥666', async () => {
  await openForm(yenLeft(66610, { shippingWithTax: 33349 }));
  await act(async () => {
    props['refund-shipping'].onChangeText('333');
    props['refund-adjustment'].onChangeText('500');
    props['refund-reason'].onChangeText('Damaged');
  });
  expect(texts('refund-total')).toEqual(['Only ¥666 is left to refund at the till.']);
  expect(props['refund-submit'].disabled).toBe(true);
});

it.each([
  ['¥667.00 left, ¥667.10 of shipping', () => yenLeft(66700, { shippingWithTax: 66710 }), '668', '¥666', '666'],
  ['€3.00 left, €5.00 of shipping', () => ({ shippingWithTax: 500, payments: [{ ...euroOrder.payments![0], amount: 300 }] }), '6.00', '€3.00', '3.00'],
] as const)('d8: %s: too much shipping names the money left, which the form then accepts (#1489)', async (_, changes, typed, named, fits) => {
  await openForm(changes());
  await act(async () => {
    props['refund-shipping'].onChangeText(typed);
    props['refund-reason'].onChangeText('Damaged');
  });
  expect(texts('refund-total')).toEqual([`Only ${named} is left to refund at the till.`]);
  expect(props['refund-submit'].disabled).toBe(true);
  await act(async () => { props['refund-shipping'].onChangeText(fits); });
  expect(props['refund-submit'].disabled).toBe(false);
});

it('d9: with money enough for all of the shipping, too much shipping names the shipping left', async () => {
  await openForm({ shippingWithTax: 500 });
  await act(async () => {
    props['refund-shipping'].onChangeText('6.00');
    props['refund-reason'].onChangeText('Damaged');
  });
  expect(texts('refund-total')).toEqual(['Only €5.00 of shipping is left to refund.']);
  expect(props['refund-submit'].disabled).toBe(true);
});

it('d10: less money than shipping, but a negative other amount makes all of the shipping fit: the shipping left is named (#1489)', async () => {
  await openForm({ shippingWithTax: 500, payments: [{ ...euroOrder.payments![0], amount: 300 }] });
  await act(async () => {
    props['refund-shipping'].onChangeText('6.00');
    props['refund-adjustment'].onChangeText('-3.00');
    props['refund-reason'].onChangeText('Damaged');
  });
  expect(texts('refund-total')).toEqual(['Only €5.00 of shipping is left to refund.']);
  expect(props['refund-submit'].disabled).toBe(true);
  await act(async () => { props['refund-shipping'].onChangeText('5.00'); });
  expect(props['refund-submit'].disabled).toBe(false);
});

it('d11: money enough for all of the shipping, used up by an item in the same refund: too much shipping names the shipping left (#1489)', async () => {
  await openForm({ shippingWithTax: 500, payments: [{ ...euroOrder.payments![0], amount: 1000 }] });
  await act(async () => {
    props['refund-qty-L1'].onChangeText('1');
    props['refund-shipping'].onChangeText('6.00');
    props['refund-reason'].onChangeText('Damaged');
  });
  expect(texts('refund-total')).toEqual(['Only €5.00 of shipping is left to refund.']);
  expect(props['refund-submit'].disabled).toBe(true);
});
