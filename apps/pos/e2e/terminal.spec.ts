import { expect, test, type Page } from '@playwright/test';
import { checkout, expectBalanceAsEntry, takePayment } from './checkout';
import { openRegister } from './register';
import { channel, cleanup, currency, intent, intents, label, live, ordersFor, present, readerId, setup, store, stripe } from './stripe';

type Command = { type: string; payload: { totalMinor: number; payments: { method: string; methodId?: string; amountMinor: number; reference?: string }[] } };
type Collect = { pi: string; leg: string };
const timeout = 30_000;
const card = { method: 'external', methodId: 'stripe-terminal' };
const settledCard = { state: 'Settled', method: 'stripe-terminal' };
const minor = (formatted: string) => Number(formatted.replace(/\D/g, ''));
let sent: Command[], collects: Collect[];

async function openReaders(page: Page) {
  await page.getByTestId('settings-open').click();
  await page.getByTestId('settings-section-card-readers').click();
  return page.getByTestId('card-reader-choices').getByTestId(`card-reader-choice-${readerId}`);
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
async function complete(page: Page) {
  await page.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect(page.getByTestId('receipt-print')).toBeEnabled({ timeout });
  await expect(page.getByTestId('receipt-hold-notice')).toHaveCount(0);
  expect(sent).toHaveLength(1);
  return sent[0].payload;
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
});
