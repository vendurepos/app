import { expect, test, type Page, type Route } from '@playwright/test';
import type { AnyCommandEnvelope, OrderCreateEnvelope, OrderCreatePayload } from '@tallyui/core';
import { lineAction } from './cart-line';
import { checkout, takePayment, twoStepCheckout, typeAmount } from './checkout';
import { chooseTillOrders, openAllProducts, openRegister, openRegisterPanel } from './register';

test.beforeEach(async ({ context }, testInfo) => {
  if (!testInfo.tags.includes('@one-step')) await twoStepCheckout(context);
});

const STORE_URL = process.env.E2E_STORE_URL ?? 'http://127.0.0.1:3100';
const CHANNEL_TOKEN = 'vendurepos-dev-pos';
const USERNAME = 'superadmin';
const PASSWORD = 'superadmin';

// The till polls /tally/v1/info; a route handler still fetching when the test ends fails the next test.
test.afterEach(async ({ page }) => {
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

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
  // A cold store can drop the first tap; tap again only while the cart has no mug, then insist on exactly one.
  const mugLine = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  await expect(async () => {
    if (await mugLine.count() === 0) await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await expect(mugLine).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(mugLine.getByTestId('quantity-popover-trigger')).toHaveText('1');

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
    await openRegisterPanel(page);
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
  expect(sent).toHaveLength(2);
});

test('r2: the order sheet reopens a sale the store refused for its total', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const { completeRefusedSale } = await startSale(page);
  await checkout(page);
  await takePayment(page);
  const orderId = await completeRefusedSale();
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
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
  await chooseTillOrders(page);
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
  await chooseTillOrders(page);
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

test('r6: a sale the store refused for a gone variant, paid by a listed card, is reopened, the gone line removed and its money owed back on the card', async ({ page }) => {
  test.setTimeout(4 * 60_000);
  await page.route('**/tally/v1/info', async route => {
    const response = await route.fetch();
    const info = await response.json();
    info.paymentMethods = [
      { code: 'cash', name: 'Cash', kind: 'cash' }, { code: 'card-terminal', name: 'Card terminal', kind: 'card' },
    ];
    await route.fulfill({ response, json: info });
  });
  const sent: OrderCreatePayload[] = [];
  await page.route('**/tally/v1/commands', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const commands: AnyCommandEnvelope[] = route.request().postDataJSON().commands;
    const sales = commands.filter((command): command is OrderCreateEnvelope => command.type === 'order.create');
    if (!sales.length) return route.continue();
    const first = sent.length === 0;
    sent.push(...sales.map(sale => sale.payload));
    if (!first) return route.abort();
    await route.fulfill({ status: 200, json: { results: [{ id: sales[0].id, status: 'rejected',
      error: { code: 'unknown_variant', message: 'Variant TOTE is missing or disabled' } }] } });
  });

  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await openRegister(page);
  const mug = page.getByTestId('product-tile-Tally Fixture Mug');
  const tote = page.getByTestId('product-tile-Tote Bag');
  const cart = page.getByTestId('cart');
  const mugLine = cart.getByTestId('cart-line-TALLY-MUG');
  // A cold store can drop the first tap; tap again only while the cart has no mug, then insist on exactly one.
  await expect(async () => {
    if (await mugLine.count() === 0) await mug.click();
    await expect(mugLine).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(mugLine.getByTestId('quantity-popover-trigger')).toHaveText('1');
  await tote.click();
  await expect(cart.getByTestId('cart-line-TOTE')).toBeVisible();
  await checkout(page);
  await page.getByTestId('tender-method-card-terminal').click();
  await takePayment(page);
  await page.getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt).toBeVisible();
  const minor = (text: string) => Math.round(Number(text.replace('€', '').replace(/,/g, '').trim()) * 100);
  const total = receipt.getByTestId('receipt-total');
  const originalTotal = minor(await total.innerText());
  await expect.poll(() => sent.length).toBe(1);
  const orderId = sent[0].clientOrderId;
  const mugVariantId = sent[0].lines.find(line => line.title === 'Tally Fixture Mug')?.variantId;
  expect(mugVariantId).toBeTruthy();
  await page.getByTestId('new-sale').click();

  await page.route('**/admin-api', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    type Variant = { sku?: string };
    const products = body.data?.products;
    if (products?.items) {
      products.items = products.items.filter((product: { slug?: string; variants?: Variant[] }) =>
        product.slug !== 'tote-bag' && !product.variants?.some(variant => variant.sku === 'TOTE'));
      for (const product of products.items) {
        if (product.variants) product.variants = product.variants.filter((variant: Variant) => variant.sku !== 'TOTE');
      }
      products.totalItems = products.items.length;
    }
    const variants = body.data?.productVariants;
    if (variants?.items) {
      variants.items = variants.items.filter((variant: Variant) => variant.sku !== 'TOTE');
      variants.totalItems = variants.items.length;
    }
    await route.fulfill({ response, json: body });
  });
  const health = page.getByTestId('store-health-open');
  await health.click();
  await page.getByTestId('store-health-redownload').click();
  await page.getByTestId('store-health-redownload-yes').click();
  await expect(page.getByTestId('store-health-redownload-confirm')).toHaveCount(0);
  await expect(page.getByTestId('store-health-redownload')).toHaveText('Clear & re-download');
  await health.click();
  await openAllProducts(page);
  await expect(mug).toBeVisible();
  await expect(tote).toHaveCount(0);

  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await page.getByTestId('orders-panel').getByTestId(`order-${orderId}-reopen`).click();
  const unavailable = cart.locator('[data-testid^="cart-line-"][data-testid$="-unavailable"]');
  await expect(unavailable).toHaveCount(1);
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await lineAction(page, 'TOTE', 'remove');
  await expect(unavailable).toHaveCount(0);
  await expect(cart.getByTestId('cart-line-TOTE')).toHaveCount(0);
  await expect(page.getByTestId('open-sale-error')).toHaveCount(0);
  await checkout(page);
  await expect(page.getByTestId('tender-pane').locator('[data-testid^="tender-leg-"][data-testid$="-status"]')).toBeVisible();
  await expect(page.locator('[data-testid$="-held-void"]')).toHaveCount(0);
  await page.getByTestId('tender-complete').click();
  const paidBack = receipt.getByTestId('receipt-paid-back-0');
  await expect(paidBack).toBeVisible();
  await expect(paidBack.locator('..')).toContainText('Refund owed to Card terminal');
  const newTotal = minor(await total.innerText());
  const amountOwed = minor(await paidBack.innerText());
  expect(amountOwed).toBeGreaterThan(0);
  expect(amountOwed).toBe(originalTotal - newTotal);

  await expect.poll(() => sent.length).toBeGreaterThanOrEqual(2);
  expect(sent[1].clientOrderId).not.toBe(orderId);
  expect(sent[1].lines).toMatchObject([{ variantId: mugVariantId }]);
  expect(sent[1].payments).toMatchObject([{ amountMinor: newTotal }]);
});

async function discardableSale(page: Page, method: 'cash' | 'card-terminal') {
  await page.route('**/tally/v1/info', async route => {
    const response = await route.fetch();
    const info = await response.json();
    info.paymentMethods = [
      { code: 'cash', name: 'Cash', kind: 'cash' }, { code: 'card-terminal', name: 'Card terminal', kind: 'card' },
    ];
    await route.fulfill({ response, json: info });
  });
  const sent: OrderCreatePayload[] = [];
  await page.route('**/tally/v1/commands', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const commands: AnyCommandEnvelope[] = route.request().postDataJSON().commands;
    const sales = commands.filter((command): command is OrderCreateEnvelope => command.type === 'order.create');
    if (!sales.length) return route.continue();
    const first = sent.length === 0;
    sent.push(...sales.map(sale => sale.payload));
    if (!first) return route.abort();
    await route.fulfill({ status: 200, json: { results: [{ id: sales[0].id, status: 'rejected',
      error: { code: 'unknown_variant', message: 'Variant TOTE is missing or disabled' } }] } });
  });

  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await openRegister(page);
  const tote = page.getByTestId('product-tile-Tote Bag');
  const cart = page.getByTestId('cart');
  const toteLine = cart.getByTestId('cart-line-TOTE');
  // A cold store can drop the first tap; tap again only while the cart has no tote, then insist on exactly one.
  await expect(async () => {
    if (await toteLine.count() === 0) await tote.click();
    await expect(toteLine).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 30_000 });
  await expect(toteLine.getByTestId('quantity-popover-trigger')).toHaveText('1');
  await checkout(page);
  if (method === 'card-terminal') await page.getByTestId('tender-method-card-terminal').click();
  await takePayment(page);
  await page.getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt).toBeVisible();
  const total = await receipt.getByTestId('receipt-total').innerText();
  await expect.poll(() => sent.length).toBe(1);
  const orderId = sent[0].clientOrderId;
  await page.getByTestId('new-sale').click();

  await page.route('**/admin-api', async route => {
    if (route.request().method() !== 'POST') return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    type Variant = { sku?: string };
    const products = body.data?.products;
    if (products?.items) {
      products.items = products.items.filter((product: { slug?: string; variants?: Variant[] }) =>
        product.slug !== 'tote-bag' && !product.variants?.some(variant => variant.sku === 'TOTE'));
      for (const product of products.items) {
        if (product.variants) product.variants = product.variants.filter((variant: Variant) => variant.sku !== 'TOTE');
      }
      products.totalItems = products.items.length;
    }
    const variants = body.data?.productVariants;
    if (variants?.items) {
      variants.items = variants.items.filter((variant: Variant) => variant.sku !== 'TOTE');
      variants.totalItems = variants.items.length;
    }
    await route.fulfill({ response, json: body });
  });
  const health = page.getByTestId('store-health-open');
  await health.click();
  await page.getByTestId('store-health-redownload').click();
  await page.getByTestId('store-health-redownload-yes').click();
  await expect(page.getByTestId('store-health-redownload-confirm')).toHaveCount(0);
  await expect(page.getByTestId('store-health-redownload')).toHaveText('Clear & re-download');
  await health.click();
  await openAllProducts(page);
  await expect(page.getByTestId('product-tile-Tally Fixture Mug')).toBeVisible();
  await expect(tote).toHaveCount(0);

  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await expect(page.getByTestId('orders-scope-till-count')).toHaveText('1');
  await page.getByTestId('orders-panel').getByTestId(`order-${orderId}-reopen`).click();
  await expect(cart.locator('[data-testid^="cart-line-"][data-testid$="-unavailable"]')).toHaveCount(1);
  const hint = cart.getByTestId('cart-discard-pay-back-hint');
  await expect(hint).toBeVisible();
  await expect(hint).toHaveText('This sale was paid. Choose Checkout to discard it and pay the customer back.');
  return { sent, total, orderId, cart };
}

for (const [id, method] of [['r7', 'cash'], ['r8', 'card-terminal']] as const) {
  test(`${id}: a sale paid by ${method} whose only item is gone is discarded and paid back`, async ({ page }) => {
    test.setTimeout(4 * 60_000);
    const { sent, total, orderId, cart } = await discardableSale(page, method);
    await checkout(page);
    const tender = page.getByTestId('tender-pane');
    const discard = tender.getByTestId('tender-discard-pay-back');
    await expect(discard).toBeVisible();
    await expect(discard).toHaveText(`Discard and pay back ${total}`);
    await discard.click();
    const dialog = page.getByTestId('tender-discard-pay-back-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog).toContainText(method === 'cash' ? `Cash from the drawer: ${total}` : `Refund on Card terminal: ${total}. Do this on the terminal.`);
    await dialog.getByTestId('tender-discard-pay-back-dialog-confirm').click();

    const toast = page.getByTestId('paid-back-toast');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText(`Paid back ${total}.`);
    if (method === 'cash') {
      await expect(toast).toHaveCount(0, { timeout: 8_000 });
    } else {
      await expect(toast).toContainText(`Refund ${total} on the Card terminal terminal now.`);
      await page.waitForTimeout(5_000);
      await expect(toast).toBeVisible();
      // TallyUI 6.17.0's ToastClose has no button role on web; its accessible name is Close.
      await toast.getByLabel('Close').click();
      await expect(toast).toHaveCount(0);
    }
    await expect(cart).toBeVisible();
    await expect(cart.getByTestId('cart-line-TOTE')).toHaveCount(0);
    await expect(tender).toHaveCount(0);

    await page.getByTestId('orders-open').click();
    await chooseTillOrders(page);
    await expect(page.getByTestId(`order-row-${orderId}`)).toBeVisible();
    await page.getByTestId(`order-open-${orderId}`).click();
    await expect(page.getByTestId('order-sheet-refused')).toHaveText(`Discarded — ${total} paid back to the customer`);
    await expect(page.getByTestId('order-sheet-reopen')).toHaveCount(0);
    await expect(page.getByTestId('order-sheet-send-again')).toHaveCount(0);
    await page.getByTestId('order-sheet-close').click();
    await page.waitForTimeout(2_000);
    expect(sent.filter(payload => payload.clientOrderId === orderId)).toHaveLength(1);
    expect(sent).toHaveLength(1);
    await expect(page.getByTestId('orders-scope-till')).toBeVisible();
    await expect(page.getByTestId('orders-scope-till-count')).toHaveCount(0);
  });
}

test("r9: a reopened sale's gone line loses its mark once a re-download brings the variant back", async ({ page }) => {
  test.setTimeout(4 * 60_000);
  const { cart } = await discardableSale(page, 'card-terminal');
  await page.unroute('**/admin-api');
  const health = page.getByTestId('store-health-open');
  await health.click();
  await page.getByTestId('store-health-redownload').click();
  await page.getByTestId('store-health-redownload-yes').click();
  await expect(page.getByTestId('store-health-redownload-confirm')).toHaveCount(0);
  await expect(page.getByTestId('store-health-redownload')).toHaveText('Clear & re-download');
  await health.click();
  await expect(cart.locator('[data-testid^="cart-line-"][data-testid$="-unavailable"]')).toHaveCount(0);
  await expect(cart.getByTestId('cart-line-TOTE')).toBeVisible();
  await expect(cart.getByTestId('cart-discard-pay-back-hint')).toHaveCount(0);
});
