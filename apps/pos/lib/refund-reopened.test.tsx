// @vitest-environment happy-dom
import type { VendureOrder } from '@tallyui/connector-vendure';
import type { OrderRefundEnvelope, ServerCapabilities } from '@tallyui/core';
import { addPosRefundCollection, mintUuid, type PosRefundCollection, type RegisterSession } from '@tallyui/pos';
import { act, createElement, type ReactNode } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { createRxDatabase, type RxDatabase } from 'rxdb';
import { getRxStorageMemory } from 'rxdb/plugins/storage-memory';
import { wrappedValidateAjvStorage } from 'rxdb/plugins/validate-ajv';
import { afterEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';
import { OrderSheet } from './order-sheet';
import { beginRefundSend } from './refund-sends';
import { RefundSheet, useOpenSessionId } from './refund-sheet';
import type { Session } from './session';
import { READ_TIMEOUT_MS } from './use-sale-settings';
// app#1471: an order closed and opened again while its refund is on the way. Only the UI components and fetch are fake.
const fields: Record<string, (text: string) => void> = {};
vi.mock('react-native', () => ({ Platform: { OS: 'web' } }));
vi.mock('@tallyui/components', () => {
  const Box = ({ testID, children }: { testID?: string; children?: ReactNode }) => createElement('div', { 'data-testid': testID }, children);
  return {
    HStack: Box, VStack: Box, Input: Box, Label: Box, Text: Box, Switch: Box, OrderCustomer: Box, RefundNeedsAdminNotice: Box,
    OrderDetail: ({ footerSlot }: { footerSlot: ReactNode }) => createElement('div', null, footerSlot),
    RecordTabs: ({ tabs }: { tabs: { content: ReactNode }[] }) => tabs[0].content,
    InputField: ({ testID, onChangeText }: { testID: string; onChangeText(text: string): void }) =>
      createElement('input', { 'data-testid': testID, ref: () => { fields[testID] = onChangeText; } }),
    Button: ({ testID, disabled, onPress, children }: { testID: string; disabled?: boolean; onPress(): void; children: ReactNode }) =>
      createElement('button', { 'data-testid': testID, disabled, onClick: onPress }, children),
  };
});
vi.mock('./refund-end-sheet', () => ({ useRefundEndSheet: () => ({ approve: vi.fn(), approveDoubt: vi.fn(), dialog: null }) }));
vi.mock('./use-app-t', () => ({ useAppT: () => englishT }));
vi.mock('./language-setting', () => ({ useDateLocale: () => 'en-GB' }));
const NOW = '2026-12-24T09:00:00.000Z';
const capabilities = { orderCreate: 5, orderRefund: 4, refundItemsLeft: true, moneyUnits: 'store' } as ServerCapabilities;
const registerSession = { id: 'A', status: 'open', register_id: 'r1' } as unknown as RegisterSession;
/** A request the store has: `work` reads or changes the store once and fixes the answer; `deliver` lets the till have it. */
type Ask = { kind: 'order' | 'refund'; answer: string | null; work(): void; deliver(status?: number): void };
/** One order, one line of two items paid in cash. Money is in store units (two decimals): 9.52 euro or 952 yen an item. */
function openStore(currency: 'EUR' | 'JPY', savesLater: boolean) {
  const item = currency === 'JPY' ? 95200 : 952, total = 2 * item;
  const refunds: NonNullable<VendureOrder['payments']>[number]['refunds'] = [];
  const line = { id: 'L1', quantity: 2, orderPlacedQuantity: 2, taxRate: 0, productVariant: { id: 'v1', name: 'Mug', sku: 'MUG' }, discounts: [],
    proratedUnitPrice: item, proratedUnitPriceWithTax: item, unitPrice: item, unitPriceWithTax: item, proratedLinePrice: total, proratedLinePriceWithTax: total,
    linePrice: total, linePriceWithTax: total, discountedLinePrice: total, discountedLinePriceWithTax: total };
  const order = { id: 'order-1', code: 'ABC123', state: 'PaymentSettled', orderPlacedAt: NOW, updatedAt: NOW, currencyCode: currency, totalQuantity: 2, customer: null,
    active: false, total, totalWithTax: total, subTotal: total, subTotalWithTax: total, shipping: 0, shippingWithTax: 0, shippingLines: [], surcharges: [], taxSummary: [],
    discounts: [], couponCodes: [], fulfillments: [], lines: [line], customFields: { tallyClientOrderId: 'client-1' },
    payments: [{ id: 'p1', method: 'cash', amount: total, state: 'Settled', transactionId: '', createdAt: NOW, metadata: { tender: { method: 'cash' } }, refunds }] };
  const asks: Ask[] = [], unexpected: string[] = [];
  const commands: { id: string; clientRefundId: string; quantity: number }[] = [];
  const results = new Map<string, object>();
  const itemsRefunded = () => refunds.reduce((sum, refund) => sum + refund.lines[0].quantity, 0);
  const readOrder = () => ({ data: { order, tallyRefundItemsLeft: [{ orderLineId: 'L1', quantityLeft: 2 - itemsRefunded(), uncertain: false, quantity: 2,
    lineTotalWithTax: total, cancelled: 0, discountQuantity: 2, refundAsAmount: false }] } });
  function refund({ id, payload }: OrderRefundEnvelope) {
    if (results.has(id)) return { results: [{ ...results.get(id), status: 'duplicate' }] };
    const { totalMinor, clientRefundId, reason, lines: [{ orderLineId, quantity }] } = payload, left = 2 - itemsRefunded();
    if (quantity > left || totalMinor > total - refunds.reduce((sum, row) => sum + row.total, 0)) return { results: [{ id, status: 'rejected',
      error: { code: 'quantity_exceeds', message: 'Too much', data: { lines: [{ orderLineId, quantity, refundableQuantity: left }] } } }] };
    const refundId = `R${refunds.length + 1}`;
    refunds.push({ id: refundId, total: totalMinor, items: totalMinor, shipping: 0, adjustment: 0, state: 'Settled', reason,
      metadata: { tallyClientRefundId: clientRefundId, tallyMethod: 'cash' }, lines: [{ orderLineId, quantity }] });
    results.set(id, { id, status: 'applied', refund: { totalMinor, byMethod: { cash: totalMinor }, refunds: [{ id: refundId, paymentId: 'p1', totalMinor, state: 'Settled' }] } });
    return { results: [results.get(id)] };
  }
  return { asks, commands, unexpected, itemsRefunded, refund, kinds: () => asks.map(ask => ask.kind),
    async fetch(url: string, init: { body?: string } = {}): Promise<Response> {
      const body = JSON.parse(init.body ?? '{}');
      const ask = (kind: Ask['kind'], answer: () => object, now = true) => new Promise<Response>((resolve) => {
        const entry: Ask = { kind, answer: null, work() { entry.answer ??= JSON.stringify(answer()); },
          deliver(status = 200) { entry.work(); resolve(new Response(status === 200 ? entry.answer : '', { status })); } };
        if (now) entry.work();
        asks.push(entry);
      });
      if (url.endsWith('/tally/v1/commands')) {
        const [command]: OrderRefundEnvelope[] = body.commands;
        commands.push({ id: command.id, clientRefundId: command.payload.clientRefundId, quantity: command.payload.lines[0].quantity });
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
afterEach(async () => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  await database.close();
  expect(store.unexpected).toEqual([]);
});
/** The till screen around the sheet, wired as till-screen.tsx: it stays when the order is closed. */
function Till({ open }: { open: boolean }) {
  const openSessionId = useOpenSessionId(registerSession);
  return open ? createElement(OrderSheet, { session, row: { id: 'order-1' } as never, timezone: 'UTC', onClose: () => {}, capabilities,
    footer: (order, reload, stale) => createElement(RefundSheet, { key: order.id, order, stale, session, cashierRef: 'sam', refunds, registerSession,
      deviceId: 'd1', openSessionId, capabilities, onRefunded: reload, onReload: reload }) }) : null;
}
const show = (open: boolean) => act(async () => root.render(createElement(Till, { open })));
const reopen = async () => { await show(false); await show(true); };
async function start(currency: 'EUR' | 'JPY', savesLater = false) {
  store = openStore(currency, savesLater);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', store.fetch);
  database = await createRxDatabase({ name: `refund-reopened-${mintUuid()}`, storage: wrappedValidateAjvStorage({ storage: getRxStorageMemory() }), multiInstance: false });
  refunds = await addPosRefundCollection(database);
  root = createRoot(container);
  session = { url: 'https://shop.example.com', token: 't', email: 'sam@example.com', moneyPrecision: 2, settings: { currency } } as unknown as Session;
  await show(true);
}
const find = <T extends HTMLElement>(testID: string) => container.querySelector<T>(`[data-testid="${testID}"]`);
const until = (check: () => unknown) => act(async () => { await vi.waitFor(check); });
const asked = (...kinds: Ask['kind'][]) => until(() => expect(store.kinds()).toEqual(kinds));
const deliver = (ask: Ask, status?: number) => act(async () => ask.deliver(status));
const records = async () => (await refunds.find().exec()).map(doc => doc.status);
const sent = () => store.commands.map(({ clientRefundId, quantity }) => ({ clientRefundId, quantity }));
/** Delivers every answer but `held`, and those they lead to, until the till has asked for nothing new for 150 ms. */
async function settle(held?: Ask) {
  const done = new Set<Ask>(held ? [held] : []);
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
/** Holds the timers of the ten-second reads only (RxDB and settle use timers too); returns those not cleared, to be run by hand. */
function holdReadTimeouts() {
  const held = new Map<unknown, () => void>();
  const { setTimeout: set, clearTimeout: clear } = globalThis;
  vi.stubGlobal('setTimeout', (run: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms !== READ_TIMEOUT_MS) return set(run, ms, ...rest);
    const id = set(() => {}, 0);
    held.set(id, run);
    return id;
  });
  vi.stubGlobal('clearTimeout', (id: ReturnType<typeof setTimeout>) => { held.delete(id); clear(id); });
  return held;
}
const startButton = () => find<HTMLButtonElement>('refund-start');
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
  for (const [url, orderId, off] of [['https://other.example.com', 'order-1', false], [session.url, 'order-2', false], [session.url, 'order-1', true]] as const) {
    let end!: (changed: boolean) => void;
    await act(async () => { end = beginRefundSend(url, orderId); });
    expect([url, orderId, startButton()?.disabled]).toEqual([url, orderId, off]);
    await act(async () => end(!off));
    expect([startButton()?.disabled, store.kinds()]).toEqual([false, ['order']]);
  }
});

it('u1: the first of two overlapping sends changed the order and the last one did not: the order is read once more, after the last', async () => {
  await start('EUR');
  await settle();
  const state = () => [startButton()?.disabled, store.kinds()];
  expect(state()).toEqual([false, ['order']]);
  let ends!: ReturnType<typeof beginRefundSend>[];
  await act(async () => { ends = [beginRefundSend(session.url, 'order-1'), beginRefundSend(session.url, 'order-1')]; });
  expect(state()).toEqual([true, ['order']]);
  await act(async () => ends[0](true));
  await settle();
  expect(state()).toEqual([true, ['order']]);
  await act(async () => ends[1](false));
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
  expect([(await refundOne()).stoppedAt, find('refund-start')]).toEqual(['refund-start', null]);
  expect([await press('refund-send-again'), store.commands.length]).toEqual([true, 1]);
  await deliver(refund, status);
  await settle();
  expect(store.kinds()).toEqual(['order', 'refund', 'order', ...Array(sends - 1).fill('refund'), 'order']);
  expect(store.commands).toEqual(Array(sends).fill({ ...one[0], id: store.commands[0].id }));
  expect([store.itemsRefunded(), await records()]).toEqual([1, ['applied']]);
});
