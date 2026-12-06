import { expect, test, type Page, type Request, type Route } from '@playwright/test';
import { RECEIPT_NOT_PAID_NOTICE, RECEIPT_WAIT_NOTICE } from '../lib/receipt-hold';
import { READER_UNKNOWN_NOTICE, UNKNOWN_READER_ID } from '../lib/server-terminal-client';
import { TERMINAL_LEGS_KEY } from '../lib/terminal-legs';
import { checkout, expectBalanceAsEntry, takePayment } from './checkout';
import { openRegister } from './register';
import { channel, cleanup, currency, deleteGoneReader, goneLabel, intent, intents, label, live, ordersFor, present, readerId, registerGoneReader, setup, store, stripe } from './stripe';

type Command = { id: string; type: string; payload: { totalMinor: number; payments: { method: string; methodId?: string; amountMinor: number; reference?: string }[] } };
type Collect = { pi: string; leg: string };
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
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(page.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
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
async function complete(page: Page) {
  await completeToReceipt(page);
  await expect(page.getByTestId('receipt-print')).toBeEnabled({ timeout });
  await expect(page.getByTestId('receipt-hold-notice')).toHaveCount(0);
  expect(sent).toHaveLength(1);
  return sent[0].payload;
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
const printCount = (page: Page) => page.evaluate(() => window.printCalls);
async function expectNoPrint(page: Page) {
  const print = page.getByTestId('receipt-print');
  if (await print.count()) await expect(print).toBeDisabled();
  expect(await printCount(page)).toBe(0);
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
    await page.addInitScript(() => {
      window.printCalls = 0;
      window.print = () => { window.printCalls++; };
    });
    page.on('response', async response => {
      const request = response.request();
      if (request.method() !== 'POST' || !response.url().startsWith(`${store}/tally/v1/terminal/`)) return;
      const body = await response.json();
      if (typeof body.paymentIntentId !== 'string') return;
      intents.add(body.paymentIntentId);
      if (response.url().endsWith('/collect') && response.ok() && body.state === 'pending') {
        collects.push({ pi: body.paymentIntentId, leg: request.postDataJSON().clientPaymentId });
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
      expect(await printCount(page)).toBe(0);
    } finally { order.release(); }
    await expect(page.getByTestId('sale-complete-toast')).toBeVisible({ timeout });
    expect(await printCount(page)).toBe(1);
    await expect(page.getByTestId('receipt')).toHaveCount(0);
    const cart = page.getByTestId('cart');
    await expect(cart).toBeVisible();
    await expect(cart.getByTestId(/^cart-line-/)).toHaveCount(0);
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

  test('c10 a held leg whose reader record is gone: Check sends nothing, Void cancels the payment without a reader command, the sale reopens', async ({ page }) => {
    const total = await sale(page), { pi, leg } = await collect(page);
    const heldVoid = page.getByTestId(`tender-leg-${leg}-held-void`);
    await page.route('**/tally/v1/terminal/**', route => route.abort());
    await expect(heldVoid).toBeVisible({ timeout });
    await page.unroute('**/tally/v1/terminal/**');
    await page.evaluate(prefix => {
      for (const key of Object.keys(localStorage)) if (key.startsWith(prefix)) localStorage.removeItem(key);
    }, TERMINAL_LEGS_KEY);
    await page.reload();
    await expect(heldVoid).toBeVisible({ timeout });

    const requests: Request[] = [];
    page.on('request', request => { if (request.url().includes('/tally/v1/terminal/')) requests.push(request); });
    const notice = page.getByTestId('terminal-reader-unknown');
    await expect(notice).toHaveText(READER_UNKNOWN_NOTICE);
    await page.screenshot({ path: test.info().outputPath('05e-checkout-reader-unknown-vendurepos.png') });
    const check = page.getByTestId(`tender-leg-${leg}-check`);
    await check.click();
    await expect(check).toBeEnabled();
    await expect(heldVoid).toBeVisible();
    expect(requests).toHaveLength(0);

    await heldVoid.click();
    const confirm = page.getByTestId('tender-leg-void-dialog-confirm');
    if (await confirm.isVisible()) await confirm.click();
    await expect.poll(async () => (await intent(pi)).status, { timeout }).toBe('canceled');
    expect(requests.map(request => new URL(request.url()).pathname)).toEqual(['/tally/v1/terminal/cancel']);
    expect(requests[0].postDataJSON().readerId).toBe(UNKNOWN_READER_ID);
    expect(requests[0].postData()).not.toContain(readerId);
    await expect(notice).toHaveCount(0);
    await expect(page.getByTestId('tender-take')).toBeEnabled();
    await page.getByTestId('tender-method-cash').click();
    await takePayment(page);
    const payload = await complete(page);
    expect(payload.payments).toMatchObject([{ method: 'cash', amountMinor: minor(total) }]);
    expect(payload.payments.map(payment => payment.reference)).not.toContain(pi);
  });
});
