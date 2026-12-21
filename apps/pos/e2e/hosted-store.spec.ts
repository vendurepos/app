import { expect, test, type Page } from '@playwright/test';
import { checkout, takePayment, twoStepCheckout } from './checkout';
import { openAllProducts, openRegister } from './register';

test.beforeEach(async ({ context }, testInfo) => {
  if (!testInfo.tags.includes('@one-step')) await twoStepCheckout(context);
});

const STORE_URL = process.env.E2E_HOSTED_STORE_URL ?? 'https://demo-api.vendurepos.com';
const USERNAME = process.env.E2E_HOSTED_USERNAME;
const PASSWORD = process.env.E2E_HOSTED_PASSWORD;
if (!USERNAME || !PASSWORD) throw new Error('E2E_HOSTED_USERNAME and E2E_HOSTED_PASSWORD must be set');
// POS_CHANNEL_TOKEN in dev/vendure-store/src/constants.ts.
const CHANNEL_TOKEN = 'vendurepos-dev-pos';
// The till's WIDE_MIN_WIDTH (app/index.tsx): below it the catalogue and the cart are tabs.
const WIDE_MIN_WIDTH = 768;

type Sent = { type: string; payload: { clientOrderId: string } };

// fill logs its value; evaluate logs only the selector.
async function enterSecret(page: Page, testId: string, value: string) {
  await page.getByTestId(testId).evaluate((el, v) => {
    const input = el instanceof HTMLInputElement ? el : el.querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, v);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }, value);
}

test('hosted demo: sign in, park, resume, cash sale, order read back', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const sent: Sent[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST' || !request.url().endsWith('/tally/v1/commands')) return;
    sent.push(...(request.postDataJSON().commands as Sent[]).filter(({ type }) => type === 'order.create'));
  });

  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await enterSecret(page, 'sign-in-email', USERNAME);
  await enterSecret(page, 'sign-in-password', PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);

  const card = page.getByTestId('open-register-card');
  await expect(card.or(page.getByTestId('register-open-panel')).first()).toBeVisible();
  if (await card.isVisible()) await openRegister(page);
  else if ((page.viewportSize()?.width ?? 0) >= WIDE_MIN_WIDTH) await openAllProducts(page);

  const line = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(line).toBeVisible();
  const parked = page.getByTestId('parked-open');
  await parked.click();
  await page.getByTestId('parked-sales-park').click();
  await expect(line).toHaveCount(0);
  await page.getByTestId('parked-sales-dismiss').click();
  await expect(parked).toContainText('Parked (');

  await parked.click();
  await page.locator('[data-testid^="parked-resume-"]').first().click();
  await expect(line).toBeVisible();

  const before = sent.length;
  await checkout(page);
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect.poll(() => sent.length).toBeGreaterThan(before);
  const id = sent[before].payload.clientOrderId;

  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const query = `query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) {
    items { code lines { productVariant { sku } } } } }`;
  let items: { code: string; lines: { productVariant: { sku: string } }[] }[] = [];
  await expect.poll(async () => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, {
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN }, data: { query, variables: { id } },
    });
    expect(response.ok()).toBe(true);
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    items = body.data.orders.items;
    return items.length;
  }, { timeout: 30_000 }).toBe(1);
  expect(items[0].lines.map(({ productVariant }) => productVariant.sku)).toContain('TALLY-MUG');
  expect(items[0].code).toMatch(/\S/);
});
