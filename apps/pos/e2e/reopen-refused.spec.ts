import { expect, test, type Page, type Route } from '@playwright/test';
import { checkout, takePayment, typeAmount } from './checkout';
import { openRegister } from './register';

const STORE_URL = process.env.E2E_STORE_URL ?? 'http://127.0.0.1:3100';
const CHANNEL_TOKEN = 'vendurepos-dev-pos';
const USERNAME = 'superadmin';
const PASSWORD = 'superadmin';

type Sent = { id: string; type: string; payload: { clientOrderId: string } };

async function startSale(page: Page) {
  const sent: Sent[] = [];
  page.on('request', request => {
    if (request.method() !== 'POST' || !request.url().endsWith('/tally/v1/commands')) return;
    sent.push(...(request.postDataJSON().commands as Sent[]).filter(({ type }) => type === 'order.create'));
  });
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible();

  let refused: string | undefined;
  const refuse = async (route: Route) => {
    const commands: Sent[] = route.request().method() === 'POST' ? route.request().postDataJSON().commands : [];
    const sale = commands[0];
    if (refused || commands.length !== 1 || sale.type !== 'order.create') return route.continue();
    refused = sale.payload.clientOrderId;
    await route.fulfill({ status: 200, json: { results: [{ id: sale.id, status: 'rejected',
      error: { code: 'total_mismatch', message: "The order total does not match the store's" } }] } });
    await page.unroute('**/tally/v1/commands', refuse);
  };
  await page.route('**/tally/v1/commands', refuse);
  const completeRefusedSale = async () => {
    await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
    await expect(page.getByTestId('receipt')).toBeVisible();
    await expect.poll(() => sent.length).toBe(1);
    const orderId = sent[0].payload.clientOrderId;
    await expect.poll(() => refused).toBe(orderId);
    await page.getByTestId('new-sale').click();
    return orderId;
  };
  return { sent, completeRefusedSale };
}

test('r1: a split sale the store refused for its total is reopened from Store health, completed, and applied once with both payments', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const { sent, completeRefusedSale } = await startSale(page);
  const expectCarriedCashOnce = async () => {
    await page.getByTestId('orders-open').click();
    await page.getByTestId('register-open-panel').click();
    await expect(page.getByTestId('register-panel').getByTestId('register-panel-expected')).toContainText('105.00');
    await page.getByTestId('register-panel-dismiss').click();
    await page.getByTestId('orders-open').click();
  };
  await checkout(page);
  await page.getByTestId('tender-method-cash').click();
  await typeAmount(page, '5.00');
  await takePayment(page);
  await expect(page.getByTestId('tender-complete')).toBeDisabled();
  await page.getByTestId('tender-method-external').click();
  await takePayment(page);
  const orderId = await completeRefusedSale();
  await expectCarriedCashOnce();

  await page.getByTestId('store-health-open').click();
  const panel = page.getByTestId('store-health-panel');
  const reopen = panel.getByTestId(`store-health-attention-reopen-${orderId}`);
  await expect(reopen).toBeVisible();
  await reopen.click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expectCarriedCashOnce();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expect(tender.locator('[data-testid^="tender-leg-"]:not([data-testid$="-status"]):not([data-testid$="-void"]):not([data-testid$="-time"])')).toHaveCount(2);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect.poll(() => sent.length).toBe(2);
  const successorId = sent[1].payload.clientOrderId;
  expect(successorId).not.toBe(orderId);

  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const query = `query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) {
    items { totalWithTax payments { amount state } } } }`;
  let orders: { totalWithTax: number; payments: { amount: number; state: string }[] }[] = [];
  await expect.poll(async () => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, {
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN }, data: { query, variables: { id: successorId } },
    });
    expect(response.ok()).toBe(true);
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    orders = body.data.orders.items;
    return orders.length;
  }, { timeout: 30_000 }).toBe(1);
  await expectCarriedCashOnce();
  const [order] = orders;
  expect(order.payments).toHaveLength(2);
  expect(order.payments.reduce((sum, payment) => sum + payment.amount, 0)).toBe(order.totalWithTax);
  await page.getByTestId('store-health-open').click();
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('store-health-attention')).toHaveCount(0, { timeout: 30_000 });
});

test('r2: the order sheet reopens a sale the store refused for its total', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const { completeRefusedSale } = await startSale(page);
  await checkout(page);
  await takePayment(page);
  const orderId = await completeRefusedSale();
  await page.getByTestId('orders-open').click();
  await page.getByTestId('orders-scope-till').click();
  const panel = page.getByTestId('orders-panel');
  await expect(panel.getByTestId(`order-${orderId}-reopen`)).toBeVisible();
  await panel.getByTestId(`order-open-${orderId}`).first().click();
  await page.getByTestId('order-sheet-reopen').click();
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible();
});

test('r3: a reopen refused while another sale is in tender waits in Parked, says so, and Orders › This till resumes it', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const { completeRefusedSale } = await startSale(page);
  await checkout(page);
  await takePayment(page);
  const orderId = await completeRefusedSale();

  const mug = page.getByTestId('product-tile-Tally Fixture Mug');
  await mug.click();
  await mug.click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expect(tender).toBeVisible();
  await page.getByTestId('store-health-open').click();
  const panel = page.getByTestId('store-health-panel');
  await panel.getByTestId(`store-health-attention-reopen-${orderId}`).click();
  await expect(panel).toHaveCount(0);
  const error = page.getByTestId('open-sale-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('waiting in Parked');
  await expect(tender).toBeVisible();

  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  const cancel = page.getByTestId('tender-cancel-view');
  if (await cancel.isVisible()) await cancel.getByTestId('tender-cancel-confirm').click();
  await expect(tender).toHaveCount(0);
  await page.getByTestId('orders-open').click();
  await page.getByTestId('orders-scope-till').click();
  const resume = page.getByTestId('orders-panel').getByTestId(`order-${orderId}-resume`);
  await expect(resume).toBeVisible();
  await resume.click();
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG').getByTestId('quantity-popover-trigger')).toHaveText('1');
  await checkout(page);
  await expect(tender.locator('[data-testid^="tender-leg-"]:not([data-testid$="-status"]):not([data-testid$="-void"]):not([data-testid$="-time"])')).toHaveCount(1);
  await expect(error).toHaveCount(0);
});

test('r4: Orders › This till reopens a sale the store refused into the cart', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const { completeRefusedSale } = await startSale(page);
  await checkout(page);
  await takePayment(page);
  const orderId = await completeRefusedSale();
  await page.getByTestId('orders-open').click();
  await page.getByTestId('orders-scope-till').click();
  const panel = page.getByTestId('orders-panel');
  await panel.getByTestId(`order-${orderId}-reopen`).click();
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expect(panel).toHaveCount(0);
});

test('r5: after a reopen refused mid-tender, resuming it from Parked clears the waiting line', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const { completeRefusedSale } = await startSale(page);
  await checkout(page);
  await takePayment(page);
  const orderId = await completeRefusedSale();

  const mug = page.getByTestId('product-tile-Tally Fixture Mug');
  await mug.click();
  await mug.click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expect(tender).toBeVisible();
  await page.getByTestId('store-health-open').click();
  const panel = page.getByTestId('store-health-panel');
  await panel.getByTestId(`store-health-attention-reopen-${orderId}`).click();
  await expect(panel).toHaveCount(0);
  const error = page.getByTestId('open-sale-error');
  await expect(error).toBeVisible();
  await expect(error).toContainText('waiting in Parked');
  await expect(tender).toBeVisible();

  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  const cancel = page.getByTestId('tender-cancel-view');
  if (await cancel.isVisible()) await cancel.getByTestId('tender-cancel-confirm').click();
  await expect(tender).toHaveCount(0);
  await page.getByTestId('parked-open').click();
  await page.getByTestId('parked-sales-park').click();
  await page.getByTestId(`parked-resume-${orderId}`).click();
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG').getByTestId('quantity-popover-trigger')).toHaveText('1');
  await checkout(page);
  await expect(tender.locator('[data-testid^="tender-leg-"]:not([data-testid$="-status"]):not([data-testid$="-void"]):not([data-testid$="-time"])')).toHaveCount(1);
  await expect(error).toHaveCount(0);
});
