// @vitest-environment happy-dom
import type { RefundNeedsAdminNoticeProps } from '@tallyui/components';
import { vendureRefundable, type VendureOrder } from '@tallyui/connector-vendure';
import { formatMoney, type OrderRefundEnvelope, type ServerCapabilities } from '@tallyui/core';
import { addPosRefundCollection, mintUuid, type PosRefundCollection, type RegisterSession } from '@tallyui/pos';
import { Window } from 'happy-dom';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { createRxDatabase, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { useOrderDetail } from './order-detail';
import { OrderSheet } from './order-sheet';
import { beginRefundSend, SEND_END_AFTER_CLOSE_MS, useRefundSends } from './refund-sends';
import { RefundSheet, useOpenSessionId } from './refund-sheet';
import type { FoundRefundsPayload } from './refund-versions';
import type { Session } from './session';
import * as tillRefund from './till-refund';
import { READ_TIMEOUT_MS } from './use-sale-settings';
const { REFUND_WRITE_TIMEOUT_MS } = tillRefund;
// app#1471: an order closed and opened again while its refund is on the way. Only the UI components and fetch are fake.
const fields: Record<string, (text: string) => void> = {};
/** h2b: the props of the last needs_admin notice. */
const notice = vi.hoisted(() => ({ props: null as RefundNeedsAdminNoticeProps | null }));
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@tallyui/components', () => {
  const Box = ({ testID, children }: { testID?: string; children?: ReactNode }) => createElement('div', { 'data-testid': testID }, children);
  return {
    HStack: Box, VStack: Box, Input: Box, Label: Box, Text: Box, Switch: Box, OrderCustomer: Box,
    parsePrice: (text: string, currency: string) => Math.round(Number(text) * (currency === 'JPY' ? 1 : 100)),
    RefundNeedsAdminNotice: (props: RefundNeedsAdminNoticeProps) => { notice.props = props; return createElement('div', { 'data-testid': 'needs-admin' }); },
    OrderDetail: ({ footerSlot }: { footerSlot: ReactNode }) => createElement('div', null, footerSlot),
    RecordTabs: ({ tabs }: { tabs: { content: ReactNode }[] }) => tabs[0].content,
    InputField: ({ testID, value, onChangeText }: { testID: string; value: string; onChangeText(text: string): void }) =>
      createElement('input', { 'data-testid': testID, value, readOnly: true, ref: () => { fields[testID] = onChangeText; } }),
    Button: ({ testID, disabled, onPress, children }: { testID: string; disabled?: boolean; onPress(): void; children: ReactNode }) =>
      createElement('button', { 'data-testid': testID, disabled, onClick: onPress }, children),
  };
});
vi.mock('./refund-end-sheet', () => ({ useRefundEndSheet: () => ({ approve: vi.fn(), approveDoubt: vi.fn(), dialog: null }) }));
vi.mock('./sign-in-again', () => ({ SignInAgain: () => createElement('div', { 'data-testid': 'sign-in-again' }) }));
vi.mock('./use-app-t', () => ({ useAppT: () => englishT }));
/** e1 and n1: what the next call in till-refund.ts does instead of its own work. One call uses it up. */
const next = vi.hoisted(() => ({ answerThrows: false, notSent: false, refundedThrows: false }));
vi.mock('./till-refund', async (importOriginal) => {
  const real = await importOriginal<typeof import('./till-refund')>();
  const once = (key: keyof typeof next) => { const on = next[key]; next[key] = false; return on; };
  return { ...real,
    refundAnswer: (...args: Parameters<typeof real.refundAnswer>) => {
      if (once('answerThrows')) throw new Error('refundAnswer');
      return real.refundAnswer(...args);
    },
    sendTillRefund: async (...args: Parameters<typeof real.sendTillRefund>) =>
      once('notSent') ? { kind: 'not_sent', code: 'rounding_exceeds_rest' } as const : real.sendTillRefund(...args) };
});
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en-GB' }));
const NOW = '2026-12-24T09:00:00.000Z';
const capabilities = { orderCreate: 5, orderRefund: 4, refundItemsLeft: true, moneyUnits: 'store' } as ServerCapabilities;
const registerSession = { id: 'A', status: 'open', register_id: 'r1' } as unknown as RegisterSession;
/** A request the store has: `work` reads or changes the store once and fixes the answer; `deliver` lets the till have it; `lose` answers without the work, with an empty body unless told. */
type Ask = { kind: 'order' | 'refund'; answer: string | null; work(): void; deliver(status?: number): void; lose(status: number, body?: object): void };
/** One order, one line of two items paid in cash. Money is in store units (two decimals): 9.52 euro or 952 yen an item. */
function openStore(currency: 'EUR' | 'JPY', savesLater: boolean) {
  const item = currency === 'JPY' ? 95200 : 952, total = 2 * item;
  const shipping = capabilities.orderRefund === 5 ? 100 : 0;
  const refunds: NonNullable<VendureOrder['payments']>[number]['refunds'] = [];
  const line = { id: 'L1', quantity: 2, orderPlacedQuantity: 2, taxRate: 0, productVariant: { id: 'v1', name: 'Mug', sku: 'MUG' }, discounts: [],
    proratedUnitPrice: item, proratedUnitPriceWithTax: item, unitPrice: item, unitPriceWithTax: item, proratedLinePrice: total, proratedLinePriceWithTax: total,
    linePrice: total, linePriceWithTax: total, discountedLinePrice: total, discountedLinePriceWithTax: total };
  const order = { id: 'order-1', code: 'ABC123', state: 'PaymentSettled', orderPlacedAt: NOW, updatedAt: NOW, currencyCode: currency, totalQuantity: 2, customer: null,
    active: false, total: total + shipping, totalWithTax: total + shipping, subTotal: total, subTotalWithTax: total, shipping, shippingWithTax: shipping, shippingLines: [], surcharges: [], taxSummary: [],
    discounts: [], couponCodes: [], fulfillments: [], lines: [line], customFields: { tallyClientOrderId: 'client-1' },
    payments: [{ id: 'p1', method: 'cash', amount: total + shipping, state: 'Settled', transactionId: '', createdAt: NOW, metadata: { tender: { method: 'cash' } }, refunds }] };
  const asks: Ask[] = [], unexpected: string[] = [];
  const commands: { id: string; clientRefundId: string; quantity: number; command?: OrderRefundEnvelope }[] = [];
  const results = new Map<string, { status: string } & Record<string, unknown>>();
  const itemsRefunded = () => refunds.reduce((sum, refund) => sum + (refund.lines[0]?.quantity ?? 0), 0);
  const readOrder = () => ({ data: { order, tallyRefundItemsLeft: [{ orderLineId: 'L1', quantityLeft: 2 - itemsRefunded(), uncertain: false, quantity: 2,
    lineTotalWithTax: total, cancelled: 0, discountQuantity: 2, refundAsAmount: false }] } });
  function refund({ id, version, payload }: OrderRefundEnvelope) {
    const prior = results.get(id);
    if (prior) return { results: [prior.status === 'rejected' ? prior : { ...prior, status: 'duplicate' }] };
    const { totalMinor, clientRefundId, reason, lines: [{ orderLineId, quantity }] } = payload, left = 2 - itemsRefunded();
    const { seenRefundIds } = payload as FoundRefundsPayload;
    if (version >= 5 && refunds.some(row => !seenRefundIds?.includes(row.id))) {
      results.set(id, { id, status: 'rejected', error: { code: 'refunds_changed', message: 'Changed' } });
      return { results: [results.get(id)] };
    }
    if (quantity > left || totalMinor > total + shipping - refunds.reduce((sum, row) => sum + row.total, 0)) {
      const rejected = { id, status: 'rejected',
        error: { code: 'quantity_exceeds', message: 'Too much', data: { lines: [{ orderLineId, quantity, refundableQuantity: left }] } } };
      if (version >= 5) results.set(id, rejected);
      return { results: [rejected] };
    }
    const refundId = `R${refunds.length + 1}`;
    refunds.push({ id: refundId, total: totalMinor, items: totalMinor, shipping: 0, adjustment: 0, state: 'Settled', reason,
      metadata: { tallyClientRefundId: clientRefundId, tallyMethod: 'cash' }, lines: [{ orderLineId, quantity }] });
    results.set(id, { id, status: 'applied', refund: { totalMinor, byMethod: { cash: totalMinor }, refunds: [{ id: refundId, paymentId: 'p1', totalMinor, state: 'Settled' }] } });
    return { results: [results.get(id)] };
  }
  /** A refund of 3.00 made in Stripe's dashboard, as the store records it. */
  const refundAtStripe = () => refunds.push({ id: `R${refunds.length + 1}`, total: 300, items: 0, shipping: 0, adjustment: 300, state: 'Settled',
    reason: 'Refunded in Stripe', metadata: { tallyFoundAtStripe: NOW }, lines: [] });
  return { asks, commands, unexpected, itemsRefunded, refund, refundAtStripe, kinds: () => asks.map(ask => ask.kind),
    async fetch(url: string, init: { body?: string } = {}): Promise<Response> {
      const body = JSON.parse(init.body ?? '{}');
      const ask = (kind: Ask['kind'], answer: () => object, now = true) => new Promise<Response>((resolve) => {
        const entry: Ask = { kind, answer: null, work() { entry.answer ??= JSON.stringify(answer()); },
          deliver(status = 200) { entry.work(); resolve(new Response(status === 200 ? entry.answer : '', { status })); },
          lose(status, body) { resolve(new Response(body ? JSON.stringify(body) : '', { status })); } };
        if (now) entry.work();
        asks.push(entry);
      });
      if (url.endsWith('/tally/v1/commands')) {
        const [command]: OrderRefundEnvelope[] = body.commands;
        commands.push({ id: command.id, clientRefundId: command.payload.clientRefundId, quantity: command.payload.lines[0].quantity,
          ...(capabilities.orderRefund === 5 ? { command } : {}) });
        return ask('refund', () => refund(command), !savesLater);
      }
      if (url.endsWith('/tally/v1/registers')) return Response.json({ items: [] });
      const query = String(body.query);
      if (query.startsWith('query Order($id')) return ask('order', readOrder);
      if (/OrderNotes|entityCustomFields/.test(query)) return Response.json({ data: { order: { id: 'order-1', history: { items: [] } },
        globalSettings: { serverConfig: { entityCustomFields: [] } } } });
      unexpected.push(`${url} ${query}`);
      return new Response('', { status: 500 });
    },
  };
}
const container = document.createElement('div');
let store: ReturnType<typeof openStore>, session: Session, root: ReturnType<typeof createRoot>, database: RxDatabase, refunds: PosRefundCollection;
beforeEach(() => { vi.stubGlobal('localStorage', new Window().localStorage); });
afterEach(async () => {
  act(() => root.unmount());
  capabilities.orderRefund = 4;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  Object.assign(next, { answerThrows: false, notSent: false, refundedThrows: false });
  await database?.close(); // k5 on its own has no database and no store.
  expect(store?.unexpected ?? []).toEqual([]);
});
const SHEETS = { OrderSheet, RefundSheet };
/** `sheets`: those of a page loaded again. */
type TillProps = { open: boolean; register?: RegisterSession; sheets?: typeof SHEETS };
const page = { left: 0, stale: false }; // The order as the refund sheet last got it: how many items are left, and whether it is still to be read again.
/** The till screen around the sheet, wired as till-screen.tsx: it stays when the order is closed. */
function Till({ open, register = registerSession, sheets = SHEETS }: TillProps) {
  const openSessionId = useOpenSessionId(register);
  return open ? createElement(sheets.OrderSheet, { session, row: { id: 'order-1' } as never, timezone: 'UTC', onClose: () => {}, capabilities,
    footer: (order, reload, stale) => Object.assign(page, { left: vendureRefundable(order).lines[0]?.refundableQuantity, stale }) && createElement(sheets.RefundSheet, {
      key: order.id, order, stale, session, cashierRef: 'sam', refunds, registerSession: register, deviceId: 'd1', openSessionId, capabilities, onReload: reload,
      onRefunded: () => { if (next.refundedThrows) throw new Error('onRefunded'); reload(); } }) }) : null;
}
const show = (open: boolean, rest: Omit<TillProps, 'open'> = {}) => act(async () => root.render(createElement(Till, { open, ...rest })));
const reopen = async () => { await show(false); await show(true); };
async function openDatabase() {
  database = await createRxDatabase({ name: `refund-reopened-${mintUuid()}`, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }), multiInstance: false });
  refunds = await addPosRefundCollection(database);
}
/** Signs out and in again: the order and the database close, then the order is opened with a new, empty database. */
async function signOutAndIn(sheets = SHEETS) {
  await show(false);
  await database.close();
  await openDatabase();
  expect(await records()).toEqual([]);
  await show(true, { sheets });
}
async function start(currency: 'EUR' | 'JPY', savesLater = false) {
  store = openStore(currency, savesLater);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', store.fetch);
  await openDatabase();
  root = createRoot(container);
  // Sends are counted by address for as long as the page lives: a test that fails halfway must not keep Refund off in the next one.
  session = { url: `https://${mintUuid()}.example.com`, token: 't', email: 'sam@example.com', moneyPrecision: 2, settings: { currency } } as unknown as Session;
  await show(true);
}
const find = <T extends HTMLElement>(testID: string) => container.querySelector<T>(`[data-testid="${testID}"]`);
const until = (check: () => unknown) => act(async () => { await vi.waitFor(check); });
const asked = (...kinds: Ask['kind'][]) => until(() => expect(store.kinds()).toEqual(kinds));
const deliver = (ask: Ask, status?: number) => act(async () => ask.deliver(status));
const records = async () => (await refunds.find().exec()).map(doc => doc.status);
const sent = () => store.commands.map(({ clientRefundId, quantity }) => ({ clientRefundId, quantity }));
/** Delivers every answer but `held`, and those they lead to, until the till has asked for nothing new for 150 ms. */
async function settle(...held: Ask[]) {
  const done = new Set<Ask>(held);
  for (let quiet = 0; quiet < 5; quiet++) {
    for (const ask of store.asks) if (!done.has(ask)) { done.add(ask); quiet = 0; await deliver(ask); }
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 30)); });
  }
}
/** A cashier's press: only a button that is on the page and not disabled. */
async function press(testID: string) {
  const button = find<HTMLButtonElement>(testID);
  if (!button || button.disabled) return false;
  await act(async () => button.click());
  return true;
}
/** Tries to refund one item, or as many as asked; says which button stopped it, and what the form said. */
async function refundOne(quantity = '1') {
  if (!await press('refund-start')) return { stoppedAt: 'refund-start', form: '' };
  await act(async () => { fields['refund-qty-L1'](quantity); fields['refund-reason']('Damaged'); });
  const form = find('refund-form')!.textContent!;
  return { stoppedAt: await press('refund-submit') ? null : 'refund-submit', form };
}
const first = { stoppedAt: null, form: expect.stringContaining('2 left to refund') };
/** After everything has settled the item that is left can be refunded, as a refund of its own. */
async function refundTheItemLeft() {
  expect(await refundOne()).toEqual({ stoppedAt: null, form: expect.stringContaining('1 left to refund') });
  await settle();
  expect([store.itemsRefunded(), store.commands.length, new Set(sent().map(row => row.clientRefundId)).size]).toEqual([2, 2, 2]);
}
/** Holds the timers of one length only, the ten-second reads unless told (RxDB and settle use timers too); returns those not cleared, to be run by hand. */
function holdReadTimeouts(length = READ_TIMEOUT_MS) {
  const held = new Map<unknown, () => void>();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  vi.stubGlobal('setTimeout', (run: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== length) return set(run, ms, ...rest);
    const id = set(() => {}, 0);
    held.set(id, run);
    return id;
  });
  vi.stubGlobal('clearTimeout', (id: ReturnType<typeof setTimeout>) => { held.delete(id); clear(id); });
  return held;
}
const runTimers = (held: Map<unknown, () => void>) => act(async () => held.forEach(run => run()));
const startButton = () => find<HTMLButtonElement>('refund-start');
/** What the page says under Refund while an earlier send has not ended (app#1509), or null. */
const waiting = () => find('refund-waiting')?.textContent ?? null;
const WAITING = 'Refund is off while the till makes sure the last refund on this order is finished. It comes on again by itself within a few minutes.';
/** r1 and c2, the order of events chosen: the refund's saving is held in the store. The plugin saves it in one transaction, so while that waits
 * (for a lock or the card processor) the new sheet's read gets the order from before; then the refund is saved, and both answers are on their way. */
async function reopenBeforeTheRefundIsSaved() {
  await start('EUR', true);
  await deliver(store.asks[0]);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'refund');
  await reopen();
  await asked('order', 'refund', 'order');
  const [, refund, read] = store.asks;
  expect(JSON.parse(read.answer!).data.tallyRefundItemsLeft[0].quantityLeft).toBe(2);
  refund.work();
  expect(store.itemsRefunded()).toBe(1);
  return { refund, read, one: [{ clientRefundId: store.commands[0].clientRefundId, quantity: 1 }] };
}

it('r1: an order read from before the refund, landing after its answer, does not lead to a second refund', async () => {
  const { refund, read, one } = await reopenBeforeTheRefundIsSaved();
  await deliver(refund);
  await until(async () => expect(await records()).toEqual(['applied']));
  await deliver(read);
  await refundOne();
  await settle();
  expect(sent()).toEqual(one);
  expect(store.itemsRefunded()).toBe(1);
  await refundTheItemLeft();
});

it('r2: a refund still reading the order when the sheet closes does not go out next to a second one', async () => {
  await start('JPY');
  await deliver(store.asks[0]);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'order');
  const held = store.asks[1];
  expect([store.commands, await records()]).toEqual([[], []]);
  await reopen();
  await asked('order', 'order', 'order');
  await deliver(store.asks[2]);
  expect(startButton()?.disabled).toBe(true);
  await refundOne();
  await settle(held);
  await deliver(held);
  await settle();
  expect(sent()).toEqual([{ clientRefundId: expect.any(String), quantity: 1 }]);
  expect(store.itemsRefunded()).toBe(1);
  await refundTheItemLeft();
});

it.each([['stays open', false], ['is opened again', true]])('r3: the read before the send never answers and the order %s: nothing is sent, and Refund is offered again', async (_, again) => {
  await start('JPY');
  await deliver(store.asks[0]);
  const held = holdReadTimeouts();
  expect(await refundOne()).toEqual(first);
  await asked('order', 'order');
  if (again) {
    await reopen();
    await asked('order', 'order', 'order');
    await deliver(store.asks[2]);
    expect(startButton()?.disabled).toBe(true);
  }
  expect(held.size).toBe(1);
  await act(async () => held.forEach(run => run()));
  const offered = () => expect(find<HTMLButtonElement>(again ? 'refund-start' : 'refund-submit')?.disabled).toBe(false);
  await until(offered);
  if (!again) expect(find('refund-message')?.textContent).toBe(englishT('vendurepos.refund_sheet.failed'));
  await deliver(store.asks[1]);
  await settle();
  offered();
  expect([store.commands, await records(), store.kinds()]).toEqual([[], [], Array(again ? 3 : 2).fill('order')]);
});

it('r4: opened again while the refund is sent, its answer then lost: no extra order read, and no second refund', async () => {
  const { refund, read, one } = await reopenBeforeTheRefundIsSaved();
  await deliver(read);
  await deliver(refund, 504);
  await settle();
  expect([store.kinds(), await records()]).toEqual([['order', 'refund', 'order'], ['pending']]);
  expect([(await refundOne()).stoppedAt, startButton()]).toEqual(['refund-start', null]);
  expect(await press('refund-send-again')).toBe(true);
  await settle();
  expect([sent(), store.itemsRefunded(), await records()]).toEqual([[...one, ...one], 1, ['applied']]);
});

it('r5: a send of the same order id at another address, or of another order, leaves Refund on', async () => {
  await start('EUR');
  await settle();
  expect([startButton()?.disabled, waiting()]).toEqual([false, null]);
  for (const [url, orderId, off] of [['https://other.example.com', 'order-1', false], [session.url, 'order-2', false], [session.url, 'order-1', true]] as const) {
    let end!: ReturnType<typeof beginRefundSend>;
    await act(async () => { end = beginRefundSend(url, orderId, 'refund-1', refunds); });
    expect([url, orderId, startButton()?.disabled, waiting()]).toEqual([url, orderId, off, off ? WAITING : null]);
    await act(async () => end(off ? 'unchanged' : 'changed'));
    expect([startButton()?.disabled, store.kinds(), waiting()]).toEqual([false, ['order'], null]);
  }
});

it('w1: this sheet is still sending when it gets another database, which closes the form: Refund is off without a text', async () => {
  await start('EUR', true);
  await deliver(store.asks[0]);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'refund');
  expect([find<HTMLButtonElement>('refund-submit')?.disabled, startButton(), waiting()]).toEqual([true, null, null]);
  const before = database;
  await openDatabase();
  try {
    await show(true);
    expect([startButton()?.disabled, waiting()]).toEqual([true, null]);
    await settle();
    expect([startButton()?.disabled, waiting(), store.itemsRefunded()]).toEqual([false, null, 1]);
  } finally {
    await before.close();
  }
});

it('w2: with the register closed its text is there in place of Refund, and nothing says why Refund is off', async () => {
  await start('EUR');
  await settle();
  let end!: ReturnType<typeof beginRefundSend>;
  await act(async () => { end = beginRefundSend(session.url, 'order-1', 'refund-1', refunds); });
  expect([startButton()?.disabled, waiting()]).toEqual([true, WAITING]);
  await show(true, { register: { ...registerSession, status: 'closed' } });
  expect([startButton(), find('refund-needs-register')?.textContent, waiting()]).toEqual([null, englishT('vendurepos.refund_sheet.needs_register'), null]);
  await act(async () => end('unchanged'));
});

it('w3: nothing is left to refund at the till while a send of the order is open: neither Refund nor the text is there', async () => {
  await start('EUR');
  store.refund({ id: 'other', payload: { totalMinor: 1904, clientRefundId: 'other', lines: [{ orderLineId: 'L1', quantity: 2 }] } } as OrderRefundEnvelope);
  await reopen();
  await settle();
  expect([store.itemsRefunded(), store.kinds()]).toEqual([2, ['order', 'order']]);
  let end!: ReturnType<typeof beginRefundSend>;
  await act(async () => { end = beginRefundSend(session.url, 'order-1', 'refund-1', refunds); });
  // The sheet is there, with an open register and nothing to send again: only what is left decides.
  expect([find('refund-sheet') !== null, find('refund-needs-register'), find('refund-send-again')]).toEqual([true, null, null]);
  expect([startButton(), waiting()]).toEqual([null, null]);
  await act(async () => end('unchanged'));
});

it('u1: the first of two overlapping sends changed the order and the last one did not: the order is read once more, after the last', async () => {
  await start('EUR');
  await settle();
  const state = () => [startButton()?.disabled, store.kinds()];
  expect(state()).toEqual([false, ['order']]);
  let ends!: ReturnType<typeof beginRefundSend>[];
  await act(async () => { ends = ['refund-1', 'refund-2'].map(id => beginRefundSend(session.url, 'order-1', id, refunds)); });
  expect(state()).toEqual([true, ['order']]);
  await act(async () => ends[0]('changed'));
  await settle();
  expect(state()).toEqual([true, ['order']]);
  await act(async () => ends[1]('unchanged'));
  await asked('order', 'order');
  expect(startButton()?.disabled).toBe(true);
  await deliver(store.asks[1]);
  await settle();
  expect(state()).toEqual([false, ['order', 'order']]);
});

it('r6: opened again while the refund is sent, which the store then refuses: Refund is off until the order is read once more, then sends a new refund', async () => {
  await start('JPY', true);
  await deliver(store.asks[0]);
  expect(await refundOne('2')).toEqual(first);
  await asked('order', 'order');
  await reopen();
  await asked('order', 'order', 'order');
  await deliver(store.asks[2]);
  expect(startButton()?.disabled).toBe(true);
  await deliver(store.asks[1]);
  await asked('order', 'order', 'order', 'refund');
  // Another till refunds one of the two items first, so the store refuses this refund of both.
  store.refund({ id: 'other', payload: { totalMinor: 95200, clientRefundId: 'other', lines: [{ orderLineId: 'L1', quantity: 1 }] } } as OrderRefundEnvelope);
  expect(startButton()?.disabled).toBe(true);
  await deliver(store.asks[3]);
  expect(JSON.parse(store.asks[3].answer!).results[0]).toMatchObject({ status: 'rejected', error: { code: 'quantity_exceeds' } });
  await asked('order', 'order', 'order', 'refund', 'order');
  expect([startButton()?.disabled, await records()]).toEqual([true, ['rejected']]);
  await deliver(store.asks[4]);
  await settle();
  expect([startButton()?.disabled, store.kinds().length, store.itemsRefunded()]).toEqual([false, 5, 1]);
  await refundTheItemLeft();
  expect(sent().map(row => row.quantity)).toEqual([2, 1]);
});

it('c1: an order opened again after its refund was saved can refund the item that is left', async () => {
  await start('EUR');
  await settle();
  expect(await refundOne()).toEqual(first);
  await settle();
  expect([store.kinds(), await records()]).toEqual([['order', 'refund', 'order'], ['applied']]);
  await reopen();
  await settle();
  expect(await refundOne()).toEqual({ stoppedAt: null, form: expect.stringContaining('1 left to refund') });
  await settle();
  expect(store.kinds()).toEqual(['order', 'refund', 'order', 'order', 'refund', 'order']);
  expect(sent()).toEqual(Array(2).fill({ clientRefundId: expect.any(String), quantity: 1 }));
  expect(new Set(sent().map(row => row.clientRefundId)).size).toBe(2);
  expect(store.itemsRefunded()).toBe(2);
});

// TallyUI keeps one send per order at a time: Send again waits for the first answer, and goes out only when that one was lost.
it.each([['arrives', 200, 1], ['is lost', 504, 2]])('c2: while the refund waits only Send again is there, with the same ids (its answer then %s)', async (_, status, sends) => {
  const { refund, read, one } = await reopenBeforeTheRefundIsSaved();
  await deliver(read);
  await until(() => expect(find('refund-send-again')).not.toBeNull());
  expect([(await refundOne()).stoppedAt, find('refund-start'), waiting()]).toEqual(['refund-start', null, null]);
  expect([await press('refund-send-again'), store.commands.length]).toEqual([true, 1]);
  await deliver(refund, status);
  await settle();
  expect(store.kinds()).toEqual(['order', 'refund', 'order', ...Array(sends - 1).fill('refund'), 'order']);
  expect(store.commands).toEqual(Array(sends).fill({ ...one[0], id: store.commands[0].id }));
  expect([store.itemsRefunded(), await records()]).toEqual([1, ['applied']]);
});

/** e1 and n1: opened again while the till reads the order before the send. No record is there yet, so Refund is on the page, and off. */
async function reopenBeforeTheSend() {
  await start('JPY', true);
  await deliver(store.asks[0]);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'order');
  await reopen();
  await asked('order', 'order', 'order');
  await deliver(store.asks[2]);
  expect(startButton()?.disabled).toBe(true);
}

it('e1: an error after the store applied the refund still reads the order once more before Refund is on', async () => {
  await reopenBeforeTheSend();
  await deliver(store.asks[1]);
  await asked('order', 'order', 'order', 'refund');
  next.answerThrows = true;
  await deliver(store.asks[3]);
  await asked('order', 'order', 'order', 'refund', 'order');
  expect([next.answerThrows, startButton()?.disabled, await records()]).toEqual([false, true, ['applied']]);
  await deliver(store.asks[4]);
  await settle();
  expect([startButton()?.disabled, store.kinds(), store.itemsRefunded()]).toEqual([false, ['order', 'order', 'order', 'refund', 'order'], 1]);
  await refundTheItemLeft();
});

it('n1: a refund the till does not send after all leaves the order as it was read, and Refund is on again', async () => {
  await reopenBeforeTheSend();
  next.notSent = true;
  await deliver(store.asks[1]);
  await settle();
  expect([next.notSent, startButton()?.disabled]).toEqual([false, false]);
  expect([store.commands, await records(), store.kinds()]).toEqual([[], [], ['order', 'order', 'order']]);
});

/** m1 and m2: without a press Send again makes way for the store's answer, and Refund is off until the order is read once more. */
async function showsTheAnswer(refund: Ask, text: string) {
  await until(() => expect(find('refund-send-again')).not.toBeNull());
  expect(startButton()).toBeNull();
  await deliver(refund);
  await asked('order', 'refund', 'order', 'order');
  await until(() => expect(find('refund-message')?.textContent).toBe(text));
  expect([find('refund-send-again'), startButton()?.disabled]).toEqual([null, true]);
  await deliver(store.asks[3]);
  await settle();
  expect([find('refund-send-again'), find('refund-message')?.textContent, startButton()?.disabled]).toEqual([null, text, false]);
  expect([store.kinds(), store.commands.length, store.itemsRefunded()]).toEqual([['order', 'refund', 'order', 'order'], 1, 1]);
  await refundTheItemLeft();
  expect(new Set(store.commands.map(command => command.id)).size).toBe(2);
}

it('m1: opened again while the refund is sent, which the store then refuses: the refusal takes the place of Send again', async () => {
  await start('EUR', true);
  await deliver(store.asks[0]);
  expect(await refundOne('2')).toEqual(first);
  await asked('order', 'refund');
  await reopen();
  await asked('order', 'refund', 'order');
  await deliver(store.asks[2]);
  // Another till refunds one of the two items first, so the store refuses this refund of both.
  store.refund({ id: 'other', payload: { totalMinor: 952, clientRefundId: 'other', lines: [{ orderLineId: 'L1', quantity: 1 }] } } as OrderRefundEnvelope);
  await showsTheAnswer(store.asks[1], englishT('vendurepos.till_refund.quantity_exceeds'));
  expect(sent().map(row => row.quantity)).toEqual([2, 1]);
});

it('m2: opened again while the refund is sent, which the store then applies: the refund takes the place of Send again', async () => {
  const { refund, read } = await reopenBeforeTheRefundIsSaved();
  await deliver(read);
  await showsTheAnswer(refund, englishT('vendurepos.till_refund.applied', { amount: formatMoney({ amount: 952, currency: 'EUR' })! }));
});

it('k3: a refund with the sheet open takes its close listener away again, and closing the database then starts no timer', async () => {
  await start('EUR', true);
  await deliver(store.asks[0]);
  const before = refunds.onClose.length;
  expect(await refundOne()).toEqual(first);
  await asked('order', 'refund');
  expect(refunds.onClose.length).toBe(before + 1);
  await settle();
  expect([refunds.onClose.length, await records()]).toEqual([before, ['applied']]);
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  await database.close();
  expect(held.size).toBe(0);
});

/** k2, k4, k6 and k7: signed out and in while the refund is sent. The new sheet has read the order from before the refund; returns the one timer held. */
async function signOutAndInBeforeTheAnswer() {
  await start('EUR', true);
  await deliver(store.asks[0]);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'refund');
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  await signOutAndIn();
  await asked('order', 'refund', 'order');
  expect(JSON.parse(store.asks[2].answer!).data.tallyRefundItemsLeft[0].quantityLeft).toBe(2);
  await deliver(store.asks[2]);
  expect([startButton()?.disabled, held.size]).toEqual([true, 1]);
  return held;
}

/** k2 and k6: gives the till an answer that the closed database cannot store. Refund stays off, with a new timer, until that timer has run and the order is read once more. */
async function offUntilTheLimit(held: Map<unknown, () => void>, answer: (refund: Ask) => void) {
  const refund = store.asks[1], [before] = held.keys();
  await act(async () => answer(refund));
  await until(() => expect(held.has(before)).toBe(false));
  await settle(refund);
  expect([startButton()?.disabled, held.size, entryNames()]).toEqual([true, 1, [entryName(session.url, 'order-1', store.commands[0].clientRefundId)]]);
  expect(store.kinds()).toEqual(['order', 'refund', 'order']);
  await runTimers(held);
  await asked('order', 'refund', 'order', 'order');
  expect([startButton()?.disabled, held.size, entryNames()]).toEqual([true, 0, []]);
  await deliver(store.asks[3]);
  await settle(refund);
  expect([startButton()?.disabled, store.kinds()]).toEqual([false, ['order', 'refund', 'order', 'order']]);
}

it('k2: signed out and in while the refund is sent, which the store then applies: Refund is off until the limit has run out and the order is read once more', async () => {
  const held = await signOutAndInBeforeTheAnswer();
  await offUntilTheLimit(held, refund => refund.deliver());
  expect(store.itemsRefunded()).toBe(1);
  await refundTheItemLeft();
});

const heldAtStripe = (id: string): object => ({ code: 'needs_admin', id, reason: 'held_at_stripe', message: 'Check the payment' });
const tooMuch = (id: string) => ({ results: [{ id, status: 'rejected', error: { code: 'quantity_exceeds', message: 'Too much' } }] });
const empty = () => undefined;
it.each([['holds for a manager', 409, heldAtStripe], ['refuses', 200, tooMuch], ['does not take (401)', 401, empty], ['does not take (403)', 403, empty]])('k6: signed out and in while the refund is sent, which the store then %s: Refund is off until the limit has run out and the order is read once more', async (_, status, body) => {
  const held = await signOutAndInBeforeTheAnswer(), refund = store.asks[1];
  await offUntilTheLimit(held, ask => ask.lose(status, body(store.commands[0].id)));
  expect([store.itemsRefunded(), store.commands.length]).toEqual([0, 1]);
  expect(await refundOne()).toEqual(first);
  await settle(refund);
  expect([store.itemsRefunded(), store.commands.length]).toEqual([1, 2]);
});

it('k7: signed out and in while the refund is sent, which the store then holds for a manager, and the page is loaded again: the limit counts from the answer', async () => {
  const signedOut = await signOutAndInBeforeTheAnswer(), [before] = signedOut.keys();
  const name = entryName(session.url, 'order-1', store.commands[0].clientRefundId), answeredAt = Number(localStorage.getItem(name)) + 60_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(answeredAt);
  const refund = store.asks[1];
  await act(async () => refund.lose(409, heldAtStripe(store.commands[0].id)));
  await until(() => expect(signedOut.has(before)).toBe(false));
  await settle(refund);
  expect([entryNames(), localStorage.getItem(name)]).toEqual([[name], String(answeredAt)]);
  act(() => root.unmount());
  clock.mockReturnValue(answeredAt + 30_000);
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS - 30_000);
  vi.resetModules();
  const fresh = await import('./refund-sends');
  expect(held.size).toBe(1);
  const sends = await showSends(fresh.useRefundSends, [session.url, 'order-1']);
  expect(sends()).toEqual(['open 1, changed 0']);
  await runTimers(held);
  expect([sends(), entryNames()]).toEqual([['open 0, changed 1'], []]);
});

it('k4: signed out and in while the refund is sent, and its answer is lost: Refund is off until the limit has run out and the order is read once more', async () => {
  const held = await signOutAndInBeforeTheAnswer();
  await deliver(store.asks[1], 504);
  await settle();
  expect([startButton()?.disabled, store.kinds(), held.size, store.itemsRefunded()]).toEqual([true, ['order', 'refund', 'order'], 1, 1]);
  expect(waiting()).toBe(WAITING);
  await act(async () => held.forEach(run => run()));
  await asked('order', 'refund', 'order', 'order');
  expect([startButton()?.disabled, held.size, waiting()]).toEqual([true, 0, null]);
  await deliver(store.asks[3]);
  await settle();
  expect([startButton()?.disabled, store.kinds(), waiting()]).toEqual([false, ['order', 'refund', 'order', 'order'], null]);
  await refundTheItemLeft();
});

/** The sends of an order, without a sheet; `use` is the hook of a fresh copy of the module in h7. */
const Sends = ({ url = 'https://shop.example.com', orderId = 'order-k5', use = useRefundSends }: { url?: string; orderId?: string; use?: typeof useRefundSends }) => {
  const { open, changed } = use(url, orderId);
  return createElement('div', { 'data-testid': 'sends' }, `open ${open}, changed ${changed}`);
};

it('k5: a send the limit has ended, which then ends by itself too, does not end another send of the order that is still open', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(container);
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS), sends = () => find('sends')?.textContent;
  const closing: Parameters<typeof beginRefundSend>[3] = { onClose: [] };
  const ends = [closing, { onClose: [] }].map((collection, index) => beginRefundSend('https://shop.example.com', 'order-k5', `refund-${index}`, collection));
  await act(async () => root.render(createElement(Sends)));
  expect(sends()).toBe('open 2, changed 0');
  await act(async () => closing.onClose.forEach(listener => listener()));
  expect([sends(), held.size]).toEqual(['open 2, changed 0', 1]);
  await act(async () => held.forEach(run => run()));
  expect(sends()).toBe('open 1, changed 0');
  await act(async () => ends[0]('changed'));
  expect(sends()).toBe('open 1, changed 0');
  await act(async () => ends[1]('unchanged'));
  expect(sends()).toBe('open 0, changed 1');
});

it('k1: the write of the answer never settles: signed out and in, Refund is off until the limit has run out and the order is read once more', async () => {
  await start('EUR');
  await deliver(store.asks[0]);
  const storage = refunds.storageInstance, bulkWrite = storage.bulkWrite.bind(storage);
  const stuck = vi.fn(() => new Promise<never>(() => {}));
  storage.bulkWrite = (rows, context) => context === 'incremental-write' ? stuck() : bulkWrite(rows, context);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'refund');
  await deliver(store.asks[1]);
  await until(() => expect(stuck).toHaveBeenCalledOnce());
  expect([await records(), store.itemsRefunded()]).toEqual([['pending'], 1]);
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  await signOutAndIn();
  await settle();
  expect([startButton()?.disabled, store.kinds(), held.size]).toEqual([true, ['order', 'refund', 'order'], 1]);
  await act(async () => held.forEach(run => run()));
  await asked('order', 'refund', 'order', 'order');
  expect(startButton()?.disabled).toBe(true);
  await deliver(store.asks[3]);
  await settle();
  expect([startButton()?.disabled, store.kinds()]).toEqual([false, ['order', 'refund', 'order', 'order']]);
  await refundTheItemLeft();
});

// s1 to s21 (app#1510): the store has answered, and the till cannot store the answer. The numbers to s17 are the rows of the tables in the issue's specs; row 9 is h2d and h2g, row 10 is h2e and r3.
const NOT_SAVED = englishT('vendurepos.refund_sheet.answer_not_saved'), PENDING = englishT('vendurepos.till_refund.pending'), LOST = englishT('vendurepos.till_refund.unknown'), DISK_FULL = 'database or disk is full';
const REFUNDED = englishT('vendurepos.till_refund.applied', { amount: formatMoney({ amount: 952, currency: 'EUR' })! });
/** The text above the buttons, and whether Send again is off; undefined when it is not there. */
const shown = () => [find('refund-message')?.textContent, find<HTMLButtonElement>('refund-send-again')?.disabled];
const submitButton = () => find<HTMLButtonElement>('refund-submit');
/** The line under the text when a second send did not go out, or null. */
const notSent = () => find('refund-not-sent')?.textContent ?? null, NOT_SENT = englishT('vendurepos.refund_sheet.not_sent');

/** What the till's storage does with an answer: `refuses` resolves with an error, as RxDB refuses a write; `waits` until `free` is called, which stores it or refuses it;
 * `throws` as SQLite does on a full disk. `seen` counts the writes; `restore` gives the storage back. */
function breakTheWrite(how: 'refuses' | 'waits' | 'throws') {
  const storage = refunds.storageInstance, original = storage.bulkWrite, bulkWrite = original.bind(storage), seen = vi.fn();
  let free!: (stores: boolean) => void;
  const freed = new Promise<boolean>((resolve) => { free = resolve; });
  storage.bulkWrite = async (rows, context) => {
    if (context !== 'incremental-write') return bulkWrite(rows, context);
    seen();
    if (how === 'throws') throw new Error(DISK_FULL);
    if (how === 'waits' && await freed) return bulkWrite(rows, context);
    const refusal = { status: 422 as const, isError: true as const, documentId: rows[0].document.id, writeRow: rows[0], validationErrors: [], schema: storage.schema, context };
    return { error: [refusal] };
  };
  return { seen, free, restore: () => { storage.bulkWrite = original; } };
}

/** The first refund of one item is out and its answer is not there yet. `limit` has the timer of the write, `held` the one of the hold. */
async function sendTheFirst() {
  await start('EUR', true);
  await deliver(store.asks[0]);
  const limit = holdReadTimeouts(REFUND_WRITE_TIMEOUT_MS), held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'refund');
  return { refund: store.asks[1], limit, held };
}

/** s1, s11 and s12: the store has saved the refund, and the till's storage refuses the answer. */
async function refuseTheFirst() {
  const sending = await sendTheFirst(), write = breakTheWrite('refuses');
  await deliver(sending.refund);
  await until(() => expect(write.seen).toHaveBeenCalledOnce());
  await settle(sending.refund);
  expect([shown(), store.itemsRefunded(), await records()]).toEqual([[NOT_SAVED, undefined], 1, ['pending']]);
  return { ...sending, write };
}

/** s3, s5 and s14: the answer is there and its write does not end. Until the limit runs out the form is off and says nothing. */
async function waitForTheWrite({ refund, limit, held }: Awaited<ReturnType<typeof sendTheFirst>>, write: ReturnType<typeof breakTheWrite>) {
  expect(limit.size).toBe(0);
  await deliver(refund);
  await until(() => expect(write.seen).toHaveBeenCalledOnce());
  await settle(refund);
  expect([shown(), submitButton()?.disabled, limit.size, held.size]).toEqual([[undefined, undefined], true, 1, 0]);
}

/** All the text of the sheet, then what there is to press or fill in: only NOT_SAVED once the sheet gave up on the store's answer. */
const sheet = () => [find('refund-sheet')?.textContent, ...['refund-start', 'refund-form', 'refund-submit', 'refund-send-again'].filter(testID => find(testID))];

/** Only the message is there, also once the limit of the hold has run out and the order, with `left` items, is read once more. `kinds`: what the till has asked for so far. */
async function onlyTheMessageFromNowOn({ refund, limit, held }: Awaited<ReturnType<typeof sendTheFirst>>, left: number, kinds: Ask['kind'][] = ['order', 'refund']) {
  const state = () => [sheet(), limit.size, held.size, entryNames(), { ...page }], sends = store.commands.length;
  await settle(refund);
  const name = entryName(session.url, 'order-1', store.commands[sends - 1].clientRefundId);
  expect([state(), store.kinds()]).toEqual([[[NOT_SAVED], 0, 1, [name], { left: 2, stale: true }], kinds]);
  await runTimers(held);
  await asked(...kinds, 'order');
  expect(state()).toEqual([[NOT_SAVED], 0, 0, [], { left: 2, stale: true }]);
  await deliver(store.asks[kinds.length]);
  await settle(refund);
  expect([state(), store.kinds(), store.commands.length]).toEqual([[[NOT_SAVED], 0, 0, [], { left, stale: false }], [...kinds, 'order'], sends]);
}

/** The order opened again in the same page, its first refund still pending: Send again and no Refund. `saved` refunds are at the store. */
async function reopenedStillPending(refund: Ask, saved: number) {
  await reopen();
  await settle(refund);
  expect([shown(), startButton(), submitButton(), store.itemsRefunded(), await records()]).toEqual([[PENDING, false], null, null, saved, ['pending']]);
}

/** The order opened again in the same page, its first refund stored after all: Refund is on, for the item that is left. */
async function reopenedWithOneLeft(refund: Ask) {
  await reopen();
  await settle(refund);
  expect([shown(), startButton()?.disabled, store.itemsRefunded(), await records()]).toEqual([[undefined, undefined], false, 1, ['applied']]);
  await refundTheItemLeft();
}

/** Runs `work` and returns the messages of the promises it left rejected with nobody listening. */
async function unhandledIn(work: () => Promise<void>) {
  const unhandled = vi.fn();
  process.on('unhandledRejection', unhandled);
  try {
    await work();
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    process.off('unhandledRejection', unhandled);
  }
  return unhandled.mock.calls.map(([error]) => error instanceof Error ? error.message : String(error));
}

it('s1: the store saves the refund and the till cannot store the answer: only the message is there from then on, and the order opened again offers Send again, which sends the same refund', async () => {
  const sending = await refuseTheFirst(), { refund, write } = sending;
  await onlyTheMessageFromNowOn(sending, 1);
  await reopenedStillPending(refund, 1);
  write.restore();
  expect(await press('refund-send-again')).toBe(true);
  await settle(refund);
  expect([shown(), store.commands, store.itemsRefunded(), await records()]).toEqual([[REFUNDED, undefined], Array(2).fill(store.commands[0]), 1, ['applied']]);
});

it('s2: the store refuses the refund and the till cannot store that either: the same, with both items left', async () => {
  const sending = await sendTheFirst(), write = breakTheWrite('refuses');
  await act(async () => sending.refund.lose(200, tooMuch(store.commands[0].id)));
  await until(() => expect(write.seen).toHaveBeenCalledOnce());
  await onlyTheMessageFromNowOn(sending, 2);
  await reopenedStillPending(sending.refund, 0);
});

it('s3: the write of the answer never ends: once its limit has run out the page says so, and the rest is as in s1', async () => {
  const sending = await sendTheFirst(), write = breakTheWrite('waits');
  await waitForTheWrite(sending, write);
  await runTimers(sending.limit);
  await onlyTheMessageFromNowOn(sending, 1);
  await reopenedStillPending(sending.refund, 1);
  await act(async () => write.free(true));
  await until(async () => expect(await records()).toEqual(['applied']));
});

it.each(['refuses', 'waits'] as const)('s1 and s3: the order is opened again within the limit of the hold (the write %s): the refund is pending and can be sent again', async (how) => {
  const sending = await sendTheFirst(), write = breakTheWrite(how), { refund, limit, held } = sending;
  if (how === 'waits') await waitForTheWrite(sending, write);
  else await deliver(refund);
  await runTimers(limit);
  await settle(refund);
  expect(shown()).toEqual([NOT_SAVED, undefined]);
  await reopen();
  await settle(refund);
  expect([shown(), startButton(), held.size, store.commands.length]).toEqual([[PENDING, false], null, 1, 1]);
  write.free(false);
  await settle(refund);
});

it('s4: the write of the answer ends before its limit: the refund is shown, and no timer is left', async () => {
  const sending = await sendTheFirst(), write = breakTheWrite('waits'), { limit, held } = sending;
  await waitForTheWrite(sending, write);
  await act(async () => write.free(true));
  await asked('order', 'refund', 'order');
  expect([shown(), startButton()?.disabled, limit.size, held.size, entryNames()]).toEqual([[REFUNDED, undefined], true, 0, 0, []]);
  await settle();
  expect([shown(), startButton()?.disabled, await records()]).toEqual([[REFUNDED, undefined], false, ['applied']]);
  await refundTheItemLeft();
  expect(limit.size).toBe(0);
});

it.each([['stored', true, 'applied'], ['refused', false, 'pending']] as const)('s5: the write of the answer ends after its limit, and is %s: the page does not change, nothing is left unhandled, and the order opened again goes by the record', async (_, stores, status) => {
  const sending = await sendTheFirst(), write = breakTheWrite('waits');
  expect(await unhandledIn(async () => {
    await waitForTheWrite(sending, write);
    await runTimers(sending.limit);
    await settle(sending.refund);
    expect(shown()).toEqual([NOT_SAVED, undefined]);
    await act(async () => write.free(stores));
    await settle(sending.refund);
    expect(await records()).toEqual([status]);
    await onlyTheMessageFromNowOn(sending, 1);
  })).toEqual([]);
  expect([store.itemsRefunded(), await records()]).toEqual([1, [status]]);
  await (stores ? reopenedWithOneLeft(sending.refund) : reopenedStillPending(sending.refund, 1));
});

it('s6: the limit of the write does not count while the store has not answered', async () => {
  const { refund, limit, held } = await sendTheFirst();
  await settle(refund);
  expect([shown(), submitButton()?.disabled, limit.size]).toEqual([[undefined, undefined], true, 0]);
  await deliver(refund);
  await asked('order', 'refund', 'order');
  await settle();
  expect([shown(), startButton()?.disabled, limit.size, held.size]).toEqual([[REFUNDED, undefined], false, 0, 0]);
  expect([store.itemsRefunded(), await records()]).toEqual([1, ['applied']]);
});

it('s6: nor while the till still reads the order to find out what a refused Send again means', async () => {
  const { refund, held } = await loseTheAnswer(), limit = holdReadTimeouts(REFUND_WRITE_TIMEOUT_MS);
  refund.work();
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'refund');
  const again = store.asks[2];
  await act(async () => again.lose(200, tooMuch(store.commands[1].id)));
  await asked('order', 'refund', 'refund', 'order');
  const read = store.asks[3];
  await settle(refund, again, read);
  expect([shown(), limit.size]).toEqual([[LOST, true], 0]);
  await deliver(read);
  await asked('order', 'refund', 'refund', 'order', 'order');
  await settle(refund, again);
  expect([shown(), startButton()?.disabled, limit.size, held.size]).toEqual([[REFUNDED, undefined], false, 0, 0]);
  expect([store.itemsRefunded(), await records()]).toEqual([1, ['applied']]);
});

it.each([['saved', 1], ['did not save', 0]] as const)('s7: the answer is lost, and the store %s the refund: the text of a lost answer with Send again as before, nothing is written and no timer of a write is left', async (_, saved) => {
  const { refund, limit, held } = await sendTheFirst(), write = breakTheWrite('refuses');
  if (saved) refund.work();
  await act(async () => refund.lose(504));
  await settle(refund);
  expect([shown(), limit.size, held.size, write.seen.mock.calls.length]).toEqual([[LOST, false], 0, 1, 0]);
  expect([store.itemsRefunded(), store.kinds(), await records()]).toEqual([saved, ['order', 'refund'], ['pending']]);
});

it('s8: Send again is answered and the till cannot store it: only the message is there, with one hold, counted from that answer', async () => {
  const { refund, held } = await loseTheAnswer(), [before] = held.keys(), limit = holdReadTimeouts(REFUND_WRITE_TIMEOUT_MS);
  await reopen();
  await asked('order', 'refund', 'order');
  await deliver(store.asks[2]);
  await settle(refund);
  expect(shown()).toEqual([PENDING, false]);
  refund.work();
  const write = breakTheWrite('refuses');
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'order', 'refund');
  await deliver(store.asks[3]);
  await until(() => expect(write.seen).toHaveBeenCalledOnce());
  await settle(refund);
  expect([held.has(before), held.size]).toEqual([false, 1]);
  await onlyTheMessageFromNowOn({ refund, limit, held }, 1, ['order', 'refund', 'order', 'refund']);
  expect(store.commands).toEqual(Array(2).fill(store.commands[0]));
  await reopenedStillPending(refund, 1);
});

it('s11: after s1 the page is loaded again: Send again shows the same refund applied, the order is read once more and Refund is on', async () => {
  const { refund, write } = await refuseTheFirst();
  write.restore();
  const held = await loadThePageAgain();
  await asked('order', 'refund', 'order');
  await settle(refund);
  expect([shown(), startButton()]).toEqual([[PENDING, false], null]);
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'order', 'refund');
  await deliver(store.asks[3]);
  await asked('order', 'refund', 'order', 'refund', 'order');
  await settle(refund);
  expect([shown(), startButton()?.disabled, waiting()]).toEqual([[REFUNDED, undefined], false, null]);
  expect(store.commands).toEqual(Array(2).fill(store.commands[0]));
  expect([store.itemsRefunded(), await records()]).toEqual([1, ['applied']]);
  expect([held.size, store.kinds().length, store.commands.length, store.itemsRefunded()]).toEqual([0, 5, 2, 1]);
});

it('s12: after s1 and its limit the order is opened again in the same database: the first refund still waits, so no second one can start', async () => {
  const sending = await refuseTheFirst(), { refund, held, write } = sending;
  await onlyTheMessageFromNowOn(sending, 1);
  write.restore();
  await reopenedStillPending(refund, 1);
  expect([(await refundOne()).stoppedAt, await press('refund-submit')]).toEqual(['refund-start', false]);
  expect([store.commands.length, store.itemsRefunded(), held.size, entryNames()]).toEqual([1, 1, 0, []]);
});

it('s13: the till cannot read whether a refund is pending as the order is opened: the page says so, and not to check the amounts', async () => {
  await start('EUR');
  await settle();
  await show(false);
  const read = vi.spyOn(refunds, 'findOne').mockImplementationOnce(() => { throw new Error('The storage of the till fails'); });
  await show(true);
  await asked('order', 'order');
  await deliver(store.asks[1]);
  await until(() => expect(read).toHaveBeenCalled());
  await settle();
  expect([shown(), startButton()?.disabled]).toEqual([[englishT('vendurepos.refund_sheet.pending_unread'), undefined], false]);
  expect([store.kinds(), store.commands]).toEqual([['order', 'order'], []]);
});

it('s14: the storage throws on the write of the answer, so the write never ends: the page says so after the limit and not before, as in s3', async () => {
  const sending = await sendTheFirst(), write = breakTheWrite('throws');
  // RxDB does not catch it: that one error, and no other, is left unhandled.
  expect(await unhandledIn(async () => {
    await waitForTheWrite(sending, write);
    await runTimers(sending.limit);
    await onlyTheMessageFromNowOn(sending, 1);
    await reopenedStillPending(sending.refund, 1);
  })).toEqual([DISK_FULL]);
});

it('s15: the write of the answer ends only after the limit of the hold: no Refund that could wait behind it, so nothing goes out as it ends', async () => {
  const sending = await sendTheFirst(), write = breakTheWrite('waits'), { refund } = sending;
  await waitForTheWrite(sending, write);
  await runTimers(sending.limit);
  await onlyTheMessageFromNowOn(sending, 1);
  expect([(await refundOne()).stoppedAt, await press('refund-submit'), await records()]).toEqual(['refund-start', false, ['pending']]);
  await act(async () => write.free(true));
  await until(async () => expect(await records()).toEqual(['applied']));
  await settle(refund);
  expect([sheet(), store.commands.length, store.itemsRefunded()]).toEqual([[NOT_SAVED], 1, 1]);
  await reopenedWithOneLeft(refund);
});

it('s16: Check again on a refund held for a manager is answered and the till cannot store it: only the message is there, without Check again', async () => {
  const { refund, held } = await loseTheAnswer(), limit = holdReadTimeouts(REFUND_WRITE_TIMEOUT_MS);
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'refund');
  await act(async () => store.asks[2].lose(409, heldAtStripe(store.commands[1].id)));
  await settle(refund, store.asks[2]);
  expect([find('needs-admin') !== null, store.itemsRefunded()]).toEqual([true, 0]);
  const write = breakTheWrite('refuses');
  await act(async () => notice.props!.onCheckAgain!());
  await until(() => store.asks[3].deliver());
  await until(() => expect(write.seen).toHaveBeenCalledOnce());
  await onlyTheMessageFromNowOn({ refund, limit, held }, 1, ['order', 'refund', 'refund', 'refund']);
  expect([find('needs-admin'), store.itemsRefunded(), store.commands]).toEqual([null, 1, Array(3).fill(store.commands[0])]);
});

it('s17: the corrected refund is answered and its write never ends: only the message is there, without the correction', async () => {
  const sending = await sendTheFirst(), { refund, limit } = sending;
  await act(async () => refund.lose(200, { results: [{ id: store.commands[0].id, status: 'rejected',
    error: { code: 'amount_mismatch', message: 'Other rounding', data: { expectedRoundingMinor: -2 } } }] }));
  await asked('order', 'refund', 'order');
  await settle(refund);
  const write = breakTheWrite('waits');
  expect(await records()).toEqual(['rejected']);
  expect(await press('refund-correction-confirm')).toBe(true);
  await asked('order', 'refund', 'order', 'refund');
  await deliver(store.asks[3]);
  await until(() => expect(write.seen).toHaveBeenCalledOnce());
  await runTimers(limit);
  await onlyTheMessageFromNowOn(sending, 1, ['order', 'refund', 'order', 'refund']);
  expect([find('refund-correction-confirm'), store.itemsRefunded(), (await records()).sort()]).toEqual([null, 1, ['pending', 'rejected']]);
});

it('s18: the answer is stored and the till fails after that: only the message is there, also after the new read of the order', async () => {
  const { refund } = await sendTheFirst();
  next.refundedThrows = true;
  await deliver(refund);
  await asked('order', 'refund', 'order');
  await settle(refund);
  expect([sheet(), page, store.commands.length, store.itemsRefunded(), await records()]).toEqual([[NOT_SAVED], { left: 1, stale: false }, 1, 1, ['applied']]);
});

it('s19: the write of the answer has 20 seconds: 19 seconds after the answer the page says nothing, and 1.1 seconds later it does', async () => {
  await start('EUR', true);
  await deliver(store.asks[0]);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'refund');
  const write = breakTheWrite('waits'), real = setTimeout;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  // The real wait lets the promises behind a timer end; vi.waitFor would move the fake time.
  const pass = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); await new Promise(resolve => real(resolve, 20)); });
  await deliver(store.asks[1]);
  for (let tries = 0; tries < 50 && !write.seen.mock.calls.length; tries++) await pass(0);
  await pass(19_000);
  expect([write.seen.mock.calls.length, shown()]).toEqual([1, [undefined, undefined]]);
  await pass(1_100);
  expect(sheet()).toEqual([NOT_SAVED]);
});

it.each([['stored', true], ['refused', false]] as const)('s20: the order opened again before the record was there: Refund shows the waiting refund and sends nothing when the answer is later %s', async (_, stores) => {
  await reopenBeforeTheSend();
  const limit = holdReadTimeouts(REFUND_WRITE_TIMEOUT_MS), held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS), write = breakTheWrite('waits');
  await deliver(store.asks[1]);
  await asked('order', 'order', 'order', 'refund');
  const refund = store.asks[3];
  await deliver(refund);
  await until(() => expect(write.seen).toHaveBeenCalledOnce());
  await runTimers(limit);
  await settle(refund);
  await runTimers(held);
  await settle(refund);
  expect([shown(), startButton()?.disabled, page.left, await records(), store.commands.length]).toEqual([[undefined, undefined], false, 1, ['pending'], 1]);
  expect(await refundOne()).toEqual({ stoppedAt: null, form: expect.stringContaining('1 left to refund') });
  await settle(refund);
  expect([shown(), startButton(), submitButton(), store.commands.length]).toEqual([[PENDING, false], null, null, 1]);
  await act(async () => write.free(stores));
  await settle(refund);
  expect([store.commands.length, store.itemsRefunded(), await records(), shown()]).toEqual([1, 1, [stores ? 'applied' : 'pending'], [PENDING, false]]);
  write.restore();
  expect(await press('refund-send-again')).toBe(true);
  await settle(refund);
  expect([store.itemsRefunded(), new Set(sent().map(row => row.clientRefundId)).size, await records()]).toEqual([1, 1, ['applied']]);
});

it('s21: the read before a new refund never answers: nothing is sent and Refund comes on again after the limit', async () => {
  await start('EUR');
  await settle();
  const reads = holdReadTimeouts();
  const read = vi.spyOn(refunds, 'findOne').mockImplementationOnce(() => ({ exec: () => new Promise(() => {}) } as never));
  expect(await refundOne()).toEqual(first);
  await until(() => expect(read).toHaveBeenCalled());
  expect([shown(), submitButton()?.disabled, reads.size]).toEqual([[undefined, undefined], true, 1]);
  await runTimers(reads);
  await until(() => expect(find('refund-message')?.textContent).toBe(englishT('vendurepos.refund_sheet.pending_unread')));
  expect([submitButton()?.disabled, store.commands, await records(), reads.size]).toEqual([false, [], [], 0]);
  expect(await press('refund-submit')).toBe(true);
  await settle();
  expect([store.commands.length, store.itemsRefunded(), await records()]).toEqual([1, 1, ['applied']]);
});

// l1 and l2 (app#1482): the store saves the refund only after the till has lost its answer and the new sheet has read the order.
it('l1: the answer is lost, then signed out and in, then the store saves the refund: no second refund', async () => {
  await start('EUR', true);
  await deliver(store.asks[0]);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'refund');
  const refund = store.asks[1], held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  await act(async () => refund.lose(504));
  await settle(refund);
  expect([await records(), store.itemsRefunded()]).toEqual([['pending'], 0]);
  await signOutAndIn();
  await settle(refund);
  expect(store.kinds()).toEqual(['order', 'refund', 'order']);
  expect(JSON.parse(store.asks[2].answer!).data.tallyRefundItemsLeft[0].quantityLeft).toBe(2);
  refund.work();
  expect(store.itemsRefunded()).toBe(1);
  const { stoppedAt } = await refundOne();
  await settle();
  expect([stoppedAt, store.itemsRefunded(), store.commands.length]).toEqual(['refund-start', 1, 1]);
  expect([store.kinds(), held.size]).toEqual([['order', 'refund', 'order'], 1]);
  await runTimers(held);
  await asked('order', 'refund', 'order', 'order');
  expect([startButton()?.disabled, held.size]).toEqual([true, 0]);
  await deliver(store.asks[3]);
  await settle();
  expect([startButton()?.disabled, store.kinds().length]).toEqual([false, 4]);
  await refundTheItemLeft();
});

it('l2: the answer is lost while the database waits to close, then the store saves the refund: no second refund', async () => {
  await start('EUR', true);
  await deliver(store.asks[0]);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'refund');
  const refund = store.asks[1], closing = database, held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  let free!: () => void;
  const busy = new Promise<void>((resolve) => { free = resolve; });
  void closing.lockedRun(() => busy);
  try {
    await show(false);
    void closing.close();
    await act(async () => refund.lose(504));
    await settle(refund);
    expect([await records(), store.itemsRefunded()]).toEqual([['pending'], 0]);
    await openDatabase();
    expect(await records()).toEqual([]);
    await show(true);
    await settle(refund);
    expect(store.kinds()).toEqual(['order', 'refund', 'order']);
    expect(JSON.parse(store.asks[2].answer!).data.tallyRefundItemsLeft[0].quantityLeft).toBe(2);
    // The first database still waits, so it has not told the send that it closed: the lost answer started the timer.
    expect([closing.closed, held.size]).toEqual([false, 1]);
    refund.work();
    expect(store.itemsRefunded()).toBe(1);
    const { stoppedAt } = await refundOne();
    await settle();
    expect([stoppedAt, store.itemsRefunded(), store.commands.length]).toEqual(['refund-start', 1, 1]);
  } finally {
    free();
    await closing.close(); // The same promise as the first call.
  }
});

// h1 to h8 (app#1482): how long a lost answer holds Refund off, and what ends that.
const OPEN_KEY = 'vendurepos.refund_open.';
const entryName = (url: string, orderId: string, clientRefundId?: string) =>
  OPEN_KEY + JSON.stringify(clientRefundId === undefined ? [url, orderId] : [url, orderId, clientRefundId]);
const entryNames = () => Array.from({ length: localStorage.length }, (_, index) => localStorage.key(index)!).filter(name => name.startsWith(OPEN_KEY));

/** The answer of the first refund is lost, and the store has not saved it. `held` has the one timer of the hold. */
async function loseTheAnswer() {
  await start('EUR', true);
  await deliver(store.asks[0]);
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'refund');
  const refund = store.asks[1];
  await act(async () => refund.lose(504));
  await settle(refund);
  expect([await records(), store.itemsRefunded(), held.size]).toEqual([['pending'], 0, 1]);
  return { refund, held };
}

/** Shows only the sends of these orders, in place of a till; returns what it says of each. */
async function showSends(use: typeof useRefundSends, ...orders: [url: string, orderId: string][]) {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  root = createRoot(container);
  await act(async () => root.render(orders.map(([url, orderId]) => createElement(Sends, { key: url + orderId, url, orderId, use }))));
  return () => Array.from(container.querySelectorAll('[data-testid="sends"]'), row => row.textContent);
}

it('h1: the answer is lost and Send again gets one: the hold ends at once, and the order is read again', async () => {
  const { refund, held } = await loseTheAnswer();
  refund.work();
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'refund');
  expect(held.size).toBe(1);
  await deliver(store.asks[2]);
  await asked('order', 'refund', 'refund', 'order');
  expect([startButton()?.disabled, held.size]).toEqual([true, 0]);
  await deliver(store.asks[3]);
  await settle();
  expect([startButton()?.disabled, store.kinds().length, await records()]).toEqual([false, 4, ['applied']]);
  expect([store.itemsRefunded(), sent().length, new Set(sent().map(row => row.clientRefundId)).size]).toEqual([1, 2, 1]);
});

it('h2: Send again is lost too: one hold, counted from the last loss', async () => {
  const { refund, held } = await loseTheAnswer();
  const [before] = held.keys();
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'refund');
  const again = store.asks[2];
  await act(async () => again.lose(504));
  await settle(refund, again);
  expect([store.kinds(), held.size, held.has(before)]).toEqual([['order', 'refund', 'refund'], 1, false]);
  await signOutAndIn();
  await settle(refund, again);
  expect([startButton()?.disabled, store.kinds().length, held.size]).toEqual([true, 4, 1]);
  await runTimers(held);
  await asked('order', 'refund', 'refund', 'order', 'order');
  await deliver(store.asks[4]);
  await settle(refund, again);
  expect([startButton()?.disabled, held.size]).toEqual([false, 0]);
});

it('h2b: Send again is answered needs_admin: still held, until a manager releases the refund', async () => {
  const { refund, held } = await loseTheAnswer();
  const [before] = held.keys();
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'refund');
  const again = store.asks[2];
  await act(async () => again.lose(409, { code: 'needs_admin', id: store.commands[1].id, reason: 'session_closed', message: 'Check the payment' }));
  await settle(refund, again);
  expect([notice.props?.reason, held.size, held.has(before), store.kinds().length]).toEqual(['session_closed', 1, false, 3]);
  await act(async () => {
    expect(await notice.props!.release!.onRelease({ reason: 'No payment found', approvedBy: '7', approvedByName: 'Mo' })).toMatchObject({ released: true });
  });
  await asked('order', 'refund', 'refund', 'order');
  expect([startButton()?.disabled, held.size, await records()]).toEqual([true, 0, ['rejected']]);
  await deliver(store.asks[3]);
  await settle(refund, again);
  expect([startButton()?.disabled, store.kinds().length]).toEqual([false, 4]);
});

it('h2c: only a known answer to the same refund ends a hold, and no other send renews it', async () => {
  const url = `https://${mintUuid()}.example.com`, held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  const sends = await showSends(useRefundSends, [url, 'order-1']);
  const send = (refundId: string, ...ending: Parameters<ReturnType<typeof beginRefundSend>>) =>
    act(async () => beginRefundSend(url, 'order-1', refundId, { onClose: [] })(...ending));
  await send('A', 'unknown');
  const timers = [...held.keys()];
  expect(timers).toHaveLength(1);
  // B is stopped by A's pending record, then B is answered, then A is not sent.
  for (const [id, ending] of [['B', 'unchanged'], ['B', 'changed'], ['A', 'unchanged']] as const) {
    await send(id, ending);
    expect([[id, ending], sends(), [...held.keys()]]).toEqual([[id, ending], ['open 1, changed 0'], timers]);
  }
  await send('A', 'changed');
  expect([sends(), held.size]).toEqual([[expect.stringMatching(/^open 0, changed [1-9]/)], 0]);
});

it("h2c: a refund stopped by another refund's pending record was not sent, so it holds nothing", async () => {
  const { refund, held } = await loseTheAnswer();
  const pending = (await refunds.findOne().exec())!.toMutableJSON();
  await signOutAndIn();
  await settle(refund);
  await runTimers(held);
  await asked('order', 'refund', 'order', 'order');
  await settle(refund);
  // The page shows a pending refund as soon as it opens, so the record comes in behind its back.
  await refunds.insert(pending);
  expect(await refundOne()).toEqual(first);
  await until(() => expect(find('refund-send-again')).not.toBeNull());
  await settle(refund);
  expect([held.size, entryNames(), store.kinds().length, store.commands.length]).toEqual([0, [], 4, 1]);
});

/** `again` sends the refund a second time, and the till's storage fails before anything goes out. */
async function failsBeforeItIsSent(refund: Ask, again: () => unknown) {
  const read = vi.spyOn(refunds, 'findOne').mockImplementationOnce(() => { throw new Error('The storage of the till fails'); });
  await act(async () => { await again(); });
  await until(() => expect(read).toHaveBeenCalled());
  await settle(refund);
}

it('h2d: Send again fails before it is sent: that says nothing of the first send, so its text, Send again and the hold stay', async () => {
  const { refund, held } = await loseTheAnswer();
  const timers = [...held.keys()];
  await failsBeforeItIsSent(refund, () => press('refund-send-again'));
  expect([shown(), notSent(), startButton(), submitButton()]).toEqual([[LOST, false], NOT_SENT, null, null]);
  expect([store.commands.length, [...held.keys()]]).toEqual([1, timers]);
  await signOutAndIn();
  await settle(refund);
  expect([startButton()?.disabled, held.size]).toEqual([true, 1]);
});

it('h2g: Send again fails before it is sent, after a first send answered 401: signing in and Send again stay, and the refund still goes out', async () => {
  const { refund } = await sendTheFirst(), ended = englishT('vendurepos.till_refund.unauthorized');
  await act(async () => refund.lose(401));
  await settle(refund);
  const state = () => [shown(), notSent(), find('sign-in-again') !== null, startButton(), submitButton(), store.commands.length, store.itemsRefunded()];
  expect(state()).toEqual([[ended, false], null, true, null, null, 1, 0]);
  await failsBeforeItIsSent(refund, () => press('refund-send-again'));
  expect(state()).toEqual([[ended, false], NOT_SENT, true, null, null, 1, 0]);
  expect(await press('refund-send-again')).toBe(true);
  await settle(refund);
  expect([shown(), notSent(), store.itemsRefunded()]).toEqual([[REFUNDED, undefined], null, 1]);
});

it.each([['held_at_stripe', englishT('vendurepos.till_refund.held_at_stripe', { detail: 'Check the payment' })], ['session_closed', undefined]])('h2g: Check again fails before it is sent (%s): the notice stays as it was, with Check again', async (reason, text) => {
  const { refund, held } = await sendTheFirst();
  await act(async () => refund.lose(409, { ...heldAtStripe(store.commands[0].id), reason }));
  await settle(refund);
  const state = () => [shown(), find('needs-admin') !== null, notice.props?.reason, typeof notice.props?.onCheckAgain, startButton(), submitButton()];
  const before = [[text, undefined], true, reason, 'function', null, null], timers = [...held.keys()];
  expect([state(), notSent(), timers.length]).toEqual([before, null, 1]);
  await failsBeforeItIsSent(refund, () => notice.props!.onCheckAgain!());
  expect([state(), notSent(), [...held.keys()], store.commands.length, store.itemsRefunded(), await records()]).toEqual([before, NOT_SENT, timers, 1, 0, ['pending']]);
});

it('h2e: a first send fails before it is sent: it holds nothing, and Refund is on again without a new read of the order', async () => {
  await start('EUR', true);
  await settle();
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  vi.spyOn(refunds, 'findOne').mockImplementationOnce(() => { throw new Error('The storage of the till fails'); });
  expect(await refundOne()).toEqual(first);
  await until(() => expect(find('refund-message')?.textContent).toBe(englishT('vendurepos.refund_sheet.pending_unread')));
  await settle();
  expect([store.commands, store.kinds(), await records(), held.size, entryNames()]).toEqual([[], ['order'], [], 0, []]);
  expect(await press('refund-submit')).toBe(true);
  await settle();
  expect([store.commands.length, store.itemsRefunded(), await records()]).toEqual([1, 1, ['applied']]);
});

it('h2e: a first send fails after the check and before it is sent: the page says the refund failed', async () => {
  await start('EUR', true);
  await settle();
  const findOne = refunds.findOne.bind(refunds);
  let throws = 0;
  vi.spyOn(refunds, 'findOne').mockImplementation((...args) => {
    if (typeof args[0] === 'string' && throws === 0) {
      throws++;
      throw new Error('The storage of the till fails');
    }
    return findOne(...args);
  });
  expect(await refundOne()).toEqual(first);
  await until(() => expect(find('refund-message')?.textContent).toBe(englishT('vendurepos.refund_sheet.failed')));
  await settle();
  expect([throws, store.commands, await records()]).toEqual([1, [], []]);
});

it('h2f: a send the limit has ended, whose answer is then lost, starts no new hold', async () => {
  const url = `https://${mintUuid()}.example.com`, held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  const sends = await showSends(useRefundSends, [url, 'order-1']);
  const closing: Parameters<typeof beginRefundSend>[3] = { onClose: [] };
  const state = () => [sends(), held.size, entryNames()];
  let end!: ReturnType<typeof beginRefundSend>;
  await act(async () => { end = beginRefundSend(url, 'order-1', 'A', closing); });
  await act(async () => closing.onClose.forEach(listener => listener()));
  expect(state()).toEqual([['open 1, changed 0'], 1, [entryName(url, 'order-1', 'A')]]);
  await runTimers(held);
  expect(state()).toEqual([['open 0, changed 1'], 0, []]);
  await act(async () => end('unknown'));
  expect(state()).toEqual([['open 0, changed 1'], 0, []]);
});

it('h3: the hold is per order, not per item: the other item cannot be refunded either', async () => {
  const { refund, held } = await loseTheAnswer();
  await signOutAndIn();
  await settle(refund);
  refund.work();
  // One of the two items is in the lost refund; this asks for the other one.
  expect(await refundOne()).toEqual({ stoppedAt: 'refund-start', form: '' });
  expect([startButton()?.disabled, held.size, store.commands.length, store.itemsRefunded()]).toEqual([true, 1, 1, 1]);
});

it('h4: a hold is for one order at one address', async () => {
  const url = `https://${mintUuid()}.example.com`, other = `https://${mintUuid()}.example.com`;
  holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  const sends = await showSends(useRefundSends, [url, 'order-1'], [url, 'order-2'], [other, 'order-1']);
  await act(async () => beginRefundSend(url, 'order-1', 'A', { onClose: [] })('unknown'));
  expect(sends()).toEqual(['open 1, changed 0', 'open 0, changed 0', 'open 0, changed 0']);
});

it.each([401, 403])('h4b: a first send the store does not take (%i) holds nothing', async (status) => {
  await start('EUR', true);
  await deliver(store.asks[0]);
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'refund');
  const refund = store.asks[1];
  expect(entryNames()).toHaveLength(1);
  await act(async () => refund.lose(status));
  await settle(refund);
  expect([await records(), held.size, entryNames()]).toEqual([['unsent'], 0, []]);
  await reopen();
  await settle(refund);
  expect([startButton()?.disabled, store.kinds()]).toEqual([false, ['order', 'refund', 'order']]);
});

it.each([['open', false], ['closed', true]])('h5: a refund that is not sent holds nothing (its collection is %s)', async (_, closed) => {
  await start('JPY', true);
  await deliver(store.asks[0]);
  const wire = vi.spyOn(tillRefund, 'refundWire');
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  expect(await refundOne()).toEqual(first);
  await asked('order', 'order');
  await (closed ? signOutAndIn() : reopen());
  await asked('order', 'order', 'order');
  await deliver(store.asks[2]);
  const name = entryName(session.url, 'order-1', wire.mock.calls[0][1].payload.clientRefundId);
  expect([startButton()?.disabled, held.size, entryNames()]).toEqual([true, closed ? 1 : 0, [name]]);
  next.notSent = true;
  await deliver(store.asks[1]);
  await settle();
  // With the collection closed, the check before the send fails, so sendTillRefund is never called.
  expect([next.notSent, startButton()?.disabled, held.size, entryNames()]).toEqual([closed, false, 0, []]);
  expect([store.commands, store.kinds()]).toEqual([[], ['order', 'order', 'order']]);
});

it('h6: the order cannot be read after the hold: Refund stays off and the page says why, until Try again reads it', async () => {
  const { refund, held } = await loseTheAnswer();
  await signOutAndIn();
  await settle(refund);
  refund.work();
  expect([find('order-sheet-notice'), waiting()]).toEqual([null, WAITING]);
  await runTimers(held);
  await asked('order', 'refund', 'order', 'order');
  const failed = store.asks[3];
  await act(async () => failed.lose(500));
  await settle(refund, failed);
  const text = "This order couldn't be read again after a refund, so Refund is off. Check the connection, then press Try again.";
  expect([startButton()?.disabled, find('order-sheet-notice')?.textContent, waiting()]).toEqual([true, text, null]);
  expect(await press('order-sheet-retry')).toBe(true);
  await asked('order', 'refund', 'order', 'order', 'order');
  await deliver(store.asks[4]);
  await settle(refund, failed);
  expect([startButton()?.disabled, find('order-sheet-notice')]).toEqual([false, null]);
  await refundTheItemLeft();
});

it.each([[401, 'vendurepos.catalogue_notice.session_ended'], [403, 'vendurepos.order_history.forbidden']] as const)('h6: the store refuses the read after the hold (%i): Refund stays off and the page says why, not to check the connection', async (status, key) => {
  const { refund, held } = await loseTheAnswer();
  await signOutAndIn();
  await settle(refund);
  await runTimers(held);
  await asked('order', 'refund', 'order', 'order');
  const refused = store.asks[3];
  await act(async () => refused.lose(status));
  await settle(refund, refused);
  expect([startButton()?.disabled, find('order-sheet-notice')?.textContent, find('order-sheet-retry')]).toEqual([true, englishT(key), null]);
});

it('h6: a read that fails without a refund before it, or with no order on the page, keeps its own text', async () => {
  const own = { text: englishT('vendurepos.order_detail.failed'), retry: true };
  await start('EUR');
  await settle();
  let detail!: ReturnType<typeof useOrderDetail>;
  const Detail = () => { detail = useOrderDetail(session, 'order-1', englishT, capabilities); return null; };
  await act(async () => root.render(createElement(Detail)));
  await asked('order', 'order');
  // The order is not read yet when a refund changes it.
  await act(async () => beginRefundSend(session.url, 'order-1', 'A', refunds)('changed'));
  await asked('order', 'order', 'order');
  await act(async () => store.asks[2].lose(500));
  await until(() => expect([detail.order, detail.notice]).toEqual([null, own]));
  await act(async () => detail.reload());
  await asked('order', 'order', 'order', 'order');
  await deliver(store.asks[3]);
  await until(() => expect([detail.order?.id, detail.notice, detail.stale]).toEqual(['order-1', null, false]));
  await act(async () => detail.reload());
  await asked('order', 'order', 'order', 'order', 'order');
  await act(async () => store.asks[4].lose(500));
  await until(() => expect([detail.order?.id, detail.notice, detail.stale]).toEqual(['order-1', own, true]));
});

it('h7: the page is loaded again: a lost answer holds the order for what is left of the limit', async () => {
  await loseTheAnswer();
  const name = entryName(session.url, 'order-1', store.commands[0].clientRefundId);
  const lostAt = Number(localStorage.getItem(name));
  act(() => root.unmount());
  vi.spyOn(Date, 'now').mockReturnValue(lostAt + 60_000);
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS - 60_000);
  vi.resetModules();
  const fresh = await import('./refund-sends');
  expect(held.size).toBe(1);
  const sends = await showSends(fresh.useRefundSends, [session.url, 'order-1']);
  expect([sends(), entryNames()]).toEqual([['open 1, changed 0'], [name]]);
  await runTimers(held);
  expect([sends(), entryNames()]).toEqual([['open 0, changed 1'], []]);
});

/** Loads the page again a minute after the answer was lost, with the same `refunds`. Returns the one timer of what is left of the limit. */
async function loadThePageAgain() {
  const lostAt = Number(localStorage.getItem(entryName(session.url, 'order-1', store.commands[0].clientRefundId)));
  act(() => root.unmount());
  const clock = vi.spyOn(Date, 'now').mockReturnValue(lostAt + 60_000);
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS - 60_000);
  vi.resetModules();
  const sheets = { ...await import('./order-sheet'), ...await import('./refund-sheet') };
  clock.mockRestore();
  expect([sheets.RefundSheet === RefundSheet, held.size]).toEqual([false, 1]);
  root = createRoot(container);
  await show(true, { sheets });
  return held;
}

it.each([
  ['T10', 'a new refund takes priority over an excessive quantity and clears the open form'],
  ['T11', 'choosing the remaining item sends a new refund with the updated list'],
  ['T14', 'quantity_exceeds keeps what the cashier typed'],
])('#1495 %s: %s', async row => {
  capabilities.orderRefund = 5;
  await start('EUR', true);
  await deliver(store.asks[0]);
  expect(await press('refund-start')).toBe(true);
  const inputs = ['refund-qty-L1', 'refund-shipping', 'refund-adjustment', 'refund-reason'];
  const typed = [row === 'T10' ? '2' : '1', '1', '-1', 'Damaged'];
  const values = () => inputs.map(key => find<HTMLInputElement>(key)!.value);
  await act(async () => inputs.forEach((key, index) => fields[key](typed[index])));
  expect(values()).toEqual(typed);
  if (row !== 'T14') store.refund({ id: 'other', payload: { totalMinor: 952, clientRefundId: 'other',
    lines: [{ orderLineId: 'L1', quantity: 1 }] } } as OrderRefundEnvelope);
  expect(await press('refund-submit')).toBe(true);
  await asked('order', 'refund');
  const [sent] = store.commands;
  expect(sent.command).toMatchObject({ version: 5, payload: { seenRefundIds: [], shippingMinor: 100, adjustmentMinor: -100 } });
  if (row === 'T14') {
    await act(async () => store.asks[1].lose(200, tooMuch(sent.id)));
    await settle(store.asks[1]);
    expect(find('refund-message')?.textContent).toBe(englishT('vendurepos.till_refund.quantity_exceeds'));
    expect(values()).toEqual(typed);
    return;
  }
  await settle();
  expect(store.kinds()).toEqual(['order', 'refund', 'order']);
  expect(page).toEqual({ left: 1, stale: false });
  expect(find('refund-message')?.textContent).toBe('This order was refunded after you opened it. Nothing was refunded now. Check what is left before you refund again.');
  expect(values()).toEqual(['', '', '', '']);
  expect(submitButton()?.disabled).toBe(true);
  expect(find('refund-send-again')).toBeNull();
  expect(store.commands).toHaveLength(1);
  expect(store.itemsRefunded()).toBe(1);
  if (row === 'T11') {
    await act(async () => { fields['refund-qty-L1']('1'); fields['refund-reason']('Broken'); });
    expect(await press('refund-submit')).toBe(true);
    await settle();
    expect(store.commands).toHaveLength(2);
    const second = store.commands[1];
    expect(second.id).not.toBe(sent.id);
    expect(second.clientRefundId).not.toBe(sent.clientRefundId);
    expect(second.command).toMatchObject({ version: 5, payload: { seenRefundIds: ['R1'], totalMinor: 952, reason: 'Broken' } });
    expect([store.itemsRefunded(), find('refund-message')?.textContent]).toEqual([2, REFUNDED]);
    expect((await records()).sort()).toEqual(['applied', 'rejected']);
  }
});

// #1527 F1 to F6: the order is read again and has a refund the cashier had not seen when typing the amounts.
const CHANGED = 'This order was refunded after you opened it. Nothing was refunded now. Check what is left before you refund again.';
const FORM = ['refund-qty-L1', 'refund-shipping', 'refund-adjustment', 'refund-reason'];
const formValues = () => FORM.map(key => find<HTMLInputElement>(key)?.value);
const typeOne = () => act(async () => { fields['refund-qty-L1']('1'); fields['refund-reason']('Damaged'); });
const otherTillRefundsOne = () => store.refund({ id: 'other', payload: { totalMinor: 952, clientRefundId: 'other',
  lines: [{ orderLineId: 'L1', quantity: 1 }] } } as OrderRefundEnvelope);
/** The order is open at a version 5 store, with the empty refund form on it. */
async function openTheForm() {
  capabilities.orderRefund = 5;
  await start('EUR', true);
  await deliver(store.asks[0]);
  expect(await press('refund-start')).toBe(true);
}
/** The other till refunds one item and the sheet reads the order again, without a send of its own. */
async function readAgainAfterTheOtherTill() {
  otherTillRefundsOne();
  await act(async () => beginRefundSend(session.url, 'order-1', 'refund-1', refunds)('changed'));
  await asked('order', 'order');
  await settle();
  expect([page, store.itemsRefunded()]).toEqual([{ left: 1, stale: false }, 1]);
}

it.each([['F1', 5], ['F2', 4]] as const)('#1527 %s: refused for another reason by a version %i store, and another till refunded in between: the form is cleared', async (row, version) => {
  await openTheForm();
  // Only after the start: the store of these tests has shipping to refund at version 5 only.
  capabilities.orderRefund = version;
  const typed = ['1', '1', '-1', 'Damaged'], wire = vi.spyOn(tillRefund, 'refundWire');
  await act(async () => FORM.forEach((key, index) => fields[key](typed[index])));
  expect(formValues()).toEqual(typed);
  expect(await press('refund-submit')).toBe(true);
  await asked('order', 'refund');
  expect(wire.mock.calls[0][1].version).toBe(version);
  const [sent] = store.commands, refused = store.asks[1];
  otherTillRefundsOne();
  await act(async () => refused.lose(200, { results: [{ id: sent.id, status: 'rejected', error: { code: 'no_open_session', message: 'No session' } }] }));
  await asked('order', 'refund', 'order');
  await settle(refused);
  expect(page).toEqual({ left: 1, stale: false });
  expect([formValues(), shown(), submitButton()?.disabled]).toEqual([['', '', '', ''], [CHANGED, undefined], true]);
  expect([store.commands.length, store.itemsRefunded()]).toEqual([1, 1]);
  if (row === 'F2') return;
  await typeOne();
  expect(await press('refund-submit')).toBe(true);
  await settle(refused);
  expect(store.commands).toHaveLength(2);
  const second = store.commands[1];
  expect(second.id).not.toBe(sent.id);
  expect(second.clientRefundId).not.toBe(sent.clientRefundId);
  expect(second.command).toMatchObject({ version: 5, payload: { seenRefundIds: ['R1'] } });
  expect([store.itemsRefunded(), shown()]).toEqual([2, [REFUNDED, undefined]]);
});

it('#1527 F3: the order is read again without a send and has a new refund: the typed amounts are cleared', async () => {
  await openTheForm();
  await typeOne();
  expect(formValues()).toEqual(['1', '', '', 'Damaged']);
  await readAgainAfterTheOtherTill();
  expect([formValues(), shown(), submitButton()?.disabled]).toEqual([['', '', '', ''], [CHANGED, undefined], true]);
  expect(store.commands).toEqual([]);
});

it('#1527 F4: the same with nothing typed: no message, and amounts typed after it stay and are sent', async () => {
  await openTheForm();
  await readAgainAfterTheOtherTill();
  expect([find('refund-form')?.textContent, find('refund-message')]).toEqual([expect.stringContaining('1 left to refund'), null]);
  await typeOne();
  expect([formValues(), find('refund-message')]).toEqual([['1', '', '', 'Damaged'], null]);
  expect(await press('refund-submit')).toBe(true);
  await settle();
  expect(store.commands).toHaveLength(1);
  expect(store.commands[0].command).toMatchObject({ version: 5, payload: { seenRefundIds: ['R1'] } });
  expect([store.itemsRefunded(), shown()]).toEqual([2, [REFUNDED, undefined]]);
});

it('#1527 F5: a corrected amount waits for the cashier while the order gets a new refund: Cancel clears the form', async () => {
  await openTheForm();
  await typeOne();
  expect(await press('refund-submit')).toBe(true);
  await asked('order', 'refund');
  const refused = store.asks[1];
  otherTillRefundsOne();
  await act(async () => refused.lose(200, { results: [{ id: store.commands[0].id, status: 'rejected',
    error: { code: 'amount_mismatch', message: 'Other rounding', data: { expectedRoundingMinor: -2 } } }] }));
  await asked('order', 'refund', 'order');
  await settle(refused);
  expect(page).toEqual({ left: 1, stale: false });
  expect(find<HTMLButtonElement>('refund-correction-confirm')?.disabled).toBe(false);
  expect(find('refund-message')?.textContent).toContain('The store worked out the cash rounding differently');
  expect(await press('refund-correction-cancel')).toBe(true);
  expect([find('refund-correction-confirm'), formValues(), shown()]).toEqual([null, ['', '', '', ''], [CHANGED, undefined]]);
  expect([store.commands.length, store.itemsRefunded()]).toEqual([1, 1]);
});

it("#1527 F6: the refund's own answer was lost and the order gets a new refund: Send again and its text stay", async () => {
  capabilities.orderRefund = 5;
  const { refund, held } = await loseTheAnswer();
  otherTillRefundsOne();
  await runTimers(held);
  await asked('order', 'refund', 'order');
  await settle(refund);
  expect(page).toEqual({ left: 1, stale: false });
  expect([shown(), store.commands.length]).toEqual([[LOST, false], 1]);
});

const FOUND = '€3.00 of this sale was already refunded in Stripe. Refund another €9.52?';
/** The store refuses the last command, because its cashier has not confirmed the refund found at Stripe. */
const refuseOverStripe = (ask: Ask) => act(async () => ask.lose(200, { results: [{ id: store.commands.at(-1)!.id, status: 'rejected',
  error: { code: 'found_refunds_unconfirmed', message: 'Confirm', data: { foundRefundsMinor: 300 } } }] }));

it.each([['F7', false], ['F8', true]] as const)('#1527 %s: the store asks about a refund found at Stripe, then Cancel (another till refunded too: %s)', async (_, otherTill) => {
  await openTheForm();
  await typeOne();
  expect(await press('refund-submit')).toBe(true);
  await asked('order', 'refund');
  const refused = store.asks[1];
  store.refundAtStripe();
  if (otherTill) otherTillRefundsOne();
  await refuseOverStripe(refused);
  await asked('order', 'refund', 'order');
  await settle(refused);
  expect(page).toEqual({ left: otherTill ? 1 : 2, stale: false });
  expect([shown(), find<HTMLButtonElement>('refund-correction-confirm')?.disabled]).toEqual([[FOUND, undefined], false]);
  expect(await press('refund-correction-cancel')).toBe(true);
  expect([find('refund-correction-confirm'), store.commands.length]).toEqual([null, 1]);
  if (otherTill) {
    expect([formValues(), shown(), submitButton()?.disabled]).toEqual([['', '', '', ''], [CHANGED, undefined], true]);
    return;
  }
  expect([formValues(), find('refund-message'), submitButton()?.disabled]).toEqual([['1', '', '', 'Damaged'], null, false]);
  expect(await press('refund-submit')).toBe(true);
  await asked('order', 'refund', 'order', 'refund');
  const [sent, second] = store.commands;
  expect(second.id).not.toBe(sent.id);
  expect(second.clientRefundId).not.toBe(sent.clientRefundId);
  expect(second.command!.payload).toEqual({ ...sent.command!.payload, clientRefundId: second.clientRefundId, createdAt: expect.any(String), seenRefundIds: ['R1'] });
  expect(second.command!.payload).not.toHaveProperty('foundRefundsMinor');
  // As the real store: it asks again until the cashier confirms.
  await refuseOverStripe(store.asks[3]);
  await settle(refused, store.asks[3]);
  expect([shown(), store.commands.length]).toEqual([[FOUND, undefined], 2]);
});

it('#1527 F9: the order is read again without a send and has a refund found at Stripe: the typed amounts stay', async () => {
  await openTheForm();
  await typeOne();
  store.refundAtStripe();
  await act(async () => beginRefundSend(session.url, 'order-1', 'refund-1', refunds)('changed'));
  await asked('order', 'order');
  await settle();
  expect(page).toEqual({ left: 2, stale: false });
  expect([formValues(), find('refund-message'), submitButton()?.disabled]).toEqual([['1', '', '', 'Damaged'], null, false]);
  expect(store.commands).toEqual([]);
});

it.each([['T12', false], ['T13', true]] as const)('#1495 %s: Send again repeats the offline command after a newer read (page reload %s)', async (_, reload) => {
  capabilities.orderRefund = 5;
  const { refund, held } = await loseTheAnswer();
  const original = store.commands[0].command;
  expect(original).toMatchObject({ version: 5, payload: { seenRefundIds: [] } });
  store.refund({ id: 'other', payload: { totalMinor: 952, clientRefundId: 'other', lines: [{ orderLineId: 'L1', quantity: 1 }] } } as OrderRefundEnvelope);
  if (reload) await loadThePageAgain();
  else await runTimers(held);
  await asked('order', 'refund', 'order');
  await settle(refund);
  expect(page.left).toBe(1);
  expect(store.commands).toHaveLength(1);
  expect(await press('refund-send-again')).toBe(true);
  await settle(refund);
  expect(store.commands.map(row => row.command)).toStrictEqual([original, original]);
  expect(store.itemsRefunded()).toBe(1);
});

it('h7: signed out and in after a lost answer, then the page is loaded again: Refund is off and the page says why, until the limit has run out', async () => {
  const { refund } = await loseTheAnswer();
  await signOutAndIn();
  await settle(refund);
  expect([startButton()?.disabled, waiting()]).toEqual([true, WAITING]);
  const held = await loadThePageAgain();
  await asked('order', 'refund', 'order', 'order');
  await settle(refund);
  expect([startButton()?.disabled, waiting()]).toEqual([true, WAITING]);
  await runTimers(held);
  await asked('order', 'refund', 'order', 'order', 'order');
  expect([startButton()?.disabled, waiting()]).toEqual([true, null]);
  await settle(refund);
  expect([startButton()?.disabled, waiting()]).toEqual([false, null]);
});

it('#1514 S1: after a reload Send again is applied, ending the hold before the order is read once more', async () => {
  const { refund } = await loseTheAnswer();
  const held = await loadThePageAgain();
  await asked('order', 'refund', 'order');
  await settle(refund);
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'order', 'refund');
  await deliver(store.asks[3]);
  await asked('order', 'refund', 'order', 'refund', 'order');
  expect([startButton()?.disabled, waiting(), held.size, entryNames()]).toEqual([true, null, 0, []]);
  await settle(refund);
  expect([shown(), startButton()?.disabled, waiting(), store.kinds().length]).toEqual([[REFUNDED, undefined], false, null, 5]);
  expect([store.itemsRefunded(), await records()]).toEqual([1, ['applied']]);
  expect(store.commands).toEqual(Array(2).fill(store.commands[0]));
});

it('#1514 S2: after a reload a final refusal of Send again ends the hold without refunding anything', async () => {
  const { refund } = await loseTheAnswer();
  const held = await loadThePageAgain();
  await settle(refund);
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'order', 'refund');
  const again = store.asks[3];
  await act(async () => again.lose(200, { results: [{ ...tooMuch(store.commands[1].id).results[0], released: true }] }));
  // The till checks whether the first send paid out before accepting the refusal.
  await asked('order', 'refund', 'order', 'refund', 'order');
  expect(held.size).toBe(1);
  await deliver(store.asks[4]);
  await asked('order', 'refund', 'order', 'refund', 'order', 'order');
  expect([startButton()?.disabled, waiting(), held.size, entryNames()]).toEqual([true, null, 0, []]);
  await settle(refund, again);
  expect([startButton()?.disabled, waiting(), store.kinds().length]).toEqual([false, null, 6]);
  expect([store.itemsRefunded(), await records()]).toEqual([0, ['rejected']]);
});

it('#1514 S3: after a reload Send again needs a manager, who ends the refund', async () => {
  const { refund } = await loseTheAnswer();
  const restored = await loadThePageAgain(), held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  await settle(refund);
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'order', 'refund');
  const again = store.asks[3], name = entryName(session.url, 'order-1', store.commands[0].clientRefundId);
  await act(async () => again.lose(409, { code: 'needs_admin', id: store.commands[1].id, reason: 'session_closed', message: 'Check the payment' }));
  await settle(refund, again);
  expect(find('needs-admin')).not.toBeNull();
  expect([notice.props?.reason, startButton(), waiting()]).toEqual(['session_closed', null, null]);
  expect([restored.size, held.size, entryNames(), store.kinds().length]).toEqual([0, 1, [name], 4]);
  await act(async () => {
    expect(await notice.props!.release!.onRelease({ reason: 'No payment found', approvedBy: '7', approvedByName: 'Mo' })).toMatchObject({ released: true });
  });
  await asked('order', 'refund', 'order', 'refund', 'order');
  expect([startButton()?.disabled, held.size, entryNames()]).toEqual([true, 0, []]);
  await settle(refund, again);
  expect(shown()).toEqual([englishT('vendurepos.refund_sheet.ended'), undefined]);
  expect([startButton()?.disabled, waiting(), store.kinds().length]).toEqual([false, null, 5]);
});

it('#1514 S4: after a reload Send again is lost too, leaving one hold from the last loss', async () => {
  const { refund } = await loseTheAnswer();
  const restored = await loadThePageAgain(), held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  await settle(refund);
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'order', 'refund');
  const again = store.asks[3], name = entryName(session.url, 'order-1', store.commands[0].clientRefundId);
  const lostAt = Number(localStorage.getItem(name)) + 90_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(lostAt);
  await act(async () => again.lose(504));
  await settle(refund, again);
  clock.mockRestore();
  expect([restored.size, held.size, entryNames(), localStorage.getItem(name)]).toEqual([0, 1, [name], String(lostAt)]);
  await signOutAndIn({ ...await import('./order-sheet'), ...await import('./refund-sheet') });
  await settle(refund, again);
  expect([startButton()?.disabled, waiting(), held.size, store.kinds().length]).toEqual([true, WAITING, 1, 5]);
  await runTimers(held);
  await asked('order', 'refund', 'order', 'refund', 'order', 'order');
  expect([startButton()?.disabled, waiting(), held.size, entryNames()]).toEqual([true, null, 0, []]);
  await settle(refund, again);
  expect(startButton()?.disabled).toBe(false);
});

it('#1514 S5: answers for another refund, order or address leave the restored send open', async () => {
  const url = 'https://shop.example.com', name = entryName(url, 'order-1', 'A');
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  localStorage.setItem(name, String(Date.now()));
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  vi.resetModules();
  const fresh = await import('./refund-sends');
  const sends = await showSends(fresh.useRefundSends, [url, 'order-1']);
  const [timer] = held.keys();
  for (const [address, order, id] of [[url, 'order-1', 'B'], [url, 'order-2', 'A'], ['https://other.example.com', 'order-1', 'A']]) {
    await act(async () => fresh.beginRefundSend(address, order, id, { onClose: [] })('changed'));
    expect([sends(), entryNames(), held.size, held.has(timer)]).toEqual([['open 1, changed 0'], [name], 1, true]);
  }
});

it('#1514 S6: Send again never goes out, so the restored send and its timer stay', async () => {
  const url = 'https://shop.example.com', name = entryName(url, 'order-1', 'A');
  vi.spyOn(Date, 'now').mockReturnValue(Date.now());
  localStorage.setItem(name, String(Date.now()));
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  vi.resetModules();
  const fresh = await import('./refund-sends');
  const sends = await showSends(fresh.useRefundSends, [url, 'order-1']);
  const [timer] = held.keys();
  await act(async () => fresh.beginRefundSend(url, 'order-1', 'A', { onClose: [] })('unchanged'));
  expect([sends(), entryNames(), held.size, held.has(timer)]).toEqual([['open 1, changed 0'], [name], 1, true]);
});

it('#1514 S7: a known answer cannot end an older entry without a refund id before its limit', async () => {
  const url = 'https://shop.example.com', name = entryName(url, 'order-1'), now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  localStorage.setItem(name, String(now - 60_000));
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS - 60_000);
  vi.resetModules();
  const fresh = await import('./refund-sends');
  const sends = await showSends(fresh.useRefundSends, [url, 'order-1']);
  await act(async () => fresh.beginRefundSend(url, 'order-1', 'A', { onClose: [] })('changed'));
  expect([sends(), entryNames(), held.size]).toEqual([['open 1, changed 0'], [name], 1]);
  await runTimers(held);
  expect([sends(), entryNames(), held.size]).toEqual([['open 0, changed 2'], [], 0]);
});

it('#1514 S8: two sends of the same refund keep one entry until the second ends', async () => {
  const url = `https://${mintUuid()}.example.com`, name = entryName(url, 'order-1', 'A');
  const endFirst = beginRefundSend(url, 'order-1', 'A', { onClose: [] });
  const endSecond = beginRefundSend(url, 'order-1', 'A', { onClose: [] });
  const sends = await showSends(useRefundSends, [url, 'order-1']);
  expect([sends(), entryNames()]).toEqual([['open 2, changed 0'], [name]]);
  await act(async () => endFirst('unchanged'));
  expect([sends(), entryNames()]).toEqual([['open 1, changed 0'], [name]]);
  await act(async () => endSecond('changed'));
  expect([sends(), entryNames()]).toEqual([['open 0, changed 1'], []]);
});

it('#1514 S9: only the held refund survives a reload after another refund was answered', async () => {
  const url = `https://${mintUuid()}.example.com`, name = entryName(url, 'order-1', 'A'), now = Date.now();
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  beginRefundSend(url, 'order-1', 'A', { onClose: [] })('unknown');
  beginRefundSend(url, 'order-1', 'B', { onClose: [] })('changed');
  expect(entryNames()).toEqual([name]);
  clock.mockReturnValue(now + 60_000);
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS - 60_000);
  vi.resetModules();
  const fresh = await import('./refund-sends');
  const sends = await showSends(fresh.useRefundSends, [url, 'order-1']);
  expect([sends(), held.size]).toEqual([['open 1, changed 0'], 1]);
  await act(async () => fresh.beginRefundSend(url, 'order-1', 'A', { onClose: [] })('changed'));
  expect([sends(), entryNames(), held.size]).toEqual([['open 0, changed 2'], [], 0]);
});

it('#1514 S10: after a reload an amount mismatch enables the correction as soon as the order is read again', async () => {
  const { refund } = await loseTheAnswer();
  const held = await loadThePageAgain();
  await settle(refund);
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'order', 'refund');
  const again = store.asks[3];
  await act(async () => again.lose(200, { results: [{ id: store.commands[1].id, status: 'rejected', released: true,
    error: { code: 'amount_mismatch', message: 'Other rounding', data: { expectedRoundingMinor: -2 } } }] }));
  await asked('order', 'refund', 'order', 'refund', 'order');
  await deliver(store.asks[4]);
  await asked('order', 'refund', 'order', 'refund', 'order', 'order');
  expect(find<HTMLButtonElement>('refund-correction-confirm')?.disabled).toBe(true);
  await settle(refund, again);
  expect([find<HTMLButtonElement>('refund-correction-confirm')?.disabled, held.size, store.kinds().length]).toEqual([false, 0, 6]);
});

it('#1514 S11: the waiting text stays until the last send ends, then Refund waits for one order read', async () => {
  const { refund } = await loseTheAnswer();
  await signOutAndIn();
  await settle(refund);
  const held = await loadThePageAgain();
  await asked('order', 'refund', 'order', 'order');
  await settle(refund);
  expect([startButton()?.disabled, waiting()]).toEqual([true, WAITING]);
  const fresh = await import('./refund-sends');
  let endB!: ReturnType<typeof beginRefundSend>;
  await act(async () => { endB = fresh.beginRefundSend(session.url, 'order-1', 'B', refunds); });
  expect([startButton()?.disabled, waiting()]).toEqual([true, WAITING]);
  await act(async () => fresh.endRefundHold(session.url, 'order-1', store.commands[0].clientRefundId));
  expect([startButton()?.disabled, waiting(), store.kinds().length, held.size]).toEqual([true, WAITING, 4, 0]);
  await act(async () => endB('changed'));
  await asked('order', 'refund', 'order', 'order', 'order');
  expect([startButton()?.disabled, waiting()]).toEqual([true, null]);
  await settle(refund);
  expect([startButton()?.disabled, waiting(), store.kinds().length]).toEqual([false, null, 5]);
});

it('#1514 S12: malformed stored names are removed and the good entry next to them is restored', async () => {
  const url = 'https://shop.example.com', name = entryName(url, 'order-1', 'A'), now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  for (const key of ['{', 'null', '{}', '[]', JSON.stringify([url]), JSON.stringify([url, 'order-1', 'B', 'C']),
    JSON.stringify([1, 'order-1']), JSON.stringify([url, null, 'A']), JSON.stringify([url, 'order-1', false]),
    JSON.stringify([url, 'order-1'], null, 1), JSON.stringify([url, 'order-1', 'B'], null, 1)]) {
    localStorage.setItem(OPEN_KEY + key, String(now));
  }
  localStorage.setItem(name, String(now));
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  vi.resetModules();
  const fresh = await import('./refund-sends');
  const sends = await showSends(fresh.useRefundSends, [url, 'order-1']);
  expect([sends(), entryNames(), held.size]).toEqual([['open 1, changed 0'], [name], 1]);
});

it('#1514 S13: after a reload a refusal of Send again without released leaves the refund pending and the hold in place', async () => {
  const { refund } = await loseTheAnswer();
  const restored = await loadThePageAgain(), held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  await settle(refund);
  expect(await press('refund-send-again')).toBe(true);
  await asked('order', 'refund', 'order', 'refund');
  const again = store.asks[3], name = entryName(session.url, 'order-1', store.commands[0].clientRefundId);
  await act(async () => again.lose(200, tooMuch(store.commands[1].id)));
  await asked('order', 'refund', 'order', 'refund', 'order');
  await settle(refund, again);
  expect([await records(), store.itemsRefunded()]).toEqual([['pending'], 0]);
  expect([restored.size, held.size, entryNames(), startButton()]).toEqual([0, 1, [name], null]);
});

it('#1514 S14: when the restored limit runs out during Send again, both changes wait for Send again to end', async () => {
  const url = 'https://shop.example.com', name = entryName(url, 'order-1', 'A'), now = 1_000_000;
  vi.spyOn(Date, 'now').mockReturnValue(now);
  localStorage.setItem(name, String(now));
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  vi.resetModules();
  const fresh = await import('./refund-sends');
  const sends = await showSends(fresh.useRefundSends, [url, 'order-1']);
  let end!: ReturnType<typeof beginRefundSend>;
  await act(async () => { end = fresh.beginRefundSend(url, 'order-1', 'A', { onClose: [] }); });
  await runTimers(held);
  expect([sends(), entryNames()]).toEqual([['open 1, changed 0'], [name]]);
  await act(async () => end('changed'));
  expect([sends(), entryNames()]).toEqual([['open 0, changed 2'], []]);
});

it('#1514 S15: a second reload during Send again restores one send with the limit counted from the start of Send again', async () => {
  const url = 'https://shop.example.com', name = entryName(url, 'order-1', 'A'), now = 1_000_000;
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
  localStorage.setItem(name, String(now));
  holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  vi.resetModules();
  const fresh = await import('./refund-sends');
  await showSends(fresh.useRefundSends, [url, 'order-1']);
  clock.mockReturnValue(now + 60_000);
  await act(async () => { fresh.beginRefundSend(url, 'order-1', 'A', { onClose: [] }); });
  act(() => root.unmount());
  clock.mockReturnValue(now + 90_000);
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS - 30_000);
  vi.resetModules();
  const second = await import('./refund-sends');
  const sends = await showSends(second.useRefundSends, [url, 'order-1']);
  expect([sends(), held.size, entryNames()]).toEqual([['open 1, changed 0'], 1, [name]]);
  await runTimers(held);
  expect([sends(), entryNames()]).toEqual([['open 0, changed 1'], []]);
});

it('h7: a stored time in the future holds for the limit and no longer; one that is over, or is no time, holds nothing and is removed', async () => {
  const url = 'https://shop.example.com', now = Date.now();
  vi.spyOn(Date, 'now').mockReturnValue(now);
  localStorage.setItem(entryName(url, 'future'), String(now + 3_600_000));
  localStorage.setItem(entryName(url, 'over'), String(now - SEND_END_AFTER_CLOSE_MS));
  localStorage.setItem(entryName(url, 'broken'), 'soon');
  localStorage.setItem('vendurepos.other', 'soon');
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  vi.resetModules();
  const fresh = await import('./refund-sends');
  expect([held.size, entryNames(), localStorage.getItem('vendurepos.other')]).toEqual([1, [entryName(url, 'future')], 'soon']);
  const sends = await showSends(fresh.useRefundSends, [url, 'future'], [url, 'over'], [url, 'broken']);
  expect(sends()).toEqual(['open 1, changed 0', 'open 0, changed 0', 'open 0, changed 0']);
  await runTimers(held);
  expect([sends()[0], entryNames()]).toEqual(['open 0, changed 1', []]);
});

it('h8: the stored entry has the address, order id and refund id as its key and only a time as its value, and goes after a known answer', async () => {
  const { refund } = await loseTheAnswer();
  expect(entryNames()).toEqual([`vendurepos.refund_open.["${session.url}","order-1","${store.commands[0].clientRefundId}"]`]);
  expect(localStorage.getItem(entryNames()[0])).toMatch(/^\d+$/);
  refund.work();
  expect(await press('refund-send-again')).toBe(true);
  await settle(refund);
  expect([await records(), entryNames()]).toEqual([['applied'], []]);
});

it('h8: the time is stored when a send starts and again when its answer is lost, separately for each refund', async () => {
  const url = `https://${mintUuid()}.example.com`, clock = vi.spyOn(Date, 'now');
  const stored = (id: string) => localStorage.getItem(entryName(url, 'order-1', id));
  holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  await showSends(useRefundSends, [url, 'order-1']);
  const begin = (refundId: string, now: number) => { clock.mockReturnValue(now); return beginRefundSend(url, 'order-1', refundId, { onClose: [] }); };
  await act(async () => {
    const endA = begin('A', 1000);
    expect(stored('A')).toBe('1000');
    clock.mockReturnValue(5000);
    endA('unknown');
    expect(stored('A')).toBe('5000');
    const endB = begin('B', 6000);
    expect([stored('A'), stored('B')]).toEqual(['5000', '6000']);
    endB('changed');
    expect([stored('A'), stored('B')]).toEqual(['5000', null]);
    begin('A', 7000)('changed');
    expect(stored('A')).toBeNull();
  });
});

const fails = () => { throw new Error('No storage'); };
it.each([['is missing', undefined], ['fails', { length: 1, key: fails, getItem: fails, setItem: fails, removeItem: fails }]])('h8: localStorage %s: a refund goes through, and a lost answer is still held', async (_, storage) => {
  vi.stubGlobal('localStorage', storage);
  vi.resetModules();
  expect(await import('./refund-sends')).toHaveProperty('beginRefundSend');
  await start('EUR', true);
  await settle();
  expect(await refundOne()).toEqual(first);
  await settle();
  expect([await records(), store.itemsRefunded()]).toEqual([['applied'], 1]);
  const held = holdReadTimeouts(SEND_END_AFTER_CLOSE_MS);
  expect(await refundOne()).toEqual({ stoppedAt: null, form: expect.stringContaining('1 left to refund') });
  await asked('order', 'refund', 'order', 'refund');
  const lost = store.asks[3];
  await act(async () => lost.lose(504));
  await settle(lost);
  expect(held.size).toBe(1);
  await signOutAndIn();
  await settle(lost);
  expect([startButton()?.disabled, held.size, store.itemsRefunded()]).toEqual([true, 1, 1]);
  await runTimers(held);
  await settle(lost);
  expect([startButton()?.disabled, held.size]).toEqual([false, 0]);
});
