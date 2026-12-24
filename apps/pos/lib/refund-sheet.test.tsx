// @vitest-environment happy-dom
import type { OrderRefundEnvelope, ServerCapabilities } from '@tallyui/core';
import { addPosRefundCollection, mintUuid, type PosRefund, type PosRefundCollection, type RegisterSession } from '@tallyui/pos';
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
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@tallyui/components', () => {
  const Box = ({ testID, children }: { testID?: string; children?: ReactNode }) => createElement('div', { 'data-testid': testID }, children);
  return {
    HStack: Box, VStack: Box, Input: Box, Label: Box, Text: Box, Switch: Box, parsePrice: () => 0,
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
vi.mock('./sign-in-again', () => ({ SignInAgain: () => null }));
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
  payments: [{ id: 'p1', method: 'cash', amount: 1904, state: 'Settled', transactionId: '', createdAt: NOW, metadata: {}, refunds: [] }],
  customFields: { tallyClientOrderId: 'client-1' },
} as unknown as TillOrder;
let session: Session;
let capabilities: ServerCapabilities;
let order: TillOrder;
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
  session = euroSession;
  capabilities = { orderRefund: 1 } as ServerCapabilities;
  order = euroOrder;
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
  return sheet ? createElement(RefundSheet, { order, session, cashierRef: 'sam', refunds, registerSession, openSessionId, deviceId: 'd1', capabilities,
    onRefunded, onReload: () => {} }) : null;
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
  const record: PosRefund = { ...pending, status: 'rejected', commandId: last.id, id: last.payload.clientRefundId, envelope: last };
  await act(async () => answer({ kind: 'answered', record, outcome: { kind: 'rejected', error: {
    code: 'found_refunds_unconfirmed', message: 'Confirm', data: { foundRefundsMinor },
  } } }));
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
