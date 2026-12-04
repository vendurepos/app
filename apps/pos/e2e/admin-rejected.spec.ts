import { expect, test, type Page } from '@playwright/test';
import { checkout, takePayment } from './checkout';
import { openRegister } from './register';

const STORE_URL = process.env.E2E_STORE_URL ?? 'http://127.0.0.1:3100';
type Sent = { id: string; type: string; payload: { clientOrderId: string } };

async function openStoreHealthWithRejectedSale(page: Page) {
  test.setTimeout(3 * 60_000);
  const sent: Sent[] = [];
  page.on('request', request => {
    if (request.method() !== 'POST' || !request.url().endsWith('/tally/v1/commands')) return;
    sent.push(...(request.postDataJSON().commands as Sent[]).filter(({ type }) => type === 'order.create'));
  });
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill('superadmin');
  await page.getByTestId('sign-in-password').fill('superadmin');
  await page.getByTestId('sign-in-channel_token').fill('vendurepos-dev-pos');
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible();

  let orderId: string | undefined;
  await page.route('**/tally/v1/commands', async route => {
    const commands: Sent[] = route.request().method() === 'POST' ? route.request().postDataJSON().commands : [];
    if (orderId || commands.length !== 1 || commands[0].type !== 'order.create') return route.continue();
    const sale = commands[0];
    orderId = sale.payload.clientOrderId;
    await route.fulfill({ status: 200, json: { results: [{ id: sale.id, status: 'rejected', error: { code: 'platform_error',
      message: 'TALLY_ADMIN_REJECTED: wrong till', data: { platformCode: 'TALLY_ADMIN_REJECTED', platformMessage: 'wrong till' } } }] } });
  });
  await checkout(page);
  await page.getByTestId('tender-method-cash').click();
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect.poll(() => orderId).toBeTruthy();
  await page.getByTestId('new-sale').click();
  await page.getByTestId('store-health-open').click();
  return { orderId, sent };
}

test('a cashier sees the cash to hand back and handles an admin rejection without resending the sale', async ({ page }) => {
  const { orderId, sent } = await openStoreHealthWithRejectedSale(page);
  const row = page.getByTestId(`store-health-attention-${orderId}`);
  await expect(row.getByText(/^Order .+ · (.+) — Rejected by the store's admin\. Cash to hand back: \1$/)).toBeVisible();
  await expect(page.getByTestId(`store-health-attention-retry-${orderId}`)).toHaveCount(0);
  await row.getByTestId(`store-health-attention-handled-${orderId}`).click();
  await expect(row).toHaveCount(0);
  const checkNow = page.getByTestId('store-health-check-now');
  await checkNow.click();
  await expect(checkNow).toHaveText('Check everything now');
  await expect(checkNow).toBeEnabled();
  await expect(page.getByTestId('store-health-waiting')).toHaveText('0');
  expect(sent.filter(sale => sale.payload.clientOrderId === orderId)).toHaveLength(1);
});

test('the order sheet shows the cash to hand back, offers no Retry, and Mark handled closes it and clears the sale', async ({ page }) => {
  const { orderId, sent } = await openStoreHealthWithRejectedSale(page);
  const row = page.getByTestId(`store-health-attention-${orderId}`);
  const orderTotal = /^Order .+ · (.+) — /;
  const summary = await row.getByText(orderTotal).innerText();
  const money = summary.match(orderTotal)![1];
  expect(money).toMatch(/\d+\.\d{2}/);
  await row.getByTestId(`store-health-attention-open-${orderId}`).click();

  const banner = page.getByTestId('order-sheet-refused');
  await expect(banner).toHaveText(`Rejected by the store's admin. Cash to hand back: ${money}`);
  await expect(banner).toBeVisible();
  await expect(page.getByTestId('order-sheet-send-again')).toHaveCount(0);
  await expect(page.getByTestId('order-sheet-send-without-address')).toHaveCount(0);
  await expect(page.getByTestId('order-sheet-reopen')).toHaveCount(0);
  await page.getByTestId('order-sheet-handled').click();
  await expect(page.getByTestId('order-sheet')).toHaveCount(0);
  // TallyUI 6.9.0's OutboxState.rejected still counts a handled refusal, so the header's orders-rejected badge and the nav rail's count stay; #712 asserts both once TallyUI leaves it out.

  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-panel')).toBeVisible();
  await expect(row).toHaveCount(0);
  const checkNow = page.getByTestId('store-health-check-now');
  await checkNow.click();
  await expect(checkNow).toHaveText('Check everything now');
  await expect(checkNow).toBeEnabled();
  await expect(page.getByTestId('store-health-waiting')).toHaveText('0');
  expect(sent.filter(sale => sale.payload.clientOrderId === orderId)).toHaveLength(1);
});
