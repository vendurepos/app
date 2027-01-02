import { expect, test, type Page, type Route } from '@playwright/test';
import { APP_EN } from '../lib/app-strings';
import { UNKNOWN_READER_ID } from '../lib/server-terminal-client';
import { SESSION_KEY, sessionContext } from '../lib/session';
import { CART_LINES } from './cart-line';
import { checkout, expectBalanceAsEntry, takePayment, twoStepCheckout } from './checkout';
import { recordPrints } from './print-recorder';
import { chooseTillOrders, openRegister } from './register';
import { channel, cleanup, currency, deleteGoneReader, goneLabel, intent, intents, label, live, ordersFor, present, readerId, registerGoneReader, setup, store, stripe } from './stripe';

test.beforeEach(async ({ context }, testInfo) => {
  if (!testInfo.tags.includes('@one-step')) await twoStepCheckout(context);
});
// The receipt-hold notices as the app catalogue words them (9.3bs).
const RECEIPT_WAIT_NOTICE = APP_EN['vendurepos.receipt_hold.wait'];
const RECEIPT_NOT_PAID_NOTICE = APP_EN['vendurepos.receipt_hold.not_paid'];

type Command = { id: string; type: string; payload: { clientOrderId: string; totalMinor: number; payments: { method: string; methodId?: string; amountMinor: number; reference?: string }[] } };
type Collect = { pi: string; leg: string; methodId: string };
const timeout = 30_000;
const card = { method: 'external', methodId: 'stripe-terminal' };
const settledCard = { state: 'Settled', method: 'stripe-terminal' };
const minor = (formatted: string) => Number(formatted.replace(/\D/g, ''));
let sent: Command[], collects: Collect[];

async function openReaders(page: Page, id = readerId) {
  await page.getByTestId('settings-open').click();
  await page.getByTestId('settings-section-card-readers').click();
  return page.getByTestId('card-reader-choices').getByTestId(`card-reader-choice-${id}`);
}
async function chooseReader(page: Page) {
  const row = await openReaders(page);
  await expect(row).toContainText(label);
  await expect(row.getByTestId(`card-reader-choice-${readerId}-status`)).toHaveText('Online');
  await row.click();
  await expect(row).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('settings-back').click();
}
async function sale(page: Page, split = false) {
  await chooseReader(page);
  await openRegister(page);
  const mugLine = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  // A cold store can drop the first tap; tap again only while the cart has no mug, then insist on exactly one.
  await expect(async () => {
    if (await mugLine.count() === 0) await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await expect(mugLine).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(mugLine.getByTestId('quantity-popover-trigger')).toHaveText('1');
  if (split) {
    await page.getByTestId('product-tile-Tote Bag').click();
    await expect(page.getByTestId('cart-line-TOTE')).toBeVisible();
  }
  const total = await page.getByTestId('cart-total').innerText();
  await checkout(page);
  await page.getByTestId('tender-method-stripe-terminal').click();
  return total;
}
async function collect(page: Page) {
  const index = collects.length;
  await takePayment(page);
  await expect.poll(() => collects.length, { timeout }).toBe(index + 1);
  const leg = collects[index];
  expect(leg.pi).toMatch(/^pi_/);
  return leg;
}
async function completeToReceipt(page: Page) {
  await page.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
}
async function complete(page: Page, creates = 1) {
  await completeToReceipt(page);
  return checkCompletion(page, creates);
}
async function checkCompletion(page: Page, creates = 1) {
  await expect(page.getByTestId('receipt-print')).toBeEnabled({ timeout });
  await expect(page.getByTestId('receipt-hold-notice')).toHaveCount(0);
  // TallyUI's receiptHold enables Print for a cash-ending sale before the outbox POSTs the order, so wait for the command.
  // A reopened sale's first create was already sent and rejected.
  await expect.poll(() => sent.length, { timeout }).toBe(creates);
  return sent[creates - 1].payload;
}

async function firstOrder(page: Page, handle: (route: Route, command: Command) => Promise<void>) {
  let intercepted = false;
  await page.route('**/tally/v1/commands', async route => {
    const request = route.request();
    if (intercepted || request.method() !== 'POST') return route.continue();
    const order = (request.postDataJSON().commands as Command[]).find(command => command.type === 'order.create');
    if (!order) return route.continue();
    intercepted = true;
    await handle(route, order);
  });
}
async function holdOrder(page: Page) {
  const held = Promise.withResolvers<void>(), gate = Promise.withResolvers<void>();
  await firstOrder(page, async route => {
    held.resolve();
    await gate.promise;
    await route.continue();
  });
  return { held: held.promise, release: gate.resolve };
}
async function openPrinting(page: Page) {
  await page.getByTestId('settings-open').click();
  await page.getByTestId('settings-section-printing').click();
}
async function toggleAutoShow(page: Page, enabled: boolean) {
  const toggle = page.getByTestId('auto-show-receipt-toggle');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', String(enabled));
}
async function enableAutoPrint(page: Page, autoShow: boolean) {
  await openPrinting(page);
  await page.getByTestId('auto-print-toggle').click();
  await expect(page.getByTestId('auto-print-toggle')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('auto-show-receipt-toggle')).toHaveAttribute('aria-checked', 'true');
  if (!autoShow) await toggleAutoShow(page, false);
  await page.getByTestId('settings-back').click();
}
/** 9.7b: an authorised reader sale the store refuses for its total, reopened from Store health, parked, and resumed after a reload so the driver is fresh. */
async function reopenedHold(page: Page) {
  let orderId = '';
  await firstOrder(page, (route, order) => {
    orderId = order.payload.clientOrderId;
    return route.fulfill({ status: 200, json: { results: [{ id: order.id, status: 'rejected',
      error: { code: 'total_mismatch', message: "The order total does not match the store's" } }] } });
  });
  const total = await sale(page), { pi, leg } = await collect(page);
  await present();
  await completeToReceipt(page);
  await expect(page.getByTestId('receipt-hold-notice')).toHaveText(RECEIPT_NOT_PAID_NOTICE, { timeout });
  expect(intents.has(pi)).toBe(true);
  expect((await intent(pi)).status).toBe('requires_capture');
  await page.getByTestId('new-sale').click();
  await page.getByTestId('store-health-open').click();
  const panel = page.getByTestId('store-health-panel');
  await panel.getByTestId(`store-health-attention-reopen-${orderId}`).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  // Park it first: this row resumes a parked sale on a fresh driver (a live one would come back by itself since TallyUI 6.42.0).
  await page.getByTestId('parked-open').click();
  await page.getByTestId('parked-sales-park').click();
  await expect(page.getByTestId(`parked-resume-${orderId}`)).toBeVisible();
  expect((await intent(pi)).status).toBe('requires_capture');
  await page.reload();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${store}`);
  await page.getByTestId('parked-open').click();
  await page.getByTestId(`parked-resume-${orderId}`).click();
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible({ timeout });
  await checkout(page);
  const heldVoid = page.getByTestId(`tender-leg-${leg}-held-void`);
  await expect(heldVoid).toBeVisible({ timeout });
  return { orderId, total, pi, leg, heldVoid, panel };
}
/** 9.7b: an in-sale held card leg, as in c10: every terminal call fails until the ledger offers the held leg's Void. */
async function heldLeg(page: Page) {
  const total = await sale(page), { pi, leg } = await collect(page);
  const heldVoid = page.getByTestId(`tender-leg-${leg}-held-void`);
  await page.route('**/tally/v1/terminal/**', route => route.abort());
  await expect(heldVoid).toBeVisible({ timeout });
  await page.unroute('**/tally/v1/terminal/**');
  const held = (await intent(pi)).status;
  expect(['requires_payment_method', 'requires_capture']).toContain(held);
  return { total, pi, leg, heldVoid, held };
}
const printCount = (page: Page) => page.evaluate(() => window.printCalls);
const printJobs = (page: Page) => page.evaluate(() => window.printJobs);
async function expectNoPrint(page: Page) {
  const print = page.getByTestId('receipt-print');
  if (await print.count()) await expect(print).toBeDisabled();
  expect(await printJobs(page)).toBe(0);
}

test.use({ trace: 'off', video: 'off', screenshot: 'off' });
const describe = live ? test.describe : test.describe.skip;
describe('live Stripe Terminal at the till', () => {
  test.describe.configure({ mode: 'serial', timeout: 180_000 });
  test.beforeAll(async () => { await setup(); });
  test.afterAll(async () => { await cleanup(); });
  test.afterEach(async ({ page }) => {
    if (readerId) await stripe('POST', `/terminal/readers/${readerId}/cancel_action`).catch(() => {});
    await page.removeAllListeners('response', { behavior: 'wait' });
  });
  test.beforeEach(async ({ page }) => {
    sent = []; collects = [];
    page.on('response', async response => {
      const request = response.request();
      if (request.method() !== 'POST' || !response.url().startsWith(`${store}/tally/v1/terminal/`)) return;
      const body = await response.json();
      if (typeof body.paymentIntentId !== 'string') return;
      intents.add(body.paymentIntentId);
      if (response.url().endsWith('/collect') && response.ok() && body.state === 'pending') {
        const { clientPaymentId, methodId } = request.postDataJSON();
        collects.push({ pi: body.paymentIntentId, leg: clientPaymentId, methodId });
      }
    });
    page.on('request', request => {
      if (request.method() !== 'POST' || !request.url().endsWith('/tally/v1/commands')) return;
      sent.push(...(request.postDataJSON().commands as Command[]).filter(command => command.type === 'order.create'));
    });
    await page.goto('/');
    await page.getByTestId('sign-in-url').fill(store);
    await page.getByTestId('sign-in-email').fill('superadmin');
    await page.getByTestId('sign-in-password').fill('superadmin');
    await page.getByTestId('sign-in-channel_token').fill(channel);
    await page.getByTestId('sign-in-submit').click();
    await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${store}`);
    await recordPrints(page);
  });

  test('c1 Settings lists the online reader and remembers the selection', async ({ page }) => {
    await chooseReader(page);
    await page.reload();
    await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${store}`);
    await expect(await openReaders(page)).toHaveAttribute('aria-checked', 'true');
  });

  test('c2 reader approval: one capture and one settled payment with the intent reference', async ({ page }) => {
    const amount = minor(await sale(page)), { pi } = await collect(page);
    await present();
    const payload = await complete(page);
    expect(payload.totalMinor).toBe(amount);
    expect(payload.payments).toMatchObject([{ ...card, amountMinor: amount, reference: pi }]);
    expect(collects).toHaveLength(1);
    expect(await intent(pi)).toMatchObject({ status: 'succeeded', amount_received: amount, currency });
    await expect.poll(() => ordersFor(pi), { timeout }).toMatchObject([[{ ...settledCard, transactionId: pi }]]);
  });

  test("c21 with Complete sale when paid on, a reader approval completes the sale by itself: one order, one capture", { tag: '@one-step' }, async ({ page }) => {
    const amount = minor(await sale(page)), { pi } = await collect(page);
    await present();
    await expect(page.getByTestId('receipt')).toBeVisible({ timeout });
    await expect(page.getByTestId('tender-pane')).toHaveCount(0);
    await expect(page.getByTestId('paid-headline')).toHaveCount(0);
    const payload = await checkCompletion(page);
    expect(payload.totalMinor).toBe(amount);
    expect(payload.payments).toMatchObject([{ ...card, amountMinor: amount, reference: pi }]);
    expect(collects).toHaveLength(1);
    expect(await intent(pi)).toMatchObject({ status: 'succeeded', amount_received: amount, currency });
    await expect.poll(() => ordersFor(pi), { timeout }).toMatchObject([[{ ...settledCard, transactionId: pi }]]);
    expect(sent).toHaveLength(1);
  });

  test('c3 by-items decline restores the pick; retry settles alongside cash', async ({ page }) => {
    const total = await sale(page, true);
    await page.getByTestId('tender-split-chip').click();
    const mug = page.getByTestId('cart-line-TALLY-MUG');
    const units = mug.getByTestId(/-pick-units$/), plus = mug.getByTestId(/-pick-plus$/);
    await plus.click();
    await expect(units).toHaveText('1 of 1');
    const amount = minor(await mug.getByTestId(/-pick-amount$/).innerText());
    const declined = await collect(page);
    await present(true);
    await expect(page.getByTestId('terminal-leg-status')).toContainText(/failed|declined/i, { timeout });
    await page.getByTestId('terminal-leg-another').click();
    await expect(page.getByTestId(`tender-leg-${declined.leg}-status`)).toHaveText(/failed|declined/i);
    await expect(units).toHaveText('1 of 1');
    await expect(page.getByTestId('tender-balance')).toHaveText(total);
    const split = page.getByTestId('tender-split-chip');
    if (await split.getAttribute('aria-pressed') === 'false') await split.click();
    await mug.getByTestId(/-pick-minus$/).click();
    await expect(units).toHaveText('0 of 1');
    await plus.click();
    const approved = await collect(page);
    expect(approved.pi).not.toBe(declined.pi);
    await present();
    await expect(page.getByTestId(`tender-leg-${approved.leg}-status`)).toHaveText('Captured', { timeout });
    await page.getByTestId('tender-method-cash').click();
    await takePayment(page);
    const payload = await complete(page);
    expect(payload.payments).toMatchObject([{ ...card, reference: approved.pi, amountMinor: amount },
      { method: 'cash', amountMinor: minor(total) - amount }]);
    expect(payload.payments.map(payment => payment.reference)).not.toContain(declined.pi);
    expect(['canceled', 'requires_payment_method']).toContain((await intent(declined.pi)).status);
    await expect.poll(async () => (await ordersFor(approved.pi)).map(payments => payments.sort((left, right) => left.method.localeCompare(right.method))), { timeout })
      .toMatchObject([[{ method: 'cash', state: 'Settled' }, { ...settledCard, transactionId: approved.pi }]]);
  });

  test('c4 cancelling at the till clears the reader and leaves the cart payable', async ({ page }) => {
    const total = await sale(page), { pi } = await collect(page);
    await page.screenshot({ path: test.info().outputPath('05d-checkout-card-reader-vendurepos.png') });
    await page.getByTestId('terminal-leg-cancel').click();
    await expect(page.getByTestId('terminal-leg-status')).toHaveText('Payment cancelled', { timeout });
    await page.getByTestId('terminal-leg-another').click();
    await expectBalanceAsEntry(page, total);
    await expect(page.getByTestId('tender-terminal-held')).toHaveCount(0);
    await expect(page.getByTestId('tender-terminal-unrecorded')).toHaveCount(0);
    await expect(page.getByTestId('tender-take')).toBeEnabled();
    expect((await intent(pi)).status).toBe('canceled');
    expect((await stripe('GET', `/terminal/readers/${readerId}`)).action?.status).not.toBe('in_progress');
    expect(sent).toHaveLength(0);
  });

  test('c5 a reader sale waits on the store, then prints once', async ({ page }) => {
    await enableAutoPrint(page, true);
    const order = await holdOrder(page);
    await sale(page);
    const { pi } = await collect(page);
    await present();
    await completeToReceipt(page);
    const notice = page.getByTestId('receipt-hold-notice');
    try {
      await order.held;
      await expect(notice).toBeVisible();
      await expect(notice).toHaveText(RECEIPT_WAIT_NOTICE);
      await expect(notice).toHaveClass(/\btext-foreground\b/);
      await expectNoPrint(page);
      await expect(page.getByTestId('receipt-email')).toHaveCount(0);
      await page.emulateMedia({ media: 'print' });
      await expect(notice).toBeVisible();
      expect(await notice.evaluate(element => element.closest('[data-print="hide"]') === null)).toBe(true);
      await page.emulateMedia({ media: 'screen' });
    } finally { order.release(); }
    await expect(notice).toHaveCount(0, { timeout });
    await expect(page.getByTestId('receipt-print')).toBeEnabled();
    await expect.poll(() => printCount(page)).toBe(1);
    await page.waitForTimeout(1000);
    expect(await printCount(page)).toBe(1);
    expect(await printJobs(page)).toBe(1);
    await expect.poll(() => ordersFor(pi), { timeout }).toMatchObject([[{ ...settledCard, transactionId: pi }]]);
  });

  test('c6 auto-show off waits for confirmation, prints and starts an empty sale', async ({ page }) => {
    await enableAutoPrint(page, false);
    const order = await holdOrder(page);
    await sale(page);
    await collect(page);
    await present();
    await completeToReceipt(page);
    try {
      await order.held;
      const notice = page.getByTestId('receipt-hold-notice');
      await expect(notice).toHaveText(RECEIPT_WAIT_NOTICE);
      await expect(notice).toBeVisible();
      await expect(page.getByTestId('sale-complete-toast')).toBeHidden();
      expect(await printJobs(page)).toBe(0);
    } finally { order.release(); }
    await expect(page.getByTestId('sale-complete-toast')).toBeVisible({ timeout });
    // TallyUI's print frame prints its job 500 ms after the receipt handed it over.
    await expect.poll(() => printCount(page)).toBe(1);
    await expect(page.getByTestId('receipt')).toHaveCount(0);
    const cart = page.getByTestId('cart');
    await expect(cart).toBeVisible();
    await expect(cart.locator(CART_LINES)).toHaveCount(0);
    await openPrinting(page);
    await toggleAutoShow(page, true);
  });

  test('c7 a rejected reader sale stays on its not-paid receipt without printing', async ({ page }) => {
    await enableAutoPrint(page, false);
    await firstOrder(page, (route, order) => route.fulfill({ status: 200, json: { results: [{ id: order.id, status: 'rejected', error: { code: 'platform_error',
      message: 'TALLY_ADMIN_REJECTED: wrong till', data: { platformCode: 'TALLY_ADMIN_REJECTED', platformMessage: 'wrong till' } } }] } }));
    await sale(page);
    const { pi } = await collect(page);
    await present();
    await completeToReceipt(page);
    const notice = page.getByTestId('receipt-hold-notice');
    await expect(notice).toHaveText(RECEIPT_NOT_PAID_NOTICE, { timeout });
    await expect(notice).toHaveClass(/\btext-destructive\b/);
    await expect(notice).toBeVisible();
    await expect(page.getByTestId('receipt')).toBeVisible();
    await expect(page.getByTestId('sale-complete-toast')).toBeHidden();
    await expectNoPrint(page);
    expect(intents.has(pi)).toBe(true);
    await openPrinting(page);
    await toggleAutoShow(page, true);
  });

  test('c8 refresh keeps a remembered reader the store no longer lists', async ({ page }) => {
    const id = await registerGoneReader();
    const row = await openReaders(page, id), status = row.getByTestId(`card-reader-choice-${id}-status`);
    await expect(row).toContainText(goneLabel);
    await row.click();
    await expect(row).toHaveAttribute('aria-checked', 'true');
    await expect(status).toHaveText('Online');
    await deleteGoneReader();
    await page.getByTestId('card-readers-refresh').click();
    await expect(status).toHaveText('Not listed by the store');
    await expect(row).toHaveAttribute('aria-checked', 'true');
    const first = page.getByTestId(`card-reader-choice-${readerId}`);
    await expect(first.getByTestId(`card-reader-choice-${readerId}-status`)).toHaveText('Online');
    await first.click();
    await expect(first).toHaveAttribute('aria-checked', 'true');
  });

  test("c9 the /settings route lists Card readers and shows this till's reader", async ({ page }) => {
    await chooseReader(page);
    await page.goto('/settings');
    const section = page.getByTestId('settings-section-card-readers');
    await expect(section).toBeVisible();
    await section.click();
    const row = page.getByTestId('card-reader-choices').getByTestId(`card-reader-choice-${readerId}`);
    await expect(row).toHaveAttribute('aria-checked', 'true');
    await expect(row.getByTestId(`card-reader-choice-${readerId}-status`)).toHaveText('Online');
    await page.screenshot({ path: test.info().outputPath('11-settings-card-readers-vendurepos.png') });
  });

  test("c10 the store cancels a held leg's PaymentIntent under UNKNOWN_READER_ID; the till's Void then reopens the sale for cash", async ({ page, request }) => {
    const total = await sale(page), { pi, leg, methodId } = await collect(page);
    const heldVoid = page.getByTestId(`tender-leg-${leg}-held-void`);
    await page.route('**/tally/v1/terminal/**', route => route.abort());
    await expect(heldVoid).toBeVisible({ timeout });
    await page.unroute('**/tally/v1/terminal/**');
    const session = await page.evaluate(key => JSON.parse(localStorage.getItem(key)!), SESSION_KEY);
    const { baseUrl, headers } = sessionContext(session);
    const response = await request.post(`${baseUrl}/tally/v1/terminal/cancel`, {
      headers: { ...headers, 'content-type': 'application/json' },
      data: { methodId, readerId: UNKNOWN_READER_ID, paymentIntentId: pi, clientPaymentId: leg },
    });
    expect(response.status()).toBe(200);
    expect(await response.json()).toStrictEqual({ paymentIntentId: pi, state: 'cancelled' });
    expect((await intent(pi)).status).toBe('canceled');

    await heldVoid.click();
    await expect(page.getByTestId('tender-take')).toBeEnabled();
    await page.getByTestId('tender-method-cash').click();
    await takePayment(page);
    const payload = await complete(page);
    expect(payload.payments).toMatchObject([{ method: 'cash', amountMinor: minor(total) }]);
    expect(payload.payments.map(payment => payment.reference)).not.toContain(pi);
  });

  test("c11 a reopened sale's card hold is cancelled from a fresh driver: Stripe cancels it, the order reads Discarded, and it cannot be reopened again (9.7b)", async ({ page }) => {
    const { orderId, total, pi, leg, heldVoid, panel } = await reopenedHold(page);
    const heldError = page.getByTestId(`tender-leg-${leg}-held-error`), status = page.getByTestId(`tender-leg-${leg}-status`);
    await page.route('**/tally/v1/terminal/cancel', route => route.fulfill({ status: 500, json: { message: 'store down' } }));
    await heldVoid.click();
    await expect(heldError).toBeVisible({ timeout });
    await expect(page.getByTestId(`tender-leg-${leg}`)).toBeVisible();
    await expect(status).not.toHaveText('Cancelled');
    expect((await intent(pi)).status).toBe('requires_capture');
    await page.unroute('**/tally/v1/terminal/cancel');
    await heldVoid.click();
    await expect(status).toHaveText('Cancelled', { timeout });
    expect((await intent(pi)).status).toBe('canceled');
    await page.getByTestId('orders-open').click();
    await chooseTillOrders(page);
    await page.getByTestId(`order-open-${orderId}`).click();
    await expect(page.getByTestId('order-sheet-refused')).toHaveText(`Discarded — ${total} card payment cancelled before it was charged`);
    await expect(page.getByTestId('order-sheet-reopen')).toHaveCount(0);
    await page.screenshot({ path: test.info().outputPath('09-7b-held-cancelled-vendurepos.png') });
    await page.getByTestId('order-sheet-close').click();
    await page.getByTestId('store-health-open').click();
    await expect(panel).toBeVisible();
    await expect(panel.getByTestId(`store-health-attention-${orderId}`)).toHaveCount(0);
    await expect(panel.getByTestId(`store-health-attention-reopen-${orderId}`)).toHaveCount(0);
  });

  test('c12 a reopened hold already captured in Stripe stays, and says it was already taken (9.7b)', async ({ page }) => {
    const { orderId, pi, leg, heldVoid, panel } = await reopenedHold(page);
    let passed = false;
    try {
      await stripe('POST', `/payment_intents/${pi}/capture`);
      await heldVoid.click();
      await expect(page.getByTestId(`tender-leg-${leg}-held-error`)).toContainText('already taken', { timeout });
      await expect(page.getByTestId(`tender-leg-${leg}-status`)).not.toHaveText('Cancelled');
      expect((await intent(pi)).status).toBe('succeeded');
      await page.getByTestId('tender-ledger').screenshot({ path: test.info().outputPath('09-7b-held-already-taken-vendurepos.png') });
      await page.getByTestId('store-health-open').click();
      await expect(panel.getByTestId(`store-health-attention-${orderId}`)).toBeVisible();
      await expect(panel.getByTestId(`store-health-attention-${orderId}`)).not.toContainText('Discarded');
      passed = true;
    } finally {
      // Refund only a captured intent, and never let a cleanup error hide the body's own failure.
      try {
        if ((await intent(pi)).status === 'succeeded') await stripe('POST', '/refunds', { payment_intent: pi });
      } catch (error) {
        if (passed) throw error;
      }
    }
  });

  test('c13 a held leg whose cancel the store has no record of offers Release payment, which confirms, names the intent and voids only at the till (9.7b)', async ({ page }) => {
    const { total, pi, leg, heldVoid } = await heldLeg(page);
    const status = page.getByTestId(`tender-leg-${leg}-status`), release = page.getByTestId(`tender-leg-${leg}-release`);
    const dialog = page.getByTestId('tender-leg-release-dialog');
    let cancels = 0, passed = false;
    try {
      // The plugin's answer for a PaymentIntent it has no record of (terminal.service.ts refusal(404, 'unknown_payment')), as U5.
      await page.route('**/tally/v1/terminal/cancel', route => {
        cancels += 1;
        return route.fulfill({ status: 404, json: { code: 'unknown_payment', message: 'no record' } });
      });
      await heldVoid.click();
      await expect(page.getByTestId(`tender-leg-${leg}-held-error`)).toHaveText('Check this card payment before you void it or take payment again. If the customer was charged, refund it with the card provider.', { timeout });
      await expect(status).not.toHaveText('Cancelled');
      expect(cancels).toBe(1);

      await expect(release).toBeVisible();
      await expect(page.getByTestId(`tender-leg-${leg}-unknown`)).toHaveCount(0);
      await release.click();
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('Release this card payment?');
      await expect(dialog).toContainText(pi);
      await page.getByTestId('tender-ledger').screenshot({ path: test.info().outputPath('09-7b-release-payment-vendurepos.png') });
      await page.getByTestId('tender-leg-release-dialog-cancel').click();
      await expect(dialog).toBeHidden();
      await expect(release).toBeVisible();
      await expect(status).not.toHaveText('Cancelled');

      await release.click();
      await page.getByTestId('tender-leg-release-dialog-confirm').click();
      await expect(status).toHaveText('Cancelled');
      await expect(page.getByTestId('tender-take')).toBeEnabled();
      expect(cancels).toBe(1);
      await page.getByTestId('tender-method-cash').click();
      await takePayment(page);
      const payload = await complete(page);
      expect(payload.payments).toMatchObject([{ method: 'cash', amountMinor: minor(total) }]);
      expect(payload.payments.map(payment => payment.reference)).not.toContain(pi);
      // Release voids only at the till, so no cancel is sent, even after the sale completes.
      expect(cancels).toBe(1);
      passed = true;
    } finally {
      // The release left the intent open in Stripe: cancel it, and never let a cleanup error hide the body's own failure.
      try {
        await page.unroute('**/tally/v1/terminal/cancel');
        if (!['succeeded', 'canceled'].includes((await intent(pi)).status)) await stripe('POST', `/payment_intents/${pi}/cancel`);
      } catch (error) {
        if (passed) throw error;
      }
    }
  });

  test('c14 a held leg whose cancel is declined keeps the hold with no Release payment; a real cancel then voids it (9.7b)', async ({ page }) => {
    const { total, pi, leg, heldVoid } = await heldLeg(page);
    const status = page.getByTestId(`tender-leg-${leg}-status`);
    let passed = false;
    try {
      // The plugin's cancel never answers `declined` today; this case guards TallyUI's handling of the answer.
      await page.route('**/tally/v1/terminal/cancel', route => route.fulfill({ status: 200, json: { paymentIntentId: pi, state: 'declined' } }));
      await heldVoid.click();
      // TallyUI 6.25.0: a declined cancel reads as the card provider's answer, not the raw reason.
      await expect(page.getByTestId(`tender-leg-${leg}-held-error`)).toHaveText('The card provider declined the cancel, so this card payment may still be held. Check it with the card provider before you take payment again.', { timeout });
      await expect(page.getByTestId(`tender-leg-${leg}-release`)).toHaveCount(0);
      await expect(status).not.toHaveText('Cancelled');

      await page.unroute('**/tally/v1/terminal/cancel');
      await heldVoid.click();
      await expect(status).toHaveText('Cancelled', { timeout });
      expect((await intent(pi)).status).toBe('canceled');
      await page.getByTestId('tender-method-cash').click();
      await takePayment(page);
      const payload = await complete(page);
      expect(payload.payments).toMatchObject([{ method: 'cash', amountMinor: minor(total) }]);
      expect(payload.payments.map(payment => payment.reference)).not.toContain(pi);
      passed = true;
    } finally {
      // Cancel a hold the declined path left behind, and never let a cleanup error hide the body's own failure.
      try {
        await page.unroute('**/tally/v1/terminal/cancel');
        if (!['succeeded', 'canceled'].includes((await intent(pi)).status)) await stripe('POST', `/payment_intents/${pi}/cancel`);
      } catch (error) {
        if (passed) throw error;
      }
    }
  });

  test('c15 a reopened hold whose cancel the store has no record of offers Release payment, which voids it only at the till and leaves Stripe untouched (app#819)', async ({ page }) => {
    const { orderId, total, pi, leg, heldVoid } = await reopenedHold(page);
    const status = page.getByTestId(`tender-leg-${leg}-status`), release = page.getByTestId(`tender-leg-${leg}-release`);
    const heldError = page.getByTestId(`tender-leg-${leg}-held-error`), dialog = page.getByTestId('tender-leg-release-dialog');
    let cancels = 0, passed = false;
    try {
      // The plugin's answer for a PaymentIntent it has no record of (terminal.service.ts refusal(404, 'unknown_payment')), as c13.
      await page.route('**/tally/v1/terminal/cancel', route => {
        cancels += 1;
        return route.fulfill({ status: 404, json: { code: 'unknown_payment', message: 'no record' } });
      });
      await heldVoid.click();
      await expect(heldError).toHaveText('Check this card payment before you void it or take payment again. If the customer was charged, refund it with the card provider.', { timeout });
      await expect(status).not.toHaveText('Cancelled');
      expect(cancels).toBe(1);

      await expect(release).toBeVisible();
      await expect(page.getByTestId(`tender-leg-${leg}-unknown`)).toHaveCount(0);
      await release.click();
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('Release this card payment?');
      await expect(dialog).toContainText(pi);
      await page.getByTestId('tender-leg-release-dialog-cancel').click();
      await expect(dialog).toBeHidden();
      await expect(release).toBeVisible();
      await expect(status).not.toHaveText('Cancelled');

      await release.click();
      await page.getByTestId('tender-leg-release-dialog-confirm').click();
      await expect(status).toHaveText('Cancelled', { timeout });
      await expect(release).toHaveCount(0);
      await expect(heldError).toHaveCount(0);
      await page.getByTestId('tender-ledger').screenshot({ path: test.info().outputPath('819-reopened-release-vendurepos.png') });
      // Release voids only at the till: no second cancel, and the intent is still open in Stripe.
      expect(cancels).toBe(1);
      expect((await intent(pi)).status).toBe('requires_capture');
      await page.getByTestId('orders-open').click();
      await chooseTillOrders(page);
      await page.getByTestId(`order-open-${orderId}`).click();
      await expect(page.getByTestId('order-sheet-refused')).toHaveText(`Discarded — ${total} card payment released at the till only; it was not cancelled with the card provider, so check it there`);
      await page.getByTestId('order-sheet-close').click();
      passed = true;
    } finally {
      // The release left the intent open in Stripe: cancel it, and never let a cleanup error hide the body's own failure.
      try {
        await page.unroute('**/tally/v1/terminal/cancel');
        if (!['succeeded', 'canceled'].includes((await intent(pi)).status)) await stripe('POST', `/payment_intents/${pi}/cancel`);
      } catch (error) {
        if (passed) throw error;
      }
    }
  });

  test('c16 a reopened hold whose cancel is declined says so, with no Release payment; a real cancel then voids it (app#819)', async ({ page }) => {
    const { pi, leg, heldVoid } = await reopenedHold(page);
    const status = page.getByTestId(`tender-leg-${leg}-status`);
    let passed = false;
    try {
      await page.route('**/tally/v1/terminal/cancel', route => route.fulfill({ status: 200, json: { paymentIntentId: pi, state: 'declined' } }));
      await heldVoid.click();
      await expect(page.getByTestId(`tender-leg-${leg}-held-error`)).toHaveText('The card provider declined the cancel, so this card payment may still be held. Check it with the card provider before you take payment again.', { timeout });
      await expect(page.getByTestId(`tender-leg-${leg}-release`)).toHaveCount(0);
      await expect(status).not.toHaveText('Cancelled');
      expect((await intent(pi)).status).toBe('requires_capture');

      await page.unroute('**/tally/v1/terminal/cancel');
      await heldVoid.click();
      await expect(status).toHaveText('Cancelled', { timeout });
      expect((await intent(pi)).status).toBe('canceled');
      passed = true;
    } finally {
      // Cancel a hold the declined path left behind, and never let a cleanup error hide the body's own failure.
      try {
        await page.unroute('**/tally/v1/terminal/cancel');
        if (!['succeeded', 'canceled'].includes((await intent(pi)).status)) await stripe('POST', `/payment_intents/${pi}/cancel`);
      } catch (error) {
        if (passed) throw error;
      }
    }
  });

  test('c17 a reopened hold released at the till completes in cash: the resent order carries only the cash payment and Stripe never charges the card (app#819, #877)', async ({ page }) => {
    const { orderId, total, pi, leg, heldVoid } = await reopenedHold(page);
    const status = page.getByTestId(`tender-leg-${leg}-status`), release = page.getByTestId(`tender-leg-${leg}-release`);
    let cancels = 0, passed = false;
    try {
      await page.route('**/tally/v1/terminal/cancel', route => {
        cancels += 1;
        return route.fulfill({ status: 404, json: { code: 'unknown_payment', message: 'no record' } });
      });
      await heldVoid.click();
      await expect(page.getByTestId(`tender-leg-${leg}-held-error`)).toHaveText('Check this card payment before you void it or take payment again. If the customer was charged, refund it with the card provider.', { timeout });
      await expect(release).toBeVisible();
      await expect(page.getByTestId(`tender-leg-${leg}-unknown`)).toHaveCount(0);
      await release.click();
      await page.getByTestId('tender-leg-release-dialog-confirm').click();
      await expect(status).toHaveText('Cancelled', { timeout });
      await expect(page.getByTestId('tender-take')).toBeEnabled();

      await page.getByTestId('tender-method-cash').click();
      await takePayment(page);
      const payload = await complete(page, 2);
      expect(sent[0].payload.clientOrderId).toBe(orderId);
      // A reopened sale completes as a successor order with its own id (TallyUI pos-order/reopen.ts).
      expect(payload.clientOrderId).not.toBe(orderId);
      expect(payload.payments).toMatchObject([{ method: 'cash', amountMinor: minor(total) }]);
      expect(payload.payments.map(payment => payment.reference)).not.toContain(pi);
      expect(cancels).toBe(1);
      expect((await intent(pi)).status).toBe('requires_capture');
      passed = true;
    } finally {
      // The release left the intent open in Stripe: cancel it, and never let a cleanup error hide the body's own failure.
      try {
        await page.unroute('**/tally/v1/terminal/cancel');
        if (!['succeeded', 'canceled'].includes((await intent(pi)).status)) await stripe('POST', `/payment_intents/${pi}/cancel`);
      } catch (error) {
        if (passed) throw error;
      }
    }
  });

  test('c18 a held card leg comes back after a reload as held, not a restart leg; Cancel payment cancels it in Stripe and the sale completes in cash (#1016)', async ({ page }) => {
    const { total, pi, leg } = await heldLeg(page);
    // The live-draft write is async; let it land before the reload.
    await page.waitForTimeout(1500);
    await page.reload();
    const cart = page.getByTestId('cart');
    await expect(cart.getByTestId('cart-restored')).toBeVisible();
    if (!await page.getByTestId('tender-pane').isVisible()) await cart.getByTestId('checkout').click();
    const heldVoid = page.getByTestId(`tender-leg-${leg}-held-void`);
    await expect(heldVoid).toBeVisible({ timeout });
    await expect(page.getByTestId('cart-restart-legs')).toHaveCount(0);
    expect((await intent(pi)).status).not.toBe('canceled');
    await heldVoid.click();
    await expect.poll(async () => (await intent(pi)).status, { timeout }).toBe('canceled');
    await expect(page.getByTestId('tender-take')).toBeEnabled();
    await page.getByTestId('tender-method-cash').click();
    await takePayment(page);
    const payload = await complete(page);
    expect(payload.payments).toMatchObject([{ method: 'cash', amountMinor: minor(total) }]);
    expect(payload.payments.map(payment => payment.reference)).not.toContain(pi);
  });

  test('c19 a captured split card leg comes back after a reload to be checked; Check payment confirms it and cash pays the rest (#1016)', async ({ page }) => {
    const total = await sale(page, true);
    await page.getByTestId('tender-split-chip').click();
    const mug = page.getByTestId('cart-line-TALLY-MUG');
    await mug.getByTestId(/-pick-plus$/).click();
    await expect(mug.getByTestId(/-pick-units$/)).toHaveText('1 of 1');
    const formattedAmount = await mug.getByTestId(/-pick-amount$/).innerText();
    const amount = minor(formattedAmount);
    const approved = await collect(page);
    await present();
    await expect(page.getByTestId(`tender-leg-${approved.leg}-status`)).toHaveText('Captured', { timeout });
    // The live-draft write is async; let it land before the reload.
    await page.waitForTimeout(1500);
    await page.reload();
    const cart = page.getByTestId('cart');
    await expect(cart.getByTestId('cart-restored')).toBeVisible();
    const restart = cart.getByTestId('cart-restart-legs');
    await expect(restart).toBeVisible();
    const line = restart.getByTestId(`cart-restart-recheck-${approved.leg}`);
    await expect(line).toBeVisible();
    await expect(line).toContainText(formattedAmount);
    if (!await page.getByTestId('tender-pane').isVisible()) await cart.getByTestId('checkout').click();
    const recheck = page.getByTestId(`tender-leg-${approved.leg}-restart-recheck`);
    await expect(recheck).toBeVisible();
    await page.getByTestId(`tender-leg-${approved.leg}-restart-check`).click();
    await expect(recheck).toHaveCount(0, { timeout });
    await expect(restart).toHaveCount(0);
    await page.getByTestId('tender-method-cash').click();
    await takePayment(page);
    const payload = await complete(page);
    expect(payload.payments).toMatchObject([{ ...card, reference: approved.pi, amountMinor: amount },
      { method: 'cash', amountMinor: minor(total) - amount }]);
    expect(await intent(approved.pi)).toMatchObject({ status: 'succeeded', amount_received: amount });
    expect(collects).toHaveLength(1);
    await expect.poll(async () => (await ordersFor(approved.pi)).map(payments => payments.sort((left, right) => left.method.localeCompare(right.method))), { timeout })
      .toMatchObject([[{ method: 'cash', state: 'Settled' }, { ...settledCard, transactionId: approved.pi }]]);
  });

  test('c20 a card leg whose collect answer never reached the till comes back after a reload Captured, looked up with the store by its leg id, and the sale completes on it (TallyUI#2466)', async ({ page }) => {
    const total = await sale(page);
    const finds: string[] = [];
    page.on('request', request => {
      if (request.method() === 'POST' && request.url().endsWith('/tally/v1/terminal/find')) {
        finds.push(request.postDataJSON().clientPaymentId);
      }
    });
    let leg = '', pi = '';
    let release!: () => void;
    const reloaded = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/tally/v1/terminal/collect', async route => {
      leg = route.request().postDataJSON().clientPaymentId;
      const response = await route.fetch();
      pi = (await response.json()).paymentIntentId;
      intents.add(pi);
      await reloaded;
      await route.abort().catch(() => {});
    }, { times: 1 });
    await takePayment(page);
    await expect.poll(() => pi, { timeout }).toMatch(/^pi_/);
    expect(leg).toMatch(/.+/);
    await present();
    await expect.poll(async () => (await intent(pi)).status, { timeout }).toBe('requires_capture');

    await page.waitForTimeout(1500);
    await page.reload();
    release();
    const cart = page.getByTestId('cart');
    await expect(cart.getByTestId('cart-restored')).toBeVisible();
    if (!await page.getByTestId('tender-pane').isVisible()) await cart.getByTestId('checkout').click();
    await expect(page.getByTestId(`tender-leg-${leg}-status`)).toHaveText('Captured', { timeout });
    await expect(cart.getByTestId('cart-restart-legs')).toHaveCount(0);
    expect(finds).toContain(leg);
    const payload = await complete(page);
    expect(payload.payments).toMatchObject([{ ...card, reference: pi, amountMinor: minor(total) }]);
    await expect.poll(async () => (await intent(pi)).status, { timeout }).toBe('succeeded');
  });

  test('c22 a declined percent payment is retried at the same amount, never the rest of the sale (TallyUI#3056)', async ({ page }) => {
    const total = await sale(page, true), half = Math.round(minor(total) / 2);
    const tender = page.getByTestId('tender-pane');
    await tender.getByTestId('tender-split-chip').click();
    await tender.getByTestId('tender-percent').click();
    await tender.getByTestId('tender-percent-50').click();
    await expect.poll(async () => minor(await tender.getByTestId('tender-entry-amount').innerText())).toBe(half);
    expect(half).toBeLessThan(minor(total));
    const declined = await collect(page);
    expect((await intent(declined.pi)).amount).toBe(half);
    await present(true);
    await expect(page.getByTestId('terminal-leg-status')).toContainText(/failed|declined/i, { timeout });
    const mug = page.getByTestId('cart-line-TALLY-MUG');
    await mug.getByTestId(/-pick-plus$/).click();
    await expect(mug.getByTestId(/-pick-units$/)).toHaveText('1 of 1');
    expect(minor(await mug.getByTestId(/-pick-amount$/).innerText())).not.toBe(half);
    expect(minor(await page.getByTestId('terminal-leg-amount').innerText())).toBe(half);
    // The pick is what tells the two apart: before TallyUI 6.52.0, Try again asked for the picked item's price, not the declined amount.
    await page.getByTestId('terminal-leg-retry').click();
    await expect.poll(() => collects.length, { timeout }).toBe(2);
    const retried = collects[1];
    expect(retried.pi).not.toBe(declined.pi);
    expect((await intent(retried.pi)).amount).toBe(half);
    expect(minor(await page.getByTestId('terminal-leg-amount').innerText())).toBe(half);
    await present();
    await expect(page.getByTestId(`tender-leg-${retried.leg}-status`)).toHaveText('Captured', { timeout });
    expect(minor(await page.getByTestId('cart').getByTestId('cart-remaining').innerText())).toBe(minor(total) - half);
    await page.getByTestId('tender-method-cash').click();
    await takePayment(page);
    const payload = await complete(page);
    expect(payload.payments).toHaveLength(2);
    expect(payload.payments).toMatchObject([{ ...card, reference: retried.pi, amountMinor: half },
      { method: 'cash', amountMinor: minor(total) - half }]);
    expect(payload.payments.map(payment => payment.reference)).not.toContain(declined.pi);
    // A cash-ending sale enables Print before the store answers, so wait for the settled order before reading the capture.
    await expect.poll(async () => (await ordersFor(retried.pi)).map(payments => payments.sort((left, right) => left.method.localeCompare(right.method))), { timeout })
      .toMatchObject([[{ method: 'cash', state: 'Settled' }, { ...settledCard, transactionId: retried.pi }]]);
    expect(await intent(retried.pi)).toMatchObject({ status: 'succeeded', amount_received: half });
    expect(['canceled', 'requires_payment_method']).toContain((await intent(declined.pi)).status);
  });

  test('c23 a sale partly refunded in Stripe: the till asks, a no sends nothing, a new Stripe refund asks again, a yes pays the rest', async ({ page }) => {
    const total = await sale(page), { pi } = await collect(page);
    await present();
    await complete(page);
    await expect.poll(() => ordersFor(pi), { timeout }).toMatchObject([[{ ...settledCard, transactionId: pi }]]);
    const whole = minor(total);
    await stripe('POST', '/refunds', { payment_intent: pi, amount: '300' });

    type RefundCommand = { type: string; version: number; id: string; payload: { clientRefundId: string; foundRefundsMinor?: number; seenRefundIds?: string[] } };
    const commands: RefundCommand[] = [];
    page.on('request', request => {
      if (request.method() !== 'POST' || !request.url().endsWith('/tally/v1/commands')) return;
      commands.push(...(request.postDataJSON().commands as RefundCommand[]).filter(command => command.type === 'order.refund'));
    });
    await page.getByTestId('receipt').getByTestId('new-sale').click();
    await page.getByTestId('orders-open').click();
    await chooseTillOrders(page);
    const panel = page.getByTestId('orders-panel');
    await expect(panel.getByText(/· Synced$/)).toHaveCount(1, { timeout });
    await panel.getByTestId(/^order-open-/).first().click();
    const sheet = page.getByTestId('refund-sheet');
    await sheet.getByTestId('refund-start').click();
    await sheet.getByTestId(/^refund-qty-/).fill('1');
    await sheet.getByTestId('refund-adjustment').fill('-4.00');
    await sheet.getByTestId('refund-reason').fill('Damaged');
    await expect.poll(async () => minor(await sheet.getByTestId('refund-total').innerText())).toBe(whole - 400);
    const message = sheet.getByTestId('refund-message');
    const question = (found: number) => expect.poll(async () => {
      const match = (await message.innerText()).match(/^(.+) of this sale was already refunded in Stripe\. Refund another (.+)\?$/);
      return match && [minor(match[1]), minor(match[2])];
    }, { timeout }).toEqual([found, whole - 400]);
    await sheet.getByTestId('refund-submit').click();
    await question(300);
    expect(commands).toHaveLength(1);
    await sheet.getByTestId('refund-correction-cancel').click();
    await expect(message).toHaveCount(0);
    expect(commands).toHaveLength(1);
    await sheet.getByTestId('refund-submit').click();
    await question(300);
    expect(commands).toHaveLength(2);

    await stripe('POST', '/refunds', { payment_intent: pi, amount: '100' });
    await sheet.getByTestId('refund-correction-confirm').click();
    await question(400);
    expect(commands).toHaveLength(3);
    await sheet.getByTestId('refund-correction-confirm').click();
    await expect(message).toContainText(/Refunded|in progress/, { timeout });
    expect(commands.map(command => command.version)).toEqual([5, 5, 5, 5]);
    const seen = commands.map(command => command.payload.seenRefundIds);
    expect(seen.map(Array.isArray)).toEqual([true, true, true, true]);
    // A yes goes with the list of the screen it was asked on.
    expect(seen.slice(2)).toEqual(seen.slice(1, 3));
    expect(new Set(commands.map(command => command.id)).size).toBe(4);
    expect(new Set(commands.map(command => command.payload.clientRefundId)).size).toBe(4);
    expect(commands.map(command => command.payload.foundRefundsMinor)).toEqual([undefined, undefined, 300, 400]);

    const refunds: { amount: number; status: string }[] = (await stripe('GET', `/refunds?payment_intent=${pi}`)).data;
    expect(refunds.map(refund => refund.amount).sort((a, b) => a - b)).toEqual([100, 300, whole - 400].sort((a, b) => a - b));
    expect(refunds.map(refund => refund.status)).not.toContain('failed');
  });

  test('c24 the payment step says a card sale with the same items still waits for the store, until it answers (#1406)', async ({ page }) => {
    const order = await holdOrder(page);
    const total = await sale(page);
    await collect(page);
    await present();
    await completeToReceipt(page);
    const notice = page.getByTestId('waiting-card-notice'), tender = page.getByTestId('tender-pane'), cart = page.getByTestId('cart');
    try {
      await order.held;
      await page.getByTestId('receipt').getByTestId('new-sale').click();
      await page.getByTestId('product-tile-Tote Bag').click();
      await expect(cart.getByTestId('cart-line-TOTE')).toBeVisible();
      await expect(cart.locator(CART_LINES)).toHaveCount(1);
      await checkout(page);
      await expect(tender).toBeVisible();
      await expect(page.getByTestId('tender-take')).toBeEnabled();
      // The notice reads the stored orders after the pane shows: give that read time before saying there is none.
      await page.waitForTimeout(1000);
      await expect(notice).toHaveCount(0);

      await tender.getByRole('button', { name: 'Back', exact: true }).click();
      await expect(tender).toHaveCount(0);
      await page.getByTestId('product-tile-Tally Fixture Mug').click();
      await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
      await checkout(page);
      await expect(notice).toBeVisible({ timeout });
      const said = (await notice.innerText()).match(/^A card payment of (.+) at \d{2}:\d{2} is approved and still waiting for the store\. This sale has some of the same items\. If it is the same customer, don't take payment again\.$/);
      expect(said && minor(said[1])).toBe(minor(total));
      await page.getByTestId('tender-method-stripe-terminal').click();
      await expect(page.getByTestId('tender-take')).toBeEnabled();
      await page.screenshot({ path: test.info().outputPath('waiting-card-notice.png') });
    } finally { order.release(); }
    await expect(notice).toHaveCount(0, { timeout });
    await expect(tender).toBeVisible();
  });
});
