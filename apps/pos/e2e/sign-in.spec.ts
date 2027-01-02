import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { devices, expect, test, type Page, type Request, type Response, type Route } from '@playwright/test';
import { APP_EN } from '../lib/app-strings';
import { CART_LINES, lineAction, openQuantityPopover } from './cart-line';
import { checkout, expectBalanceAsEntry, takePayment, twoStepCheckout, typeAmount } from './checkout';
import { addCoupon, addOrderDiscount } from './order-discount';
import { installPressLog, reportPressLog } from './press-log';
import { recordPrints } from './print-recorder';
import { CATALOGUE_SYNCING_TEXT, catalogueSyncing, chooseTillOrders, dismissParkedSales, expectClosureCash, openAllProducts, openCashierSheet, openRegister, openRegisterPanel, parkSale, waitForBoxSettled } from './register';
import { wedgeScan } from './wedge';

// TallyUI 6.46.0 charge-form.tsx labels the name field by charge kind.
const CHARGE_NAME_LABEL: Record<string, string> = { Fee: 'Fee Name', Shipping: 'Shipping Method Title', 'Custom item': 'Name' };

declare global {
  interface Window { cspViolations: string[] }
}

let cspConsole: string[] = [];
// TallyUI #315's one-connector-two-databases warning is dev-only and this is a production build, so the per-session guard is the unit test in lib/catalogue.test.ts.

// public/index.html's CSP meta must hold for the whole flow. A reload starts a new array, so read it before each one.
test.beforeEach(async ({ context, page }, testInfo) => {
  if (!testInfo.tags.includes('@one-step')) await twoStepCheckout(context);
  // An invalid CSP source is a build mistake and a refusal is a violation, so either console message fails the smoke.
  const messages: string[] = [];
  cspConsole = messages;
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) messages.push(message.text());
  });
  await page.addInitScript(() => {
    window.cspViolations = [];
    window.addEventListener('securitypolicyviolation', (event) => {
      window.cspViolations.push(`${event.effectiveDirective} blocked ${event.blockedURI}`);
    });
  });
  await installPressLog(page);
});

// The till polls /tally/v1/info; a route handler still fetching when the test ends fails the next test.
test.afterEach(async ({ page }, testInfo) => {
  await reportPressLog(page, testInfo);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

async function cspViolations(page: Page) {
  return page.evaluate(() => window.cspViolations);
}

async function expectCspMeta(page: Page) {
  expect(await page.evaluate(() => document.querySelector('meta[http-equiv="Content-Security-Policy"]') !== null))
    .toBe(true);
}

// scripts/smoke-web.sh provides E2E_STORE_URL and defaults the store port to 3200.
const STORE_URL = process.env.E2E_STORE_URL ?? 'http://127.0.0.1:3200';
// dev/vendure-store/src/constants.ts defines POS_CHANNEL_TOKEN.
const CHANNEL_TOKEN = 'vendurepos-dev-pos';
// dev/vendure-store/src/constants.ts defines SUPERADMIN_USERNAME.
const USERNAME = 'superadmin';
// dev/vendure-store/src/constants.ts defines SUPERADMIN_PASSWORD.
const PASSWORD = 'superadmin';
// apps/pos/lib/till-ids.ts owns these localStorage keys; keep app code out of the e2e.
const DEVICE_ID_KEY = 'vendurepos.register_id';
const BOUND_REGISTER_ID_KEY = 'vendurepos.bound_register_id';

async function signIn(page: Page) {
  // Extra contexts do not get the page fixture's CSP observer.
  await page.addInitScript(() => {
    window.cspViolations = [];
    window.addEventListener('securitypolicyviolation', (event) => {
      window.cspViolations.push(`${event.effectiveDirective} blocked ${event.blockedURI}`);
    });
  });
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
}

test('a normal build has no demo', async ({ page }) => {
  // The host rewrites every path to index.html (apps/pos/vercel.json, scripts/serve-web.ts); CI's `expo serve` 404s
  // deep links into this single-output export, so the test does the rewrite for /demo.
  await page.route((url) => url.pathname === '/demo', async (route) => {
    await route.fulfill({ response: await route.fetch({ url: new URL('/', route.request().url()).href }) });
  });
  await page.goto('/demo');
  await expect(page).toHaveURL(/\/sign-in$/);
  // Headings in order (Lighthouse heading-order): the header's h1, then the card's h2, and nothing deeper.
  await expect(page.getByRole('heading', { level: 1, name: 'Sign in' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Sign in to Vendure' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 3 })).toHaveCount(0);
  await expect(page.getByTestId('sign-in-url')).toBeVisible();
  await expect(page.getByTestId('sign-in-try-demo')).toHaveCount(0);
  await expect(page.getByTestId('demo-banner')).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
  // The demo's share tags and canonical are the demo build's alone (scripts/demo-share.ts).
  await expect(page.locator('meta[property^="og:"], meta[name^="twitter:"], link[rel="canonical"]')).toHaveCount(0);
  expect(cspConsole).toEqual([]);
});

test('wrong password shows an error', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill('wrong-password');
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('sign-in-error')).toHaveText('Email or password is incorrect.');
  await expectCspMeta(page);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('signs in to the dev store', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-barcode_field').fill('barcode');
  const stockResponse = page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url().endsWith('/admin-api') && (response.request().postData() ?? '').includes('VariantStock'));
  const idsResponse = page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url().endsWith('/admin-api') && (response.request().postData() ?? '').includes('GetProductIds'));
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  for (const response of await Promise.all([stockResponse, idsResponse])) {
    expect(response.ok()).toBe(true);
    expect((await response.json()).errors).toBeUndefined();
  }
  await openAllProducts(page);
  for (const name of [
    'Tally Fixture Mug', 'Espresso Beans', 'Filter Coffee', 'Tally T-Shirt', 'Tally Hoodie',
    'Tote Bag', 'Notebook', 'Postcard Set', 'Limited Print', 'Gift Card',
  ]) {
    await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  }
  // The plugin's custom-item product is disabled, so the till never offers it (connector-vendure's isSellable).
  await expect(page.getByText('POS custom item', { exact: true })).toHaveCount(0);
  const search = page.getByPlaceholder('Search products');
  await search.fill('2000000000015');
  await expect(page.getByText('Tally Fixture Mug', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Espresso Beans', { exact: true })).toHaveCount(0);
  await search.fill('');
  const violations = await cspViolations(page);
  await page.reload();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  const storedSession = await page.evaluate(() => localStorage.getItem('vendurepos.session'));
  expect(storedSession).not.toBeNull();
  const session = JSON.parse(storedSession!);
  expect(session).not.toHaveProperty('password');
  const token = session.token;
  const beforeSignOut = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { query: '{ activeAdministrator { id } }' },
  });
  expect((await beforeSignOut.json()).data.activeAdministrator.id).not.toBeNull();
  await signOutOfTill(page);
  await expect(page.getByTestId('sign-in-submit')).toBeVisible();
  // signOut() clears the stored session before the sign-in screen renders (lib/session.ts SESSION_KEY).
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.session'))).toBeNull();
  const response = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { query: '{ activeAdministrator { id } }' },
  });
  expect((await response.json()).data.activeAdministrator).toBeNull();
  await page.route('**/admin-api', (route) => {
    const request = route.request();
    const body = request.postData() ?? '';
    return request.method() === 'POST' && (body.includes('products(') || body.includes('productVariants('))
      ? route.abort()
      : route.continue();
  });
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  // Same barcode field, so the same catalogue database name: only the removal at sign-out keeps the mug away.
  await page.getByTestId('sign-in-barcode_field').fill('barcode');
  await page.getByTestId('sign-in-submit').click();
  // TallyUI 6.25.0: connector-vendure's products sync reports a network failure as core's noResponse text.
  await expect(page.getByText(/No response from the store/).first()).toBeVisible();
  // The status line has left "Syncing catalogue…" for its final state, so the empty list below is not mid-sync.
  await expect(page.getByText(CATALOGUE_SYNCING_TEXT, { exact: true })).toHaveCount(0);
  await expect(page.getByText('Tally Fixture Mug', { exact: true })).toHaveCount(0);
  // TallyUI 6.29.0: the catalogue's hidden live region (catalogue-status) repeats this text, so name the visible title.
  await expect(page.getByTestId('catalogue-empty-title')).toBeVisible();
  await expect(page.getByTestId('catalogue-empty-title')).toHaveText('No products yet.');
  await page.unroute('**/admin-api');
  violations.push(...await cspViolations(page));
  await page.reload();
  await openAllProducts(page);
  await expect(page.getByText('Tally Fixture Mug', { exact: true }).first()).toBeVisible();
  await expectCspMeta(page);
  violations.push(...await cspViolations(page));
  expect(violations).toEqual([]);
  expect(cspConsole).toEqual([]);
});

// The store's /info advertises per_rate_group_items / half_up (vendurepos #60); lib/cart-totals.test.ts checks every
// figure below against TallyUI's taxFiguresForBasket.
test('the cart waits for the store tax settings, totals a sale with them, takes cash and keeps the order past sign-out', async ({ page }) => {
  // A 404 /info is a store with no plugin (or one from before /info): it reads as order.create 1, below the 4 whose
  // net-discount rule a discounted sale needs, so no cart until the plugin is there.
  const infoNotFound = (route: Route) => route.request().method() === 'GET'
    ? route.fulfill({ status: 404, body: 'Not Found' }) : route.continue();
  // An unreachable /info is a failed read, not the default per_order rounding: no cart until a retry gets through.
  let infoAborts = 0;
  await page.route('**/tally/v1/info', (route) => { infoAborts++; return route.abort(); });
  // Registered last, so it answers first; un-routed, the abort above takes over with no gap.
  await page.route('**/tally/v1/info', infoNotFound);
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  const cart = page.getByTestId('cart');
  await expect(page.getByTestId('sale-settings-plugin'))
    .toHaveText("This store's VendurePOS plugin is missing or out of date. Install or update it, then this till continues.");
  await expect(cart).toHaveCount(0);
  await expect(page.getByTestId('product-tile-Tally Fixture Mug')).toHaveCount(0);
  await expect(page.getByTestId('category-browse')).toHaveCount(0);
  await page.unroute('**/tally/v1/info', infoNotFound);
  await expect(page.getByTestId('sale-settings-retrying')).toHaveText("Can't reach the store's settings yet. Retrying…");
  await expect(cart).toHaveCount(0);
  await expect(page.getByTestId('product-tile-Tally Fixture Mug')).toHaveCount(0);
  await expect(page.getByTestId('category-browse')).toHaveCount(0);
  // At least one of the sale's reads has failed (sign-in's own read was the 404 above).
  expect(infoAborts).toBeGreaterThanOrEqual(1);
  await page.unroute('**/tally/v1/info');
  // The store can't be reached for orders: the sale is kept and waits, and each attempt is recorded.
  const sent: { type: string; version: number; payload: { clientOrderId: string } }[] = [];
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    sent.push(...route.request().postDataJSON().commands.filter(({ type }: { type: string }) => type === 'order.create'));
    return route.abort();
  });
  await expect(cart).toBeVisible();
  await expect(page.getByTestId('sale-settings-retrying')).toHaveCount(0);
  await openRegister(page);
  const expectTotals = async (subtotal: string, tax: string, total: string, rates: Record<string, string>) => {
    await expect(cart.getByTestId('cart-subtotal')).toHaveText(subtotal);
    await expect(cart.getByTestId('cart-tax')).toHaveText(tax);
    await expect(cart.getByTestId('cart-total')).toHaveText(total);
    // Named by the store's own rates, which per_rate_group_items groups by.
    for (const [label, amount] of Object.entries(rates)) await expect(cart.getByTestId(`cart-tax-${label}`)).toHaveText(amount);
    await expect(cart.getByTestId(/^cart-tax-/)).toHaveCount(Object.keys(rates).length);
  };
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Espresso Beans').click();
  // The drill's variant tiles: the 250 g bag by its option chip, then the product as Back.
  await page.getByTestId(/^variation-tile-.+-chips$/).getByText('250 g', { exact: true }).click();
  await page.getByTestId('variations-parent-tile').click();
  const beans = cart.getByTestId('cart-line-ESP-250');
  await openQuantityPopover(page, beans);
  await page.getByTestId('quantity-popover-keypad-key-3').click();
  await page.getByTestId('quantity-popover-done').click();
  await expect(beans).toContainText('Espresso Beans');
  await expect(beans).toContainText('€26.97');
  // 152 + 188.79 -> 189 = 341 (per_order gives 341 too).
  await expectTotals('€34.97', '€3.41', '€38.38', { 'Standard DE 19%': '€1.52', 'Reduced DE 7%': '€1.89' });
  // Two postcard sets: Standard 1998 x 19 % = 379.62 -> 380, so 569, where per_order's 568.41 gives 568.
  await page.getByTestId('product-tile-Postcard Set').click();
  await page.getByTestId('product-tile-Postcard Set').click();
  await expectTotals('€46.95', '€5.69', '€52.64', { 'Standard DE 19%': '€3.80', 'Reduced DE 7%': '€1.89' });
  // Remove takes the mug off: Standard 1198 x 19 % = 227.62 -> 228, so 417 (per_order 416).
  await lineAction(page, 'TALLY-MUG', 'remove');
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toHaveCount(0);
  await expectTotals('€38.95', '€4.17', '€43.12', { 'Standard DE 19%': '€2.28', 'Reduced DE 7%': '€1.89' });
  // Cash 50.00 for the €43.12 total: €6.88 change.
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€43.12');
  await typeAmount(page, '50.00');
  await takePayment(page);
  await expect(tender.getByTestId('tender-change')).toContainText('€6.88');
  await tender.getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt.getByTestId('receipt-total')).toHaveText('€43.12');
  await expect(receipt.getByTestId('receipt-tax-Standard DE 19%')).toHaveText('€2.28');
  await expect(receipt.getByTestId('receipt-tax-Reduced DE 7%')).toHaveText('€1.89');
  await expect(receipt.getByTestId('receipt-payment-cash')).toHaveText('€50.00');
  await expect(receipt.getByTestId('receipt-change')).toHaveText('€6.88');
  await expect(page.getByTestId('sync-status')).toContainText('1 sale waiting to sync');
  // Sent at the plugin's order.create 4 (its /info was read before the outbox opened), one order under one id.
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  const orderId = sent[0].payload.clientOrderId;
  expect(sent.every((command) => command.version === 4 && command.payload.clientOrderId === orderId)).toBe(true);
  await receipt.getByTestId('new-sale').click();
  await expect(cart.locator(CART_LINES)).toHaveCount(0);
  await expect(cart.getByTestId('cart-total')).toHaveText('€0.00');
  // Sign-out removes the catalogue database; the stored order is in its own database and must still be there.
  await signOutOfTill(page);
  await expect(page.getByTestId('sign-in-submit')).toBeVisible();
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await expect(page.getByTestId('sync-status')).toContainText('1 sale waiting to sync');
  const violations = await cspViolations(page);
  // And after a reload, read back from storage rather than any handle the page still held.
  await page.reload();
  await expect(page.getByTestId('sync-status')).toContainText('1 sale waiting to sync');
  // The reload's outbox retries from a 1 s backoff, doubling, so its next attempt after the un-route comes within
  // seconds: no second reload to flush.
  await page.unroute('**/tally/v1/commands');
  await expect(page.getByTestId('sync-status')).toHaveCount(0, { timeout: 30_000 });
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const created = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { totalWithTax } } }',
      variables: { id: orderId },
    },
  });
  expect((await created.json()).data.orders.items).toEqual([{ totalWithTax: 4312 }]);
  await expectCspMeta(page);
  violations.push(...await cspViolations(page));
  expect(violations).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('a session revoked on the store stops the catalogue with a notice', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await openAllProducts(page);
  await expect(page.getByText('Tally Fixture Mug', { exact: true }).first()).toBeVisible();
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  // Ends the session on the store behind the app's back, as an expiry or an admin would.
  const logout = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { query: 'mutation { logout { success } }' },
  });
  expect((await logout.json()).data.logout.success).toBe(true);
  const violations = await cspViolations(page);
  // A reload starts a product pull with the stored, now revoked, token.
  const pull = page.waitForResponse((response) => {
    const body = response.request().postData() ?? '';
    return response.request().method() === 'POST' && response.url().endsWith('/admin-api')
      && (body.includes('products(') || body.includes('productVariants('));
  });
  await page.reload();
  await pull;
  // TallyUI's notice$ (#261), never a stale catalogue that looks synced.
  await expect(page.getByText(APP_EN['vendurepos.catalogue_notice.session_ended'], { exact: true })).toBeVisible();
  await signOutOfTill(page);
  await expect(page.getByTestId('sign-in-submit')).toBeVisible();
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await openAllProducts(page);
  await expect(page.getByText('Tally Fixture Mug', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(APP_EN['vendurepos.catalogue_notice.session_ended'], { exact: true })).toHaveCount(0);
  violations.push(...await cspViolations(page));
  expect(violations).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('a 403 on the orders asks to sign in again with the sign-in words; signing in again sends the kept sale', async ({ page }) => {
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await openRegister(page);
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ message: 'Forbidden' }) });
  });
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('sign-in-again')).toContainText("This account can't use the POS on this store. Ask the store's admin for POS access (the TallyPosSell permission).");
  await expect(page.getByTestId('orders-notice')).toContainText('The store refused this account.');
  await expect(page.getByTestId('orders-send-again')).toHaveCount(0);
  await expect(page.getByTestId('sync-status')).toContainText('1 sale waiting to sync');
  await page.unroute('**/tally/v1/commands');
  await page.getByTestId('sign-in-again-password').fill(PASSWORD);
  await page.getByTestId('sign-in-again-submit').click();
  await expect(page.getByTestId('sign-in-again')).toHaveCount(0);
  await expect(page.getByTestId('sync-status')).toHaveCount(0, { timeout: 30_000 });
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('a 403 on a product pull asks to sign in again with the sign-in words, and signing in again resumes the catalogue', async ({ page }) => {
  await signIn(page);
  await openAllProducts(page);
  await expect(page.getByText('Tally Fixture Mug', { exact: true }).first()).toBeVisible();
  const before = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!);
  expect(before.signedInAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  await page.route('**/admin-api', (route) => {
    const body = route.request().postData() ?? '';
    if (route.request().method() !== 'POST' || !(body.includes('products(') || body.includes('productVariants('))) return route.continue();
    return route.fulfill({ status: 403, contentType: 'application/json', body: JSON.stringify({ message: 'Forbidden' }) });
  });
  const violations = await cspViolations(page);
  await page.reload();
  await expect(page.getByTestId('sign-in-again')).toContainText("This account can't use the POS on this store. Ask the store's admin for POS access (the TallyPosSell permission).");
  await page.unroute('**/admin-api');
  await page.getByTestId('sign-in-again-password').fill(PASSWORD);
  await page.getByTestId('sign-in-again-submit').click();
  await expect(page.getByTestId('sign-in-again')).toHaveCount(0);
  const after = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!);
  expect(after.token).not.toBe(before.token);
  expect(after.signedInAt).toBe(before.signedInAt);
  await openAllProducts(page);
  await expect(page.getByText('Tally Fixture Mug', { exact: true }).first()).toBeVisible();
  violations.push(...await cspViolations(page));
  expect(violations).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('a 401 on a product pull while a parked sale is resumed asks to sign in again over the resumed sale, and keeps it (#833)', async ({ page }) => {
  await signIn(page);
  await openRegister(page);
  const line = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(line).toBeVisible();
  const parked = page.getByTestId('parked-open');
  await parked.click();
  await parkSale(page);
  await expect(line).toHaveCount(0);
  await expect(parked).toHaveText('Parked (1)');

  await page.route('**/admin-api', (route) => {
    const body = route.request().postData() ?? '';
    if (route.request().method() !== 'POST' || !(body.includes('products(') || body.includes('productVariants('))) return route.continue();
    return route.fulfill({ status: 401, contentType: 'application/json', body: JSON.stringify({ message: 'Unauthorized' }) });
  });
  // ParkedSales closes only after resume() resolves and Sync now waits for that, so the 401 always lands after the
  // resume's draft move (#833).
  await parked.click();
  await page.locator('[data-testid^="parked-resume-"]').click();
  await page.getByTestId('sync-now').click();
  await expect(page.getByTestId('sign-in-again')).toBeVisible({ timeout: 30_000 });
  await expect(line).toBeVisible();
  await expect(parked).toHaveText('Park');

  await page.unroute('**/admin-api');
  await page.getByTestId('sign-in-again-password').fill(PASSWORD);
  await page.getByTestId('sign-in-again-submit').click();
  await expect(page.getByTestId('sign-in-again')).toHaveCount(0, { timeout: 30_000 });
  await expect(line).toBeVisible();
  await expect(parked).toHaveText('Park');
  expect(cspConsole).toEqual([]);
});

test('a rejected sale needs attention, is retried from the Orders panel and applies; a refused batch is sent again', async ({ page }) => {
  // The store rejects every order it is sent: each stays rejected until the cashier retries it.
  const sent: { id: string; type: string; payload: { clientOrderId: string } }[] = [];
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const commands: typeof sent = route.request().postDataJSON().commands;
    // The register's commands are rejected too, but only the orders are followed here.
    sent.push(...commands.filter(({ type }) => type === 'order.create'));
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ results: commands.map(({ id }) => ({
      id, status: 'rejected', error: { code: 'invalid_payload', message: 'payments[0].methodId: must be a string' },
    })) }) });
  });
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const cart = page.getByTestId('cart');
  const panel = page.getByTestId('orders-panel');
  // Pays the cart's total in cash; resolves to the order's client id and its receipt total in minor units.
  const cashSale = async () => {
    const before = sent.length;
    await checkout(page);
    const tender = page.getByTestId('tender-pane');
    await takePayment(page);
    await tender.getByTestId('tender-complete').click();
    const total = Math.round(Number((await page.getByTestId('receipt').getByTestId('receipt-total').innerText()).replace(/[^\d.]/g, '')) * 100);
    await expect.poll(() => sent.length).toBeGreaterThan(before);
    return { orderId: sent[before].payload.clientOrderId, total };
  };
  // The Admin API's tallyClientOrderId is the order's id, whatever command id delivered it.
  const expectOnStore = async ({ orderId, total }: { orderId: string; total: number }) => {
    const found = await page.request.post(`${STORE_URL}/admin-api`, {
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
      data: {
        query: 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { totalWithTax } } }',
        variables: { id: orderId },
      },
    });
    expect((await found.json()).data.orders.items).toEqual([{ totalWithTax: total }]);
  };
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  const first = await cashSale();
  await expect(page.getByTestId('orders-rejected')).toHaveText('1 order needs attention');
  // Store health's callout lists the sale and, once, v2's View log ›, which opens Settings › Sync log.
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-attention').getByTestId(`store-health-attention-${first.orderId}`)).toBeVisible();
  await expect(page.getByTestId('store-health-stuck-orders')).toHaveText('1 stuck');
  await expect(page.getByTestId('store-health-attention-view-log')).toBeVisible();
  // The demo-pairs size (960 × 600, as 13d and 13e); the PNG is made a .webp for docs/v2-parity/demo-pairs by hand.
  await page.setViewportSize({ width: 960, height: 600 });
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('13f-store-health-view-log-vendurepos.png') });
  await page.getByTestId('store-health-row-orders').scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('13i-store-health-stuck-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await page.getByTestId('store-health-attention-view-log').click();
  await expect(page.getByTestId('store-health-panel')).toHaveCount(0);
  const syncLog = page.getByTestId('sync-log');
  await expect(syncLog).toBeVisible();
  // The outbox's refusal, kept with the order's id, the refusal's code and its message (lib/log-buffer.ts): the till's
  // refusal sentence sends the owner to this log.
  const refusal = syncLog.getByTestId('sync-log-entry').filter({ hasText: `Order refused by the store orderId=${first.orderId}` }).first();
  await expect(refusal).toBeVisible();
  await expect(refusal).toContainText(`orderId=${first.orderId} errorCode=invalid_payload error=payments[0].methodId: must be a string`);
  await page.getByTestId('settings-back').click();
  await page.getByTestId('new-sale').click();
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  // Opened from the count: the order is under "Needs attention" with its reason, and the sale is out of sight.
  await page.getByTestId('orders-rejected').click();
  await expect(panel.getByRole('heading', { name: 'Needs attention' })).toBeVisible();
  // Both sections list it with its reason; "Needs attention" comes first and alone has its Retry.
  await expect(panel.getByText("The online store refused this sale: this till sent it in a form the store can't read.", { exact: false }))
    .toHaveCount(2);
  await expect(panel.getByRole('button', { name: 'Retry' })).toHaveCount(1);
  await expect(cart).toBeHidden();
  await page.getByTestId('orders-open').click();
  await expect(panel).toHaveCount(0);
  // Only hidden, never unmounted: the new cart still holds its item.
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  // Retried against the real store: requeue sends it under a new command id, and it applies.
  await page.unroute('**/tally/v1/commands');
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await panel.getByRole('button', { name: 'Retry' }).click();
  await expect(page.getByTestId('orders-rejected')).toHaveCount(0, { timeout: 30_000 });
  await expect(panel.getByRole('heading', { name: 'Needs attention' })).toHaveCount(0);
  await expect(panel.getByText(/· Synced$/)).toHaveCount(1);
  await expectOnStore(first);
  await page.getByTestId('orders-open').click();
  // The store refuses the whole batch: the outbox keeps it and pauses until Send again flushes.
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    sent.push(...route.request().postDataJSON().commands.filter(({ type }: { type: string }) => type === 'order.create'));
    return route.fulfill({ status: 422, contentType: 'application/json', body: JSON.stringify({ message: 'test refusal' }) });
  });
  const second = await cashSale();
  await expect(page.getByTestId('orders-notice')).toContainText('The store refused the orders (test refusal)');
  await expect(page.getByTestId('orders-send-again')).toBeVisible();
  await expect(page.getByTestId('sync-status')).toContainText('1 sale waiting to sync');
  await page.unroute('**/tally/v1/commands');
  await page.getByTestId('orders-send-again').click();
  await expect(page.getByTestId('sync-status')).toHaveCount(0, { timeout: 30_000 });
  await expect(page.getByTestId('orders-notice')).toHaveCount(0);
  await expectOnStore(second);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('a store error badges Store health on the rail until the sync log is opened', async ({ page }) => {
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const commands: { id: string }[] = route.request().postDataJSON().commands;
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ results: commands.map(({ id }) => ({
      id, status: 'rejected', error: { code: 'unsupported_version', message: 'test refusal' },
    })) }) });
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
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('nav-item-health-badge')).toHaveText('1');
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-panel')).toBeVisible();
  await page.setViewportSize({ width: 960, height: 600 });
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('13h-store-health-error-badge-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  if (await page.getByTestId('store-health-attention-view-log').isVisible()) {
    await page.getByTestId('store-health-attention-view-log').click();
  } else {
    await page.getByTestId('settings-open').click();
    await page.getByTestId('settings-section-sync-log').click();
  }
  const syncLog = page.getByTestId('sync-log');
  await expect(syncLog).toBeVisible();
  await expect(syncLog.getByTestId('sync-log-entry').filter({ hasText: 'Order refused by the store' }).first()).toBeVisible();
  await expect(page.getByTestId('nav-item-health-badge')).toHaveCount(0);
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('nav-item-health-badge')).toHaveCount(0);
});

test("Store health's Fix record opens a refused sale whose Retry sends it again", async ({ page }) => {
  // The store rejects every order with invalid_payload, which Retry can fix, as in "a rejected sale needs attention…".
  const sent: { id: string; type: string; payload: { clientOrderId: string } }[] = [];
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const commands: typeof sent = route.request().postDataJSON().commands;
    sent.push(...commands.filter(({ type }) => type === 'order.create'));
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ results: commands.map(({ id }) => ({
      id, status: 'rejected', error: { code: 'invalid_payload', message: 'payments[0].methodId: must be a string' },
    })) }) });
  });
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  const total = Math.round(Number((await page.getByTestId('receipt').getByTestId('receipt-total').innerText()).replace(/[^\d.]/g, '')) * 100);
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  const orderId = sent[0].payload.clientOrderId;
  await expect(page.getByTestId('orders-rejected')).toHaveText('1 order needs attention');
  await page.getByTestId('store-health-open').click();
  const fix = page.getByTestId(`store-health-attention-open-${orderId}`);
  await expect(fix).toHaveText('Fix record');
  // The demo-pairs size, as 13f; the PNG is made a .webp for docs/v2-parity/demo-pairs by hand.
  await page.setViewportSize({ width: 960, height: 600 });
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('13g-store-health-fix-record-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await fix.click();
  await expect(page.getByTestId('order-sheet-refused')).toHaveText('Refused by the store — invalid_payload: payments[0].methodId');
  await expect(page.getByTestId('order-sheet-send-again')).toBeEnabled();
  // The store takes it now: the sheet's Retry requeues it under a new command id, and the cashier is back on the list.
  await page.unroute('**/tally/v1/commands');
  await page.getByTestId('order-sheet-send-again').click();
  await expect(page.getByTestId('order-sheet')).toHaveCount(0);
  await expect(page.getByTestId('orders-rejected')).toHaveCount(0, { timeout: 30_000 });
  // Requeued, the sale is pending at once; it is applied once the store has it.
  await expect.poll(async () => (await (await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { totalWithTax } } }',
      variables: { id: orderId },
    },
  })).json()).data.orders.items, { timeout: 30_000 }).toEqual([{ totalWithTax: total }]);
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-panel')).toBeVisible();
  await expect(page.getByTestId('store-health-attention')).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('Print receipt prints the receipt alone through the browser', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await typeAmount(page, '10.00');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt.getByTestId('receipt-total')).toHaveText('€9.52');
  await recordPrints(page);
  await receipt.getByTestId('receipt-print').click();
  await expect(page.getByTestId('receipt-dialog')).toBeVisible();
  await page.getByTestId('receipt-print-button').click();
  await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(1);
  expect(await page.evaluate(() => window.printJobs)).toBe(1);
  expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
  expect(await page.evaluate(() => window.pagePrints)).toBe(0);
  await page.getByTestId('register-bar-cashier').click();
  // What the dialog printed: TallyUI's Standard body with the receipt's line and money, and none of the till around it.
  const printed = await page.evaluate(() => window.printedHtml.at(-1) ?? '');
  const money = await Promise.all(['receipt-total', 'receipt-payment-cash', 'receipt-change'].map((id) => receipt.getByTestId(id).innerText()));
  for (const text of ['Tally Fixture Mug', ...money]) expect(printed).toContain(text);
  for (const chrome of ['New sale', 'Print receipt', 'Sign out']) expect(printed).not.toContain(chrome);
  // The till is all there on screen (Checkout is hidden during tender and receipt).
  await expect(page.getByTestId('register-bar-name')).toBeVisible();
  for (const id of ['signed-in-store', 'sign-out', 'product-tile-Tally Fixture Mug', 'new-sale', 'receipt-print']) {
    await expect(page.getByTestId(id)).toBeVisible();
  }
  await expect(page.getByTestId('nav-rail')).toBeVisible();
});

test('an in-tender sale with a cash leg taken comes back after a reload, with the cash, and completes (#1016)', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  const cashLeg = tender.getByTestId('tender-ledger').getByTestId(/^tender-leg-/).filter({ hasText: 'Cash' });
  await typeAmount(page, '5.00');
  await takePayment(page);
  await expect(cashLeg).toContainText('€5.00');
  // The live-draft write is async; let it finish before reloading the till.
  await page.waitForTimeout(1500);
  await page.reload();

  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-restored')).toBeVisible();
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await cart.getByTestId('cart-restored-dismiss').click();
  await expect(cart.getByTestId('cart-restored')).toHaveCount(0);
  // Mid-sale the restored €5.00 is in the live sale and in its live draft: expected cash counts it once.
  // The restore removes the live draft and autosave writes it again, async; let that land so both hold the leg.
  await page.waitForTimeout(1500);
  await openRegisterPanel(page);
  const openPanel = page.getByTestId('register-panel');
  await expect(openPanel.getByTestId('register-panel-expected')).toContainText('€105.00');
  await openPanel.getByTestId('register-panel-dismiss').click();
  await expect(openPanel).toHaveCount(0);
  if (!await tender.isVisible()) await checkout(page);
  await expect(cashLeg).toContainText('€5.00');
  await expectBalanceAsEntry(page, '€4.52');
  await typeAmount(page, '4.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt-total')).toHaveText('€9.52');
  // €100.00 float + €5.00 taken before the reload + €4.52 after: the restored leg counts once.
  await page.getByTestId('new-sale').click();
  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  await expect(panel.getByTestId('register-panel-session-sales')).toContainText('€9.52 · 1 sale');
  await expect(panel.getByTestId('register-panel-expected')).toContainText('€109.52');
});

type SentCommand = { id: string; type: string; payload: Record<string, unknown> };
type CommandResult = { id: string; status: string; register?: { closure?: { number: number; expected?: Record<string, number>; variance?: Record<string, number> } } };

test('a register day: open with a float, sell, move cash, count and close; the Z report and the plugin agree', async ({ page, browser }) => {
  test.setTimeout(3 * 60_000);
  const NOTE = 'Two coins in the safe';
  // Every command the till sends and the store's answer to it, unchanged.
  const commands: SentCommand[] = [];
  const results = new Map<string, CommandResult>();
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST' || !response.url().endsWith('/tally/v1/commands')) return;
    commands.push(...response.request().postDataJSON().commands);
    for (const result of ((await response.json().catch(() => ({}))).results ?? []) as CommandResult[]) results.set(result.id, result);
  });
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  const cart = page.getByTestId('cart');
  const tender = page.getByTestId('tender-pane');
  // No session: the cart builds, and the open card stands where Pay would be.
  await openAllProducts(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expect(cart.getByTestId('open-register-card')).toBeVisible();
  await expect(cart.getByTestId('checkout')).toHaveCount(0);
  await openRegister(page, '100.00');
  // A cash sale and a card sale of the mug, €8.00 + 19 %: €9.52 each.
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('new-sale').click();
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  await page.getByTestId('tender-method-external').click();
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('new-sale').click();
  // Paid in €10.00 and paid out €5.00 from the Register panel, then the paid in undone.
  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  for (const [type, amount, reason] of [['paid-in', '10.00', 'Change from the bank'], ['paid-out', '5.00', 'Milk']]) {
    await panel.getByTestId(`register-panel-${type}`).click();
    const sheet = page.getByTestId('movement-sheet');
    await sheet.getByTestId('movement-amount').fill(amount);
    await sheet.getByTestId('movement-reason').fill(reason);
    await sheet.getByTestId('movement-confirm').click();
    await expect(sheet).toHaveCount(0);
  }
  await panel.getByTestId('register-panel-expected').click();
  const paidIn = panel.getByTestId(/^movement-row-/).filter({ hasText: 'Change from the bank' });
  const paidInId = (await paidIn.getAttribute('data-testid'))!.replace('movement-row-', '');
  await panel.getByTestId(`movement-void-${paidInId}`).click();
  await expect(paidIn).toHaveCount(0);
  await expect(panel.getByTestId(/^movement-row-/).filter({ hasText: 'Milk' })).toBeVisible();
  await expect(panel.getByTestId('register-panel-session-sales')).toContainText('2 sales');
  // €100.00 + €9.52 − €5.00.
  await expect(panel.getByTestId('register-panel-expected')).toContainText('€104.52');
  await panel.getByTestId('register-panel-close').click();
  const count = page.getByTestId('register-count');
  await count.getByTestId('count-amount').fill('104.52');
  await count.getByTestId('count-note').fill(NOTE);
  await count.getByTestId('count-close').click();
  const sheet = page.getByTestId('closure-sheet');
  await expectClosureCash(page, 'Expected', '€104.52');
  await expectClosureCash(page, 'Counted', '€104.52');
  // The Z report as printed: TallyUI's closure document, through the print frame.
  await sheet.getByTestId('closure-print').click();
  const printed = await page.frameLocator('#vendurepos-print').locator('p').allTextContents();
  expect(printed).toEqual(expect.arrayContaining([
    'Z report · Closure #1', 'Sales 2', 'Sales total €19.04', 'Opening float €100.00', 'Cash sales €9.52', 'Card sales €9.52',
    'Tax 19%: net €16.00, tax €3.04, gross €19.04', 'Cash expected €104.52', 'Cash counted €104.52', 'Cash variance €0.00',
    'Card expected €9.52', 'Count note: Two coins in the safe',
  ]));
  // The plugin applied the closure, and its expected and variance, from its own ledger, are the Z's.
  const open = commands.find(({ type }) => type === 'register.session.open')!;
  // Held until the session's orders have gone (lib/closure-hold.ts), so it may not be sent yet.
  await expect.poll(() => commands.some(({ type }) => type === 'register.closure.submit'), { timeout: 30_000 }).toBe(true);
  const closure = commands.find(({ type }) => type === 'register.closure.submit');
  await expect.poll(() => results.get(closure!.id)?.status, { timeout: 30_000 }).toBe('applied');
  expect(results.get(closure!.id)!.register!.closure).toMatchObject({ expected: { cash: 10452, external: 952 }, variance: { cash: 0 } });
  expect(closure!.payload).toMatchObject({ sessionId: open.payload.sessionId, tillExpected: { cash: 10452, external: 952 }, counted: { cash: 10452 } });
  expect(closure!.payload.countNote).toBe(NOTE);
  // Each sale went to the store stamped with the session, and the closure lists both.
  const orders = commands.filter(({ type }) => type === 'order.create');
  expect(new Set(orders.map(({ payload }) => payload.sessionId))).toEqual(new Set([open.payload.sessionId]));
  expect((closure!.payload.orderIds as string[]).length).toBe(2);
  await sheet.getByTestId('closure-done').click();
  await expect(sheet).toHaveCount(0);
  // Closed: the next sale waits for the register to open again.
  await expect(cart.getByTestId('open-register-card')).toBeVisible();
  await expect(cart.getByTestId('checkout')).toHaveCount(0);
  await expect(page.getByTestId('register-open-panel')).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);

  const context = await browser.newContext();
  await twoStepCheckout(context);
  try {
    const other = await context.newPage();
    await signIn(other);
    // The Closures button appears only after this till has closed its own register.
    await openRegister(other, '50.00');
    await openRegisterPanel(other);
    await other.getByTestId('register-panel').getByTestId('register-panel-close').click();
    await other.getByTestId('register-count').getByTestId('count-amount').fill('50.00');
    await other.getByTestId('register-count').getByTestId('count-close').click();
    await other.getByTestId('closure-sheet').getByTestId('closure-done').click();
    await other.getByTestId('register-bar-cashier').click();
    await other.getByTestId('closure-history-open').click();
    const history = other.getByTestId('closure-history');
    const number = results.get(closure!.id)!.register!.closure!.number;
    const suffix = `${closure!.payload.registerId}-${number}`;
    await expect(history.getByTestId(`closure-history-row-${suffix}`)).toBeVisible();
    await history.getByTestId(`closure-history-print-${suffix}`).click();
    const frame = other.frameLocator('#vendurepos-print').locator('p');
    await expect(frame.filter({ hasText: 'Count note: Two coins in the safe' })).toHaveCount(1);
    const reprinted = await frame.allTextContents();
    expect(reprinted).toContain('Cash counted €104.52');
    expect(reprinted[0]).toBe(`Z report · Closure #${number}`);
  } finally {
    await context.close();
  }
});

test('a discounted sale: line and order discounts, paid, and applied by the plugin with the receipt\'s totals', async ({ page }) => {
  // Every order.create as sent, recorded at the route.
  const sent: { type: string; version: number; payload: { clientOrderId: string } }[] = [];
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() === 'POST') {
      sent.push(...route.request().postDataJSON().commands.filter(({ type }: { type: string }) => type === 'order.create'));
    }
    return route.continue();
  });
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  const cart = page.getByTestId('cart');
  await openRegister(page);
  // TallyUI's DiscountForm: Percent or Amount, the value, Apply.
  const discount = async (open: () => Promise<void>, form: string, type: 'Percent' | 'Amount', value: string) => {
    await open();
    const group = cart.getByRole('group', { name: form });
    await group.getByRole('button', { name: type }).click();
    await group.getByLabel('Discount value').fill(value);
    await group.getByRole('button', { name: 'Apply' }).click();
    await expect(group).toHaveCount(0);
  };
  const expectFigures = async (prefix: 'cart' | 'receipt', figures: Record<string, string>) => {
    const scope = prefix === 'cart' ? cart : page.getByTestId('receipt');
    for (const [id, text] of Object.entries(figures)) await expect(scope.getByTestId(`${prefix}-${id}`)).toHaveText(text);
  };
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Filter Coffee').click();
  await discount(() => lineAction(page, 'TALLY-MUG', 'discount'), 'Discount on Tally Fixture Mug', 'Percent', '10');
  await addOrderDiscount(page, 'Amount', '1.00');
  await expect(cart.getByTestId('line-discounts-TALLY-MUG').getByRole('button')).toHaveAccessibleName('Remove discount 10% −€1.60');
  await expect(cart.getByTestId('line-discounts-FIL-500')).toHaveCount(0);
  await expect(cart.getByTestId('order-discounts').getByRole('button')).toHaveAccessibleName('Remove discount Order discount −€1.00');
  // Seed: mug €8.00 (Standard DE 19 %), Filter Coffee €12.99 (Reduced DE 7 %), prices excluding tax; /info's rounding
  // per_rate_group_items / half_up. Mug line 2 × 800 = 1600, 10 % off = 160, so 1440. The €1.00 order discount is
  // split by the lines after their own discounts, 1440 : 1299, largest remainder: 100 × 1440 / 2739 = 52.57 -> 53,
  // 100 × 1299 / 2739 = 47.43 -> 47. Nets: Standard 1440 − 53 = 1387, Reduced 1299 − 47 = 1252. Tax per rate group:
  // 1387 × 19 % = 263.53 -> 264, 1252 × 7 % = 87.64 -> 88, so 352. Subtotal (before discounts) 1600 + 1299 = 2899,
  // discount 160 + 100 = 260, total 2899 − 260 + 352 = 2991.
  const figures = { subtotal: '€28.99', discount: '−€2.60', tax: '€3.52', 'tax-Standard DE 19%': '€2.64', 'tax-Reduced DE 7%': '€0.88', total: '€29.91' };
  await expectFigures('cart', figures);
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€29.91');
  await typeAmount(page, '30.00');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expectFigures('receipt', { ...figures, 'line-0-discount-0': '−€1.60', 'order-discount': '−€1.00', change: '€0.09' });
  await expect(receipt).toContainText('10% off');
  // The plugin's order.create 4: every discountMinor net, posted as a TALLY-DISCOUNT surcharge per line (mug 160 + 53,
  // coffee 47), and Vendure's own total is the receipt's, with no TALLY-ROUNDING bridge.
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  const orderId = sent[0].payload.clientOrderId;
  expect(sent.every((command) => command.version === 4 && command.payload.clientOrderId === orderId)).toBe(true);
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const onStore = async () => (await (await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { totalWithTax surcharges { sku description price } } } }',
      variables: { id: orderId },
    },
  })).json()).data.orders.items;
  await expect.poll(onStore, { timeout: 30_000 }).toEqual([{ totalWithTax: 2991, surcharges: [
    { sku: 'TALLY-DISCOUNT', description: 'POS discount', price: -213 }, { sku: 'TALLY-DISCOUNT', description: 'POS discount', price: -47 },
  ] }]);
  // A second cart: each discount's chip takes it off again, back to the undiscounted €9.52 (800 + 152).
  await receipt.getByTestId('new-sale').click();
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expectFigures('cart', { total: '€9.52' });
  await discount(() => lineAction(page, 'TALLY-MUG', 'discount'), 'Discount on Tally Fixture Mug', 'Percent', '10');
  await addOrderDiscount(page, 'Amount', '1.00');
  // 800 − 80 − 100 = 620, tax 117.8 -> 118: 738.
  await expectFigures('cart', { discount: '−€1.80', total: '€7.38' });
  await cart.getByTestId('line-discounts-TALLY-MUG').getByRole('button').click();
  // 800 − 100 = 700, tax 133: 833.
  await expectFigures('cart', { discount: '−€1.00', total: '€8.33' });
  await cart.getByTestId('order-discounts').getByRole('button').click();
  await expectFigures('cart', { subtotal: '€8.00', tax: '€1.52', total: '€9.52' });
  await expect(cart.getByTestId('cart-discount')).toHaveCount(0);
  await expect(cart.getByTestId('order-discounts')).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

async function startCouponSale(page: Page) {
  const sent: { id: string; payload: { clientOrderId: string; coupons: { code: string }[]; shipping?: { name: string; amountMinor: number }[] } }[] = [];
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() === 'POST') {
      sent.push(...route.request().postDataJSON().commands.filter(({ type }: { type: string }) => type === 'order.create'));
    }
    return route.continue();
  });
  await signIn(page);
  await openRegister(page);
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const headers = { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN };
  const admin = async (query: string, variables: Record<string, unknown>) => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, { headers, data: { query, variables } });
    expect(response.ok()).toBe(true);
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    return body.data;
  };
  const couponCode = `E2E${Date.now()}`;
  const code = couponCode.toLowerCase();
  const { createPromotion } = await admin(`mutation ($input: CreatePromotionInput!) {
    createPromotion(input: $input) { ... on Promotion { id couponCode } ... on ErrorResult { message } }
  }`, { input: {
    enabled: true, couponCode,
    translations: [{ languageCode: 'en', name: couponCode, description: '' }],
    conditions: [],
    actions: [{ code: 'order_percentage_discount', arguments: [{ name: 'discount', value: '10' }] }],
  } });
  expect(createPromotion.id, JSON.stringify(createPromotion)).toBeTruthy();
  const removePromotion = async () => {
    const { deletePromotion } = await admin('mutation ($id: ID!) { deletePromotion(id: $id) { result } }', { id: createPromotion.id });
    expect(deletePromotion.result).toBe('DELETED');
  };
  const storeOrders = async (clientOrderId: string) => (await admin(`query ($id: String!) {
    orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { totalWithTax couponCodes } }
  }`, { id: clientOrderId })).orders.items;
  return { sent, couponCode, code, removePromotion, storeOrders, admin };
}

test('a Vendure coupon code: priced by the store, paid, and recorded on the order', async ({ page }) => {
  const { sent, couponCode, code, removePromotion, storeOrders } = await startCouponSale(page);
  try {
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await addCoupon(page, couponCode);
    const cart = page.getByTestId('cart');
    await expect(cart.getByTestId(`cart-coupon-${code}`)).toHaveText('−€0.80');
    await expect(cart.getByTestId('cart-total')).toHaveText('€8.57');
    await checkout(page);
    await typeAmount(page, '10.00');
    await takePayment(page);
    await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
    const receipt = page.getByTestId('receipt');
    await expect(receipt.getByTestId(`receipt-coupon-${code}`)).toHaveText('−€0.80');
    await expect(receipt.getByTestId('receipt-total')).toHaveText('€8.57');
    await expect.poll(() => sent.length).toBeGreaterThan(0);
    const { clientOrderId, coupons } = sent[0].payload;
    expect(coupons).toHaveLength(1);
    expect(coupons[0].code).toBe(code);
    const onStore = () => storeOrders(clientOrderId);
    await expect.poll(onStore).toEqual([{ totalWithTax: 857, couponCodes: [couponCode] }]);
    expect(await cspViolations(page)).toEqual([]);
    expect(cspConsole).toEqual([]);
  } finally {
    await removePromotion();
  }
});

test('a Vendure coupon with a shipping charge: the store records both at the receipt\'s total', async ({ page }) => {
  const { sent, couponCode, code, removePromotion, admin } = await startCouponSale(page);
  try {
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await addCoupon(page, couponCode);
    const cart = page.getByTestId('cart');
    const form = cart.getByRole('group', { name: 'Add charge' });
    await cart.getByTestId('add-charge').click();
    await form.getByRole('button', { name: 'Shipping', exact: true }).click();
    await form.getByLabel(CHARGE_NAME_LABEL.Shipping, { exact: true }).fill('Courier');
    await form.getByLabel('Amount', { exact: true }).fill('5.00');
    await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
    await expect(form).toHaveCount(0);
    await expect(cart.getByTestId(`cart-coupon-${code}`)).toHaveText('−€0.80');
    await expect(cart.getByTestId('cart-shipping-0-amount')).toHaveText('€5.00');
    await expect(cart.getByTestId('cart-total')).toHaveText('€14.52');
    await checkout(page);
    await typeAmount(page, '20.00');
    await takePayment(page);
    await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
    const receipt = page.getByTestId('receipt');
    await expect(receipt.getByTestId(`receipt-coupon-${code}`)).toHaveText('−€0.80');
    await expect(receipt.getByTestId('receipt-shipping-0')).toHaveText('€5.00');
    await expect(receipt.getByTestId('receipt-total')).toHaveText('€14.52');
    await expect(receipt.getByTestId('receipt-change')).toHaveText('€5.48');
    await expect.poll(() => sent.length).toBeGreaterThan(0);
    const { clientOrderId, coupons, shipping } = sent[0].payload;
    expect(coupons).toHaveLength(1);
    expect(coupons[0].code).toBe(code);
    expect(shipping).toMatchObject([{ name: 'Courier', amountMinor: 500 }]);
    const onStore = async () => (await admin(`query ($id: String!) {
      orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { totalWithTax shippingWithTax couponCodes } }
    }`, { id: clientOrderId })).orders.items;
    await expect.poll(onStore, { timeout: 30_000 }).toEqual([{ totalWithTax: 1452, shippingWithTax: 595, couponCodes: [couponCode] }]);
    expect(await cspViolations(page)).toEqual([]);
    expect(cspConsole).toEqual([]);
  } finally {
    await removePromotion();
  }
});

test('a coupon the store refuses at send is reopened and recorded at the price paid', async ({ page }) => {
  const { sent, couponCode, code, removePromotion, storeOrders } = await startCouponSale(page);
  const results = new Map<string, CommandResult>();
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST' || !response.url().endsWith('/tally/v1/commands')) return;
    for (const result of ((await response.json().catch(() => ({}))).results ?? []) as CommandResult[]) results.set(result.id, result);
  });
  let deleted = false;
  try {
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await addCoupon(page, couponCode);
    const cart = page.getByTestId('cart');
    await expect(cart.getByTestId('cart-total')).toHaveText('€8.57');
    await checkout(page);
    await typeAmount(page, '10.00');
    await takePayment(page);
    await removePromotion();
    deleted = true;
    const tender = page.getByTestId('tender-pane');
    await tender.getByTestId('tender-complete').click();
    const receipt = page.getByTestId('receipt');
    await expect(receipt.getByTestId('receipt-total')).toHaveText('€8.57');
    await expect(receipt.getByTestId('receipt-change')).toHaveText('€1.43');
    await page.getByTestId('new-sale').click();
    await expect.poll(() => sent.length).toBeGreaterThan(0);
    expect(sent[0].payload.coupons).toHaveLength(1);
    expect(sent[0].payload.coupons[0].code).toBe(code);
    await expect.poll(() => results.get(sent[0].id)).toMatchObject({
      status: 'rejected', error: { code: 'coupon_invalid' },
    });

    await page.getByTestId('store-health-open').click();
    const panel = page.getByTestId('store-health-panel');
    await panel.getByTestId(/^store-health-attention-reopen-/).click();
    await expect(cart.getByTestId(`cart-coupon-${code}`)).toHaveText('−€0.80');
    await expect(cart.getByTestId('cart-total')).toHaveText('€8.57');
    await checkout(page);
    await expect(tender.getByTestId('tender-ledger').getByTestId(/^tender-leg-/).filter({ hasText: 'Cash' })).toBeVisible();
    await tender.getByTestId('tender-complete').click();
    await expect(receipt).toBeVisible();
    await expect(receipt.getByTestId('receipt-total')).toHaveText('€8.57');
    // The €1.43 was handed over with the first receipt; the reopened sale carries the cash applied.
    await expect(receipt.getByTestId('receipt-change')).toHaveText('€0.00');
    await expect(receipt.getByText(`coupon ${code} not accepted at send`, { exact: true })).toHaveCount(1);

    await expect.poll(() => sent.length).toBe(2);
    const { clientOrderId, coupons = [] } = sent[1].payload;
    expect(coupons).toEqual([]);
    await expect.poll(() => storeOrders(clientOrderId)).toEqual([{ totalWithTax: 857, couponCodes: [] }]);
    expect(await storeOrders(sent[0].payload.clientOrderId)).toEqual([]);
  } finally {
    if (!deleted) await removePromotion();
  }
});

/** Takes the discount's name out of a stored sale, as plugin 0.15.0 to 0.20.0 stored it (#1419). scripts/e2e.sh and smoke-web.sh name the compose project and the database. */
function storeWithoutDiscountName(clientOrderId: string) {
  const answer = execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-X', '-U', 'vendure', '-d', process.env.VENDURE_DB_NAME ?? 'vendure',
    '-v', 'ON_ERROR_STOP=1', '-v', `sale=${clientOrderId}`], {
    cwd: resolve(__dirname, '../../../dev/vendure-store'),
    encoding: 'utf8',
    input: `UPDATE order_line line SET adjustments = (SELECT jsonb_agg(entry - 'description')::text FROM jsonb_array_elements(line.adjustments::jsonb) entry)
      FROM "order" sale WHERE line."orderId" = sale.id AND sale."customFieldsTallyclientorderid" = :'sale' AND line.adjustments LIKE '%"description":%';`,
  });
  expect(answer.trim()).toBe('UPDATE 1');
}

test("coupon sales stored without and with the discount's name are listed, opened and refunded beside a plain sale (#1419)", async ({ page }) => {
  test.setTimeout(180_000);
  const { sent, couponCode, removePromotion, admin } = await startCouponSale(page);
  try {
    const sold: string[] = [];
    // Sells mugs for cash and answers the sale's id on the store, once it is there.
    const sell = async (mugs: number, total: string, coupon: boolean) => {
      for (let mug = 0; mug < mugs; mug++) await page.getByTestId('product-tile-Tally Fixture Mug').click();
      if (coupon) await addCoupon(page, couponCode);
      await expect(page.getByTestId('cart').getByTestId('cart-total')).toHaveText(total);
      await checkout(page);
      await typeAmount(page, '20.00');
      await takePayment(page);
      await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
      await page.getByTestId('receipt').getByTestId('new-sale').click();
      const next = () => sent.map(({ payload }) => payload.clientOrderId).find((id) => !sold.includes(id));
      await expect.poll(next).toBeTruthy();
      const clientOrderId = next()!;
      sold.push(clientOrderId);
      let id = '';
      await expect.poll(async () => {
        const { orders } = await admin('query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { id } } }', { id: clientOrderId });
        return id = orders.items[0]?.id ?? '';
      }, { timeout: 30_000 }).not.toBe('');
      return id;
    };
    // 2 × 800 − 10 % = 1440, tax 273.6 -> 274: 1714. One mug: 720 + 137 = 857.
    const old = await sell(2, '€17.14', true);
    const fresh = await sell(1, '€8.57', true);
    const plain = await sell(1, '€9.52', false);
    // Orders reads the store when it opens, so the old sale is made before that.
    storeWithoutDiscountName(sold[0]);

    await page.getByTestId('orders-open').click();
    await page.getByTestId('orders-scope-store').click();
    const panel = page.getByTestId('orders-panel');
    for (const id of [old, fresh, plain]) await expect(panel.getByTestId(`orders-row-${id}`)).toBeVisible({ timeout: 30_000 });

    const sheet = page.getByTestId('refund-sheet');
    const refundOneMug = async (id: string, total: string) => {
      await panel.getByTestId(`orders-row-${id}`).click();
      await expect(page.getByTestId('order-sheet')).toContainText(total);
      await sheet.getByTestId('refund-start').click();
      await sheet.getByTestId(/^refund-qty-/).first().fill('1');
      await sheet.getByTestId('refund-reason').fill('Damaged');
      await expect(sheet.getByTestId('refund-total')).toHaveText('Refund €8.57');
      await sheet.getByTestId('refund-submit').click();
      await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €8.57 to the original payment.');
    };
    await refundOneMug(old, '€17.14');
    await sheet.getByTestId('refund-start').click();
    await expect(sheet.getByTestId('refund-form')).toContainText('1 left to refund');
    await page.getByTestId('order-sheet-close').click();
    await refundOneMug(fresh, '€8.57');
    await expect(sheet.getByTestId('refund-start')).toHaveCount(0);
    expect(await cspViolations(page)).toEqual([]);
    expect(cspConsole).toEqual([]);
  } finally {
    await removePromotion();
  }
});

test("a closure waits for its session's orders: the Z notes them, the next session sells, and the closure goes after them", async ({ page }) => {
  // Offline, then both outboxes' backoffs, then the sends.
  test.setTimeout(180_000);
  // Offline: every command the till tries to send. Online: each command the store applied, in the order its answer came.
  const attempted: { type: string; sessionId: unknown }[] = [];
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    for (const { type, payload } of route.request().postDataJSON().commands as SentCommand[]) attempted.push({ type, sessionId: payload.sessionId });
    return route.abort();
  });
  const answers: SentCommand[][] = [];
  const results = new Map<string, CommandResult>();
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST' || !response.url().endsWith('/tally/v1/commands')) return;
    const at = answers.push([]) - 1;
    const sent: SentCommand[] = response.request().postDataJSON().commands;
    for (const result of ((await response.json().catch(() => ({}))).results ?? []) as CommandResult[]) results.set(result.id, result);
    answers[at] = sent.filter(({ id }) => results.get(id)?.status === 'applied');
  });
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  const tender = page.getByTestId('tender-pane');
  const cashSale = async () => {
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await checkout(page);
    await typeAmount(page, '9.52');
    await takePayment(page);
    await tender.getByTestId('tender-complete').click();
    await page.getByTestId('new-sale').click();
  };
  await openRegister(page, '100.00');
  await cashSale();
  await cashSale();
  await expect(page.getByTestId('sync-status')).toContainText('2 sales waiting to sync');
  // Counted exactly: €100.00 + 2 × €9.52.
  await openRegisterPanel(page);
  await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
  await page.getByTestId('register-count').getByTestId('count-amount').fill('119.04');
  await page.getByTestId('register-count').getByTestId('count-close').click();
  const sheet = page.getByTestId('closure-sheet');
  await expectClosureCash(page, 'Expected', '€119.04');
  await expect(page.getByTestId('closure-unsynced')).toHaveText('2 orders still syncing');
  await sheet.getByTestId('closure-print').click();
  expect(await page.frameLocator('#vendurepos-print').locator('p').allTextContents())
    .toEqual(expect.arrayContaining(['Cash expected €119.04', 'Cash variance €0.00', '2 orders still syncing']));
  await expect(page.getByTestId('register-closing-pending')).toHaveText('Closing — waiting for 2 orders');
  await sheet.getByTestId('closure-done').click();
  // The till opens its next session and sells at once, while the closure waits.
  await openRegister(page, '50.00');
  await cashSale();
  await expect(page.getByTestId('sync-status')).toContainText('3 sales waiting to sync');
  await expect(page.getByTestId('register-closing-pending')).toHaveText('Closing — waiting for 2 orders');
  const firstSession = attempted.find(({ type }) => type === 'register.session.open')!.sessionId;
  expect(attempted.filter(({ type, sessionId }) => type === 'order.create' && sessionId === firstSession).length).toBeGreaterThan(0);
  // Held in the till: the closure never went out while its orders could not.
  expect(attempted.filter(({ type }) => type === 'register.closure.submit')).toEqual([]);
  await page.unroute('**/tally/v1/commands');
  const applied = () => answers.flat();
  await expect(page.getByTestId('sync-status')).toHaveCount(0, { timeout: 120_000 });
  // Flushed as the orders drain, not at the end of the register outbox's backoff (by then 8 s or more).
  await expect.poll(() => applied().some(({ type }) => type === 'register.closure.submit'), { timeout: 3_000 }).toBe(true);
  const order = applied().map(({ type, payload }) => `${type}:${payload.sessionId === firstSession ? 1 : 2}`);
  const closureAt = order.indexOf('register.closure.submit:1');
  expect(order.filter((entry) => entry === 'order.create:1')).toHaveLength(2);
  expect(order.lastIndexOf('order.create:1')).toBeLessThan(closureAt);
  const closure = applied()[closureAt];
  expect(results.get(closure.id)!.register!.closure).toMatchObject({ expected: { cash: 11904 }, variance: { cash: 0 } });
  await expect(page.getByTestId('register-closing-pending')).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('a till update the store rejects shows in the header', async ({ page }) => {
  // The plugin's answer to a second open session on one register, for every register command; orders reach the store.
  await page.route('**/tally/v1/commands', (route) => {
    const commands: SentCommand[] = route.request().method() === 'POST' ? route.request().postDataJSON().commands : [];
    if (!commands.some(({ type }) => type.startsWith('register.'))) return route.continue();
    return route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ results: commands.map(({ id }) => ({
      id, status: 'rejected', error: { code: 'register_session_already_open', message: 'test refusal' },
    })) }) });
  });
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await expect(page.getByTestId('register-sync-notice')).toHaveCount(0);
  // The store refuses the open, so the session goes to conflict and the Register button never stays up: open by hand.
  const card = page.getByTestId('open-register-card');
  await card.getByTestId('open-register-amount').fill('100.00');
  await card.getByTestId('open-register-button').click();
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('register-sync-notice')).toHaveText('1 till update needs attention · The online store refused it, '
    + "and later till updates wait behind it. Ask the store owner to look at the sync log in this till's Settings.");
  await expect(page.getByTestId('register-drop-open')).toHaveCount(0);
  await expect(page.getByTestId('register-conflict')).toBeVisible();
  await expect(page.getByTestId('register-open-panel')).toHaveCount(0);
  // The notice sends the store owner to the sync log, which names the store's refusal.
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByTestId('settings-open').click();
  await page.getByTestId('settings-section-sync-log').click();
  const log = page.getByTestId('sync-log');
  await expect(log.getByTestId('sync-log-entry').filter({ hasText: 'register_session_already_open' }).first())
    .toContainText('status=rejected');
  await expect(log.getByTestId('sync-log-entry').filter({ hasText: 'register_session_already_open' }).first())
    .toContainText('error=test refusal');
  await page.getByTestId('sync-log-copy').click();
  await expect(page.getByTestId('sync-log-copied')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('errorCode=register_session_already_open');
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('with the till clock an hour ahead of the store, opening the register asks first, then opens (#1493)', async ({ page }) => {
  await page.clock.install({ time: new Date(Date.now() + 3_600_000) });
  const commands: SentCommand[] = [];
  const results = new Map<string, CommandResult>();
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/tally/v1/commands')) commands.push(...request.postDataJSON().commands);
  });
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST' || !response.url().endsWith('/tally/v1/commands')) return;
    for (const result of ((await response.json().catch(() => ({}))).results ?? []) as CommandResult[]) results.set(result.id, result);
  });
  const opening = () => commands.find(({ type }) => type === 'register.session.open');
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  const card = page.getByTestId('open-register-card');
  const open = card.getByTestId('open-register-button');
  await card.getByTestId('open-register-amount').fill('100.00');
  await open.click();
  await expect(card).toContainText(/This device's clock shows .* but the online store's shows /);
  await expect(open).toHaveText('Open anyway');
  expect(opening()).toBeUndefined();
  // The card ignores a press within 500 ms of asking (TallyUI's CONFIRM_PRESS_GUARD_MS), read from the page's clock.
  await page.clock.fastForward(1_000);
  await open.click();
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('register-open-panel')).toBeVisible();
  await expect.poll(() => results.get(opening()?.id ?? '')?.status, { timeout: 30_000 }).toBe('applied');
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('a manager drops a refused till update at the store, and the till sends what waited behind it (#1102)', async ({ page }) => {
  const milkResults: CommandResult[] = [];
  await page.route('**/tally/v1/commands', async (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const body = route.request().postDataJSON();
    const commands: SentCommand[] = body.commands;
    const forward = commands.filter(({ type, payload }) => type !== 'register.movement.record' || payload.reason !== 'Float top-up');
    let forwarded: CommandResult[] = [];
    if (forward.length) {
      const response = await route.fetch({ postData: { ...body, commands: forward } });
      forwarded = (await response.json()).results;
      for (const result of forwarded) {
        const command = forward.find(({ id }) => id === result.id);
        if (command?.type === 'register.movement.record' && command.payload.reason === 'Milk') milkResults.push(result);
      }
    }
    const results = commands.map(({ id, type, payload }) => type === 'register.movement.record' && payload.reason === 'Float top-up'
      ? { id, status: 'rejected', error: { code: 'invalid_payload', message: 'test refusal' } }
      : forwarded.find(result => result.id === id));
    return route.fulfill({ json: { results } });
  });

  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  const card = page.getByTestId('open-register-card');
  await card.getByTestId('open-register-amount').fill('100.00');
  await card.getByTestId('open-register-button').click();
  await expect(card).toHaveCount(0);

  const panel = page.getByTestId('register-panel');
  const notice = page.getByTestId('register-sync-notice');
  for (const [type, amount, reason] of [['paid-in', '10.00', 'Float top-up'], ['paid-out', '2.00', 'Milk']]) {
    await openRegisterPanel(page);
    await panel.getByTestId(`register-panel-${type}`).click();
    const sheet = page.getByTestId('movement-sheet');
    await sheet.getByTestId('movement-amount').fill(amount);
    await sheet.getByTestId('movement-reason').fill(reason);
    await sheet.getByTestId('movement-confirm').click();
    await expect(sheet).toHaveCount(0);
    await panel.getByTestId('register-panel-dismiss').click();
    if (type === 'paid-in') {
      await expect(notice).toContainText('1 till update needs attention');
      await expect(page.getByTestId('register-drop-open')).toBeVisible();
    }
  }
  expect(milkResults).toHaveLength(0);

  await page.route('**/tally/v1/register-approvals', route => route.fulfill({ status: 403, json: { code: 'approval_forbidden' } }));
  await page.getByTestId('register-drop-open').click();
  const row = page.getByTestId(/^drop-row-/);
  await expect(row).toContainText('Cash paid in or out');
  await expect(row).toContainText('invalid_payload');
  await expect(row).toContainText('Amount €10.00');
  await page.getByTestId('drop-username').fill(USERNAME);
  await page.getByTestId('drop-password').fill(PASSWORD);
  await page.getByTestId('drop-confirm').click();
  await expect(page.getByTestId('drop-error')).toHaveText("This user can't approve dropping till updates.");
  await expect(notice).toBeVisible();
  await page.unroute('**/tally/v1/register-approvals');

  await page.getByTestId('drop-username').fill(USERNAME);
  await page.getByTestId('drop-password').fill(PASSWORD);
  await page.getByTestId('drop-confirm').click();
  await expect(page.getByTestId('drop-done')).toContainText('1 till update dropped');
  await page.getByTestId('drop-close').click();
  await expect(notice).toHaveCount(0);
  await expect.poll(() => milkResults.map(result => result.status)).toEqual(['applied']);
  await page.unroute('**/tally/v1/commands');
});

test('Settings › Customer display mints a pairing code on the dev store', async ({ page }) => {
  // superadmin holds TallyPosPairDisplay (dev/vendure-store), and the plugin's /info advertises the display.
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await page.getByTestId('settings-open').click();
  await page.getByTestId('settings-section-customer-display').click();
  // Web only: the display page's URL for this store (session.url is the sign-in field, as the header shows above).
  const displayUrl = `${new URL(page.url()).origin}/display?store=${encodeURIComponent(STORE_URL)}`;
  await expect(page.getByTestId('display-url')).toHaveText(displayUrl);
  await expect(page.getByTestId('pairing-code')).toHaveCount(0);
  // The display device id (never the register id) the till sends as X-Tally-Device-Id, for the admin reset.
  const deviceId = await page.evaluate(() => localStorage.getItem('vendurepos.display_device_id'));
  expect(deviceId).toMatch(/^[0-9a-f-]{36}$/i);
  await expect(page.getByTestId('display-device-id')).toHaveText(deviceId!);
  await page.screenshot({ path: test.info().outputPath('11-settings-customer-display-vendurepos.png') });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.getByTestId('display-url-copy').click();
  await expect(page.getByTestId('display-url-copied')).toBeVisible();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(displayUrl);
  const popupOpened = page.waitForEvent('popup');
  await page.getByTestId('display-url-open').click();
  const popup = await popupOpened;
  expect(popup.url()).toContain('/display?store=');
  await popup.close();
  const mint = page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith('/tally/v1/displays/codes'));
  await page.getByTestId('pairing-start').click();
  const minted = await mint;
  expect(minted.ok()).toBe(true);
  expect(minted.request().headers()['x-tally-device-id']).toBe(deviceId);
  // The plugin's code is 6 random digits (packages/vendure-plugin/src/service/display-signalling.service.ts).
  await expect(page.getByTestId('pairing-code')).toHaveText(/^\d{6}$/);
  // The device key is a credential: it exists by now and is not on the page. Only a boolean leaves the page.
  expect(await page.evaluate(() => {
    const entry = Object.keys(localStorage).find((k) => k.startsWith('vendurepos.display_device_key:'));
    const value = entry === undefined ? null : localStorage.getItem(entry);
    return !!value && !document.body.innerText.includes(value);
  })).toBe(true);
  // Closing Settings cancels the pairing, so the code is not showing when the section opens again.
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('pairing-code')).toHaveCount(0);
  await page.getByTestId('settings-open').click();
  await page.getByTestId('settings-section-customer-display').click();
  await expect(page.getByTestId('pairing-start')).toBeVisible();
  await expect(page.getByTestId('pairing-code')).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test("a customer display pairs on a second page, shows the till's cart, and a forget sends it back to pairing", async ({ browser, page }) => {
  test.setTimeout(120_000);
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  // Its own context, so its own storage: the display has no session and never sees the till's. The rewrite below serves
  // the page from Playwright, not from the loopback server, so Chrome's Local Network Access needs the grant to reach the store.
  const displayContext = await browser.newContext({ permissions: ['local-network-access'] });
  await twoStepCheckout(displayContext);
  try {
    // CI's `expo serve` 404s deep links into this single-output export, so the test does the host's rewrite for /display.
    await displayContext.route((url) => url.pathname === '/display', async (route) => {
      await route.fulfill({ response: await route.fetch({ url: new URL('/', route.request().url()).href }) });
    });
    const display = await displayContext.newPage();
    await display.goto(`/display?store=${encodeURIComponent(STORE_URL)}`);
    // ?store= only prefills the field: no code entry until Continue.
    await expect(display.getByTestId('display-store-url')).toHaveValue(STORE_URL);
    await expect(display.getByTestId('display-store-continue')).toBeVisible();
    await expect(display.getByTestId('display-store-title')).toHaveText('Customer display');
    await expect(display.getByTestId('display-store-continue')).toHaveText('Continue');
    await expect(display).toHaveTitle('Customer display');
    await expect(display.getByTestId('display-code')).toHaveCount(0);
    await display.getByTestId('display-store-continue').click();
    await expect(display.getByTestId('display-code')).toBeVisible();
    await expect(display.getByTestId('display-change-store')).toHaveText('Change store');

    await page.getByTestId('settings-open').click();
    await page.getByTestId('settings-section-customer-display').click();
    await page.getByTestId('pairing-start').click();
    const code = page.getByTestId('pairing-code');
    await expect(code).toHaveText(/^\d{6}$/);
    await display.getByTestId('display-code').fill((await code.textContent())!);
    await display.getByTestId('display-name').fill('Counter display');
    await display.getByTestId('display-pair').click();
    const displayCheck = display.getByTestId('display-check-code');
    await expect(displayCheck).toHaveText(/\S/);
    // TallyUI 6.24.0 (39e59ba): the till no longer shows the check code; the cashier types the one the display shows.
    const claim = page.locator('[data-testid^="claim-"]');
    await expect(claim).toHaveCount(1);
    const claimId = (await claim.getAttribute('data-testid'))!.slice('claim-'.length);
    const checkCode = (await displayCheck.textContent())!;
    await expect(page.getByTestId(`confirm-${claimId}`)).toBeDisabled();
    await expect(page.getByTestId(`claim-${claimId}`)).not.toContainText(checkCode);
    await page.getByTestId(`check-input-${claimId}`).fill(checkCode);
    await page.getByTestId(`confirm-${claimId}`).click();
    await expect(display.getByTestId('customer-display-idle')).toBeVisible({ timeout: 30_000 });
    // Paired, the page is the screen alone: not the pairing component's own paired view with its badge.
    await expect(display.getByTestId('display-paired')).toHaveCount(0);

    await page.getByTestId('settings-back').click();
    await openAllProducts(page);
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    const cart = display.getByTestId('customer-display-cart');
    await expect(cart).toContainText('Tally Fixture Mug', { timeout: 30_000 });
    // The display shows only what the till sends, and the till sends no cashier (Front desk ruling 4).
    expect(await display.locator('body').innerText()).not.toContain(USERNAME);

    await page.getByTestId('settings-open').click();
    await page.getByTestId('settings-section-customer-display').click();
    const state = page.locator('[data-testid^="display-state-"]');
    await expect(state).toHaveCount(1);
    const displayId = (await state.getAttribute('data-testid'))!.slice('display-state-'.length);
    await page.getByTestId(`display-menu-${displayId}`).click();
    await page.getByTestId(`forget-${displayId}`).click();
    await page.getByTestId(`forget-confirm-${displayId}`).click();
    // A forgotten display's token is refused, so it is back at pairing (Front desk ruling 5).
    await expect(display.getByTestId('display-code')).toBeVisible({ timeout: 30_000 });
    await expect(display.getByTestId('customer-display-cart')).toHaveCount(0);
  } finally {
    await displayContext.unrouteAll({ behavior: 'ignoreErrors' });
    await displayContext.close();
  }
  await expectCspMeta(page);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('the sync status shows a sale waiting and retrying, then a store without the plugin, and clears once sent', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await openRegister(page);
  const cashSale = async () => {
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await checkout(page);
    const tender = page.getByTestId('tender-pane');
    await takePayment(page);
    await tender.getByTestId('tender-complete').click();
    await page.getByTestId('new-sale').click();
  };
  await page.route('**/tally/v1/commands', (route) => {
    const commands: SentCommand[] = route.request().method() === 'POST' ? route.request().postDataJSON().commands : [];
    if (!commands.some(({ type }) => type === 'order.create')) return route.continue();
    return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
  });
  await cashSale();
  await expect(page.getByTestId('sync-status')).toContainText('1 sale waiting to sync');
  await expect(page.getByTestId('sync-status')).toContainText('Retrying in');
  await expect(page.getByTestId('orders-notice')).toHaveCount(0);
  await page.unroute('**/tally/v1/commands');
  await expect(page.getByTestId('sync-status')).toHaveCount(0, { timeout: 30_000 });
  await page.route('**/tally/v1/commands', (route) => {
    const commands: SentCommand[] = route.request().method() === 'POST' ? route.request().postDataJSON().commands : [];
    if (!commands.some(({ type }) => type === 'order.create')) return route.continue();
    return route.fulfill({ status: 404, body: 'Not Found' });
  });
  await cashSale();
  await expect(page.getByTestId('sync-status')).toContainText("1 sale waiting to sync · Sales aren't reaching the online store.", { timeout: 30_000 });
  await expect(page.getByTestId('sync-status')).toContainText("This till couldn't find the VendurePOS plugin on the online store.");
  await expect(page.getByTestId('orders-notice')).toHaveCount(0);
  await page.unroute('**/tally/v1/commands');
  await expect(page.getByTestId('sync-status')).toHaveCount(0, { timeout: 60_000 });
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

// Below WIDE_MIN_WIDTH Products and Cart are tabs (vendurepos #70): an add confirms in place and never switches tab.
test.describe('on a narrow screen', () => {
  test.use({ viewport: { width: 360, height: 780 } });
  // dev/vendure-store/README.md: TALLY-MUG is 2000000000015 in the "barcode" custom field.
  const MUG_BARCODE = '2000000000015';

  async function signInWithBarcodes(page: Page) {
    await page.goto('/');
    await page.getByTestId('sign-in-url').fill(STORE_URL);
    await page.getByTestId('sign-in-email').fill(USERNAME);
    await page.getByTestId('sign-in-password').fill(PASSWORD);
    await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
    await page.getByTestId('sign-in-barcode_field').fill('barcode');
    await page.getByTestId('sign-in-submit').click();
    // The till opens on the category tiles (1.5a); the narrow grid renders only what's in view, so a grid is waited for
    // by its first tile by name rather than the mug.
    await expect(page.getByTestId('category-tile-all').or(page.getByTestId('product-tile-Canvas Apron')).first()).toBeVisible();
  }

  /** A scan typed key by key, for a text field whose own handling of the keys is under test: the listener leaves it be. */
  async function typedScan(page: Page, code: string) {
    await page.keyboard.type(code, { delay: 5 });
    await page.keyboard.press('Enter');
  }

  test('a scan on the Cart tab adds in place and lights up the line; an unknown code says so on Cart', async ({ page }) => {
    await signInWithBarcodes(page);
    const cartTab = page.getByTestId('tab-cart');
    const cart = page.getByTestId('cart');
    const lineHighlight = cart.getByTestId('cart-line-highlight-TALLY-MUG');
    await cartTab.click();
    await expect(cartTab).toHaveAttribute('aria-selected', 'true');
    await expect(cart).toBeVisible();
    // No field has the focus: the Products search is hidden with its tab.
    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('INPUT');
    await wedgeScan(page, MUG_BARCODE);
    await expect(lineHighlight).toBeVisible();
    await expect(cartTab).toHaveAccessibleName('Cart (1) · €9.52');
    await expect(cart.getByTestId('cart-line-TALLY-MUG')).toContainText('€8.00');
    await expect(lineHighlight).toHaveCount(0);
    // Still the Cart tab.
    await expect(cart).toBeVisible();
    await expect(page.getByTestId('product-tile-Tally Fixture Mug')).toBeHidden();
    await expect(page.getByTestId('tab-cart-highlight')).toHaveCount(0);
    await wedgeScan(page, '9999999999999');
    await expect(page.getByTestId('scan-not-found')).toHaveText('No products match "9999999999999".');
    await expect(cart).toBeVisible();
    await expect(cartTab).toHaveAccessibleName('Cart (1) · €9.52');
    await page.getByTestId('tab-products').click();
    await expect(page.getByTestId('tab-products')).toHaveAttribute('aria-selected', 'true');
  });

  test('a scan on the Products tab adds once and lights up the Cart tab; 12 then Enter in a field adds nothing', async ({ page }) => {
    await signInWithBarcodes(page);
    const mug = page.getByTestId('product-tile-Tally Fixture Mug');
    const cartTab = page.getByTestId('tab-cart');
    const highlight = page.getByTestId('tab-cart-highlight');
    const search = page.getByPlaceholder('Search products');
    // Into the focused search field the field's own Enter looks the code up; the listener leaves it be, so one add.
    await expect(search).toBeFocused();
    await typedScan(page, MUG_BARCODE);
    await expect(highlight).toBeVisible();
    await expect(cartTab).toHaveAccessibleName('Cart (1) · €9.52');
    await expect(search).toHaveValue('');
    await expect(highlight).toHaveCount(0);
    // The cart's quantity is a keypad behind a tap, with no text field, so the typist's 12 then Enter goes into the search (which a
    // submit blurred: React Native's blurOnSubmit).
    await search.click();
    await page.keyboard.type('12');
    await page.keyboard.press('Enter');
    await expect(search).toHaveValue('12');
    // With 30 products, the narrow list renders only what's in view, so filter to the mug.
    await search.fill('Tally Fixture Mug');
    await mug.click();
    await expect(cartTab).toHaveAccessibleName('Cart (2) · €19.04');
    await expect(highlight).toHaveCount(0);
    // Off the field, the listener takes the scan, and its Enter doesn't press the tile the click left focused.
    await wedgeScan(page, MUG_BARCODE);
    await expect(highlight).toBeVisible();
    await expect(cartTab).toHaveAccessibleName('Cart (3) · €28.56');
    await expect(mug).toBeVisible();
    await cartTab.click();
    await expect(cartTab).toHaveAttribute('aria-selected', 'true');
    await expect(page.getByTestId('cart').getByTestId('cart-total')).toHaveText('€28.56');
  });

  // A scan is intent to sell (Front desk, 2026-09-30): it closes the Orders panel, adds, and shows the line lit up. The
  // wide run overrides this describe's viewport to share its helpers.
  for (const width of [360, 1280]) {
    test(`a scan with the Orders panel open closes it and lights up the cart line (${width} px wide)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 780 });
      await signInWithBarcodes(page);
      const panel = page.getByTestId('orders-panel');
      const cart = page.getByTestId('cart');
      // On the Products tab when narrow: the scan switches to Cart because the cashier must see the line.
      if (width < 768) await page.getByTestId('register-bar-menu').click();
      await page.getByTestId('orders-open').click();
      await expect(panel).toBeVisible();
      await wedgeScan(page, MUG_BARCODE);
      await expect(cart.getByTestId('cart-line-highlight-TALLY-MUG')).toBeVisible();
      await expect(panel).toHaveCount(0);
      await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
      await expect(page.getByTestId('tab-cart-highlight')).toHaveCount(0);
      // An unknown code closes it too, and says so.
      if (width < 768) await page.getByTestId('register-bar-menu').click();
      await page.getByTestId('orders-open').click();
      await expect(panel).toBeVisible();
      await wedgeScan(page, '9999999999999');
      await expect(page.getByTestId('scan-not-found')).toHaveText('No products match "9999999999999".');
      await expect(panel).toHaveCount(0);
      await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
    });
  }

  // Front desk, 2026-09-30 (docs/scan-policy.md): with the Register panel open a scan closes it and adds, as for the
  // Orders panel; an unknown code closes it too, so its notice shows.
  for (const width of [360, 1280]) {
    test(`a scan with the Register panel open closes it and lights up the cart line (${width} px wide)`, async ({ page }) => {
      await page.setViewportSize({ width, height: 780 });
      await signInWithBarcodes(page);
      const panel = page.getByTestId('register-panel');
      const cart = page.getByTestId('cart');
      if (width < 768) await page.getByTestId('tab-cart').click();
      await openRegister(page);
      if (width < 768) await page.getByTestId('tab-products').click();
      await openRegisterPanel(page);
      await expect(panel).toBeVisible();
      await wedgeScan(page, MUG_BARCODE);
      await expect(cart.getByTestId('cart-line-highlight-TALLY-MUG')).toBeVisible();
      await expect(panel).toHaveCount(0);
      await expect(page.getByTestId('tab-cart-highlight')).toHaveCount(0);
      await openRegisterPanel(page);
      await expect(panel).toBeVisible();
      await wedgeScan(page, '9999999999999');
      await expect(page.getByTestId('scan-not-found')).toHaveText('No products match "9999999999999".');
      await expect(panel).toHaveCount(0);
      await expect(cart.getByTestId('cart-line-TALLY-MUG')).toContainText('€8.00');
    });
  }

  test('a scan with a paid-in sheet open: into a field it is typing, off the fields it closes the sheet and adds', async ({ page }) => {
    await signInWithBarcodes(page);
    const cartTab = page.getByTestId('tab-cart');
    const cart = page.getByTestId('cart');
    const panel = page.getByTestId('register-panel');
    const sheet = page.getByTestId('movement-sheet');
    await cartTab.click();
    await openRegister(page);
    await openRegisterPanel(page);
    const paidIn = panel.getByTestId('register-panel-paid-in');
    await waitForBoxSettled(paidIn, "Expected the register panel's Paid in to keep the same box for three consecutive reads");
    await paidIn.click();
    await expect(sheet).toBeVisible();
    // Into the reason field the keys are the field's: nothing is added.
    await sheet.getByTestId('movement-reason').click();
    await typedScan(page, MUG_BARCODE);
    await expect(sheet.getByTestId('movement-reason')).toHaveValue(MUG_BARCODE);
    await expect(sheet).toBeVisible();
    await expect(cartTab).toHaveAccessibleName('Cart (0) · €0.00');
    // Off the fields, the scan closes the sheet and the panel, and adds.
    await sheet.getByText('Paid in').click();
    expect(await page.evaluate(() => document.activeElement?.tagName)).not.toBe('INPUT');
    await wedgeScan(page, MUG_BARCODE);
    await expect(cart.getByTestId('cart-line-highlight-TALLY-MUG')).toBeVisible();
    await expect(sheet).toHaveCount(0);
    await expect(panel).toHaveCount(0);
    await expect(cartTab).toHaveAccessibleName('Cart (1) · €9.52');
    // Closed for good: the panel opens again without it.
    await openRegisterPanel(page);
    await expect(panel).toBeVisible();
    await expect(sheet).toHaveCount(0);
  });

  test('a scan while the register is counting adds nothing and says to finish closing', async ({ page }) => {
    await signInWithBarcodes(page);
    const cartTab = page.getByTestId('tab-cart');
    await cartTab.click();
    await openRegister(page);
    await wedgeScan(page, MUG_BARCODE);
    await expect(cartTab).toHaveAccessibleName('Cart (1) · €9.52');
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
    await expect(page.getByTestId('register-count')).toBeVisible();
    // Off the count's fields, so the listener takes the scan.
    await page.getByTestId('register-bar-name').click();
    await wedgeScan(page, MUG_BARCODE);
    await expect(page.getByTestId('scan-finish-closing')).toHaveText('Finish closing the register before scanning.');
    await expect(cartTab).toHaveAccessibleName('Cart (1) · €9.52');
    await expect(page.getByTestId('register-count')).toBeVisible();
  });

  // Front desk, 2026-09-30: a barcode landing in a cash-counted or tendered field is a money error, so a scanner burst
  // into a money field is a scan; typed digits stay typing.
  test('a scan into the counted cash leaves the count as it was and says to finish closing; typed 1-2-0 is 120', async ({ page }) => {
    await signInWithBarcodes(page);
    const cartTab = page.getByTestId('tab-cart');
    await cartTab.click();
    await openRegister(page);
    await wedgeScan(page, MUG_BARCODE);
    await expect(cartTab).toHaveAccessibleName('Cart (1) · €9.52');
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
    const counted = page.getByTestId('register-count').getByTestId('count-amount');
    const finishClosing = page.getByTestId('scan-finish-closing');
    // A cashier's 1, 2, 0 then Enter is typing, and no scan.
    await counted.click();
    await page.keyboard.type('120', { delay: 150 });
    await page.keyboard.press('Enter');
    await expect(counted).toHaveValue('120');
    await expect(finishClosing).toHaveCount(0);
    await expect(page.getByTestId('scan-not-found')).toHaveCount(0);
    // A 12-digit burst is a scan: the count keeps its value. That code is in no catalogue, so the unknown-code row applies.
    // The typed Enter blurred the field (react-native-web's blurOnSubmit), so focus it again.
    await counted.click();
    await wedgeScan(page, '400638133393');
    await expect(page.getByTestId('scan-not-found')).toBeVisible();
    await expect(counted).toHaveValue('120');
    // A catalogue code gets the counting row's notice, and still leaves the count alone.
    await counted.click();
    await wedgeScan(page, MUG_BARCODE);
    await expect(finishClosing).toHaveText('Finish closing the register before scanning.');
    await expect(counted).toHaveValue('120');
    await expect(cartTab).toHaveAccessibleName('Cart (1) · €9.52');
  });

  // PR #86 review: not even a scan's first key may reach a money field, whose onChangeText a later restore can't undo.
  test('a scan into the counted cash leaves the tile counts as they were', async ({ page }) => {
    await signInWithBarcodes(page);
    await page.getByTestId('tab-cart').click();
    await openRegister(page);
    await wedgeScan(page, MUG_BARCODE);
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
    const counted = page.getByTestId('register-count').getByTestId('count-amount');
    // TallyUI 4.0.0 folds the denomination tiles under the count's Denominations row.
    await page.getByTestId('register-count').getByTestId('count-denominations').click();
    const fiveTile = page.getByTestId('den-tile-500');
    await fiveTile.click();
    await fiveTile.click();
    await expect(counted).toHaveValue('10.00');
    await expect(page.getByTestId('den-count-500')).toHaveText('2');
    await counted.click();
    await wedgeScan(page, MUG_BARCODE);
    await expect(page.getByTestId('scan-finish-closing')).toBeVisible();
    await expect(counted).toHaveValue('10.00');
    await expect(page.getByTestId('den-count-500')).toHaveText('2');
    await fiveTile.click();
    await expect(counted).toHaveValue('15.00');
  });

  test('a scan at a cleared cash entry adds no payment: back to the cart, and the mug is added', async ({ page }) => {
    await signInWithBarcodes(page);
    const cartTab = page.getByTestId('tab-cart');
    const tender = page.getByTestId('tender-pane');
    await cartTab.click();
    await openRegister(page);
    await wedgeScan(page, MUG_BARCODE);
    await checkout(page);
    await page.getByTestId('tender-keypad-key-clear').click();
    await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€0.00');
    await tender.getByTestId('tender-balance').click();
    await wedgeScan(page, MUG_BARCODE);
    await expect(tender).toHaveCount(0);
    await expect(cartTab).toHaveAccessibleName('Cart (2) · €19.04');
    await expect(page.getByTestId('scan-finish-sale')).toHaveCount(0);
  });

  // A scan is never silent: over the Z sheet its notice is on top (a trial click's hit test passes), clear of the unsynced note.
  test('a scan while the Z sheet shows adds nothing and says so over the sheet', async ({ page }) => {
    await signInWithBarcodes(page);
    await page.route('**/tally/v1/commands', (route) => route.request().method() === 'POST' ? route.abort() : route.continue());
    const cartTab = page.getByTestId('tab-cart');
    await cartTab.click();
    await openRegister(page);
    await wedgeScan(page, MUG_BARCODE);
    await checkout(page);
    await typeAmount(page, '9.52');
    await takePayment(page);
    await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
    await page.getByTestId('new-sale').click();
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
    await page.getByTestId('register-count').getByTestId('count-amount').fill('109.52');
    await page.getByTestId('register-count').getByTestId('count-close').click();
    await expect(page.getByTestId('closure-unsynced')).toHaveText('1 order still syncing');
    // Off the count's field, into the sheet, so the listener takes the scan.
    await page.getByTestId('closure-title').click();
    await wedgeScan(page, MUG_BARCODE);
    const notice = page.getByTestId('scan-finish-closing');
    await expect(notice).toHaveText('Finish closing the register before scanning.');
    await notice.click({ trial: true, timeout: 5_000 });
    const [note, box] = [await page.getByTestId('closure-unsynced').boundingBox(), await notice.boundingBox()];
    expect(box!.y).toBeGreaterThan(note!.y + note!.height);
    await expect(cartTab).toHaveAccessibleName('Cart (0) · €0.00');
    await wedgeScan(page, '9999999999999');
    await page.getByTestId('scan-not-found').click({ trial: true, timeout: 5_000 });
  });

  // Front desk, 2026-09-30: a scan at a tender with nothing entered goes back to the cart and adds; with a payment it
  // changes nothing and says so; at the receipt it starts the next sale. An unknown code never leaves the stage.
  test('a scan at a tender or the receipt adds to the cart, unless a payment is entered', async ({ page }) => {
    await signInWithBarcodes(page);
    // The store can't be reached for orders, so the completed sale stays counted as waiting.
    await page.route('**/tally/v1/commands', (route) => route.request().method() === 'POST' ? route.abort() : route.continue());
    const cartTab = page.getByTestId('tab-cart');
    const cart = page.getByTestId('cart');
    const tender = page.getByTestId('tender-pane');
    const receipt = page.getByTestId('receipt');
    const lineHighlight = cart.getByTestId('cart-line-highlight-TALLY-MUG');
    await cartTab.click();
    await wedgeScan(page, MUG_BARCODE);
    await expect(cartTab).toHaveAccessibleName('Cart (1) · €9.52');
    await expect(lineHighlight).toHaveCount(0);
    // The scan above added with no session open; Pay waits for the register.
    await openRegister(page);
    // Nothing entered: back to the cart, one more mug, its line lit up.
    await checkout(page);
    await expect(tender).toBeVisible();
    await wedgeScan(page, MUG_BARCODE);
    await expect(lineHighlight).toBeVisible();
    await expect(tender).toHaveCount(0);
    await expect(cartTab).toHaveAccessibleName('Cart (2) · €19.04');
    await expect(cart.getByTestId('cart-line-TALLY-MUG')).toContainText('€16.00');
    // A cash amount entered: the tender, its amount and the cart stay as they are.
    await checkout(page);
    await typeAmount(page, '20.00');
    await expect(tender.getByTestId('tender-entry-hint')).toContainText('€0.96');
    // Off the keypad, so the scan's Enter does not press a key.
    await tender.getByTestId('tender-balance').click();
    await wedgeScan(page, MUG_BARCODE);
    await expect(page.getByTestId('scan-finish-sale')).toHaveText('Finish this sale before scanning the next item.');
    await expect(tender).toBeVisible();
    await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€20.00');
    await expect(tender.getByTestId('tender-balance')).toHaveText('€19.04');
    await expect(page.getByTestId('phone-tab-bar')).toHaveCount(0);
    await takePayment(page);
    await tender.getByTestId('tender-complete').click();
    await expect(receipt).toBeVisible();
    await expect(page.getByTestId('scan-finish-sale')).toHaveCount(0);
    await expect(page.getByTestId('sync-status')).toContainText('1 sale waiting to sync');
    // An unknown code at the receipt only says so.
    await wedgeScan(page, '9999999999999');
    await expect(page.getByTestId('scan-not-found')).toHaveText('No products match "9999999999999".');
    await expect(receipt).toBeVisible();
    // The mug starts the next sale, at quantity 1 and lit up; the stored order is still waiting.
    await wedgeScan(page, MUG_BARCODE);
    await expect(lineHighlight).toBeVisible();
    await expect(receipt).toHaveCount(0);
    await expect(cartTab).toHaveAccessibleName('Cart (1) · €9.52');
    await expect(cart.locator(CART_LINES)).toHaveCount(1);
    await expect(page.getByTestId('scan-not-found')).toHaveCount(0);
    await expect(page.getByTestId('sync-status')).toContainText('1 sale waiting to sync');
  });

  test('Products and Cart are tabs: the Cart tab carries the count and total, and tax reads as a breakdown', async ({ page }) => {
    await page.goto('/');
    await page.getByTestId('sign-in-url').fill(STORE_URL);
    await page.getByTestId('sign-in-email').fill(USERNAME);
    await page.getByTestId('sign-in-password').fill(PASSWORD);
    await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
    await page.getByTestId('sign-in-submit').click();
    const mug = page.getByTestId('product-tile-Tally Fixture Mug');
    const cart = page.getByTestId('cart');
    const cartTab = page.getByTestId('tab-cart');
    const highlight = page.getByTestId('tab-cart-highlight');
    // With 30 products, the narrow list renders only what's in view, so filter to the mug.
    await page.getByPlaceholder('Search products').fill('Tally Fixture Mug');
    await expect(mug).toBeVisible();
    // The register opens from the Cart tab, where Pay waits for it; the header's Register button needs no tab.
    await cartTab.click();
    await openRegister(page);
    await page.getByTestId('tab-products').click();
    await expect(page.getByTestId('tab-products')).toHaveText('Products');
    await expect(cartTab).toHaveAccessibleName('Cart (0) · €0.00');
    await expect(cart).toBeHidden();
    // The mug is €8.00 plus Standard 19 %: €9.52.
    await mug.click();
    await expect(highlight).toBeVisible();
    await expect(cartTab).toHaveAccessibleName('Cart (1) · €9.52');
    await expect(highlight).toHaveCount(0);
    await expect(mug).toBeVisible();
    await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeHidden();
    await mug.click();
    await expect(cartTab).toHaveAccessibleName('Cart (2) · €19.04');
    await expect(mug).toBeVisible();
    await cartTab.click();
    await expect(cartTab).toHaveAttribute('aria-selected', 'true');
    await expect(mug).toBeHidden();
    await expect(cart.locator(CART_LINES)).toHaveCount(1);
    await expect(cart.getByTestId('cart-line-TALLY-MUG')).toContainText('€16.00');
    await expect(cart.getByTestId('cart-total')).toHaveText('€19.04');
    // Tax first, then its rates under it.
    const taxRows = /^(Tax|incl\. .+)$/;
    await expect(cart.getByText(taxRows)).toHaveText(['Tax', 'incl. Standard DE 19%']);
    await expect(cart.getByTestId('cart-tax')).toHaveText('€3.04');
    await expect(cart.getByTestId('cart-tax-Standard DE 19%')).toHaveText('€3.04');
    await checkout(page);
    const tender = page.getByTestId('tender-pane');
    await typeAmount(page, '20.00');
    await takePayment(page);
    await tender.getByTestId('tender-complete').click();
    const receipt = page.getByTestId('receipt');
    await expect(receipt.getByTestId('receipt-total')).toHaveText('€19.04');
    await expect(receipt.getByText(taxRows)).toHaveText(['Tax', 'incl. Standard DE 19%']);
    await expect(receipt.getByTestId('receipt-tax-Standard DE 19%')).toHaveText('€3.04');
    await expect(receipt.getByTestId('receipt-change')).toHaveText('€0.96');
    expect(await cspViolations(page)).toEqual([]);
    expect(cspConsole).toEqual([]);
  });
});

test('a price change made in Vendure reaches the open till without a reload', async ({ page }) => {
  test.setTimeout(5 * 60_000);
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await openAllProducts(page);
  const tile = page.getByTestId('product-tile-Tally Fixture Mug');
  await expect(tile).toBeVisible();
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const headers = { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN };
  const response = await page.request.post(`${STORE_URL}/admin-api`, {
    headers,
    data: { query: '{ productVariants(options: { filter: { sku: { eq: "TALLY-MUG" } } }) { items { id price } } }' },
  });
  expect(response.ok()).toBe(true);
  const original = await response.json();
  expect(original.errors).toBeUndefined();
  expect(original.data.productVariants.items).toHaveLength(1);
  const { id, price }: {
    id: string; price: number;
  } = original.data.productVariants.items[0];
  // ProductPrice uses Intl currency formatting with the browser's runtime locale.
  const [oldPrice, newPrice] = await page.evaluate((amount) => {
    const formatter = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'EUR' });
    return [formatter.format(amount / 100), formatter.format((amount + 100) / 100)];
  }, price);
  await expect(tile).toContainText(oldPrice);
  // TallyUI's price reconcile does one pass 60 s after sync starts (lib/catalogue.ts PRICE_RECONCILE_START_DELAY_MS), then waits 24 h.
  // Changing the price after that pass leaves the 60 s re-pull as the only path, which is what a later change in the day relies on.
  await page.waitForTimeout(75_000);
  const query = 'mutation ($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id price } }';
  try {
    const updated = await page.request.post(`${STORE_URL}/admin-api`, {
      headers,
      data: { query, variables: { input: [{ id, price: price + 100 }] } },
    });
    expect(updated.ok()).toBe(true);
    const result = await updated.json();
    expect(result.errors).toBeUndefined();
    expect(result.data.updateProductVariants).toEqual([{ id, price: price + 100 }]);
    // The catalogue re-pulls every 60 s (lib/catalogue.ts RESYNC_INTERVAL_MS), so a price change shows within about a minute.
    await expect(tile).toContainText(newPrice, { timeout: 150_000 });
  } finally {
    const restored = await page.request.post(`${STORE_URL}/admin-api`, {
      headers,
      data: { query, variables: { input: [{ id, price }] } },
    });
    expect(restored.ok()).toBe(true);
    const result = await restored.json();
    expect(result.errors).toBeUndefined();
    expect(result.data.updateProductVariants).toEqual([{ id, price }]);
  }
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('Sync now pulls a price change made in Vendure at once, and the header says when the till last synced', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  // The 60 s re-pull and the price reconcile's 60 s first pass start with the sync: everything below must land before them.
  const started = Date.now();
  await openAllProducts(page);
  const tile = page.getByTestId('product-tile-Tally Fixture Mug');
  await expect(tile).toBeVisible();
  await expect(page.getByTestId('last-synced')).toHaveText(/^Last synced \d/);
  await expect(page.getByTestId('sync-now')).toHaveText('Sync now');
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const headers = { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN };
  const response = await page.request.post(`${STORE_URL}/admin-api`, {
    headers,
    data: { query: '{ productVariants(options: { filter: { sku: { eq: "TALLY-MUG" } } }) { items { id price } } }' },
  });
  expect(response.ok()).toBe(true);
  const original = await response.json();
  expect(original.errors).toBeUndefined();
  expect(original.data.productVariants.items).toHaveLength(1);
  const { id, price }: {
    id: string; price: number;
  } = original.data.productVariants.items[0];
  // ProductPrice uses Intl currency formatting with the browser's runtime locale.
  const [oldPrice, newPrice] = await page.evaluate((amount) => {
    const formatter = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'EUR' });
    return [formatter.format(amount / 100), formatter.format((amount + 100) / 100)];
  }, price);
  await expect(tile).toContainText(oldPrice);
  const query = 'mutation ($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id price } }';
  try {
    const updated = await page.request.post(`${STORE_URL}/admin-api`, {
      headers,
      data: { query, variables: { input: [{ id, price: price + 100 }] } },
    });
    expect(updated.ok()).toBe(true);
    const result = await updated.json();
    expect(result.errors).toBeUndefined();
    expect(result.data.updateProductVariants).toEqual([{ id, price: price + 100 }]);
    await page.getByTestId('sync-now').click();
    await expect(tile).toContainText(newPrice, { timeout: 20_000 });
    expect(Date.now() - started).toBeLessThan(55_000);
    await expect(page.getByTestId('sync-now')).toBeEnabled();
  } finally {
    const restored = await page.request.post(`${STORE_URL}/admin-api`, {
      headers,
      data: { query, variables: { input: [{ id, price }] } },
    });
    expect(restored.ok()).toBe(true);
    const result = await restored.json();
    expect(result.errors).toBeUndefined();
    expect(result.data.updateProductVariants).toEqual([{ id, price }]);
  }
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test("Store health's Variants and Products cover the whole dev store once the catalogue has synced", async ({ page }) => {
  await signIn(page);
  await openAllProducts(page);
  await expect(page.getByTestId('product-tile-Tally Fixture Mug')).toBeVisible();
  await expect(page.getByTestId('last-synced')).toHaveText(/^Last synced \d/);
  await openRegister(page);
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-coverage-products')).toHaveAttribute('aria-valuenow', '100');
  await expect(page.getByTestId('store-health-coverage-variants')).toHaveAttribute('aria-valuenow', '100');
  const onDevice = await page.getByTestId('store-health-count-variants').textContent();
  expect(onDevice).toMatch(/^\d+$/);
  await expect(page.getByTestId('store-health-server-variants')).toHaveText(onDevice!);
});

// waitForCatalogueSynced waits for this locator to vanish; hold the products query so it is seen to match first (#1137).
test('the catalogue status row says "Syncing catalogue…" while the products query is held, and not once it is released', async ({ page }) => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/admin-api', async (route) => {
    const body = route.request().postData() ?? '';
    if (route.request().method() === 'POST' && (body.includes('products(') || body.includes('productVariants('))) await held;
    return route.continue();
  });
  await signIn(page);
  await expect(catalogueSyncing(page)).toHaveCount(1);
  release();
  await expect(catalogueSyncing(page)).toHaveCount(0, { timeout: 45_000 });
  await page.unroute('**/admin-api');
  await openAllProducts(page);
  await expect(page.getByText('Tally Fixture Mug', { exact: true }).first()).toBeVisible();
});

test('a stock change made in Vendure shows on the open till when it comes back to the foreground or online', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  const stockResponse = page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url().endsWith('/admin-api') && (response.request().postData() ?? '').includes('VariantStock'));
  await page.getByTestId('sign-in-submit').click();
  await openAllProducts(page);
  const tile = page.getByTestId('product-tile-Travel Tumbler');
  // The In Stock pill is on by default and would hide the tile once it sells out; this test watches the tile itself.
  await page.getByTestId('filter-chip-inStock').click();
  await expect(tile).toContainText('In Stock');
  const initialStock = await stockResponse;
  expect(initialStock.ok()).toBe(true);
  expect((await initialStock.json()).errors).toBeUndefined();
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const headers = { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN };
  const response = await page.request.post(`${STORE_URL}/admin-api`, {
    headers,
    data: { query: '{ productVariants(options: { filter: { sku: { eq: "DRK-TUMBLER" } } }) { items { id stockLevels { stockLocationId stockOnHand } } } }' },
  });
  expect(response.ok()).toBe(true);
  const original = await response.json();
  expect(original.errors).toBeUndefined();
  expect(original.data.productVariants.items).toHaveLength(1);
  const { id, stockLevels }: {
    id: string; stockLevels: { stockLocationId: string; stockOnHand: number }[];
  } = original.data.productVariants.items[0];
  const query = 'mutation ($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }';
  try {
    const updated = await page.request.post(`${STORE_URL}/admin-api`, {
      headers,
      data: { query, variables: { input: [{ id, stockLevels: stockLevels.map((level) => ({ ...level, stockOnHand: 0 })) }] } },
    });
    expect(updated.ok()).toBe(true);
    expect((await updated.json()).errors).toBeUndefined();
    await page.waitForTimeout(5_000);
    await expect(tile).toContainText('In Stock');
    await page.evaluate(() => {
      let state = 'hidden';
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
      document.dispatchEvent(new Event('visibilitychange'));
      state = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await expect(tile).toContainText('Out of Stock', { timeout: 20_000 });
    const restored = await page.request.post(`${STORE_URL}/admin-api`, {
      headers,
      data: { query, variables: { input: [{ id, stockLevels }] } },
    });
    expect(restored.ok()).toBe(true);
    expect((await restored.json()).errors).toBeUndefined();
    await page.waitForTimeout(5_000);
    await expect(tile).toContainText('Out of Stock');
    await page.context().setOffline(true);
    await page.context().setOffline(false);
    await expect(tile).toContainText('In Stock', { timeout: 20_000 });
  } finally {
    await page.context().setOffline(false);
    const restored = await page.request.post(`${STORE_URL}/admin-api`, {
      headers,
      data: { query, variables: { input: [{ id, stockLevels }] } },
    });
    expect(restored.ok()).toBe(true);
    expect((await restored.json()).errors).toBeUndefined();
  }
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('signing in again in place keeps the cart and sells with the new session', async ({ page }) => {
  test.setTimeout(4 * 60_000);
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const logout = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { query: 'mutation { logout { success } }' },
  });
  expect((await logout.json()).data.logout.success).toBe(true);
  await expect(page.getByTestId('sign-in-again')).toBeVisible({ timeout: 150_000 });
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await page.getByTestId('sign-in-again-password').fill(PASSWORD);
  await page.getByTestId('sign-in-again-submit').click();
  await expect(page.getByTestId('sign-in-again')).toHaveCount(0, { timeout: 30_000 });
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await page.getByTestId('new-sale').click();
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await expect(page.getByTestId('orders-panel').getByTestId(/^order-row-/).first()).toHaveText(/· Synced$/, { timeout: 60_000 });
  await page.getByTestId('orders-open').click();
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

/** #836: serves every /tally/v1/info read with `storeEpoch` replaced; the returned setter changes it, as a demo reset's reset.sh does. */
async function serveStoreEpoch(page: Page, initial: string): Promise<(next: string) => void> {
  let current = initial;
  await page.route('**/tally/v1/info', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    await route.fulfill({ response, json: { ...body, storeEpoch: current } });
  });
  return (next) => { current = next; };
}

/** Store health's waiting count, sales and till updates together, is 0: nothing on this till is unsent. */
async function expectNothingWaiting(page: Page) {
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-panel')).toBeVisible();
  await expect(page.getByTestId('store-health-waiting')).toHaveText('0', { timeout: 30_000 });
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-panel')).toHaveCount(0);
}

/**
 * Just after a reload the sale can appear between press down and press up, and the press is lost (#1521).
 * #699: a press that lands while `sign-out` is briefly disabled (the till's lock flips as the Sale mounts) is most likely dropped by RN-web; press again only until the till shows it is signing out.
 */
async function signOutOfTill(page: Page) {
  const signOut = page.getByTestId('sign-out');
  await expect(async () => {
    if (!(await signOut.isVisible())) await page.getByTestId('register-bar-cashier').click({ timeout: 2_000 });
    await expect(signOut).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await expect(signOut).toBeEnabled();
  await expect(async () => {
    if (await signOut.isVisible()) await signOut.click({ timeout: 2_000 });
    await expect(page.getByTestId('signing-out').or(page.getByTestId('sign-in-submit'))).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
}

async function signInAfterSignOut(page: Page) {
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
}

test('a password sign-in saves the cashier on this device with their name and no token, and Another account prefills the store', async ({ page }) => {
  await signIn(page);
  const signedIn = page.getByTestId('signed-in-store');
  await expect(signedIn).toHaveText(`Signed in to ${STORE_URL}`);
  await expect.poll(() => page.evaluate(() => {
    const raw = localStorage.getItem('vendurepos.cashiers') ?? '{}';
    const places: Record<string, { email: string; name?: string }[]> = JSON.parse(raw);
    const entries = Object.values(places).flat();
    const { token } = JSON.parse(localStorage.getItem('vendurepos.session')!);
    return {
      cashiers: entries.map(({ email, name }) => ({ email, name })),
      containsToken: raw.includes(token),
      secretKeys: entries.flatMap(entry => Object.keys(entry).filter(key => ['password', 'token', 'apiKey'].includes(key))),
    };
  })).toEqual({ cashiers: [{ email: USERNAME, name: 'Super Admin' }], containsToken: false, secretKeys: [] });

  await openRegister(page);
  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByTestId('sign-in-url')).toHaveValue(STORE_URL);
  await expect(page.getByTestId('sign-in-channel_token')).toHaveValue(CHANNEL_TOKEN);
  await expect(page.getByTestId('sign-in-email')).toHaveValue('');
  await expect(page.getByTestId('sign-in-password')).toHaveValue('');
  await signInAfterSignOut(page);
  await expect(signedIn).toHaveText(`Signed in to ${STORE_URL}`);
});

test('a sale another cashier parked cannot be resumed from Orders: it waits for them', async ({ page }) => {
  test.setTimeout(4 * 60_000);
  const admin = await superadmin(page);
  const { activeChannel } = await admin('query { activeChannel { id } }');
  const suffix = Date.now();
  const { createRole: role } = await admin('mutation ($input: CreateRoleInput!) { createRole(input: $input) { id } }', {
    input: {
      code: `e2e-orders-resume-${suffix}`, description: 'E2E orders resume',
      permissions: ['TallyPosSell', 'ReadCatalog', 'ReadSettings', 'ReadCustomer'], channelIds: [activeChannel.id],
    },
  });
  const email = `resume-cashier-${suffix}@e2e.example`;
  const password = 'resume-cashier-password';
  await admin('mutation ($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }', {
    input: { firstName: 'Resume', lastName: 'Cashier', emailAddress: email, password, roleIds: [role.id] },
  });
  let refused: string | undefined;
  const refuse = async (route: Route) => {
    const commands: { id: string; type: string; payload: { clientOrderId: string } }[] = route.request().method() === 'POST' ? route.request().postDataJSON().commands : [];
    const sale = commands[0];
    if (refused || commands.length !== 1 || sale.type !== 'order.create') return route.continue();
    refused = sale.payload.clientOrderId;
    await route.fulfill({ status: 200, json: { results: [{ id: sale.id, status: 'rejected',
      error: { code: 'total_mismatch', message: "The order total does not match the store's" } }] } });
    await page.unroute('**/tally/v1/commands', refuse);
  };

  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.route('**/tally/v1/commands', refuse);
  await lineAction(page, 'TALLY-MUG', 'discount');
  const group = page.getByTestId('cart').getByRole('group', { name: 'Discount on Tally Fixture Mug' });
  await group.getByRole('button', { name: 'Percent' }).click();
  await group.getByLabel('Discount value').fill('100');
  await group.getByRole('button', { name: 'Apply' }).click();
  await expect(group).toHaveCount(0);
  await checkout(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect.poll(() => refused).toBeTruthy();
  const orderId = refused!;
  await page.getByTestId('new-sale').click();
  const panel = page.getByTestId('orders-panel');
  const mug = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await panel.getByTestId(`order-${orderId}-reopen`).click();
  await expect(mug).toBeVisible();

  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByTestId('sign-in-url')).toHaveValue(STORE_URL);
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await panel.getByTestId(`order-${orderId}-resume`).click();
  await expect(page.getByTestId('open-sale-error')).toHaveText('Another cashier parked this sale. It waits in their Parked sales until they sign in again.');
  await expect(mug).toHaveCount(0);
  await expect(page.getByTestId('parked-open')).toHaveText('Park');

  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('hand-to-0').click();
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByTestId('sign-in-email')).toHaveValue(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await panel.getByTestId(`order-${orderId}-resume`).click();
  await expect(mug).toBeVisible();
});

async function createSecondCashier(page: Page) {
  const admin = await superadmin(page);
  const { activeChannel } = await admin('query { activeChannel { id } }');
  const suffix = Date.now();
  const { createRole: role } = await admin('mutation ($input: CreateRoleInput!) { createRole(input: $input) { id } }', {
    input: {
      code: `e2e-second-cashier-${suffix}`, description: 'E2E second cashier',
      permissions: ['TallyPosSell', 'ReadCatalog', 'ReadSettings', 'ReadCustomer'], channelIds: [activeChannel.id],
    },
  });
  const email = `second-cashier-${suffix}@e2e.example`;
  const password = 'second-cashier-password';
  await admin('mutation ($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }', {
    input: { firstName: 'Second', lastName: 'Cashier', emailAddress: email, password, roleIds: [role.id] },
  });
  return { email, password };
}

test('a sale parked on a hand-over waits for the cashier who parked it: the next cashier does not see it, and it is back when the till is handed back', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const { email, password } = await createSecondCashier(page);

  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();

  await expect(page.getByTestId('sign-in-url')).toHaveValue(STORE_URL);
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openCashierSheet(page);
  await expect(page.getByTestId('hand-to-0')).toContainText('Super Admin');
  await expect(page.getByTestId('hand-to-0-open-carts')).toHaveText('1 open cart');
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await expect(page.locator(CART_LINES)).toHaveCount(0);

  await page.getByTestId('hand-to-0').click();
  await expect(page.getByTestId('switch-confirm-title')).toHaveText('Hand the till to Super Admin?');
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByTestId('sign-in-email')).toHaveValue(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
});

test('a sale open at sign-out waits for its own cashier: the next one to sign in starts with an empty cart', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const { email, password } = await createSecondCashier(page);

  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  // The cart writes its live draft asynchronously. Without this wait the test could pass with the sale dropped or not yet saved.
  await page.waitForTimeout(1500);

  await signOutOfTill(page);
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openCashierSheet(page);
  await expect(page.getByTestId('hand-to-0')).toContainText('Super Admin');
  await expect(page.getByTestId('hand-to-0-open-carts')).toHaveText('1 open cart');
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await expect(page.locator(CART_LINES)).toHaveCount(0);
});

test('a cart left when the till stopped without signing out waits for its own cashier (#1187)', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const { email, password } = await createSecondCashier(page);
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  // The cart writes its live draft asynchronously. Without this wait the test could pass with the sale dropped or not yet saved.
  await page.waitForTimeout(1500);
  await page.evaluate(() => localStorage.removeItem('vendurepos.session'));
  await page.reload();

  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openCashierSheet(page);
  await expect(page.getByTestId('hand-to-0-open-carts')).toHaveText('1 open cart');
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  // The restore at mount is asynchronous.
  await page.waitForTimeout(1500);
  await expect(page.locator(CART_LINES)).toHaveCount(0);
});

test('the same cashier gets their cart back after the till stopped without signing out (#1187)', async ({ page }) => {
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  // The cart writes its live draft asynchronously. Without this wait the test could pass with the sale dropped or not yet saved.
  await page.waitForTimeout(1500);
  await page.evaluate(() => localStorage.removeItem('vendurepos.session'));
  await page.reload();

  await signInAfterSignOut(page);
  await expect(page.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
});

test('a double tap on Sign out on the receipt signs out once (#1188)', async ({ page }) => {
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await sellOneMug(page);
  let logouts = 0;
  page.on('request', sent => {
    if (sent.method() === 'POST' && sent.url().endsWith('/admin-api') &&
        sent.postData()?.includes('mutation { logout { success } }')) logouts++;
  });
  await page.getByTestId('register-bar-cashier').click();
  const signOut = page.getByTestId('sign-out');
  await expect(signOut).toBeEnabled();
  await signOut.evaluate((element: HTMLElement) => { element.click(); element.click(); });
  await expect(page.getByTestId('sign-in-submit')).toBeVisible();
  expect(logouts).toBe(1);
});

async function expectSaleWaitsForSuperAdmin(page: Page, second: { email: string; password: string }) {
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(second.email);
  await page.getByTestId('sign-in-password').fill(second.password);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openCashierSheet(page);
  await expect(page.getByTestId('hand-to-0')).toContainText('Super Admin');
  await expect(page.getByTestId('hand-to-0-open-carts')).toHaveText('1 open cart');
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await expect(page.locator(CART_LINES)).toHaveCount(0);
}

async function scanAndClick(page: Page, testId: string) {
  const button = page.getByTestId(testId);
  await expect(button).toBeEnabled();
  // The scan and the press must land in the same browser task, before the new sale renders.
  await button.evaluate((element: HTMLElement) => {
    for (const key of [...'DRK-TUMBLER', 'Enter']) {
      const init = { key, bubbles: true, cancelable: true };
      document.body.dispatchEvent(new KeyboardEvent('keydown', init));
      document.body.dispatchEvent(new KeyboardEvent('keyup', init));
    }
    element.click();
  });
}

async function handBackAndResumeScannedSale(page: Page) {
  await page.getByTestId('hand-to-0').click();
  await expect(page.getByTestId('switch-confirm-title')).toHaveText('Hand the till to Super Admin?');
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByTestId('sign-in-email')).toHaveValue(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  await page.getByTestId('parked-open').click();
  await page.locator('[data-testid^="parked-resume-"]').click();
  await expect(page.getByTestId('cart-line-DRK-TUMBLER')).toBeVisible();
  await expect(page.locator(CART_LINES)).toHaveCount(1);
}

test('Sign out during a resume that waits on the store leaves the sale parked for its own cashier (#1188)', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const second = await createSecondCashier(page);
  const { couponCode, code } = await startCouponSale(page);
  let release!: () => void;
  try {
    const released = new Promise<void>((resolve) => { release = resolve; });
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await addCoupon(page, couponCode);
    const cart = page.getByTestId('cart');
    await expect(cart.getByTestId(`cart-coupon-${code}`)).toHaveText('−€0.80');
    const parked = page.getByTestId('parked-open');
    await parked.click();
    await parkSale(page);
    await expect(parked).toHaveText('Parked (1)');

    let held: ReturnType<Route['request']> | undefined;
    const settled = new Promise<void>((resolve) => {
      const onSettled = (request: ReturnType<Route['request']>) => {
        if (request === held) resolve();
      };
      page.on('requestfinished', onSettled);
      page.on('requestfailed', onSettled);
    });
    await page.route('**/tally/v1/coupons/price', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      held = route.request();
      await released;
      try {
        await route.continue();
      } catch (error) {
        if (!route.request().failure()) throw error;
      }
    });
    await parked.click();
    await page.locator('[data-testid^="parked-resume-"]').click();
    await expect.poll(() => held).toBeDefined();
    await dismissParkedSales(page);
    await page.getByTestId('register-bar-cashier').click();
    const signOut = page.getByTestId('sign-out');
    await expect(signOut).toBeDisabled();
    await expect(signOut).toBeEnabled({ timeout: 15_000 });
    await signOut.click();
    await expect(page.getByTestId('sign-in-submit')).toBeVisible();
    // Sign out finished while the store still had the request.
    expect(held!.failure()).toBeNull();
    release();
    await settled;
    await expectSaleWaitsForSuperAdmin(page, second);
  } finally {
    release();
    const admin = await superadmin(page);
    const { promotions } = await admin(`query ($code: String!) {
      promotions(options: { filter: { couponCode: { eq: $code } } }) { items { id } }
    }`, { code: couponCode });
    const { deletePromotion } = await admin('mutation ($id: ID!) { deletePromotion(id: $id) { result } }', { id: promotions.items[0].id });
    expect(deletePromotion.result).toBe('DELETED');
  }
});

test('Sign out in the same moment as a scan on the receipt keeps the scanned sale for its own cashier (#1188)', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const second = await createSecondCashier(page);
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await sellOneMug(page);
  await page.getByTestId('register-bar-cashier').click();
  await scanAndClick(page, 'sign-out');
  await expect(page.getByTestId('sign-in-submit')).toBeVisible();
  await expectSaleWaitsForSuperAdmin(page, second);
  await handBackAndResumeScannedSale(page);
});

test('Handing the till over in the same moment as a scan into an empty cart keeps the scanned sale for its own cashier (#1223)', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const second = await createSecondCashier(page);
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('hand-over').click();
  await scanAndClick(page, 'switch-confirm-confirm');
  await expect(page.getByTestId('sign-in-url')).toHaveValue(STORE_URL);
  await expectSaleWaitsForSuperAdmin(page, second);
  await handBackAndResumeScannedSale(page);
});

test("a manager hands another cashier's parked sale to the cashier signed in", async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const { email, password } = await createSecondCashier(page);

  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();

  await expect(page.getByTestId('sign-in-url')).toHaveValue(STORE_URL);
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await expect(page.getByTestId('parked-others-open')).toHaveText('Other cashiers (1)');
  await page.getByTestId('parked-others-open').click();
  await expect(page.getByTestId(/^other-parked-.*-by$/)).toContainText(USERNAME);
  await page.getByTestId(/^other-parked-.*-take-over$/).click();
  await page.getByTestId('takeover-username').fill(email);
  await page.getByTestId('takeover-password').fill(password);
  await page.getByTestId('takeover-confirm').click();
  await expect(page.getByTestId('takeover-error')).toHaveText("This user can't approve taking over a parked sale.");
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await page.getByTestId('takeover-username').fill(USERNAME);
  await page.getByTestId('takeover-password').fill(PASSWORD);
  await page.getByTestId('takeover-confirm').click();
  await expect(page.getByTestId('parked-sales')).toBeVisible();
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  await expect(page.getByTestId('parked-others-open')).toHaveCount(0);
});

test('a take-over the store already recorded for someone else changes nothing on this till', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const { email, password } = await createSecondCashier(page);

  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();

  await expect(page.getByTestId('sign-in-url')).toHaveValue(STORE_URL);
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await page.getByTestId('parked-others-open').click();
  await page.getByTestId(/^other-parked-.*-take-over$/).click();
  await page.route('**/tally/v1/register-approvals', route => route.fulfill({ status: 409, json: {
    code: 'takeover_recorded', message: 'x', data: { takenBy: 'someone@e2e.example', approvedByName: 'Other Manager', takenAt: '2026-12-17T10:00:00.000Z' },
  } }));
  await page.getByTestId('takeover-username').fill(USERNAME);
  await page.getByTestId('takeover-password').fill(PASSWORD);
  await page.getByTestId('takeover-confirm').click();
  await expect(page.getByTestId('takeover-recorded')).toContainText('someone@e2e.example');
  await expect(page.getByTestId('takeover-recorded')).toContainText('Other Manager');
  await page.getByTestId('other-parked-close').click();
  await expect(page.getByTestId('parked-others-open')).toHaveText('Other cashiers (1)');
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
});

test('a 200 for another taker does not move the sale', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const { email, password } = await createSecondCashier(page);

  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();

  await expect(page.getByTestId('sign-in-url')).toHaveValue(STORE_URL);
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await page.getByTestId('parked-others-open').click();
  await page.getByTestId(/^other-parked-.*-take-over$/).click();
  await page.route('**/tally/v1/register-approvals', route => route.fulfill({ status: 200, json: { takeover: {
    ...route.request().postDataJSON().parkedSale, takenBy: 'someone@e2e.example', approvedBy: '1', approvedByName: 'Super Admin', takenAt: new Date().toISOString(),
  } } }));
  await page.getByTestId('takeover-username').fill(USERNAME);
  await page.getByTestId('takeover-password').fill(PASSWORD);
  await page.getByTestId('takeover-confirm').click();
  await expect(page.getByTestId('takeover-error')).toHaveText('The store recorded a different take-over. Nothing changed on this till.');
  await page.getByTestId('other-parked-close').click();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
});

test('a cashier who signs back in with their email in another case still finds the sale they parked', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const admin = await superadmin(page);
  const { activeChannel } = await admin('query { activeChannel { id } }');
  const suffix = Date.now();
  const { createRole: role } = await admin('mutation ($input: CreateRoleInput!) { createRole(input: $input) { id } }', {
    input: {
      code: `e2e-email-case-${suffix}`, description: 'E2E email case',
      permissions: ['TallyPosSell', 'ReadCatalog', 'ReadSettings', 'ReadCustomer'], channelIds: [activeChannel.id],
    },
  });
  const email = `case-cashier-${suffix}@e2e.example`;
  const password = 'case-cashier-password';
  await admin('mutation ($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }', {
    input: { firstName: 'Case', lastName: 'Cashier', emailAddress: email, password, roleIds: [role.id] },
  });

  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(`Case-Cashier-${suffix}@E2E.example`);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();

  await expect(page.getByTestId('sign-in-url')).toHaveValue(STORE_URL);
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
});

test('#1102: opening the register records its session under the store epoch the till was served', async ({ page }) => {
  await serveStoreEpoch(page, 'e2e-epoch-1');
  await signIn(page);
  await openRegister(page);
  const maps = await page.evaluate(() => Object.keys(localStorage)
    .filter(key => key.startsWith('vendurepos.session_epochs:'))
    .map(key => Object.entries(JSON.parse(localStorage.getItem(key)!))));
  expect(maps).toHaveLength(1);
  expect(maps[0]).toEqual([[expect.stringMatching(/.+/), 'e2e-epoch-1']]);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test("a till signs in clean after the store's epoch changes: its old orders are gone and one line says the till refreshed", async ({ page }) => {
  const setEpoch = await serveStoreEpoch(page, 'e2e-epoch-1');
  await signIn(page);
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await page.getByTestId('new-sale').click();
  const panel = page.getByTestId('orders-panel');
  const rows = panel.getByTestId(/^order-row-/);
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await expect(rows.first()).toHaveText(/· Synced$/, { timeout: 60_000 });
  await page.getByTestId('orders-open').click();
  await expectNothingWaiting(page);
  const notice = page.getByTestId('store-epoch-notice');
  await expect(notice).toHaveCount(0);

  await signOutOfTill(page);
  setEpoch('e2e-epoch-2');
  await signInAfterSignOut(page);
  await expect(notice).toHaveText('The store changed since this till last signed in, so the till refreshed its copy of the store.');
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await expect(panel).toBeVisible();
  await expect(rows).toHaveCount(0);

  const violations = await cspViolations(page);
  await page.reload();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await expect(notice).toHaveCount(0);
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await expect(panel).toBeVisible();
  await expect(rows).toHaveCount(0);
  expect([...violations, ...await cspViolations(page)]).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('with a sale waiting to send, a changed epoch signs in with the count and keeps the sale; once it reaches the store the next sign-in refreshes the till', async ({ page }) => {
  test.setTimeout(4 * 60_000);
  const setEpoch = await serveStoreEpoch(page, 'e2e-epoch-1');
  await signIn(page);
  await openRegister(page);
  await expectNothingWaiting(page);
  const sent: { type: string; payload: { clientOrderId: string } }[] = [];
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() !== 'POST') return route.continue();
    const creates = route.request().postDataJSON().commands.filter(({ type }: { type: string }) => type === 'order.create');
    if (creates.length === 0) return route.continue();
    sent.push(...creates);
    return route.abort();
  });
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await page.getByTestId('new-sale').click();
  const syncStatus = page.getByTestId('sync-status');
  await expect(syncStatus).toContainText('1 sale waiting to sync');
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  const orderId = sent[0].payload.clientOrderId;

  await signOutOfTill(page);
  setEpoch('e2e-epoch-2');
  await signInAfterSignOut(page);
  const notice = page.getByTestId('store-epoch-notice');
  await expect(notice).toHaveText('The store changed since this till last signed in. 1 record on this till still needs sending or attention; the till refreshes at the first sign-in after it is settled.');
  await expect(syncStatus).toContainText('1 sale waiting to sync');
  const panel = page.getByTestId('orders-panel');
  const rows = panel.getByTestId(/^order-row-/);
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await expect(rows).toHaveCount(1);
  await page.getByTestId('orders-open').click();
  await page.unroute('**/tally/v1/commands');
  await expect(syncStatus).toHaveCount(0, { timeout: 30_000 });
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const created = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { totalWithTax } } }',
      variables: { id: orderId },
    },
  });
  expect((await created.json()).data.orders.items).toHaveLength(1);

  await signOutOfTill(page);
  await signInAfterSignOut(page);
  await expect(notice).toHaveText('The store changed since this till last signed in, so the till refreshed its copy of the store.');
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await expect(panel).toBeVisible();
  await expect(rows).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('signing in again in place on a changed store epoch is refused; signing out and in refreshes the till', async ({ page }) => {
  test.setTimeout(4 * 60_000);
  const setEpoch = await serveStoreEpoch(page, 'e2e-epoch-1');
  await signIn(page);
  await openRegister(page);
  await expectNothingWaiting(page);
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const logout = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}` },
    data: { query: 'mutation { logout { success } }' },
  });
  expect((await logout.json()).data.logout.success).toBe(true);
  const signInAgain = page.getByTestId('sign-in-again');
  await expect(signInAgain).toBeVisible({ timeout: 150_000 });
  setEpoch('e2e-epoch-2');
  await page.getByTestId('sign-in-again-password').fill(PASSWORD);
  await page.getByTestId('sign-in-again-submit').click();
  await expect(page.getByTestId('sign-in-again-error')).toHaveText('The store changed since this till signed in. Sign out, then sign in again; anything still needing sending or attention stays on this till.');
  await expect(signInAgain).toBeVisible();
  await signOutOfTill(page);
  await signInAfterSignOut(page);
  await expect(page.getByTestId('store-epoch-notice')).toHaveText('The store changed since this till last signed in, so the till refreshed its copy of the store.');
  await expect(signInAgain).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('the customer sheet edits a billing field on the dev store and keeps every other address field', async ({ page }) => {
  test.setTimeout(4 * 60_000);
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await openRegister(page);
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const headers = { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN };
  const admin = async (query: string, variables: Record<string, unknown>) => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, { headers, data: { query, variables } });
    expect(response.ok()).toBe(true);
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    return body.data;
  };
  const email = `till-address-${Date.now()}-${Math.random().toString(36).slice(2)}@example.com`;
  const billing = { fullName: 'Till Address', company: 'Till Works', streetLine1: '1 Havnegade', streetLine2: 'Floor 2', city: 'Copenhagen',
    province: 'Hovedstaden', postalCode: '1058', countryCode: 'DK', phoneNumber: '+45 11 22 33 44' };
  const shipping = { fullName: 'Till Dock', company: 'Dock Works', streetLine1: '9 Hafenstrasse', streetLine2: 'Gate 4', city: 'Hamburg',
    province: 'Hamburg', postalCode: '20457', countryCode: 'DE', phoneNumber: '+49 40 123456' };
  const { createCustomer: { id } } = await admin('mutation ($input: CreateCustomerInput!) { createCustomer(input: $input) { ... on Customer { id } } }',
    { input: { emailAddress: email, firstName: 'Till', lastName: 'Address' } });
  try {
    for (const [input, flag] of [[billing, 'defaultBillingAddress'], [shipping, 'defaultShippingAddress']] as const) {
      await admin('mutation ($id: ID!, $input: CreateAddressInput!) { createCustomerAddress(customerId: $id, input: $input) { id } }', { id, input: { ...input, [flag]: true } });
    }
    await page.getByTestId('customers-open').click();
    await page.getByTestId('customers-search').fill(email);
    const sheet = page.getByTestId('customer-sheet');
    const field = (kind: string, part: string) => sheet.getByTestId(`customer-form-addresses-${kind}-${part}`);
    await page.getByTestId(`customers-edit-${id}`).click();
    await field('billing', 'edit').click();
    // The country is a picker of the store's enabled countries, so the read answered.
    await expect(field('billing', 'country')).toHaveText('Denmark');
    await field('billing', 'city').fill('Aarhus');
    await page.getByTestId('customer-sheet-save').click();
    await expect(sheet).toHaveCount(0);
    await page.getByTestId(`customers-edit-${id}`).click();
    await field('billing', 'edit').click();
    await expect(field('billing', 'city')).toHaveValue('Aarhus');
    await expect(field('billing', 'address2')).toHaveValue('Floor 2');
    await expect(field('billing', 'company')).toHaveValue('Till Works');
    await expect(field('shipping-fields', 'city')).toHaveValue('Hamburg');
    await expect(field('shipping-fields', 'address2')).toHaveValue('Gate 4');
    await page.getByTestId('customer-sheet-close').click();
    const { customer } = await admin(`query ($id: ID!) { customer(id: $id) { addresses { fullName company streetLine1 streetLine2 city province postalCode
      country { code } phoneNumber defaultBillingAddress defaultShippingAddress } } }`, { id });
    const stored = (input: typeof billing, flag: string) => {
      const { countryCode, ...rest } = input;
      return { ...rest, country: { code: countryCode }, defaultBillingAddress: flag === 'billing', defaultShippingAddress: flag === 'shipping' };
    };
    expect(customer.addresses).toHaveLength(2);
    expect(customer.addresses).toEqual(expect.arrayContaining([stored({ ...billing, city: 'Aarhus' }, 'billing'), stored(shipping, 'shipping')]));
  } finally {
    const { deleteCustomer } = await admin('mutation ($id: ID!) { deleteCustomer(id: $id) { result } }', { id });
    expect(deleteCustomer.result).toBe('DELETED');
  }
});

test('the Customers panel adds and edits a customer on the dev store, and a refused email changes nothing on the store', async ({ page }) => {
  test.setTimeout(4 * 60_000);
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await openRegister(page);
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const headers = { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN };
  const random = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const emails = [`till-edit-${random}@example.com`, `till-taken-${random}@example.com`];
  try {
    const created = await page.request.post(`${STORE_URL}/admin-api`, {
      headers, data: {
        query: 'mutation ($input: CreateCustomerInput!) { createCustomer(input: $input) { __typename ... on Customer { id } ... on ErrorResult { message } } }',
        variables: { input: { emailAddress: emails[1], firstName: 'Till', lastName: 'Taken' } },
      },
    });
    expect(created.ok()).toBe(true);
    const taken = await created.json();
    expect(taken.errors).toBeUndefined();
    expect(taken.data.createCustomer.__typename).toBe('Customer');
    await page.getByTestId('customers-open').click();
    await page.getByTestId('customers-add').click();
    const sheet = page.getByTestId('customer-sheet');
    await sheet.getByPlaceholder('First name', { exact: true }).fill('Till');
    await sheet.getByPlaceholder('Last name', { exact: true }).fill('Edit');
    await sheet.getByPlaceholder('email@example.com', { exact: true }).fill(emails[0]);
    await page.getByTestId('customer-sheet-save').click();
    await expect(sheet).toHaveCount(0);
    await page.getByTestId('customers-search').fill(emails[0]);
    const rows = page.getByTestId('customers-panel').locator('[data-testid^="customers-row-"]');
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText(emails[0]);
    const id = (await rows.getAttribute('data-testid'))!.slice('customers-row-'.length);
    for (const [placeholder, value] of [['Last name', 'Edited'], ['email@example.com', emails[1]]]) {
      await page.getByTestId(`customers-edit-${id}`).click();
      await sheet.getByPlaceholder(placeholder, { exact: true }).fill(value);
      await page.getByTestId('customer-sheet-save').click();
      if (placeholder === 'Last name') await expect(sheet).toHaveCount(0);
      else {
        await expect(page.getByTestId('customer-sheet-error')).toBeVisible();
        await expect(page.getByTestId('customer-sheet-error')).not.toHaveText('');
      }
      const read = await page.request.post(`${STORE_URL}/admin-api`, {
        headers, data: { query: 'query ($id: ID!) { customer(id: $id) { lastName emailAddress } }', variables: { id } },
      });
      expect(read.ok()).toBe(true);
      const result = await read.json();
      expect(result.errors).toBeUndefined();
      expect(result.data.customer).toEqual({ lastName: 'Edited', emailAddress: emails[0] });
    }
  } finally {
    const customers = await page.request.post(`${STORE_URL}/admin-api`, {
      headers, data: {
        query: 'query ($emails: [String!]!) { customers(options: { filter: { emailAddress: { in: $emails } } }) { items { id } } }',
        variables: { emails },
      },
    });
    expect(customers.ok()).toBe(true);
    const result = await customers.json();
    expect(result.errors).toBeUndefined();
    for (const { id } of result.data.customers.items) {
      const deleted = await page.request.post(`${STORE_URL}/admin-api`, {
        headers, data: { query: 'mutation ($id: ID!) { deleteCustomer(id: $id) { result message } }', variables: { id } },
      });
      expect(deleted.ok()).toBe(true);
      const deletion = await deleted.json();
      expect(deletion.errors).toBeUndefined();
      expect(deletion.data.deleteCustomer.result).toBe('DELETED');
    }
  }
});

test('a sale to a searched customer, and one to a new customer, land on those customers in Vendure', async ({ page }) => {
  test.setTimeout(4 * 60_000);
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await openRegister(page);
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const headers = { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN };
  const random = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const emails = [`till-search-${random}@example.com`, `till-new-${random}@example.com`];
  try {
    const created = await page.request.post(`${STORE_URL}/admin-api`, {
      headers,
      data: {
        query: 'mutation ($input: CreateCustomerInput!) { createCustomer(input: $input) { __typename ... on Customer { id } ... on ErrorResult { message } } }',
        variables: { input: { emailAddress: emails[0], firstName: 'Till', lastName: 'Search' } },
      },
    });
    expect(created.ok()).toBe(true);
    const customer = await created.json();
    expect(customer.errors).toBeUndefined();
    expect(customer.data.createCustomer.__typename).toBe('Customer');
    for (const [index, name] of ['Till Search', 'New Guest'].entries()) {
      await page.getByTestId('customer-chip').click();
      const picker = page.getByTestId('customer-picker');
      if (index === 0) {
        await picker.getByLabel('Search customers', { exact: true }).fill('till-search');
        await picker.getByText(emails[0], { exact: true }).click();
      } else {
        await picker.getByRole('button', { name: 'New customer', exact: true }).click();
        await picker.getByPlaceholder('First name', { exact: true }).fill('New');
        await picker.getByPlaceholder('Last name', { exact: true }).fill('Guest');
        await picker.getByPlaceholder('email@example.com', { exact: true }).fill(emails[1]);
        await picker.getByRole('button', { name: 'Save Customer', exact: true }).click();
      }
      await expect(page.getByTestId('sale-customer')).toHaveText(name);
      await page.getByTestId('product-tile-Tally Fixture Mug').click();
      const cart = page.getByTestId('cart');
      await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
      await checkout(page);
      const tender = page.getByTestId('tender-pane');
      await takePayment(page);
      await tender.getByTestId('tender-complete').click();
      await expect(page.getByTestId('receipt-customer')).toHaveText(`Customer: ${name}`);
      await page.getByTestId('new-sale').click();
    }
    await page.getByTestId('orders-open').click();
    await chooseTillOrders(page);
    await expect(page.getByTestId('orders-panel').getByText(/· Synced$/)).toHaveCount(2, { timeout: 60_000 });
    const orders = await page.request.post(`${STORE_URL}/admin-api`, {
      headers,
      data: { query: '{ orders(options: { sort: { createdAt: DESC }, take: 2 }) { items { customer { emailAddress } } } }' },
    });
    expect(orders.ok()).toBe(true);
    const result = await orders.json();
    expect(result.errors).toBeUndefined();
    expect(result.data.orders.items.map((order: { customer: { emailAddress: string } }) => order.customer.emailAddress).sort())
      .toEqual([...emails].sort());
  } finally {
    const customers = await page.request.post(`${STORE_URL}/admin-api`, {
      headers,
      data: {
        query: 'query ($emails: [String!]!) { customers(options: { filter: { emailAddress: { in: $emails } } }) { items { id } } }',
        variables: { emails },
      },
    });
    expect(customers.ok()).toBe(true);
    const result = await customers.json();
    expect(result.errors).toBeUndefined();
    for (const { id } of result.data.customers.items) {
      const deleted = await page.request.post(`${STORE_URL}/admin-api`, {
        headers,
        data: { query: 'mutation ($id: ID!) { deleteCustomer(id: $id) { result message } }', variables: { id } },
      });
      expect(deleted.ok()).toBe(true);
      const deletion = await deleted.json();
      expect(deletion.errors).toBeUndefined();
      expect(deletion.data.deleteCustomer.result).toBe('DELETED');
    }
  }
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('a till signs in with a device key, sells, and asks for a new key once the key is revoked', async ({ page }) => {
  const login = await page.request.post(`${STORE_URL}/admin-api`, {
    data: {
      query: 'mutation ($username: String!, $password: String!) { login(username: $username, password: $password) { __typename } }',
      variables: { username: USERNAME, password: PASSWORD },
    },
  });
  expect(login.ok()).toBe(true);
  const token = login.headers()['vendure-auth-token'];
  expect(token).toBeTruthy();
  const admin = async (query: string, variables: Record<string, unknown> = {}) => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, {
      // Vendure's API keys are channel-aware, so create the key in the till's channel.
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN }, data: { query, variables },
    });
    expect(response.ok()).toBe(true);
    const result = await response.json();
    expect(result.errors).toBeUndefined();
    return result.data;
  };
  const { tallyEnsurePosTillRole: role } = await admin('mutation { tallyEnsurePosTillRole { id } }');
  const name = `E2E till ${Date.now()}`;
  const createKey = 'mutation ($roleIds: [ID!]!, $name: String!) { createApiKey(input: { roleIds: $roleIds, translations: [{ languageCode: en, name: $name }] }) { apiKey entityId } }';
  const { createApiKey: key } = await admin(createKey, { roleIds: [role.id], name });

  await page.goto('/');
  await page.getByTestId('sign-in-kind-api-key').click();
  await expect(page.getByTestId('sign-in-email')).toHaveCount(0);
  await expect(page.getByTestId('sign-in-api_key')).toHaveAttribute('type', 'password');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-api_key').fill(key.apiKey);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-barcode_field').fill('barcode');
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  const session = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!);
  expect(session).toMatchObject({ kind: 'api-key', token: '', apiKey: key.apiKey, device: name });

  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  const sent = page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url().endsWith('/tally/v1/commands') && (response.request().postData() ?? '').includes('order.create'));
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect(page.getByTestId('receipt-order')).toContainText(`Till: ${name}`);
  // G5 (TallyUI 6.22.0): the Standard paper labels the cashier row "Till" with the till's name, as the screen does.
  await page.getByTestId('receipt-print').click();
  await expect(page.getByTestId('receipt-template-select')).toHaveText('Standard receipt');
  const preview = page.frameLocator('iframe[data-testid="receipt-preview"]');
  const row = (label: string) => preview.locator('tr').filter({ has: preview.getByRole('cell', { name: label, exact: true }) });
  await expect(row('Till').locator('td').nth(1)).toHaveText(name);
  await expect(row('Cashier')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('receipt-dialog')).toHaveCount(0);
  const response = await sent;
  expect(response.status()).toBe(200);
  const headers = await response.request().allHeaders();
  expect(headers['vendure-api-key']).toBe(key.apiKey);
  expect(headers).not.toHaveProperty('authorization');
  const command = response.request().postDataJSON().commands.find(({ type }: { type: string }) => type === 'order.create');
  const result = (await response.json()).results.find(({ id }: { id: string }) => id === command.id);
  expect(result.status).toBe('applied');

  const history = page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url().endsWith('/admin-api') && (response.request().postData() ?? '').includes('query Orders'));
  await page.getByTestId('orders-open').click();
  const historyResponse = await history;
  expect(historyResponse.status()).toBe(200);
  const historyBody = await historyResponse.json();
  // Vendure refuses a missing ReadOrder with status 200 and errors, so the body is what proves the till role reads orders.
  expect(historyBody.errors).toBeUndefined();
  expect(historyBody.data.orders.items.map((order: { customFields: { tallyClientOrderId: string | null } }) => order.customFields.tallyClientOrderId))
    .toContain(command.payload.clientOrderId);
  await expect(page.getByTestId('orders-history-notice')).toHaveCount(0);
  await page.getByTestId('orders-open').click();
  // #487: the key till reads its role's permissions from /tally/v1/info, so the till role's CreateCustomer shows Add.
  await page.getByTestId('customers-open').click();
  await expect(page.getByTestId('customers-add')).toBeVisible();
  await page.getByTestId('customers-open').click();

  await admin('mutation ($ids: [ID!]!) { deleteApiKeys(ids: $ids) { result } }', { ids: [key.entityId] });
  const violations = await cspViolations(page);
  await page.reload();
  const signInAgain = page.getByTestId('sign-in-again');
  await expect(signInAgain).toBeVisible();
  await expect(signInAgain.getByTestId('sign-in-again-api-key')).toBeVisible();
  await expect(signInAgain).toContainText("This till's device key was refused.");
  const { createApiKey: replacement } = await admin(createKey, { roleIds: [role.id], name: `E2E till ${Date.now()}` });
  await page.getByTestId('sign-in-again-api-key').fill(replacement.apiKey);
  await page.getByTestId('sign-in-again-submit').click();
  await expect(signInAgain).toHaveCount(0);

  const logouts: string[] = [];
  page.on('request', (request) => {
    if (request.url().endsWith('/admin-api') && (request.postData() ?? '').includes('logout')) logouts.push(request.postData()!);
  });
  // #699: the Sale mounts after sign-in-again; let it settle before the cashier sheet opens.
  await expect(page.getByTestId('cart')).toBeVisible();
  await signOutOfTill(page);
  await expect(page.getByTestId('sign-in-submit')).toBeVisible();
  expect(logouts).toEqual([]);
  violations.push(...await cspViolations(page));
  expect(violations).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('a device-key till sells as a cashier whose own password it checked, and back under the device name', async ({ page }) => {
  const customersAdd = async (shown: boolean) => {
    const access = page.waitForRequest(request => request.url().endsWith('/tally/v1/info'));
    await page.getByTestId('customers-open').click();
    await expect(page.getByTestId('customers-panel')).toBeVisible();
    await (await access).response();
    await expect(page.getByTestId('customers-search')).toBeVisible();
    await expect(page.getByTestId('customers-add')).toHaveCount(shown ? 1 : 0);
    await page.getByTestId('customers-open').click();
    await expect(page.getByTestId('customers-panel')).toHaveCount(0);
  };
  const login = await page.request.post(`${STORE_URL}/admin-api`, {
    data: {
      query: 'mutation ($username: String!, $password: String!) { login(username: $username, password: $password) { __typename } }',
      variables: { username: USERNAME, password: PASSWORD },
    },
  });
  expect(login.ok()).toBe(true);
  const token = login.headers()['vendure-auth-token'];
  expect(token).toBeTruthy();
  const admin = async (query: string, variables: Record<string, unknown> = {}) => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, {
      // Vendure's API keys are channel-aware, so create the key in the till's channel.
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN }, data: { query, variables },
    });
    expect(response.ok()).toBe(true);
    const result = await response.json();
    expect(result.errors).toBeUndefined();
    return result.data;
  };
  const { tallyEnsurePosTillRole: role } = await admin('mutation { tallyEnsurePosTillRole { id } }');
  const suffix = Date.now();
  const name = `E2E till ${suffix}`;
  const createKey = 'mutation ($roleIds: [ID!]!, $name: String!) { createApiKey(input: { roleIds: $roleIds, translations: [{ languageCode: en, name: $name }] }) { apiKey entityId } }';
  const { createApiKey: key } = await admin(createKey, { roleIds: [role.id], name });
  const { activeChannel } = await admin('query { activeChannel { id } }');
  const { createRole: cashierRole } = await admin('mutation ($input: CreateRoleInput!) { createRole(input: $input) { id } }', {
    input: { code: `e2e-cashier-${suffix}`, description: 'E2E checked cashier', channelIds: [activeChannel.id],
      permissions: ['TallyPosSell', 'ReadCatalog', 'ReadSettings', 'ReadCustomer', 'ReadOrder'] },
  });
  const email = `cashier-${suffix}@e2e.example`;
  const rightPassword = `checked-cashier-${suffix}`, wrongPassword = `refused-cashier-${suffix}`;
  await admin('mutation ($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }', {
    input: { firstName: 'Dee', lastName: 'Cashier', emailAddress: email, password: rightPassword, roleIds: [cashierRole.id] },
  });
  const requests: { body: string; url: string }[] = [];
  page.on('request', request => requests.push({ body: request.postData() ?? '', url: request.url() }));

  await page.goto('/');
  await page.getByTestId('sign-in-kind-api-key').click();
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-api_key').fill(key.apiKey);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-barcode_field').fill('barcode');
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await customersAdd(true);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  const cashier = page.getByTestId('register-bar-cashier');
  await cashier.click();
  const onTill = page.getByTestId('cashier-on-till');
  await expect(onTill).toBeVisible();
  await expect(onTill).not.toContainText('since');
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();
  const username = page.getByTestId('cashier-check-username'), password = page.getByTestId('cashier-check-password');
  await expect(username).toBeVisible();
  await username.fill(email);
  await password.fill(wrongPassword);
  await page.getByTestId('cashier-check-submit').click();
  await expect(page.getByTestId('cashier-check-error')).toHaveText("The username or password is wrong, or this account can't use this till.");
  await expect(password).toHaveValue('');
  await password.fill(rightPassword);
  await page.getByTestId('cashier-check-submit').click();
  await expect(username).toHaveCount(0);
  await expect(cashier).toHaveAttribute('aria-label', 'Cashier: Dee Cashier');
  await customersAdd(false);
  await expect(page.getByTestId('parked-open')).toHaveText('Park');

  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  const sent = page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url().endsWith('/tally/v1/commands') && (response.request().postData() ?? '').includes('order.create'));
  await checkout(page);
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  const response = await sent;
  expect(response.status()).toBe(200);
  const command = response.request().postDataJSON().commands.find(({ type }: { type: string }) => type === 'order.create');
  expect(command.payload.cashierRef).toBe(email.toLowerCase());
  const result = (await response.json()).results.find(({ id }: { id: string }) => id === command.id);
  expect(result.status).toBe('applied');
  const headers = await response.request().allHeaders();
  expect(headers['vendure-api-key']).toBe(key.apiKey);
  expect(headers).not.toHaveProperty('authorization');
  const bodies = requests.map(request => request.body);
  expect(bodies.filter(b => b.includes(rightPassword))).toHaveLength(1);
  expect(requests.find(request => request.body.includes(rightPassword))!.url.endsWith('/tally/v1/cashier-checks')).toBe(true);
  const storage = await page.evaluate(() => JSON.stringify(localStorage));
  expect(storage).not.toContain(rightPassword);
  expect(storage).not.toContain(wrongPassword);
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.device-cashier'))).toContain(email.toLowerCase());

  await page.reload();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await expect(cashier).toHaveAttribute('aria-label', 'Cashier: Dee Cashier');
  await cashier.click();
  await expect(onTill).toHaveText(/ · since .+ · \d+ m$/);
  await page.getByTestId('stop-cashier').click();
  await expect(cashier).toHaveAttribute('aria-label', `Cashier: ${name}`);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.device-cashier'))).toBeNull();
  await customersAdd(true);
  await cashier.click();
  await expect(page.getByTestId('hand-to-0')).toContainText('Dee Cashier');
});

test('a device-key till whose store does not check cashier passwords keeps Hand over as sign-out, with no cashier list', async ({ page }) => {
  let fulfilledInfoRequests = 0;
  await page.route('**/tally/v1/info', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    delete body.cashierCheck;
    await route.fulfill({ response, json: body });
    fulfilledInfoRequests++;
  });

  const login = await page.request.post(`${STORE_URL}/admin-api`, {
    data: {
      query: 'mutation ($username: String!, $password: String!) { login(username: $username, password: $password) { __typename } }',
      variables: { username: USERNAME, password: PASSWORD },
    },
  });
  expect(login.ok()).toBe(true);
  const token = login.headers()['vendure-auth-token'];
  expect(token).toBeTruthy();
  const admin = async (query: string, variables: Record<string, unknown> = {}) => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, {
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN }, data: { query, variables },
    });
    expect(response.ok()).toBe(true);
    const result = await response.json();
    expect(result.errors).toBeUndefined();
    return result.data;
  };
  const { tallyEnsurePosTillRole: role } = await admin('mutation { tallyEnsurePosTillRole { id } }');
  const suffix = Date.now();
  const name = `E2E till ${suffix}`;
  const createKey = 'mutation ($roleIds: [ID!]!, $name: String!) { createApiKey(input: { roleIds: $roleIds, translations: [{ languageCode: en, name: $name }] }) { apiKey entityId } }';
  const { createApiKey: key } = await admin(createKey, { roleIds: [role.id], name });

  await page.goto('/');
  await page.getByTestId('sign-in-kind-api-key').click();
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-api_key').fill(key.apiKey);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-barcode_field').fill('barcode');
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await expect.poll(() => fulfilledInfoRequests).toBeGreaterThan(0);

  await page.getByTestId('register-bar-cashier').click();
  await expect(page.getByTestId('hand-to')).toHaveCount(0);
  await expect(page.getByTestId('stop-cashier')).toHaveCount(0);
  await expect(page.getByTestId('hand-over')).toBeVisible();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByTestId('cashier-check-username')).toHaveCount(0);
  await expect(page.getByTestId('sign-in-url')).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.device-cashier'))).toBeNull();
});

test('a cashier check cancelled while it is in flight does not switch the till', async ({ page }) => {
  const login = await page.request.post(`${STORE_URL}/admin-api`, {
    data: {
      query: 'mutation ($username: String!, $password: String!) { login(username: $username, password: $password) { __typename } }',
      variables: { username: USERNAME, password: PASSWORD },
    },
  });
  expect(login.ok()).toBe(true);
  const token = login.headers()['vendure-auth-token'];
  expect(token).toBeTruthy();
  const admin = async (query: string, variables: Record<string, unknown> = {}) => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, {
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN }, data: { query, variables },
    });
    expect(response.ok()).toBe(true);
    const result = await response.json();
    expect(result.errors).toBeUndefined();
    return result.data;
  };
  const { tallyEnsurePosTillRole: role } = await admin('mutation { tallyEnsurePosTillRole { id } }');
  const suffix = Date.now();
  const name = `E2E till ${suffix}`;
  const createKey = 'mutation ($roleIds: [ID!]!, $name: String!) { createApiKey(input: { roleIds: $roleIds, translations: [{ languageCode: en, name: $name }] }) { apiKey entityId } }';
  const { createApiKey: key } = await admin(createKey, { roleIds: [role.id], name });
  const { activeChannel } = await admin('query { activeChannel { id } }');
  const { createRole: cashierRole } = await admin('mutation ($input: CreateRoleInput!) { createRole(input: $input) { id } }', {
    input: { code: `e2e-cashier-${suffix}`, description: 'E2E checked cashier', channelIds: [activeChannel.id],
      permissions: ['TallyPosSell', 'ReadCatalog', 'ReadSettings', 'ReadCustomer', 'ReadOrder'] },
  });
  const email = `cashier-${suffix}@e2e.example`;
  const rightPassword = `checked-cashier-${suffix}`;
  await admin('mutation ($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }', {
    input: { firstName: 'Dee', lastName: 'Cashier', emailAddress: email, password: rightPassword, roleIds: [cashierRole.id] },
  });

  await page.goto('/');
  await page.getByTestId('sign-in-kind-api-key').click();
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-api_key').fill(key.apiKey);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-barcode_field').fill('barcode');
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  let requests = 0;
  await page.route('**/tally/v1/cashier-checks', async route => {
    requests++;
    await new Promise(resolve => setTimeout(resolve, 3000));
    await route.continue();
  });
  const cashier = page.getByTestId('register-bar-cashier');
  await cashier.click();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();
  await page.getByTestId('cashier-check-username').fill(email);
  await page.getByTestId('cashier-check-password').fill(rightPassword);
  await page.getByTestId('cashier-check-submit').click();
  await expect.poll(() => requests).toBe(1);
  const response = page.waitForResponse('**/tally/v1/cashier-checks');
  await page.getByTestId('cashier-check-cancel').click();
  expect((await response).status()).toBe(200);
  const wrongPassword = `refused-cashier-${suffix}`;
  await cashier.click();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();
  await page.getByTestId('cashier-check-username').fill(email);
  await page.getByTestId('cashier-check-password').fill(wrongPassword);
  await page.getByTestId('cashier-check-submit').click();
  await expect(page.getByTestId('cashier-check-error')).toHaveText("The username or password is wrong, or this account can't use this till.");
  await page.getByTestId('cashier-check-cancel').click();
  await expect(cashier).toHaveAttribute('aria-label', `Cashier: ${name}`);
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.device-cashier'))).toBeNull();
});

test('a device-key till asks the store again for cashier checks when the cashier sheet opens', async ({ page }) => {
  const login = await page.request.post(`${STORE_URL}/admin-api`, {
    data: {
      query: 'mutation ($username: String!, $password: String!) { login(username: $username, password: $password) { __typename } }',
      variables: { username: USERNAME, password: PASSWORD },
    },
  });
  expect(login.ok()).toBe(true);
  const token = login.headers()['vendure-auth-token'];
  expect(token).toBeTruthy();
  const admin = async (query: string, variables: Record<string, unknown> = {}) => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, {
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN }, data: { query, variables },
    });
    expect(response.ok()).toBe(true);
    const result = await response.json();
    expect(result.errors).toBeUndefined();
    return result.data;
  };
  const { tallyEnsurePosTillRole: role } = await admin('mutation { tallyEnsurePosTillRole { id } }');
  const suffix = Date.now();
  const name = `E2E till ${suffix}`;
  const createKey = 'mutation ($roleIds: [ID!]!, $name: String!) { createApiKey(input: { roleIds: $roleIds, translations: [{ languageCode: en, name: $name }] }) { apiKey entityId } }';
  const { createApiKey: key } = await admin(createKey, { roleIds: [role.id], name });
  const { activeChannel } = await admin('query { activeChannel { id } }');
  const { createRole: cashierRole } = await admin('mutation ($input: CreateRoleInput!) { createRole(input: $input) { id } }', {
    input: { code: `e2e-cashier-${suffix}`, description: 'E2E checked cashier', channelIds: [activeChannel.id],
      permissions: ['TallyPosSell', 'ReadCatalog', 'ReadSettings', 'ReadOrder'] },
  });
  const email = `cashier-${suffix}@e2e.example`;
  const rightPassword = `checked-cashier-${suffix}`;
  await admin('mutation ($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }', {
    input: { firstName: 'Dee', lastName: 'Cashier', emailAddress: email, password: rightPassword, roleIds: [cashierRole.id] },
  });

  await page.goto('/');
  await page.getByTestId('sign-in-kind-api-key').click();
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-api_key').fill(key.apiKey);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-barcode_field').fill('barcode');
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await page.route('**/tally/v1/info', route => route.abort());
  // #1313: Record responses as they arrive so a missing Customers entry never waits on an open request.
  const requests: Request[] = [];
  const statuses = new Map<Request, number>();
  page.on('request', request => requests.push(request));
  page.on('response', response => statuses.set(response.request(), response.status()));
  await page.reload();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  const cashier = page.getByTestId('register-bar-cashier');
  await cashier.click();
  await expect(page.getByTestId('hand-to')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await page.unroute('**/tally/v1/info');
  await cashier.click();
  await expect(page.getByTestId('hand-to')).toBeVisible();
  const printEntryEvidence = async () => {
    const lines = requests.map(request => {
      const status = statuses.get(request) ?? (request.failure() ? 'failed' : 'no answer');
      return `${new URL(request.url()).pathname} ${status}`;
    });
    const ids = [
      'products-open', 'orders-open', 'customers-open', 'reports-open',
      'notifications-open', 'store-health-open', 'settings-open', 'support-open',
    ];
    const counts = await Promise.all(ids.map(id => page.getByTestId(id).count())).catch(() => []);
    const menu = ids.filter((_, index) => counts[index] > 0);
    lines.push(`menu: ${menu.join(' ') || 'none'}`);
    console.log(`[customers-entry]\n${lines.join('\n')}`);
  };
  try {
    await expect(page.getByTestId('customers-open')).toBeVisible();
  } catch (error) {
    await printEntryEvidence();
    throw error;
  }
  // A check that hits its time limit shows the entry too, so say when that is why it appeared.
  if (requests.some(request => request.postData()?.includes('query CustomerList') && !statuses.has(request) && request.failure())) {
    await printEntryEvidence();
    console.log("::warning title=customers-entry::The Customers entry's own check got no answer (#1313)");
  }
  await page.getByTestId('hand-over').press('Escape');
  await expect(page.getByTestId('hand-to')).toHaveCount(0);
  await page.getByTestId('customers-open').click();
  await expect(page.getByTestId('customers-panel')).toBeVisible();
  await cashier.click();
  await expect(page.getByTestId('hand-to')).toBeVisible();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();
  await page.getByTestId('cashier-check-username').fill(email);
  await page.getByTestId('cashier-check-password').fill(rightPassword);
  await page.getByTestId('cashier-check-submit').click();
  await expect(page.getByTestId('cashier-check-username')).toHaveCount(0);
  await expect(cashier).toHaveAttribute('aria-label', 'Cashier: Dee Cashier');
  await expect(page.getByTestId('customers-open')).toHaveCount(0);
  await expect(page.getByTestId('customers-panel')).toHaveCount(0);
});

async function openDeviceTill(page: Page, extraPermissions: string[] = [], { cashierHoldsExtra = true }: { cashierHoldsExtra?: boolean } = {}) {
  const admin = await superadmin(page);
  const { tallyEnsurePosTillRole: tillRole } = await admin('mutation { tallyEnsurePosTillRole { id } }');
  const { activeChannel } = await admin('query { activeChannel { id } }');
  const suffix = Date.now();
  const name = `E2E till ${suffix}`, email = `cashier-${suffix}@e2e.example`, password = `checked-cashier-${suffix}`;
  const { createRole: refundRole } = await admin('mutation ($input: CreateRoleInput!) { createRole(input: $input) { id } }', {
    input: { code: `e2e-refund-${suffix}`, description: 'E2E refund', permissions: ['TallyPosRefund', ...extraPermissions], channelIds: [activeChannel.id] },
  });
  const roleIds = [tillRole.id, refundRole.id];
  const { createApiKey: key } = await admin('mutation ($roleIds: [ID!]!, $name: String!) { createApiKey(input: { roleIds: $roleIds, translations: [{ languageCode: en, name: $name }] }) { apiKey } }', { roleIds, name });
  await admin('mutation ($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }', {
    input: { firstName: 'Dee', lastName: 'Cashier', emailAddress: email, password, roleIds: cashierHoldsExtra ? roleIds : [tillRole.id] },
  });
  await page.goto('/');
  await page.getByTestId('sign-in-kind-api-key').click();
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-api_key').fill(key.apiKey);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-barcode_field').fill('barcode');
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  return { name, apiKey: key.apiKey, email, password };
}

async function openCashierCheck(page: Page) {
  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByTestId('cashier-check-username')).toBeVisible();
}

async function chooseCheckedCashier(page: Page, till: { email: string; password: string }) {
  await openCashierCheck(page);
  await page.getByTestId('cashier-check-username').fill(till.email);
  await page.getByTestId('cashier-check-password').fill(till.password);
  await page.getByTestId('cashier-check-submit').click();
  await expect(page.getByTestId('register-bar-cashier')).toHaveAttribute('aria-label', 'Cashier: Dee Cashier');
}

async function sellOneMug(page: Page) {
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
}

const savedCheckId = (page: Page): Promise<string> => page.evaluate(() => JSON.parse(localStorage.getItem('vendurepos.device-cashier')!).checkId);
const administratorId = async (admin: Awaited<ReturnType<typeof superadmin>>, email: string): Promise<string> => {
  const { administrators } = await admin('query ($email: String!) { administrators(options: { filter: { emailAddress: { eq: $email } } }) { items { id } } }', { email });
  expect(administrators.items).toHaveLength(1);
  return administrators.items[0].id;
};

test('a refund on a device-key till while a checked cashier sells carries that cashier as cashierRef', async ({ page }) => {
  const till = await openDeviceTill(page);
  await chooseCheckedCashier(page, till);
  await sellOneMug(page);
  await page.getByTestId('new-sale').click();
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const orders = page.getByTestId('orders-panel');
  await expect(orders.getByText(/· Synced$/)).toHaveCount(1);
  await orders.getByTestId(/^order-open-/).click();
  const sheet = page.getByTestId('refund-sheet');
  await sheet.getByTestId('refund-start').click();
  await sheet.getByTestId(/^refund-qty-/).fill('1');
  await sheet.getByTestId('refund-reason').fill('Damaged');
  const sent = page.waitForResponse(response => response.url().endsWith('/tally/v1/commands')
    && response.request().method() === 'POST' && response.request().postDataJSON().commands.some((command: SentCommand) => command.type === 'order.refund'));
  await sheet.getByTestId('refund-submit').click();
  const response = await sent;
  const refund = response.request().postDataJSON().commands.find((command: SentCommand) => command.type === 'order.refund');
  expect(refund.payload.cashierRef).toBe(till.email);
  expect(refund.payload.cashierRef).not.toBe(till.name);
  await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €9.52 to the original payment.');
  // #975: the refund carries the id of the cashier's password check, and the store verified it.
  const checkId = await savedCheckId(page);
  expect(checkId).toBeTruthy();
  expect(refund.version).toBe(5);
  expect(refund.payload.seenRefundIds).toEqual([]);
  expect(refund.payload.cashierCheckId).toBe(checkId);
  const result = (await response.json()).results.find(({ id }: { id: string }) => id === refund.id);
  expect(result.status).toBe('applied');
  expect(JSON.stringify(result)).not.toContain('cashier_check_refused');
  const admin = await superadmin(page);
  const { order } = await admin('query ($id: ID!) { order(id: $id) { payments { refunds { metadata } } } }', { id: refund.payload.orderId });
  const refunds = order.payments.flatMap((payment: { refunds: { metadata: Record<string, unknown> }[] }) => payment.refunds);
  expect(refunds).toHaveLength(1);
  expect(refunds[0].metadata).toMatchObject({ cashierAdministratorId: await administratorId(admin, till.email), cashierCheckId: checkId });
});

test('a sale by a checked cashier is verified by the store, and a refused or missing check still sells', async ({ page }) => {
  const till = await openDeviceTill(page);
  const admin = await superadmin(page);
  const cashier = page.getByTestId('register-bar-cashier');
  // Sells one Mug; returns the command sent, the store's answer to it and what the store recorded on the order.
  const sell = async () => {
    const sent = page.waitForResponse(response => response.url().endsWith('/tally/v1/commands')
      && response.request().method() === 'POST' && response.request().postDataJSON().commands.some((command: SentCommand) => command.type === 'order.create'));
    await sellOneMug(page);
    const response = await sent;
    const command = response.request().postDataJSON().commands.find((sentCommand: SentCommand) => sentCommand.type === 'order.create');
    const result = (await response.json()).results.find(({ id }: { id: string }) => id === command.id);
    expect(result.status).toBe('applied');
    const { orders } = await admin(`query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items {
      customFields { tallyCashierRef tallyCashierAdministratorId tallyCashierCheckId } } } }`, { id: command.payload.clientOrderId });
    expect(orders.items).toHaveLength(1);
    return { command, warnings: result.warnings ?? [], recorded: orders.items[0].customFields };
  };

  await chooseCheckedCashier(page, till);
  const checkId = await savedCheckId(page);
  expect(checkId).toBeTruthy();
  const verified = await sell();
  expect(verified.command.version).toBe(15);
  expect(verified.command.payload.cashierCheckId).toBe(checkId);
  expect(verified.warnings).toEqual([]);
  expect(verified.recorded).toEqual({ tallyCashierRef: till.email, tallyCashierAdministratorId: await administratorId(admin, till.email), tallyCashierCheckId: checkId });

  await page.getByTestId('new-sale').click();
  const unknownId = crypto.randomUUID();
  await page.evaluate((id) => {
    const saved = JSON.parse(localStorage.getItem('vendurepos.device-cashier')!);
    localStorage.setItem('vendurepos.device-cashier', JSON.stringify({ ...saved, checkId: id }));
  }, unknownId);
  await page.reload();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await expect(cashier).toHaveAttribute('aria-label', 'Cashier: Dee Cashier');
  await openAllProducts(page);
  const refused = await sell();
  expect(refused.command.payload.cashierCheckId).toBe(unknownId);
  expect(refused.warnings).toEqual([{ code: 'cashier_check_refused', cashierCheckId: unknownId, reason: 'unknown' }]);
  expect(refused.recorded).toEqual({ tallyCashierRef: till.email, tallyCashierAdministratorId: null, tallyCashierCheckId: null });

  await page.getByTestId('new-sale').click();
  await cashier.click();
  await page.getByTestId('stop-cashier').click();
  await expect(cashier).toHaveAttribute('aria-label', `Cashier: ${till.name}`);
  const unchecked = await sell();
  expect(unchecked.command.version).toBeLessThan(15);
  expect(unchecked.command.payload).not.toHaveProperty('cashierCheckId');
  expect(unchecked.warnings).toEqual([]);
  expect(unchecked.recorded).toEqual({ tallyCashierRef: till.name, tallyCashierAdministratorId: null, tallyCashierCheckId: null });
});

test('a device-key till ends the checked cashier when its session ends, and signing in again does not bring them back', async ({ page }) => {
  const till = await openDeviceTill(page);
  await chooseCheckedCashier(page, till);
  await page.route('**/tally/v1/commands', route => route.request().postData()?.includes('"order.create"')
    ? route.fulfill({ status: 401, json: { message: 'Unauthorized' } }) : route.continue());
  await sellOneMug(page);
  const again = page.getByTestId('sign-in-again');
  await expect(again).toContainText("This till's device key was refused.");
  const cashier = page.getByTestId('register-bar-cashier');
  await expect(cashier).toHaveAttribute('aria-label', `Cashier: ${till.name}`);
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.device-cashier'))).toBeNull();
  await page.unroute('**/tally/v1/commands');
  await again.getByTestId('sign-in-again-api-key').fill(till.apiKey);
  await again.getByTestId('sign-in-again-submit').click();
  await expect(again).toHaveCount(0);
  await expect(cashier).toHaveAttribute('aria-label', `Cashier: ${till.name}`);
});

test('a device-key till ends the checked cashier when its register is closed', async ({ page }) => {
  const till = await openDeviceTill(page, ['ApproveTallyPosVariance']);
  await chooseCheckedCashier(page, till);
  await openRegisterPanel(page);
  await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
  const count = page.getByTestId('register-count');
  await expect(count).toBeVisible();
  const cashier = page.getByTestId('register-bar-cashier');
  await expect(cashier).toHaveAttribute('aria-label', 'Cashier: Dee Cashier');
  await count.getByTestId('count-back').click();
  await expect(page.getByTestId('register-open-panel')).toBeVisible();
  await expect(cashier).toHaveAttribute('aria-label', 'Cashier: Dee Cashier');
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.device-cashier'))).not.toBeNull();
  await openRegisterPanel(page);
  await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
  await count.getByTestId('count-amount').fill('100.00');
  await expect(count.getByTestId('count-close')).toHaveText('Close & print');
  await count.getByTestId('count-close').click();
  await expect(page.getByTestId('closure-sheet')).toBeVisible();
  await expect(page.getByTestId('register-bar-cashier')).toHaveAttribute('aria-label', `Cashier: ${till.name}`);
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.device-cashier'))).toBeNull();
  await expect(page.locator('#vendurepos-print')).toHaveAttribute('title', /^Z report #\d+$/);
  expect(await page.frameLocator('#vendurepos-print').locator('p').allTextContents()).toContain('Cash counted €100.00');
  const headers = { 'vendure-api-key': till.apiKey, 'vendure-token': CHANNEL_TOKEN };
  const registers = `${STORE_URL}/tally/v1/registers`;
  const boundId = await page.evaluate(key => localStorage.getItem(key), BOUND_REGISTER_ID_KEY);
  const list = await page.request.get(registers, { headers });
  await expect(list).toBeOK();
  expect((await list.json()).items).toContainEqual(expect.objectContaining({ id: boundId }));
  await expect.poll(async () => {
    const detail = await page.request.get(`${registers}/${boundId}`, { headers });
    await expect(detail).toBeOK();
    return (await detail.json()).closures.items[0]?.closedBy;
  }, { timeout: 30_000 }).toBe(till.email);
});

test('a blind checked cashier keeps a blind closure sheet when the till key may approve (#1191)', async ({ page }) => {
  const till = await openDeviceTill(page, ['ApproveTallyPosVariance'], { cashierHoldsExtra: false });
  await chooseCheckedCashier(page, till);
  await openRegisterPanel(page);
  await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
  const count = page.getByTestId('register-count');
  await expect(count).toBeVisible();
  await count.getByTestId('count-amount').fill('100.00');
  await expect(count.getByTestId('count-close')).not.toHaveText('Close & print');
  const infos: Response[] = [];
  page.on('response', r => { if (r.request().method() === 'GET' && new URL(r.url()).pathname.endsWith('/tally/v1/info')) infos.push(r); });
  // Fails on a disclosure at any moment of the close, not only at the end.
  await page.evaluate(() => {
    const w = window as unknown as { __closureLeak?: string[] };
    w.__closureLeak = [];
    // Added nodes too, so an element inserted and removed within one batch is still seen.
    const seen = (root: ParentNode) => { for (const id of ['closure-figures', 'closure-print']) { const sel = `[data-testid="${id}"]`; if (((root instanceof Element && root.matches(sel)) || root.querySelector(sel)) && !w.__closureLeak!.includes(id)) w.__closureLeak!.push(id); } };
    new MutationObserver(records => { for (const r of records) for (const n of Array.from(r.addedNodes)) if (n instanceof Element) seen(n); seen(document); }).observe(document.body, { childList: true, subtree: true, attributes: true });
  });
  await count.getByTestId('count-close').click();
  await expect(page.getByTestId('closure-sheet')).toBeVisible();
  await expect(page.getByTestId('register-bar-cashier')).toHaveAttribute('aria-label', `Cashier: ${till.name}`);
  await expect.poll(() => infos.length).toBeGreaterThan(0);
  await infos[infos.length - 1].finished();
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.getByTestId('closure-blind-counted')).toBeVisible();
  await expect(page.getByTestId('closure-blind-counted')).toContainText('€100.00');
  expect(await page.evaluate(key => Object.keys(localStorage).filter(name => name.startsWith('vendurepos.register.blindClose.') && name.endsWith('.' + localStorage.getItem(key))).map(name => localStorage.getItem(name)), BOUND_REGISTER_ID_KEY)).toEqual(['1']);
  await expect(page.getByTestId('closure-figures')).toHaveCount(0);
  await expect(page.getByTestId('closure-print')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __closureLeak?: string[] }).__closureLeak)).toEqual([]);
  await page.getByTestId('closure-done').click();
  await expect(page.getByTestId('closure-sheet')).toHaveCount(0);
});

test('a device-key till keeps a cashier checked after its register closed', async ({ page }) => {
  const till = await openDeviceTill(page);
  await chooseCheckedCashier(page, till);
  await openRegisterPanel(page);
  await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
  const count = page.getByTestId('register-count');
  await count.getByTestId('count-amount').fill('100.00');
  await count.getByTestId('count-close').click();
  const cashier = page.getByTestId('register-bar-cashier');
  await expect(cashier).toHaveAttribute('aria-label', `Cashier: ${till.name}`);
  await page.getByTestId('closure-sheet').getByTestId('closure-done').click();
  await cashier.click();
  await page.getByTestId('hand-over').click();
  await page.getByTestId('cashier-check-username').fill(till.email);
  await page.getByTestId('cashier-check-password').fill(till.password);
  await page.getByTestId('cashier-check-submit').click();
  await expect(page.getByTestId('cashier-check-username')).toHaveCount(0);
  await expect(cashier).toHaveAttribute('aria-label', 'Cashier: Dee Cashier');
  await cashier.click();
  await page.getByTestId('stop-cashier').press('Escape');
  await expect(page.getByTestId('cashier-sheet')).toHaveCount(0);
  await expect(cashier).toHaveAttribute('aria-label', 'Cashier: Dee Cashier');
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.device-cashier'))).not.toBeNull();
});

test('a scan closes the cashier-check sheet like a panel, and adds', async ({ page }) => {
  const till = await openDeviceTill(page);
  await openCashierCheck(page);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe('INPUT');
  await wedgeScan(page, '2000000000015');
  await expect(page.getByTestId('cashier-check-username')).toHaveCount(0);
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expect(page.getByTestId('register-bar-cashier')).toHaveAttribute('aria-label', `Cashier: ${till.name}`);
});

test('while the store has not answered whether it checks cashiers, a device-key till lists only its own parked sales', async ({ page }) => {
  const till = await openDeviceTill(page);
  const mug = page.getByTestId('product-tile-Tally Fixture Mug');
  await mug.click();
  await chooseCheckedCashier(page, till);
  await mug.click();
  await mug.click();
  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('stop-cashier').click();
  await expect(page.getByTestId('register-bar-cashier')).toHaveAttribute('aria-label', `Cashier: ${till.name}`);
  // An aborted probe stays unknown (cashierCheck null); a held one is released by unroute and answers (#975 review).
  await page.route('**/tally/v1/info', route => route.abort());
  await page.reload();
  await expect(page.getByTestId('sale-settings-retrying')).toBeVisible();
  await page.unroute('**/tally/v1/info');
  await page.getByTestId('parked-open').click();
  const rows = page.getByTestId(/^parked-row-/);
  await expect(rows.filter({ hasText: '€9.52' })).toBeVisible();
  await expect(rows.filter({ hasText: '€19.04' })).toHaveCount(0);
});

test('a split sale, part cash and part card, is applied by the plugin with both payments', async ({ page }) => {
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  const sent = page.waitForResponse((response) => response.request().method() === 'POST'
    && response.url().endsWith('/tally/v1/commands') && (response.request().postData() ?? '').includes('order.create'));
  await checkout(page);
  await page.getByTestId('tender-method-cash').click();
  // The keypad has no decimal key: digits shift in from the right, so 5, 0, 0 is €5.00.
  for (const key of ['5', '0', '0']) await page.getByTestId(`tender-keypad-key-${key}`).click();
  await page.getByTestId('tender-take').click();
  await expect(page.getByTestId('tender-complete')).toBeDisabled();
  await page.getByTestId('tender-method-external').click();
  // The pane pre-types the remaining balance after the cash payment is taken.
  await page.getByTestId('tender-take').click();
  await expect(page.locator('[data-testid^="tender-leg-"]:not([data-testid$="-status"]):not([data-testid$="-void"]):not([data-testid$="-time"])')).toHaveCount(2);
  await expect(page.getByTestId('tender-complete')).toBeEnabled();
  await page.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  const response = await sent;
  expect(response.status()).toBe(200);
  const command = response.request().postDataJSON().commands.find(({ type }: { type: string }) => type === 'order.create');
  const payments: { method: string; amountMinor: number }[] = command.payload.payments;
  expect(payments).toHaveLength(2);
  expect(payments.map(({ method }) => method)).toEqual(['cash', 'external']);
  expect(payments.reduce((sum, payment) => sum + payment.amountMinor, 0)).toBe(command.payload.totalMinor);
  const result = (await response.json()).results.find(({ id }: { id: string }) => id === command.id);
  expect(result.status).toBe('applied');
});

test('fees, a shipping charge and a custom item, one with a tax class, are applied by the plugin with the receipt\'s totals', async ({ page }) => {
  const sent: { type: string; version: number; payload: { clientOrderId: string } }[] = [];
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() === 'POST') {
      sent.push(...route.request().postDataJSON().commands.filter(({ type }: { type: string }) => type === 'order.create'));
    }
    return route.continue();
  });
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  const cart = page.getByTestId('cart');
  const form = cart.getByRole('group', { name: 'Add charge' });
  for (const [kind, name, amount, taxClass] of [
    ['Custom item', 'Repair', '10.00'], ['Fee', 'Gift wrap', '2.00', 'Reduced DE'], ['Shipping', 'Courier', '5.00'],
  ]) {
    await cart.getByTestId('add-charge').click();
    await form.getByRole('button', { name: kind, exact: true }).click();
    await form.getByLabel(CHARGE_NAME_LABEL[kind], { exact: true }).fill(name);
    await form.getByLabel('Amount', { exact: true }).fill(amount);
    if (taxClass) await form.getByRole('group', { name: 'Tax class' }).getByRole('button', { name: taxClass, exact: true }).click();
    await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
    await expect(form).toHaveCount(0);
  }
  await cart.getByTestId('add-charge').click();
  await form.getByRole('button', { name: 'Shipping', exact: true }).click();
  await form.getByLabel(CHARGE_NAME_LABEL.Shipping, { exact: true }).fill('Courier 2');
  await form.getByLabel('Amount', { exact: true }).fill('3.00');
  await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  // vendurepos.cart.shipping_single (lib/app-strings.ts).
  await expect(form.getByRole('alert')).toHaveText('This store takes one shipping charge per order.');
  await form.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(cart.getByTestId('cart-shipping-1')).toHaveCount(0);
  const expectFigures = async (prefix: 'cart' | 'receipt', figures: Record<string, string>) => {
    const scope = prefix === 'cart' ? cart : page.getByTestId('receipt');
    for (const [id, text] of Object.entries(figures)) await expect(scope.getByTestId(`${prefix}-${id}`)).toHaveText(text);
  };
  // Seed: excluding tax, per_rate_group_items / half_up. Standard (800 + 1000 + 500) × 19 % = 437;
  // Reduced 200 × 7 % = 14. Subtotal excludes charges: 1800; total 1800 + 200 + 500 + 451 = 2951.
  const figures = { subtotal: '€18.00', tax: '€4.51', 'tax-Standard DE 19%': '€4.37', 'tax-Reduced DE 7%': '€0.14', total: '€29.51' };
  await expectFigures('cart', { ...figures, 'fee-0-amount': '€2.00', 'shipping-0-amount': '€5.00' });
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await typeAmount(page, '30.00');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expectFigures('receipt', { ...figures, 'fee-0': '€2.00', 'shipping-0': '€5.00', change: '€0.49' });
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  const orderId = sent[0].payload.clientOrderId;
  expect(sent.every((command) => command.version === 5 && command.payload.clientOrderId === orderId)).toBe(true);
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const onStore = async () => (await (await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { totalWithTax shippingWithTax } } }',
      variables: { id: orderId },
    },
  })).json()).data.orders.items;
  // A Standard-class fee would give 2975 instead: the plugin must honour category id 2.
  await expect.poll(onStore, { timeout: 30_000 }).toEqual([{ totalWithTax: 2951, shippingWithTax: 595 }]);
});

// Two TALLY-FEE surcharges and no TALLY-ROUNDING (packages/vendure-plugin/src/service/constants.ts), which bridges a drift.
const ORDER_ON_STORE = 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { total totalWithTax surcharges { sku } } } }';
const ORDER_SURCHARGES_ON_STORE = 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { totalWithTax surcharges { sku priceWithTax } } } }';
type SentOrder = { payload: { clientOrderId: string; fees: Record<string, unknown>[]; shipping?: Record<string, unknown>[] } };

test('a percent fee and a tax-exclusive fee reach the store in its own mode, and the order is accepted a cent-exact', async ({ page }) => {
  const sent: SentOrder[] = [];
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() === 'POST') {
      sent.push(...route.request().postDataJSON().commands.filter(({ type }: { type: string }) => type === 'order.create'));
    }
    return route.continue();
  });
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  const cart = page.getByTestId('cart');
  const form = cart.getByRole('group', { name: 'Add charge' });
  for (const [name, amount, taxClass] of [['Service', '10', 'Standard DE'], ['Gift wrap', '2.00', 'Reduced DE']]) {
    await cart.getByTestId('add-charge').click();
    // lib/sale-cart.tsx: the plugin advertises chargeTaxMode, so the switch shows, starting at the store's mode (off). Left off,
    // nothing differs from the store's mode, and the wire below carries no amountIncludesTax.
    await expect(form.getByRole('switch', { name: 'Amount Includes Tax' })).not.toBeChecked();
    await form.getByLabel(CHARGE_NAME_LABEL.Fee, { exact: true }).fill(name);
    if (name === 'Service') await form.getByTestId('charge-form-unit-percent').click();
    await form.getByLabel('Amount', { exact: true }).fill(amount);
    await form.getByRole('group', { name: 'Tax class' }).getByRole('button', { name: taxClass, exact: true }).click();
    await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
    await expect(form).toHaveCount(0);
  }
  // Seed: excluding tax, per_rate_group_items / half_up. Mug 800; Service 10% × 800 = 80; Gift wrap 200 net.
  // Standard (800 + 80) × 19 % = 167.2 → 167; Reduced 200 × 7 % = 14; tax 181; net 1080; total 1261.
  await expect(cart.getByTestId('cart-fee-0-amount')).toHaveText('€0.80');
  await expect(cart.getByTestId('cart-fee-1-amount')).toHaveText('€2.00');
  await expect(cart.getByTestId('cart-total')).toHaveText('€12.61');
  await checkout(page);
  await page.getByTestId('tender-method-external').click();
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt').getByTestId('receipt-total')).toHaveText('€12.61');
  await expect(page.getByTestId('receipt').getByTestId('receipt-tax')).toHaveText('€1.81');
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  for (const command of sent) {
    expect(command.payload.fees.map((fee) => fee.amountMinor)).toEqual([80, 200]);
    for (const fee of command.payload.fees) for (const key of ['percent', 'amountIncludesTax']) expect(fee).not.toHaveProperty(key);
  }
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const onStore = async () => (await (await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: ORDER_ON_STORE,
      variables: { id: sent[0].payload.clientOrderId },
    },
  })).json()).data.orders.items;
  // The receipt's net (12.61 − 1.81) and total, with no POS rounding surcharge.
  await expect.poll(onStore, { timeout: 30_000 }).toEqual([{ total: 1080, totalWithTax: 1261, surcharges: [{ sku: 'TALLY-FEE' }, { sku: 'TALLY-FEE' }] }]);
});

test('a tax exempt sale needs its reason before payment, reaches the store with no tax and carries the reason', async ({ page }) => {
  const sent: { payload: { clientOrderId: string; taxExempt?: boolean; taxExemptReason?: { text: string; certificateId?: string } } }[] = [];
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() === 'POST') {
      sent.push(...route.request().postDataJSON().commands.filter(({ type }: { type: string }) => type === 'order.create'));
    }
    return route.continue();
  });
  await signIn(page);
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  const cart = page.getByTestId('cart');
  await cart.getByTestId('order-details-open').click();
  const details = page.getByTestId('order-details');
  const toggle = details.getByRole('switch', { name: 'Tax exempt' });
  const reason = details.getByTestId('order-tax-exempt-reason-input');
  const certificate = details.getByTestId('order-tax-exempt-certificate-input');
  const error = details.getByTestId('order-tax-exempt-reason-error');
  await toggle.click();
  await expect(cart.getByTestId('cart-tax')).toHaveText('€0.00');
  await expect(cart.getByText('Tax exempt', { exact: true })).toBeVisible();
  await expect(cart.getByTestId('cart-total')).toHaveText('€8.00');
  await reason.fill('Wrong');
  await toggle.click();
  await expect(cart.getByTestId('cart-tax')).toHaveText('€1.52');
  await expect(cart.getByTestId('cart-total')).toHaveText('€9.52');
  await expect(reason).toHaveCount(0);
  await toggle.click();
  await expect(reason).toBeVisible();
  await expect(reason).toHaveValue('');
  // A reason saved and then emptied beside a certificate is refused, and the saved one must not survive to Checkout.
  await reason.fill('Wrong');
  await certificate.fill('DE-VAT-42');
  await reason.fill('');
  await expect(error).toHaveText('Add the reason for the exemption, not only the certificate number.');
  await details.getByTestId('order-details-close').click();
  await cart.getByTestId('checkout').click();
  const alert = cart.getByTestId('cart-tax-exempt-reason-alert');
  await expect(alert).toHaveText('Add the exemption reason in Order details before payment.');
  await expect(page.getByTestId('tender-pane')).toHaveCount(0);
  expect(sent).toHaveLength(0);
  await cart.getByTestId('cart-tax-exempt-reason-open').click();
  await expect(certificate).toHaveValue('');
  await reason.fill('Diplomatic mission');
  await certificate.fill('DE-VAT-42');
  await expect(error).toHaveCount(0);
  await details.getByTestId('order-details-close').click();
  await expect(alert).toHaveCount(0);
  await checkout(page);
  await page.getByTestId('tender-method-external').click();
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt.getByTestId('receipt-total')).toHaveText('€8.00');
  await expect(receipt.getByTestId('receipt-tax')).toHaveText('€0.00');
  await expect(receipt.getByText('Tax exempt', { exact: true })).toBeVisible();
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  for (const command of sent) {
    expect(command.payload.taxExempt).toBe(true);
    expect(command.payload.taxExemptReason).toEqual({ text: 'Diplomatic mission', certificateId: 'DE-VAT-42' });
  }
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const onStore = async () => (await (await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { total totalWithTax customFields { tallyTaxExemptReason tallyTaxExemptCertificateId } } } }',
      variables: { id: sent[0].payload.clientOrderId },
    },
  })).json()).data.orders.items;
  await expect.poll(onStore, { timeout: 30_000 }).toEqual([{ total: 800, totalWithTax: 800,
    customFields: { tallyTaxExemptReason: 'Diplomatic mission', tallyTaxExemptCertificateId: 'DE-VAT-42' } }]);
  expect(cspConsole).toEqual([]);
});

test('a till session without the TallyPosTaxExempt permission is offered no tax exemption', async ({ page }) => {
  const login = await page.request.post(`${STORE_URL}/admin-api`, {
    data: {
      query: 'mutation ($username: String!, $password: String!) { login(username: $username, password: $password) { __typename } }',
      variables: { username: USERNAME, password: PASSWORD },
    },
  });
  expect(login.ok()).toBe(true);
  const token = login.headers()['vendure-auth-token'];
  expect(token).toBeTruthy();
  const admin = async (query: string, variables: Record<string, unknown> = {}) => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, {
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN }, data: { query, variables },
    });
    expect(response.ok()).toBe(true);
    const result = await response.json();
    expect(result.errors).toBeUndefined();
    return result.data;
  };
  const { activeChannel } = await admin('query { activeChannel { id } }');
  const suffix = Date.now();
  const { createRole: role } = await admin('mutation ($input: CreateRoleInput!) { createRole(input: $input) { id } }', {
    input: {
      code: `e2e-no-exempt-${suffix}`, description: 'E2E without tax exemption',
      permissions: ['TallyPosSell', 'ReadCatalog', 'ReadSettings', 'ReadCustomer'], channelIds: [activeChannel.id],
    },
  });
  const email = `no-exempt-${suffix}@e2e.example`;
  const password = 'no-exempt-password';
  await admin('mutation ($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }', {
    input: { firstName: 'No', lastName: 'Exemption', emailAddress: email, password, roleIds: [role.id] },
  });
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('order-details-open').click();
  const details = page.getByTestId('order-details');
  await expect(details).toBeVisible();
  await expect(details.getByTestId('order-details-note')).toBeVisible();
  await expect(details.getByTestId('order-tax-exempt-switch')).toHaveCount(0);
  expect(cspConsole).toEqual([]);
});

for (const rewriteInfo of [false, true]) { test(rewriteInfo
  // Forcing /info to advertise exemption isolates the till's own tax-mode guard.
  ? 'in a tax-inclusive channel the till is offered no tax exemption even when /info advertises it'
  // The unmodified /info exercises the plugin and the till together.
  : 'in a tax-inclusive channel the till is offered no tax exemption, and the store advertises none', async ({ browser, page }) => {
  test.setTimeout(3 * 60_000);
  const admin = await superadmin(page);
  const { activeChannel: channel } = await admin('{ activeChannel { id pricesIncludeTax } }');
  try {
    await admin(UPDATE_CHANNEL, { input: { id: channel.id, pricesIncludeTax: true } });
    const context = await browser.newContext();
    await twoStepCheckout(context);
    try {
      const till = await context.newPage();
      const advertised: unknown[] = [];
      await till.route('**/tally/v1/info', async (route) => {
        const response = await route.fetch();
        const body = await response.json();
        // TallyUI's sign-in reads /info without the channel token; the till never uses that read.
        if (route.request().headers()['vendure-token'] === CHANNEL_TOKEN) {
          advertised.push(body.taxExempt);
        }
        const json = rewriteInfo ? { ...body, taxExempt: true, taxExemptReason: 'required' } : body;
        await route.fulfill({ response, json });
      });
      await signIn(till);
      await openRegister(till);
      await till.getByTestId('product-tile-Tally Fixture Mug').click();
      await till.getByTestId('cart').getByTestId('order-details-open').click();
      const details = till.getByTestId('order-details');
      await expect(details).toBeVisible();
      await expect(details.getByTestId('order-details-note')).toBeVisible();
      await expect(details.getByTestId('order-tax-exempt-switch')).toHaveCount(0);
      expect(advertised.length).toBeGreaterThan(0);
      expect(advertised.every((value) => value === false)).toBe(true);
    } finally {
      await Promise.all(context.pages().map((p) => p.unrouteAll({ behavior: 'ignoreErrors' })));
      await context.close();
    }
  } finally {
    await admin(UPDATE_CHANNEL, { input: { id: channel.id, pricesIncludeTax: channel.pricesIncludeTax } });
  }
}); }

// #568 row 9 (app#572): a kept exempt sale must respect the replacement device key's permissions.
test('a till signed in again with a device key without TallyPosTaxExempt refuses its kept exempt sale at tender, and sells it once the exemption is off', async ({ page }) => {
  test.setTimeout(120_000);
  const admin = await superadmin(page);
  const { activeChannel } = await admin('query { activeChannel { id } }');
  const { tallyEnsurePosTillRole: tillRole } = await admin('mutation { tallyEnsurePosTillRole { id } }');
  const suffix = Date.now();
  const { createRole: exemptRole } = await admin('mutation ($input: CreateRoleInput!) { createRole(input: $input) { id } }', {
    input: {
      code: `e2e-exempt-${suffix}`, description: 'E2E tax exemption',
      permissions: ['TallyPosTaxExempt'], channelIds: [activeChannel.id],
    },
  });
  const createKey = 'mutation ($roleIds: [ID!]!, $name: String!) { createApiKey(input: { roleIds: $roleIds, translations: [{ languageCode: en, name: $name }] }) { apiKey entityId } }';
  const { createApiKey: keyA } = await admin(createKey, { roleIds: [tillRole.id, exemptRole.id], name: `E2E exempt till ${suffix}` });
  const { createApiKey: keyB } = await admin(createKey, { roleIds: [tillRole.id], name: `E2E plain till ${suffix}` });
  const infoB = { started: 0, settled: 0 };
  const isInfoB = (request: ReturnType<Route['request']>) => request.method() === 'GET'
    && request.url().includes('/tally/v1/info') && request.headers()['vendure-api-key'] === keyB.apiKey;
  page.on('request', (request) => {
    if (isInfoB(request)) infoB.started += 1;
  });
  page.on('requestfinished', (request) => {
    if (isInfoB(request)) infoB.settled += 1;
  });
  page.on('requestfailed', (request) => {
    if (isInfoB(request)) infoB.settled += 1;
  });
  const sent: { payload: { clientOrderId: string; taxExempt?: boolean; taxExemptReason?: { text: string; certificateId?: string } } }[] = [];
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() === 'POST') {
      sent.push(...route.request().postDataJSON().commands.filter(({ type }: { type: string }) => type === 'order.create'));
    }
    return route.continue();
  });

  await page.goto('/');
  await page.getByTestId('sign-in-kind-api-key').click();
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-api_key').fill(keyA.apiKey);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-barcode_field').fill('barcode');
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  const cart = page.getByTestId('cart');
  await cart.getByTestId('order-details-open').click();
  const details = page.getByTestId('order-details');
  const toggle = details.getByRole('switch', { name: 'Tax exempt' });
  await toggle.click();
  await details.getByTestId('order-tax-exempt-reason-input').fill('Diplomatic mission');
  await details.getByTestId('order-details-close').click();
  await expect(cart.getByTestId('cart-tax')).toHaveText('€0.00');
  await expect(cart.getByTestId('cart-total')).toHaveText('€8.00');
  await expect(cart.getByText('Tax exempt', { exact: true })).toBeVisible();

  // Trigger the refusal without a reload: the in-place sign-in, not boot, must re-read /info.
  await admin('mutation ($ids: [ID!]!) { deleteApiKeys(ids: $ids) { result } }', { ids: [keyA.entityId] });
  await page.getByTestId('products-open').click();
  await page.getByTestId('products-refresh').click();
  const signInAgain = page.getByTestId('sign-in-again');
  await expect(signInAgain).toBeVisible();
  await expect(signInAgain).toContainText("This till's device key was refused.");
  await signInAgain.getByTestId('sign-in-again-api-key').fill(keyB.apiKey);
  await signInAgain.getByTestId('sign-in-again-submit').click();
  await expect(signInAgain).toHaveCount(0);
  // use-sale-settings' keep retains the old capabilities until key B's /info read lands.
  await expect.poll(() => infoB.started >= 2 && infoB.settled === infoB.started).toBe(true);
  await page.getByTestId('products-open').click();
  await expect(cart.getByTestId('cart-total')).toHaveText('€8.00');
  await checkout(page);
  await expect(cart.getByText('This store does not accept tax exempt sales.', { exact: true })).toBeVisible();
  await expect(page.getByTestId('tender-pane')).toHaveCount(0);
  expect(sent).toEqual([]);

  // The switch stays visible so the cashier can remove the kept exemption.
  await cart.getByTestId('order-details-open').click();
  await expect(toggle).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.click();
  await expect(cart.getByTestId('cart-tax')).toHaveText('€1.52');
  await expect(cart.getByTestId('cart-total')).toHaveText('€9.52');
  await expect(cart.getByText('This store does not accept tax exempt sales.', { exact: true })).toHaveCount(0);
  await expect(details.getByTestId('order-tax-exempt-switch')).toHaveCount(0);
  await details.getByTestId('order-details-close').click();

  await checkout(page);
  await page.getByTestId('tender-method-external').click();
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect.poll(() => sent.length).toBe(1);
  for (const command of sent) {
    expect(command.payload.taxExempt).not.toBe(true);
    expect(command.payload.taxExemptReason).toBeUndefined();
  }
  await admin('mutation ($ids: [ID!]!) { deleteApiKeys(ids: $ids) { result } }', { ids: [keyB.entityId] });
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

for (const withCapability of [false, true]) { test(withCapability
  ? 'with chargeTaxMode, in a tax-inclusive channel, a fee and shipping entered without tax reach the store as entered, a cent-exact'
  : 'in a tax-inclusive channel, a fee and shipping entered without tax reach the store a cent-exact', async ({ browser, page }) => {
  test.setTimeout(3 * 60_000);
  const admin = await superadmin(page);
  const { activeChannel: channel } = await admin('{ activeChannel { id pricesIncludeTax } }');
  try {
    await admin(UPDATE_CHANNEL, { input: { id: channel.id, pricesIncludeTax: true } });
    // A new context is a new till: it signs in and reads the channel's tax mode afresh.
    const context = await browser.newContext();
    await twoStepCheckout(context);
    try {
      const till = await context.newPage();
      const sent: SentOrder[] = [];
      await till.route('**/tally/v1/commands', (route) => {
        if (route.request().method() === 'POST') {
          sent.push(...route.request().postDataJSON().commands.filter(({ type }: { type: string }) => type === 'order.create'));
        }
        return route.continue();
      });
      // Only the capability-absent variant strips chargeTaxMode from /info to simulate a plugin before app#523.
      const advertised: unknown[] = [];
      if (!withCapability) await till.route('**/tally/v1/info', async (route) => {
        const response = await route.fetch();
        const { chargeTaxMode, ...body } = await response.json();
        advertised.push(chargeTaxMode);
        await route.fulfill({ response, json: body });
      });
      await signIn(till);
      await openRegister(till);
      await till.getByTestId('product-tile-Tally Fixture Mug').click();
      const cart = till.getByTestId('cart');
      const form = cart.getByRole('group', { name: 'Add charge' });
      for (const [kind, name, amount, taxClass] of [['Fee', 'Service', '0.99', 'Reduced DE'], ['Shipping', 'Courier', '4.99', 'Standard DE']]) {
        await cart.getByTestId('add-charge').click();
        await form.getByRole('button', { name: kind, exact: true }).click();
        await form.getByLabel(CHARGE_NAME_LABEL[kind], { exact: true }).fill(name);
        await form.getByLabel('Amount', { exact: true }).fill(amount);
        await form.getByRole('switch', { name: 'Amount Includes Tax' }).click();
        await form.getByRole('group', { name: 'Tax class' }).getByRole('button', { name: taxClass, exact: true }).click();
        await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
        await expect(form).toHaveCount(0);
      }
      // The switch starts on (the store's mode): off, the amount is net. Seed flipped to including tax, per_rate_group_items / half_up (dev store's OrderLevelTaxCalculationStrategy).
      // Mug 800 gross. Service 99 net at 7 %: tax 6.93 → 7, gross 106. Courier 499 net at 19 %: tax 94.81 → 95, gross 594.
      // Total 800 + 106 + 594 = 1500. Vendure's nets of the gross charges: 106 / 1.07 = 99.07 → 99; 594 / 1.19 = 499.16 → 499.
      await expect(cart.getByTestId('cart-fee-0-amount')).toHaveText('€1.06');
      await expect(cart.getByTestId('cart-shipping-0-amount')).toHaveText('€5.94');
      await expect(cart.getByTestId('cart-total')).toHaveText('€15.00');
      await checkout(till);
      await till.getByTestId('tender-method-external').click();
      await takePayment(till);
      await till.getByTestId('tender-pane').getByTestId('tender-complete').click();
      await expect(till.getByTestId('receipt').getByTestId('receipt-total')).toHaveText('€15.00');
      await expect.poll(() => sent.length).toBeGreaterThan(0);
      if (withCapability) {
        // Sent as entered (nets 99 and 499, amountIncludesTax false); Vendure grosses them to the same 106 and 594.
        for (const { payload } of sent) {
          expect([payload.fees.map(({ amountMinor, amountIncludesTax }) => ({ amountMinor, amountIncludesTax })),
            payload.shipping?.map(({ amountMinor, amountIncludesTax }) => ({ amountMinor, amountIncludesTax }))])
            .toEqual([[{ amountMinor: 99, amountIncludesTax: false }], [{ amountMinor: 499, amountIncludesTax: false }]]);
        }
      } else {
        for (const { payload } of sent) {
          expect([payload.fees.map((fee) => fee.amountMinor), payload.shipping?.map((line) => line.amountMinor)]).toEqual([[106], [594]]);
        }
        expect(advertised.length).toBeGreaterThan(0);
        expect(advertised.every((value) => JSON.stringify(value) === '{"v":1}')).toBe(true);
        for (const { payload } of sent) {
          for (const charge of [...payload.fees, ...(payload.shipping ?? [])]) expect(charge).not.toHaveProperty('amountIncludesTax');
        }
      }
      const onStore = async () => (await admin(ORDER_ON_STORE, { id: sent[0].payload.clientOrderId })).orders.items;
      await expect.poll(onStore, { timeout: 30_000 }).toMatchObject([{ totalWithTax: 1500, surcharges: [{ sku: 'TALLY-FEE' }] }]);
    } finally {
      await Promise.all(context.pages().map((p) => p.unrouteAll({ behavior: 'ignoreErrors' })));
      await context.close();
    }
  } finally {
    await admin(UPDATE_CHANNEL, { input: { id: channel.id, pricesIncludeTax: channel.pricesIncludeTax } });
  }
}); }

test('with chargeTaxMode, a fee entered including tax in a tax-exclusive channel reaches the store as entered, its gross kept', async ({ page }) => {
  const sent: (SentOrder & { payload: { totalMinor: number } })[] = [];
  await page.route('**/tally/v1/commands', (route) => {
    if (route.request().method() === 'POST') {
      sent.push(...route.request().postDataJSON().commands.filter(({ type }: { type: string }) => type === 'order.create'));
    }
    return route.continue();
  });
  await signIn(page);
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  const cart = page.getByTestId('cart');
  const form = cart.getByRole('group', { name: 'Add charge' });
  await cart.getByTestId('add-charge').click();
  await form.getByRole('button', { name: 'Fee', exact: true }).click();
  await form.getByLabel(CHARGE_NAME_LABEL.Fee, { exact: true }).fill('Service');
  await form.getByLabel('Amount', { exact: true }).fill('9.99');
  const includesTax = form.getByRole('switch', { name: 'Amount Includes Tax' });
  await expect(includesTax).not.toBeChecked();
  await includesTax.click();
  await expect(includesTax).toBeChecked();
  await form.getByRole('group', { name: 'Tax class' }).getByRole('button', { name: 'Standard DE', exact: true }).click();
  await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  await expect(form).toHaveCount(0);
  // 9.99 gross at 19 % has no net cent that re-taxes to it (839 → 9.98, 840 → 10.00). Sent as entered, the fee keeps its gross 9.99 on the store;
  // the store's order-level strategy re-taxes the rate group from nets ((800 + 839) × 19 % = 311.41 → 311), and the plugin bridges that cent.
  const cartTotal = await cart.getByTestId('cart-total').textContent();
  await checkout(page);
  await page.getByTestId('tender-method-external').click();
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt').getByTestId('receipt-total')).toHaveText(cartTotal!);
  await expect(page.getByTestId('receipt').getByTestId('receipt-total')).toHaveText('€19.51');
  await expect.poll(() => sent.length).toBeGreaterThan(0);
  for (const { payload } of sent) expect(payload.fees).toEqual([expect.objectContaining({ amountMinor: 999, amountIncludesTax: true })]);
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const onStore = async () => (await (await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: { query: ORDER_SURCHARGES_ON_STORE, variables: { id: sent[0].payload.clientOrderId } },
  })).json()).data.orders.items;
  await expect.poll(onStore, { timeout: 30_000 }).toEqual([{ totalWithTax: sent[0].payload.totalMinor,
    surcharges: [{ sku: 'TALLY-FEE', priceWithTax: 999 }, { sku: 'TALLY-ROUNDING', priceWithTax: 1 }] }]);
  expect(cartTotal).toEqual(`€${(sent[0].payload.totalMinor / 100).toFixed(2)}`);
});

test.describe('register v2 (docs/adr/0006-register-v2.md)', () => {
  type RegisterResult = {
    id: string; status: string;
    register?: {
      session?: { id: string; status: string; openingFloatMinor: number };
      resumed?: { fromSessionId: string }; superseded?: { sessionId: string };
    };
    error?: { code: string; data?: { sessionId: string } };
  };
  function captureCommands(page: Page) {
    const commands: SentCommand[] = [];
    const results = new Map<string, RegisterResult>();
    page.on('response', async (response) => {
      if (response.request().method() !== 'POST' || !response.url().endsWith('/tally/v1/commands')) return;
      commands.push(...response.request().postDataJSON().commands);
      for (const result of ((await response.json().catch(() => ({}))).results ?? []) as RegisterResult[]) results.set(result.id, result);
    });
    return { commands, results };
  }

  test('a till that lost its local state resumes its own open session', async ({ browser, page: a }) => {
    test.setTimeout(180_000);
    const contextC = await browser.newContext();
    await twoStepCheckout(contextC);
    try {
      const aCapture = captureCommands(a);
      await signIn(a);
      await openAllProducts(a);
      await a.getByTestId('product-tile-Tally Fixture Mug').click();
      await openRegister(a, '100.00');
      await expect.poll(() => aCapture.results.get(aCapture.commands.find(({ type }) => type === 'register.session.open')?.id ?? '')?.status, { timeout: 30_000 }).toBe('applied');
      const liveId = aCapture.commands.find(({ type }) => type === 'register.session.open')!.payload.sessionId;
      const ids = await a.evaluate(([deviceKey, registerKey]) => ({
        [deviceKey]: localStorage.getItem(deviceKey)!, [registerKey]: localStorage.getItem(registerKey)!,
      }), [DEVICE_ID_KEY, BOUND_REGISTER_ID_KEY]);
      await contextC.addInitScript((ids) => {
        for (const [key, value] of Object.entries(ids)) {
          if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
        }
      }, ids);
      const c = await contextC.newPage();
      const cCapture = captureCommands(c);
      await signIn(c);
      await openAllProducts(c);
      await c.getByTestId('product-tile-Tally Fixture Mug').click();
      await expect(c.getByTestId('open-register-card')).toBeVisible();
      await openRegister(c, '50.00');
      await expect.poll(() => cCapture.results.get(cCapture.commands.find(({ type }) => type === 'register.session.open')?.id ?? '')?.status, { timeout: 30_000 }).toBe('applied');
      const resumedOpen = cCapture.commands.find(({ type }) => type === 'register.session.open')!;
      expect(cCapture.results.get(resumedOpen.id)?.register).toMatchObject({
        session: { id: liveId, status: 'open', openingFloatMinor: 10000 },
        resumed: { fromSessionId: resumedOpen.payload.sessionId },
      });
      await expect(c.getByTestId('register-conflict')).toHaveCount(0);
      await openRegisterPanel(c);
      const paidIn = c.getByTestId('register-panel').getByTestId('register-panel-paid-in');
      await waitForBoxSettled(paidIn, "Expected the register panel's Paid in to keep the same box for three consecutive reads");
      await paidIn.click();
      const sheet = c.getByTestId('movement-sheet');
      await sheet.getByTestId('movement-amount').fill('5.00');
      await sheet.getByTestId('movement-reason').fill('Resume check');
      await sheet.getByTestId('movement-confirm').click();
      await expect(sheet).toHaveCount(0);
      await expect.poll(() => cCapture.results.get(cCapture.commands.find(({ type, payload }) => type === 'register.movement.record' && payload.reason === 'Resume check')?.id ?? '')?.status, { timeout: 30_000 }).toBe('applied');
      expect(await cspViolations(a)).toEqual([]);
      expect(await cspViolations(c)).toEqual([]);
    } finally {
      await contextC.close();
    }
  });

  test('another till takes the register over; the first till is told; a third chooses another register', async ({ browser, page: a }) => {
    test.setTimeout(180_000);
    const contextB = await browser.newContext();
    await twoStepCheckout(contextB);
    try {
      const aCapture = captureCommands(a);
      await signIn(a);
      await openAllProducts(a);
      await a.getByTestId('product-tile-Tally Fixture Mug').click();
      await openRegister(a, '100.00');
      await expect.poll(() => aCapture.results.get(aCapture.commands.find(({ type }) => type === 'register.session.open')?.id ?? '')?.status, { timeout: 30_000 }).toBe('applied');
      const liveId = aCapture.commands.find(({ type }) => type === 'register.session.open')!.payload.sessionId;
      const boundId = await a.evaluate((key) => localStorage.getItem(key)!, BOUND_REGISTER_ID_KEY);
      // One cash sale in A's session, on the store before B takes the register over.
      await checkout(a);
      await takePayment(a);
      await a.getByTestId('tender-pane').getByTestId('tender-complete').click();
      await expect(a.getByTestId('receipt')).toBeVisible();
      await a.getByTestId('new-sale').click();
      await expect.poll(() => aCapture.results.get(aCapture.commands.find(({ type }) => type === 'order.create')?.id ?? '')?.status, { timeout: 30_000 }).toBe('applied');
      await contextB.addInitScript(({ key, value }) => {
        if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
      }, { key: BOUND_REGISTER_ID_KEY, value: boundId });
      const b = await contextB.newPage();
      const bCapture = captureCommands(b);
      await signIn(b);
      await openAllProducts(b);
      await b.getByTestId('product-tile-Tally Fixture Mug').click();
      await b.getByTestId('open-register-amount').fill('20.00');
      await b.getByTestId('open-register-button').click();
      await expect(b.getByTestId('register-conflict')).toBeVisible();
      await expect(b.getByTestId('register-conflict')).toContainText('This register is open on another till');
      await expect(b.getByTestId('register-take-over')).toBeVisible();
      await expect.poll(() => bCapture.results.get(bCapture.commands.find(({ type }) => type === 'register.session.open')?.id ?? ''), { timeout: 30_000 }).toMatchObject({
        status: 'rejected', error: { code: 'register_session_already_open', data: { sessionId: liveId } },
      });
      await b.getByTestId('register-take-over').click();
      await expect(b.getByTestId('register-conflict')).toHaveCount(0);
      await expect(b.getByTestId('register-open-panel')).toBeVisible();
      const takenOpen = () => bCapture.commands.filter(({ type }) => type === 'register.session.open')
        .map(({ id }) => bCapture.results.get(id)).find((result) => result?.status === 'applied' && result.register?.superseded?.sessionId === liveId);
      await expect.poll(takenOpen, { timeout: 30_000 }).toBeDefined();
      const takenId = takenOpen()!.register!.session!.id;
      expect(takenId).not.toBe(liveId);
      await openRegisterPanel(a);
      const paidIn = a.getByTestId('register-panel').getByTestId('register-panel-paid-in');
      await waitForBoxSettled(paidIn, "Expected the register panel's Paid in to keep the same box for three consecutive reads");
      await paidIn.click();
      const sheet = a.getByTestId('movement-sheet');
      await sheet.getByTestId('movement-amount').fill('5.00');
      await sheet.getByTestId('movement-reason').fill('After take-over');
      await sheet.getByTestId('movement-confirm').click();
      await expect(sheet).toHaveCount(0);
      await expect.poll(() => aCapture.results.get(aCapture.commands.find(({ type, payload }) => type === 'register.movement.record' && payload.reason === 'After take-over')?.id ?? ''), { timeout: 30_000 }).toMatchObject({
        status: 'rejected', error: { code: 'register_session_superseded' },
      });
      await expect(a.getByTestId('open-register-card')).toBeVisible();
      await expect(a.getByTestId('register-open-panel')).toHaveCount(0);
      // TAKEN1: that sale is on no closing report, and Orders says so.
      await a.getByTestId('orders-open').click();
      await chooseTillOrders(a);
      const takenOver = a.getByTestId(`taken-over-${liveId}`);
      await expect(a.getByTestId('orders-scope-till-count')).toHaveText('1');
      await expect(takenOver).toContainText('A register was taken over by another till');
      // Only the time: a till signed in with a password sends no name (taken-over.test.tsx T4 has the name).
      await expect(takenOver).toContainText('Taken over ');
      await expect(takenOver).toContainText('1 sale,');
      await a.screenshot({ path: 'test-results/taken-over.png' });
      await a.getByTestId(`taken-over-${liveId}-handled`).click();
      await expect(takenOver).toHaveCount(0);
      await expect(a.getByTestId('orders-scope-till-count')).toHaveCount(0);
      await a.getByTestId('orders-open').click();
      const contextD = await browser.newContext();
      await twoStepCheckout(contextD);
      try {
        await contextD.addInitScript(({ key, value }) => {
          if (localStorage.getItem(key) === null) localStorage.setItem(key, value);
        }, { key: BOUND_REGISTER_ID_KEY, value: boundId });
        const d = await contextD.newPage();
        const dCapture = captureCommands(d);
        await signIn(d);
        await openAllProducts(d);
        await d.getByTestId('product-tile-Tally Fixture Mug').click();
        await d.getByTestId('open-register-amount').fill('30.00');
        await d.getByTestId('open-register-button').click();
        await expect(d.getByTestId('register-conflict')).toBeVisible();
        await d.getByTestId('register-choose-another').click();
        await expect(d.getByTestId('register-conflict')).toHaveCount(0);
        await expect(d.getByTestId('open-register-card')).toBeVisible();
        await expect.poll(() => d.evaluate((key) => localStorage.getItem(key), BOUND_REGISTER_ID_KEY)).not.toBe(boundId);
        await openRegister(d, '30.00');
        const latestOpen = () => dCapture.results.get(dCapture.commands.filter(({ type }) => type === 'register.session.open').at(-1)?.id ?? '');
        await expect.poll(() => latestOpen()?.status, { timeout: 30_000 }).toBe('applied');
        expect(latestOpen()?.register?.superseded).toBeUndefined();
        expect(latestOpen()?.register?.resumed).toBeUndefined();
        expect(await cspViolations(a)).toEqual([]);
        expect(await cspViolations(b)).toEqual([]);
        expect(await cspViolations(d)).toEqual([]);
      } finally {
        await contextD.close();
      }
    } finally {
      await contextB.close();
    }
  });

  test('a till that picks a register open on another till in Settings gets the conflict card, never a second drawer', async ({ browser, page: a }) => {
    test.setTimeout(180_000);
    const contextB = await browser.newContext();
    await twoStepCheckout(contextB);
    try {
      const aCapture = captureCommands(a);
      await signIn(a);
      await openAllProducts(a);
      await a.getByTestId('product-tile-Tally Fixture Mug').click();
      await openRegister(a, '100.00');
      await expect.poll(() => aCapture.results.get(aCapture.commands.find(({ type }) => type === 'register.session.open')?.id ?? '')?.status, { timeout: 30_000 }).toBe('applied');
      const boundId = await a.evaluate((key) => localStorage.getItem(key)!, BOUND_REGISTER_ID_KEY);
      const b = await contextB.newPage();
      const bCapture = captureCommands(b);
      await signIn(b);
      await b.getByTestId('settings-open').click();
      await b.getByTestId('settings-section-general').click();
      await expect(b.getByTestId(`register-choice-${boundId}-status`)).toContainText('Open since');
      await b.getByTestId(`register-choice-${boundId}`).click();
      await expect(b.getByTestId(`register-choice-${boundId}`)).toHaveAttribute('aria-checked', 'true');
      await b.getByTestId('settings-back').click();
      await openAllProducts(b);
      await b.getByTestId('product-tile-Tally Fixture Mug').click();
      await b.getByTestId('open-register-amount').fill('20.00');
      await b.getByTestId('open-register-button').click();
      await expect(b.getByTestId('register-conflict')).toBeVisible();
      await expect(b.getByTestId('register-conflict')).toContainText('This register is open on');
      await expect(b.getByTestId('register-open-panel')).toHaveCount(0);
      await expect.poll(() => bCapture.results.get(bCapture.commands.find(({ type }) => type === 'register.session.open')?.id ?? ''), { timeout: 30_000 }).toMatchObject({
        status: 'rejected', error: { code: 'register_session_already_open' },
      });
    } finally {
      await contextB.close();
    }
  });

  test('Settings opened before the register open reaches the store shows Open since once it lands', async ({ page }) => {
    await signIn(page);
    await openAllProducts(page);
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const hold = async (route: Route) => { if (route.request().method() === 'POST') await released; await route.continue(); };
    await page.route('**/tally/v1/commands', hold);
    try {
      await openRegister(page, '50.00');
      await page.getByTestId('settings-open').click();
      await page.getByTestId('settings-section-general').click();
      await expect(page.getByTestId('register-choice-own')).toBeVisible();
      await expect(page.getByTestId('register-choice-own-status')).toHaveCount(0);
      release();
      await expect(page.getByTestId('register-choice-own-status')).toContainText('Open since');
    } finally {
      await page.unroute('**/tally/v1/commands', hold);
    }
  });
});

test('a password account without POS access is refused at sign-in and keeps no session', async ({ page }) => {
  const login = await page.request.post(`${STORE_URL}/admin-api`, {
    data: {
      query: 'mutation ($username: String!, $password: String!) { login(username: $username, password: $password) { __typename } }',
      variables: { username: USERNAME, password: PASSWORD },
    },
  });
  expect(login.ok()).toBe(true);
  const token = login.headers()['vendure-auth-token'];
  expect(token).toBeTruthy();
  const admin = async (query: string, variables: Record<string, unknown> = {}) => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, {
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN }, data: { query, variables },
    });
    expect(response.ok()).toBe(true);
    const result = await response.json();
    expect(result.errors).toBeUndefined();
    return result.data;
  };
  const { activeChannel } = await admin('query { activeChannel { id } }');
  const suffix = Date.now();
  const { createRole: role } = await admin('mutation ($input: CreateRoleInput!) { createRole(input: $input) { id } }', {
    input: {
      code: `e2e-no-pos-${suffix}`, description: 'E2E without POS access',
      permissions: ['ReadCatalog', 'ReadSettings', 'ReadCustomer'], channelIds: [activeChannel.id],
    },
  });
  const email = `no-pos-${suffix}@e2e.example`;
  const password = 'no-pos-password';
  await admin('mutation ($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }', {
    input: { firstName: 'No', lastName: 'POS', emailAddress: email, password, roleIds: [role.id] },
  });

  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('sign-in-error')).toHaveText("This account can't use the POS on this store. Ask the store's admin for POS access (the TallyPosSell permission).");
  await expect(page).toHaveURL(/\/sign-in$/);
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.session'))).toBeNull();
  await expectCspMeta(page);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('a role without Read order sees a notice in the Orders panel and is not asked to sign in again', async ({ page }) => {
  const login = await page.request.post(`${STORE_URL}/admin-api`, {
    data: {
      query: 'mutation ($username: String!, $password: String!) { login(username: $username, password: $password) { __typename } }',
      variables: { username: USERNAME, password: PASSWORD },
    },
  });
  expect(login.ok()).toBe(true);
  const token = login.headers()['vendure-auth-token'];
  expect(token).toBeTruthy();
  const admin = async (query: string, variables: Record<string, unknown> = {}) => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, {
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN }, data: { query, variables },
    });
    expect(response.ok()).toBe(true);
    const result = await response.json();
    expect(result.errors).toBeUndefined();
    return result.data;
  };
  const { activeChannel } = await admin('query { activeChannel { id } }');
  const suffix = Date.now();
  const { createRole: role } = await admin('mutation ($input: CreateRoleInput!) { createRole(input: $input) { id } }', {
    input: {
      code: `e2e-no-orders-${suffix}`, description: 'E2E without Read order',
      permissions: ['TallyPosSell', 'ReadCatalog', 'ReadSettings', 'ReadCustomer'], channelIds: [activeChannel.id],
    },
  });
  const email = `no-orders-${suffix}@e2e.example`;
  const password = 'no-orders-password';
  await admin('mutation ($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }', {
    input: { firstName: 'No', lastName: 'Orders', emailAddress: email, password, roleIds: [role.id] },
  });

  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await page.getByTestId('orders-open').click();
  await expect(page.getByTestId('orders-history-notice')).toHaveText("This till can't read the store's orders: its role lacks the Read order permission. Ask the store's admin to add it.");
  await expect(page.getByTestId('orders-history-retry')).toHaveCount(0);
  await expect(page.getByTestId('sign-in-again')).toHaveCount(0);
  await expect(page.getByTestId('orders-notice')).toHaveCount(0);
  await expectCspMeta(page);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('a till refund: a cash sale is refunded a mug at a time, the first resent after no answer; Vendure refunds it and expected cash drops', async ({ page }) => {
  // Every command the till sends, the aborted one included, and the store's answer to each.
  type RefundResult = { id: string; status: string; refund?: { totalMinor: number; byMethod: Record<string, number> } };
  const commands: SentCommand[] = [];
  const results = new Map<string, RefundResult>();
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/tally/v1/commands')) commands.push(...request.postDataJSON().commands);
  });
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST' || !response.url().endsWith('/tally/v1/commands')) return;
    for (const result of ((await response.json().catch(() => ({}))).results ?? []) as RefundResult[]) results.set(result.id, result);
  });
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  await openRegister(page, '100.00');
  // Two mugs, €8.00 + 19 % = €9.52 each, paid in cash.
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€19.04');
  await typeAmount(page, '19.04');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();

  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const panel = page.getByTestId('orders-panel');
  await expect(panel.getByText(/· Synced$/)).toHaveCount(1, { timeout: 30_000 });
  await panel.getByTestId(/^order-open-/).first().click();
  await expect(page.getByTestId('order-sheet')).toContainText('€19.04');

  // The first refund's batch never gets an answer; everything else reaches the store.
  let aborted = false;
  const noAnswer = (route: Route) => {
    const request = route.request();
    if (!aborted && request.method() === 'POST' && (request.postData() ?? '').includes('"order.refund"')) {
      aborted = true;
      return route.abort('failed');
    }
    return route.continue();
  };
  await page.route('**/tally/v1/commands', noAnswer);
  const sheet = page.getByTestId('refund-sheet');
  const refundOneMug = async () => {
    await sheet.getByTestId(/^refund-qty-/).first().fill('1');
    await sheet.getByTestId('refund-reason').fill('Damaged');
    await expect(sheet.getByTestId('refund-total')).toHaveText('Refund €9.52');
    await sheet.getByTestId('refund-submit').click();
  };
  await sheet.getByTestId('refund-start').click();
  await refundOneMug();
  await expect(sheet.getByTestId('refund-message')).toHaveText("The store hasn't answered yet. Don't hand back cash until it confirms. Send the refund again: it is never refunded twice.");

  // #1328, #1333: the count names the unconfirmed refund and opens its order back in selling, where Send again is available.
  await page.getByTestId('orders-open').click();
  await openRegisterPanel(page);
  await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
  const count = page.getByTestId('register-count');
  await expect(count.getByTestId('count-amount')).toBeVisible();
  await expect(page.getByTestId('close-warning-waitingRefund')).toContainText('€9.52');
  await expect(page.getByTestId('close-warning-waitingRefund')).toContainText('send it again first');
  await page.getByTestId(/^close-warning-open-/).click();
  await expect(count).toHaveCount(0);
  await expect(page.getByTestId('order-sheet')).toContainText('€19.04');
  await expect(sheet.getByTestId('refund-send-again')).toBeVisible();

  // Send again is the same command under the same refund id, and the store applies it once.
  await page.unroute('**/tally/v1/commands', noAnswer);
  await sheet.getByTestId('refund-send-again').click();
  await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €9.52 to the original payment.');
  const refundsSent = commands.filter(({ type }) => type === 'order.refund');
  expect(refundsSent).toHaveLength(2);
  expect(refundsSent[1].id).toBe(refundsSent[0].id);
  expect(refundsSent[1].payload.clientRefundId).toBe(refundsSent[0].payload.clientRefundId);
  await expect.poll(() => results.get(refundsSent[0].id)?.status).toBe('applied');
  const applied = results.get(refundsSent[0].id)!.refund!;
  expect(applied.totalMinor).toBe(952);
  expect(Object.values(applied.byMethod).reduce((sum, minor) => sum + minor, 0)).toBe(952);

  // The detail re-read the order: one mug is left, and refunding it leaves nothing to refund.
  await sheet.getByTestId('refund-start').click();
  await expect(sheet.getByTestId('refund-form')).toContainText('1 left to refund');
  await refundOneMug();
  await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €9.52 to the original payment.');
  await expect(sheet.getByTestId('refund-start')).toHaveCount(0);

  // Vendure holds both refunds, settled, against the sale's own client order id.
  const clientOrderId = commands.find(({ type }) => type === 'order.create')!.payload.clientOrderId;
  const found = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { payments { refunds { total state } } } } }',
      variables: { id: clientOrderId },
    },
  });
  const orders = (await found.json()).data.orders.items as { payments: { refunds: { total: number; state: string }[] }[] }[];
  expect(orders).toHaveLength(1);
  expect(orders[0].payments.flatMap(({ refunds }) => refunds)).toEqual([{ total: 952, state: 'Settled' }, { total: 952, state: 'Settled' }]);

  // €100.00 float + €19.04 cash sale − €19.04 cash refunded.
  await page.getByTestId('orders-open').click();
  await openRegisterPanel(page);
  await expect(page.getByTestId('register-panel').getByTestId('register-panel-expected')).toContainText('€100.00');
  // The store has confirmed both refunds, so the count has nothing to warn about (#1328).
  await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
  await expect(count.getByTestId('count-amount')).toBeVisible();
  await expect(page.getByTestId('close-warnings')).toHaveCount(0);
  await count.getByTestId('count-back').click();
  await expect(count).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});

test('a till refund of a till-discounted line is priced as the store prices it, a mug at a time (BUG 3)', async ({ page }) => {
  type RefundResult = { id: string; status: string; refund?: { totalMinor: number } };
  const commands: SentCommand[] = [];
  const results = new Map<string, RefundResult>();
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/tally/v1/commands')) commands.push(...request.postDataJSON().commands);
  });
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST' || !response.url().endsWith('/tally/v1/commands')) return;
    for (const result of ((await response.json().catch(() => ({}))).results ?? []) as RefundResult[]) results.set(result.id, result);
  });
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  await openRegister(page, '100.00');
  const cart = page.getByTestId('cart');
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  // TallyUI's DiscountForm on the mug line, as the discounted-sale test opens it: Amount, €1.00, Apply.
  await lineAction(page, 'TALLY-MUG', 'discount');
  const group = cart.getByRole('group', { name: 'Discount on Tally Fixture Mug' });
  await group.getByRole('button', { name: 'Amount' }).click();
  await group.getByLabel('Discount value').fill('1.00');
  await group.getByRole('button', { name: 'Apply' }).click();
  await expect(group).toHaveCount(0);
  // Seed: mug €8.00 excluding tax, Standard DE 19 %. Line 2 × 800 = 1600, €1.00 off = 1500 net, tax 285 (exact): 1785.
  await expect(cart.getByTestId('cart-total')).toHaveText('€17.85');
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€17.85');
  await typeAmount(page, '17.85');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();

  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const panel = page.getByTestId('orders-panel');
  await expect(panel.getByText(/· Synced$/)).toHaveCount(1, { timeout: 30_000 });
  await panel.getByTestId(/^order-open-/).first().click();
  await expect(page.getByTestId('order-sheet')).toContainText('€17.85');

  // The store's figures: the line's proratedLinePriceWithTax is 2 × 952 = 1904, and its TALLY-DISCOUNT surcharge is the
  // net −100 grossed up by the line's 19 %, −119 (exact), so the plugin's line total for a refund is 1904 − 119 = 1785.
  // Its share rule, Math.round((r + q) × 1785 / 2) − Math.round(r × 1785 / 2): the first mug Math.round(892.5) = 893,
  // the second 1785 − 893 = 892, together the 1785 the line was paid. Without the discount the till would send 952 each.
  const sheet = page.getByTestId('refund-sheet');
  const refundOneMug = async (text: string, minor: number) => {
    await sheet.getByTestId(/^refund-qty-/).first().fill('1');
    await sheet.getByTestId('refund-reason').fill('Damaged');
    await expect(sheet.getByTestId('refund-total')).toHaveText(`Refund ${text}`);
    await sheet.getByTestId('refund-submit').click();
    await expect(sheet.getByTestId('refund-message')).toHaveText(`Refunded ${text} to the original payment.`);
    const sent = commands.filter(({ type }) => type === 'order.refund').at(-1)!;
    expect(sent.payload.totalMinor).toBe(minor);
    await expect.poll(() => results.get(sent.id)?.status).toBe('applied');
    expect(results.get(sent.id)!.refund!.totalMinor).toBe(minor);
  };
  await sheet.getByTestId('refund-start').click();
  await refundOneMug('€8.93', 893);
  // The detail re-read the order and its discounts: one mug is left.
  await sheet.getByTestId('refund-start').click();
  await expect(sheet.getByTestId('refund-form')).toContainText('1 left to refund');
  await refundOneMug('€8.92', 892);
  await expect(sheet.getByTestId('refund-start')).toHaveCount(0);

  // Vendure holds both refunds, settled, and they add up to what the line was paid.
  const clientOrderId = commands.find(({ type }) => type === 'order.create')!.payload.clientOrderId;
  const found = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { totalWithTax lines { proratedLinePriceWithTax } surcharges { sku priceWithTax } payments { refunds { total state } } } } }',
      variables: { id: clientOrderId },
    },
  });
  const orders = (await found.json()).data.orders.items;
  expect(orders).toEqual([{
    totalWithTax: 1785, lines: [{ proratedLinePriceWithTax: 1904 }], surcharges: [{ sku: 'TALLY-DISCOUNT', priceWithTax: -119 }],
    payments: [{ refunds: [{ total: 893, state: 'Settled' }, { total: 892, state: 'Settled' }] }],
  }]);
  expect(cspConsole).toEqual([]);
});

type RoundingRefundOrder = {
  id: string; lines: { id: string; productVariant: { sku: string } }[];
  surcharges: { sku: string; priceWithTax: number }[]; payments: { refunds: { total: number; state: string }[] }[];
};
const ROUNDING_REFUND_ORDER = `query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items {
  id lines { id productVariant { sku } } surcharges { sku priceWithTax } payments { refunds { total state } }
} } }`;

test('order.refund v2: a line remainder and the sale cash rounding go back together on the emptying refund', async ({ page }) => {
  await withRoundingCash(page, async (methodName) => {
    const commands: SentCommand[] = [];
    const results = new Map<string, unknown>();
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/tally/v1/commands')) commands.push(...request.postDataJSON().commands);
    });
    page.on('response', async (response) => {
      if (response.request().method() !== 'POST' || !response.url().endsWith('/tally/v1/commands')) return;
      for (const result of (await response.json()).results) results.set(result.id, result);
    });
    await signIn(page);
    await expect(page.getByTestId('signed-in-store')).toBeVisible();
    const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
    await openRegister(page, '100.00');
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await page.getByTestId('product-tile-Filter Coffee').click();
    await checkout(page);
    const tender = page.getByTestId('tender-pane');
    await tender.getByTestId(/^tender-method-/).filter({ hasText: methodName }).click();
    await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€32.95');
    await typeAmount(page, '32.95');
    await takePayment(page);
    await tender.getByTestId('tender-complete').click();
    await page.getByTestId('receipt').getByTestId('new-sale').click();
    await page.getByTestId('orders-open').click();
    await chooseTillOrders(page);
    const panel = page.getByTestId('orders-panel');
    await expect(panel.getByText(/· Synced$/)).toHaveCount(1, { timeout: 30_000 });
    await panel.getByTestId(/^order-open-/).first().click();
    const clientOrderId = commands.find(({ type }) => type === 'order.create')!.payload.clientOrderId;
    const readOrder = async (): Promise<RoundingRefundOrder> => {
      const found = await page.request.post(`${STORE_URL}/admin-api`, {
        headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
        data: { query: ROUNDING_REFUND_ORDER, variables: { id: clientOrderId } },
      });
      const orders = (await found.json()).data.orders.items;
      expect(orders).toHaveLength(1);
      return orders[0];
    };
    const order = await readOrder();
    expect(order.surcharges.filter(({ sku }) => sku === 'TALLY-ROUNDING')).toHaveLength(0);
    expect(order.surcharges.filter(({ sku }) => sku === 'TALLY-CASH-ROUNDING').reduce((sum, row) => sum + row.priceWithTax, 0)).toBe(1);
    const mug = order.lines.find(({ productVariant }) => productVariant.sku === 'TALLY-MUG')!.id;
    const coffee = order.lines.find(({ productVariant }) => productVariant.sku === 'FIL-500')!.id;
    const sheet = page.getByTestId('refund-sheet');
    const refundsSent = () => commands.filter(({ type }) => type === 'order.refund');
    await sheet.getByTestId('refund-start').click();
    await sheet.getByTestId(`refund-qty-${mug}`).fill('1');
    await sheet.getByTestId('refund-reason').fill('Damaged');
    await sheet.getByTestId('refund-submit').click();
    await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €9.52 to the original payment.');
    expect(refundsSent()).toHaveLength(1);
    const [first] = refundsSent();
    expect(first).toMatchObject({ version: 5, payload: { totalMinor: 952, lines: [{ orderLineId: mug, quantity: 1 }], seenRefundIds: [] } });
    expect(first.payload).not.toHaveProperty('cashRoundingMinor');
    await expect.poll(() => results.get(first.id)).toMatchObject({ status: 'applied', refund: { totalMinor: 952 } });
    const firstRefundId = (results.get(first.id) as { refund: { refunds: { id: string }[] } }).refund.refunds[0].id;
    expect(firstRefundId).toBeTruthy();

    // "Line remainder" as in the plugin's V3: this refund takes the mug left on a line already partly refunded, with the sale's rounding.
    await sheet.getByTestId('refund-start').click();
    await sheet.getByTestId(`refund-qty-${mug}`).fill('1');
    await sheet.getByTestId(`refund-qty-${coffee}`).fill('1');
    await sheet.getByTestId('refund-reason').fill('Damaged');
    await sheet.getByTestId('refund-submit').click();
    await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €23.43 to the original payment.');
    expect(refundsSent()).toHaveLength(2);
    const second = refundsSent()[1];
    expect(second).toMatchObject({ version: 5, payload: { cashRoundingMinor: 1, adjustmentMinor: 0, totalMinor: 2343, seenRefundIds: [firstRefundId] } });
    expect(second.payload.lines).toHaveLength(2);
    for (const orderLineId of [mug, coffee]) expect(second.payload.lines).toContainEqual(expect.objectContaining({ orderLineId, quantity: 1 }));
    await expect.poll(() => results.get(second.id)).toMatchObject({ status: 'applied', refund: { totalMinor: 2343 } });
    const { payments } = await readOrder();
    expect(payments.flatMap(({ refunds }) => refunds)).toEqual([{ total: 952, state: 'Settled' }, { total: 2343, state: 'Settled' }]);
    await page.getByTestId('orders-open').click();
    await openRegisterPanel(page);
    await expect(page.getByTestId('register-panel').getByTestId('register-panel-expected')).toContainText('€100.00');
    expect(await cspViolations(page)).toEqual([]);
    expect(cspConsole).toEqual([]);
  });
});

/** A store on plugin 0.21.0: /tally/v1/info without the order.refund versions above 4. Returns how many answers held one. */
async function serveRefundVersionsUpTo4(page: Page): Promise<() => number> {
  let lowered = 0;
  await page.route('**/tally/v1/info', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    const versions: number[] = body.contracts['order.refund'];
    const served = versions.filter((version) => version <= 4);
    if (served.length < versions.length) lowered++;
    await route.fulfill({ response, json: { ...body, contracts: { ...body.contracts, 'order.refund': served } } });
  });
  return () => lowered;
}

async function staleRoundingRefund(page: Page, methodName: string) {
    const commands: (SentCommand & { deviceId: string })[] = [];
    const results = new Map<string, unknown>();
    let createHeaders: Record<string, string> = {};
    page.on('request', (request) => {
      if (request.method() !== 'POST' || !request.url().endsWith('/tally/v1/commands')) return;
      const batch = request.postDataJSON().commands as typeof commands;
      commands.push(...batch);
      if (batch.some(({ type }) => type === 'order.create')) {
        createHeaders = request.headers();
        for (const key of ['content-length', 'host', 'origin']) delete createHeaders[key];
      }
    });
    page.on('response', async (response) => {
      if (response.request().method() !== 'POST' || !response.url().endsWith('/tally/v1/commands')) return;
      for (const result of (await response.json()).results) results.set(result.id, result);
    });
    await signIn(page);
    await expect(page.getByTestId('signed-in-store')).toBeVisible();
    const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
    await openRegister(page, '100.00');
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await page.getByTestId('product-tile-Filter Coffee').click();
    await checkout(page);
    const tender = page.getByTestId('tender-pane');
    await tender.getByTestId(/^tender-method-/).filter({ hasText: methodName }).click();
    await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€23.40');
    await typeAmount(page, '23.40');
    await takePayment(page);
    await tender.getByTestId('tender-complete').click();
    await page.getByTestId('receipt').getByTestId('new-sale').click();
    await page.getByTestId('orders-open').click();
    await chooseTillOrders(page);
    const panel = page.getByTestId('orders-panel');
    await expect(panel.getByText(/· Synced$/)).toHaveCount(1, { timeout: 30_000 });
    await panel.getByTestId(/^order-open-/).first().click();
    const sheet = page.getByTestId('refund-sheet');
    await sheet.getByTestId('refund-start').click();
    await expect(sheet.getByTestId('refund-form')).toBeVisible();

    const create = commands.find(({ type }) => type === 'order.create')!;
    const { clientOrderId, registerId, sessionId, cashierRef } = create.payload;
    const readOrder = async (): Promise<RoundingRefundOrder> => {
      const found = await page.request.post(`${STORE_URL}/admin-api`, {
        headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
        data: { query: ROUNDING_REFUND_ORDER, variables: { id: clientOrderId } },
      });
      const orders = (await found.json()).data.orders.items;
      expect(orders).toHaveLength(1);
      return orders[0];
    };
    const order = await readOrder();
    expect(order.surcharges.filter(({ sku }) => sku === 'TALLY-ROUNDING')).toHaveLength(0);
    expect(order.surcharges.filter(({ sku }) => sku === 'TALLY-CASH-ROUNDING').reduce((sum, row) => sum + row.priceWithTax, 0)).toBe(-2);
    const mug = order.lines.find(({ productVariant }) => productVariant.sku === 'TALLY-MUG')!.id;
    const coffee = order.lines.find(({ productVariant }) => productVariant.sku === 'FIL-500')!.id;
    const createdAt = new Date().toISOString();
    const outside = {
      id: crypto.randomUUID(), type: 'order.refund', version: 1, attempt: 1, deviceId: create.deviceId, createdAt,
      payload: { clientRefundId: crypto.randomUUID(), orderId: order.id, clientOrderId, lines: [{ orderLineId: mug, quantity: 1, restock: false }],
        shippingMinor: 0, adjustmentMinor: 0, totalMinor: 952, destination: 'original_method', reason: 'Returned at the desk',
        registerId, sessionId, cashierRef, createdAt },
    };
    const response = await page.request.post(`${STORE_URL}/tally/v1/commands`, { headers: createHeaders, data: { commands: [outside] } });
    const outsideResults = (await response.json()).results;
    expect(outsideResults).toMatchObject([{ id: outside.id, status: 'applied', refund: { totalMinor: 952 } }]);
    const outsideRefundId: string = outsideResults[0].refund.refunds[0].id;
    expect(outsideRefundId).toBeTruthy();
    return { sheet, commands, results, readOrder, mug, coffee, outsideRefundId };
}

test("order.refund v2: a stale till is shown the store's cash rounding and refunds only on the cashier's confirm", async ({ page }) => {
  await withRoundingCash(page, async (methodName) => {
    const loweredInfos = await serveRefundVersionsUpTo4(page);
    const { sheet, commands, results, readOrder, coffee } = await staleRoundingRefund(page, methodName);
    await sheet.getByTestId(`refund-qty-${coffee}`).fill('1');
    await sheet.getByTestId('refund-reason').fill('Damaged');
    const refundsSent = () => commands.filter(({ type }) => type === 'order.refund');
    const message = sheet.getByTestId('refund-message');
    const confirm = sheet.getByTestId('refund-correction-confirm');
    await sheet.getByTestId('refund-submit').click();
    await expect(message).toHaveText('The store worked out the cash rounding differently, so nothing was refunded. This refund comes to €13.88, not €13.90. Check it with the customer, then confirm.');
    await expect(confirm).toHaveText('Refund €13.88');
    await expect(sheet.getByTestId('refund-form')).toHaveCount(0);
    await expect(sheet.getByTestId('refund-start')).toHaveCount(0);
    expect(refundsSent()).toHaveLength(1);
    const refused = refundsSent()[0];
    expect(refused).toMatchObject({ version: 4, payload: { lines: [{ orderLineId: coffee, quantity: 1 }], reason: 'Damaged', totalMinor: 1390 } });
    expect(refused.payload).not.toHaveProperty('cashRoundingMinor');
    await expect.poll(() => results.get(refused.id)).toMatchObject({ status: 'rejected', error: { code: 'amount_mismatch', data: { expectedRoundingMinor: -2 } } });
    expect(loweredInfos()).toBeGreaterThanOrEqual(1);
    await expect(page.getByTestId('order-sheet-payment-refunded')).toContainText('€9.52');
    let release!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const hold = async (route: Route) => {
      const request = route.request();
      if (request.method() === 'POST' && request.postDataJSON().commands.some((command: SentCommand) => command.type === 'order.refund')) await released;
      await route.fallback();
    };
    await page.route('**/tally/v1/commands', hold);
    await confirm.click();
    await expect.poll(() => refundsSent().length).toBe(2);
    await expect(message).toHaveText('The store worked out the cash rounding differently, so nothing was refunded. This refund comes to €13.88, not €13.90. Check it with the customer, then confirm.');
    await expect(sheet.getByTestId('refund-form')).toHaveCount(0);
    await expect(sheet.getByTestId('refund-correction-cancel')).toBeDisabled();
    release();
    await expect(message).toHaveText('Refunded €13.88 to the original payment.');
    await page.unroute('**/tally/v1/commands', hold);
    const sent = refundsSent();
    expect(sent).toHaveLength(2);
    expect(new Set(sent.map(({ id }) => id)).size).toBe(2);
    expect(new Set(sent.map(({ payload }) => payload.clientRefundId)).size).toBe(2);
    const corrected = sent[1];
    expect(corrected).toMatchObject({ version: 4, payload: { cashRoundingMinor: -2, totalMinor: 1388, reason: sent[0].payload.reason } });
    expect(corrected.payload.lines).toEqual(sent[0].payload.lines);
    await expect.poll(() => results.get(corrected.id)).toMatchObject({ status: 'applied', refund: { totalMinor: 1388 } });
    for (const { payload } of refundsSent()) expect(payload).not.toHaveProperty('seenRefundIds');
    const { payments } = await readOrder();
    expect(payments.flatMap(({ refunds }) => refunds).filter(({ state }) => state !== 'Failed')).toEqual([
      { total: 952, state: 'Settled' }, { total: 1388, state: 'Settled' },
    ]);
    expect(await cspViolations(page)).toEqual([]);
    expect(cspConsole).toEqual([]);
  });
});

test("order.refund v2: cancelling a store's rounding correction shows the store's current order, and the next refund carries its rounding (#581, #1527)", async ({ page }) => {
  await withRoundingCash(page, async (methodName) => {
    const loweredInfos = await serveRefundVersionsUpTo4(page);
    const { sheet, commands, results, readOrder, mug, coffee } = await staleRoundingRefund(page, methodName);
    await expect(page.getByTestId('order-sheet-payment-refunded')).toHaveCount(0);
    await sheet.getByTestId(`refund-qty-${coffee}`).fill('1');
    await sheet.getByTestId('refund-reason').fill('Damaged');
    const refundsSent = () => commands.filter(({ type }) => type === 'order.refund');
    const message = sheet.getByTestId('refund-message');
    await sheet.getByTestId('refund-submit').click();
    await expect(message).toHaveText('The store worked out the cash rounding differently, so nothing was refunded. This refund comes to €13.88, not €13.90. Check it with the customer, then confirm.');
    expect(refundsSent()).toHaveLength(1);
    const refused = refundsSent()[0];
    expect(refused.payload.totalMinor).toBe(1390);
    expect(refused.payload).not.toHaveProperty('cashRoundingMinor');
    await expect.poll(() => results.get(refused.id)).toMatchObject({ status: 'rejected', error: { code: 'amount_mismatch' } });
    expect(loweredInfos()).toBeGreaterThanOrEqual(1);

    await sheet.getByTestId('refund-correction-cancel').click();
    await expect(message).toHaveText('This order was refunded after you opened it. Nothing was refunded now. Check what is left before you refund again.');
    await expect(sheet.getByTestId('refund-correction-confirm')).toHaveCount(0);
    await expect(sheet.getByTestId('refund-form')).toBeVisible();
    await expect(sheet.getByTestId(`refund-qty-${mug}`)).toHaveCount(0);
    await expect(sheet.getByTestId(`refund-qty-${coffee}`)).toHaveValue('');
    await expect(sheet.getByTestId('refund-reason')).toHaveValue('');
    await expect(page.getByTestId('order-sheet-payment-refunded')).toContainText('€9.52');

    await sheet.getByTestId(`refund-qty-${coffee}`).fill('1');
    await sheet.getByTestId('refund-reason').fill('Damaged');
    await sheet.getByTestId('refund-submit').click();
    await expect(message).toHaveText('Refunded €13.88 to the original payment.');
    const sent = refundsSent();
    expect(sent).toHaveLength(2);
    expect(sent[1].id).not.toBe(sent[0].id);
    expect(sent[1].payload.clientRefundId).not.toBe(sent[0].payload.clientRefundId);
    expect(sent[1]).toMatchObject({ version: 4, payload: { lines: [{ orderLineId: coffee, quantity: 1 }], cashRoundingMinor: -2, totalMinor: 1388, reason: 'Damaged' } });
    await expect.poll(() => results.get(sent[1].id)).toMatchObject({ status: 'applied', refund: { totalMinor: 1388 } });
    for (const { payload } of refundsSent()) expect(payload).not.toHaveProperty('seenRefundIds');
    const { payments } = await readOrder();
    expect(payments.flatMap(({ refunds }) => refunds).filter(({ state }) => state !== 'Failed')).toEqual([
      { total: 952, state: 'Settled' }, { total: 1388, state: 'Settled' },
    ]);
    expect(await cspViolations(page)).toEqual([]);
    expect(cspConsole).toEqual([]);
  });
});

test("order.refund v5: a till that had not seen another till's refund pays nothing, and the cashier refunds what is left (#1495)", async ({ page }) => {
  await withRoundingCash(page, async (methodName) => {
    const { sheet, commands, results, readOrder, mug, coffee, outsideRefundId } = await staleRoundingRefund(page, methodName);
    await sheet.getByTestId(`refund-qty-${coffee}`).fill('1');
    await sheet.getByTestId('refund-reason').fill('Damaged');
    const refundsSent = () => commands.filter(({ type }) => type === 'order.refund');
    const refundsHeld = async () => (await readOrder()).payments.flatMap(({ refunds }) => refunds).filter(({ state }) => state !== 'Failed');
    const message = sheet.getByTestId('refund-message');
    await sheet.getByTestId('refund-submit').click();
    await expect(message).toHaveText('This order was refunded after you opened it. Nothing was refunded now. Check what is left before you refund again.');
    await expect(sheet.getByTestId('refund-correction-confirm')).toHaveCount(0);
    await expect(sheet.getByTestId('refund-send-again')).toHaveCount(0);
    await expect(sheet.getByTestId('refund-form')).toBeVisible();
    await expect(page.getByTestId('order-sheet-payment-refunded')).toContainText('€9.52');
    await expect(sheet.getByTestId(`refund-qty-${mug}`)).toHaveCount(0);
    await expect(sheet.getByTestId(`refund-qty-${coffee}`)).toHaveValue('');
    await expect(sheet.getByTestId('refund-reason')).toHaveValue('');
    await expect(sheet.getByTestId('refund-submit')).toBeDisabled();
    expect(refundsSent()).toHaveLength(1);
    const refused = refundsSent()[0];
    expect(refused).toMatchObject({ version: 5, payload: { lines: [{ orderLineId: coffee, quantity: 1 }], seenRefundIds: [], totalMinor: 1390 } });
    await expect.poll(() => results.get(refused.id)).toMatchObject({ status: 'rejected', error: { code: 'refunds_changed' } });
    expect(await refundsHeld()).toEqual([{ total: 952, state: 'Settled' }]);

    await sheet.getByTestId(`refund-qty-${coffee}`).fill('1');
    await sheet.getByTestId('refund-reason').fill('Damaged');
    await sheet.getByTestId('refund-submit').click();
    await expect(message).toHaveText('Refunded €13.88 to the original payment.');
    const sent = refundsSent();
    expect(sent).toHaveLength(2);
    expect(sent[1].id).not.toBe(sent[0].id);
    expect(sent[1].payload.clientRefundId).not.toBe(sent[0].payload.clientRefundId);
    expect(sent[1]).toMatchObject({ version: 5, payload: { lines: [{ orderLineId: coffee, quantity: 1 }], seenRefundIds: [outsideRefundId], cashRoundingMinor: -2, totalMinor: 1388 } });
    await expect.poll(() => results.get(sent[1].id)).toMatchObject({ status: 'applied', refund: { totalMinor: 1388 } });
    expect(await refundsHeld()).toEqual([{ total: 952, state: 'Settled' }, { total: 1388, state: 'Settled' }]);
    expect(await cspViolations(page)).toEqual([]);
    expect(cspConsole).toEqual([]);
  });
});

test('a till refund tapped twice at once sends one refund and Vendure applies one', async ({ page }) => {
  const commands: SentCommand[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/tally/v1/commands')) commands.push(...request.postDataJSON().commands);
  });
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  await openRegister(page, '100.00');
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€19.04');
  await typeAmount(page, '19.04');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const panel = page.getByTestId('orders-panel');
  await expect(panel.getByText(/· Synced$/)).toHaveCount(1, { timeout: 30_000 });
  await panel.getByTestId(/^order-open-/).first().click();
  await expect(page.getByTestId('order-sheet')).toContainText('€19.04');

  // The store's answer is held, so a second tap would land while the first refund is in flight.
  await page.route('**/tally/v1/commands', async (route) => {
    if ((route.request().postData() ?? '').includes('"order.refund"')) await new Promise((resolve) => setTimeout(resolve, 1_500));
    return route.continue();
  });
  const sheet = page.getByTestId('refund-sheet');
  await sheet.getByTestId('refund-start').click();
  await sheet.getByTestId(/^refund-qty-/).first().fill('1');
  await sheet.getByTestId('refund-reason').fill('Damaged');
  await expect(sheet.getByTestId('refund-total')).toHaveText('Refund €9.52');
  // Two taps in one task: React cannot re-render between them, so disabled={sending} is not on the button yet.
  await sheet.getByTestId('refund-submit').evaluate((el) => { (el as HTMLElement).click(); (el as HTMLElement).click(); });
  await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €9.52 to the original payment.');
  expect(commands.filter(({ type }) => type === 'order.refund')).toHaveLength(1);

  // Vendure holds one refund on the order, not two.
  const clientOrderId = commands.find(({ type }) => type === 'order.create')!.payload.clientOrderId;
  const found = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { payments { refunds { total state } } } } }',
      variables: { id: clientOrderId },
    },
  });
  const orders = (await found.json()).data.orders.items as { payments: { refunds: { total: number; state: string }[] }[] }[];
  expect(orders).toHaveLength(1);
  const refunds = orders[0].payments.flatMap((payment) => payment.refunds).filter(({ state }) => state !== 'Failed');
  expect(refunds.map(({ total }) => total)).toEqual([952]);
  expect(cspConsole).toEqual([]);
});

// The superadmin's Admin API in the till's channel, for the Products panel tests' store reads and writes.
async function superadmin(page: Page) {
  const login = await page.request.post(`${STORE_URL}/admin-api`, {
    data: {
      query: 'mutation ($username: String!, $password: String!) { login(username: $username, password: $password) { __typename } }',
      variables: { username: USERNAME, password: PASSWORD },
    },
  });
  expect(login.ok()).toBe(true);
  const token = login.headers()['vendure-auth-token'];
  expect(token).toBeTruthy();
  return async (query: string, variables: Record<string, unknown> = {}) => {
    const response = await page.request.post(`${STORE_URL}/admin-api`, {
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN }, data: { query, variables },
    });
    expect(response.ok()).toBe(true);
    const result = await response.json();
    expect(result.errors).toBeUndefined();
    return result.data;
  };
}
async function withRoundingCash(page: Page, body: (methodName: string) => Promise<void>) {
  const admin = await superadmin(page);
  const name = 'Cash (5c)';
  const { createPaymentMethod } = await admin('mutation ($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }', { input: {
    code: `e2e-cash-5-${Date.now()}`, enabled: true, translations: [{ languageCode: 'en', name, description: '' }],
    handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: 'cash' }, { name: 'roundingIncrement', value: '5' }, { name: 'roundingMode', value: 'nearest' }] },
  } });
  try {
    await body(name);
  } finally {
    const { deletePaymentMethod } = await admin('mutation ($id: ID!) { deletePaymentMethod(id: $id, force: true) { result message } }', { id: createPaymentMethod.id });
    expect(deletePaymentMethod.result).toBe('DELETED');
  }
}

// #566: voiding a cash leg after cash rounding. The 5c cash method on the Mug (€9.52) and the Filter Coffee (€13.90), €23.42 → €23.40;
// R2 rings a second Mug, €32.94 → €32.95 offered.
type CashVoidOrder = { totalWithTax: number; surcharges: { sku: string; priceWithTax: number }[]; payments: { amount: number }[] };
const CASH_VOID_ORDER = `query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items {
  totalWithTax surcharges { sku priceWithTax } payments { amount } } } }`;
async function cashVoidSale(page: Page, methodName: string, mugs = 1, offered = '€23.40') {
  const commands: SentCommand[] = [];
  page.on('request', (request) => {
    if (request.method() === 'POST' && request.url().endsWith('/tally/v1/commands')) commands.push(...request.postDataJSON().commands);
  });
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  await openRegister(page, '100.00');
  for (let n = 0; n < mugs; n++) await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Filter Coffee').click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  const cart = page.getByTestId('cart');
  await tender.getByTestId(/^tender-method-/).filter({ hasText: methodName }).click();
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText(offered);
  // The ledger's legs in the order they were taken; a leg's id is its testID's tail.
  const legId = async (n: number) => (await tender.locator('[data-testid="tender-ledger"] > [data-testid^="tender-leg-"]').nth(n)
    .getAttribute('data-testid'))!.slice('tender-leg-'.length);
  const pickItem = async (sku: string, amount: string) => {
    await tender.getByTestId('tender-split-chip').click();
    const line = cart.getByTestId(`cart-line-${sku}`);
    await line.locator('[data-testid$="-pick-plus"]').click();
    await expect(line.locator('[data-testid$="-pick-amount"]')).toHaveText(amount);
  };
  const shows = async (paid: string, remaining: string, entry: string) => {
    await expect(cart.getByTestId('cart-paid')).toHaveText(paid);
    await expect(cart.getByTestId('cart-remaining')).toHaveText(remaining);
    if (remaining === '€0.00') await expect(tender.getByTestId('tender-entry-amount')).toHaveCount(0);
    else await expect(tender.getByTestId('tender-entry-amount')).toHaveText(entry);
    if (remaining !== entry) await expect(tender.getByTestId('tender-balance')).toHaveText(remaining);
  };
  const rounding = (id: string) => tender.getByTestId(`tender-rounding-${id}`);
  // Completes the sale, then reads the order.create the till sent and the order Vendure made of it, in minor units. The wire
  // mints its own payment ids, so a rounding entry is checked by the index of the sent payment it names.
  const finish = async (live: number[], roundings: { leg: number; minor: number }[], totalMinor = 2340) => {
    await expect(tender.getByTestId('tender-complete')).toBeEnabled();
    await tender.getByTestId('tender-complete').click();
    await expect(page.getByTestId('receipt')).toBeVisible();
    await expect.poll(() => commands.filter(({ type }) => type === 'order.create').length).toBe(1);
    const payload = commands.find(({ type }) => type === 'order.create')!.payload as {
      clientOrderId: string; payments: { clientPaymentId: string; amountMinor: number }[]; cashRoundings?: unknown; totalMinor: number };
    expect(payload.payments.map(({ amountMinor }) => amountMinor)).toEqual(live);
    const ids = payload.payments.map(({ clientPaymentId }) => clientPaymentId);
    expect(payload.cashRoundings).toEqual(roundings.map(({ leg, minor }) => ({ paymentId: ids[leg], minor })));
    expect(payload.totalMinor).toBe(totalMinor);
    const readOrders = async (): Promise<CashVoidOrder[]> => (await (await page.request.post(`${STORE_URL}/admin-api`, {
      headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
      data: { query: CASH_VOID_ORDER, variables: { id: payload.clientOrderId } },
    })).json()).data.orders.items;
    await expect.poll(async () => (await readOrders()).length, { timeout: 30_000 }).toBe(1);
    const [order] = await readOrders();
    const sum = roundings.reduce((total, { minor }) => total + minor, 0);
    expect(order.surcharges.filter(({ sku }) => sku === 'TALLY-CASH-ROUNDING').reduce((total, row) => total + row.priceWithTax, 0)).toBe(sum);
    expect(order.totalWithTax).toBe(totalMinor);
    // Vendure lists an order's payments in no fixed order; the amounts are what must match.
    expect(order.payments.map(({ amount }) => amount).sort((a, b) => a - b)).toEqual([...live].sort((a, b) => a - b));
    expect(order.payments.reduce((total, { amount }) => total + amount, 0)).toBe(order.totalWithTax);
    expect(cspConsole).toEqual([]);
  };
  return { tender, legId, pickItem, shows, rounding, finish };
}

// R1: €10.00 typed cash, then the rest settled at €13.40 (-2, depending on the first leg); voiding the first re-derives the -2 to 0.
test('#566 R1: voiding a cash leg with no rounding re-derives the later leg\'s settle part to 0, and a third leg settles at -2', async ({ page }) => {
  await withRoundingCash(page, async (methodName) => {
    const { tender, legId, shows, rounding, finish } = await cashVoidSale(page, methodName);
    await typeAmount(page, '10.00');
    await takePayment(page);
    await shows('€10.00', '€13.42', '€13.40');
    await takePayment(page);
    const [first, second] = [await legId(0), await legId(1)];
    await expect(rounding(first)).toHaveCount(0);
    await expect(rounding(second)).toContainText('-€0.02');
    await shows('€23.40', '€0.00', '€0.00');
    await tender.getByTestId(`tender-leg-${first}-void`).click();
    await expect(tender.getByTestId(`tender-leg-${first}-status`)).toHaveText('Cancelled');
    await expect(tender.getByTestId(`tender-leg-${second}-status`)).not.toHaveText('Cancelled');
    await expect(rounding(second)).toHaveCount(0);
    await shows('€13.40', '€10.02', '€10.00');
    await takePayment(page);
    const third = await legId(2);
    await expect(rounding(third)).toContainText('-€0.02');
    await shows('€23.40', '€0.00', '€0.00');
    await finish([1340, 1000], [{ leg: 1, minor: -2 }]);
  });
});

// R2: the whole sale rounds 3294 → 3295 (nearest 5c). One Mug picked in cash (952 → 950, pick -2) leaves a balance of 2342 with
// entries of -2, so the settle leg is offered round(2342 + 2) = €23.45 and carries +3; the rounding sum is +1. Voiding the Mug leg
// is refused with TallyUI's later_cash_rounding copy (cashVoidRefusal in @tallyui/pos src/tender/cash-rounding.ts, the en
// pos_checkout.void_later_cash_first in @tallyui/components), and both legs stay live.
test('#566 R2: by items, voiding the Mug pick leg is refused while the later settle leg carries its rounding', async ({ page }) => {
  await withRoundingCash(page, async (methodName) => {
    const { tender, legId, pickItem, shows, rounding, finish } = await cashVoidSale(page, methodName, 2, '€32.95');
    await pickItem('TALLY-MUG', '€9.52');
    await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€9.50');
    await takePayment(page);
    const first = await legId(0);
    await expect(rounding(first)).toContainText('-€0.02');
    await shows('€9.50', '€23.42', '€23.45');
    await takePayment(page);
    const second = await legId(1);
    await expect(rounding(second)).toHaveText('Rounding€0.03');
    await shows('€32.95', '€0.00', '€0.00');
    await tender.getByTestId(`tender-leg-${first}-void`).click();
    await expect(tender.getByRole('alert')).toHaveText('Void the later cash payment first.');
    await expect(tender.getByTestId(`tender-leg-${first}-status`)).toHaveText('Captured');
    await expect(tender.getByTestId(`tender-leg-${second}-status`)).toHaveText('Captured');
    await expect(rounding(first)).toContainText('-€0.02');
    await expect(rounding(second)).toHaveText('Rounding€0.03');
    await shows('€32.95', '€0.00', '€0.00');
    await finish([950, 2345], [{ leg: 0, minor: -2 }, { leg: 1, minor: 3 }], 3295);
  });
});

test('#566 R3: by items, voiding the zero-rounding Coffee leg re-derives the Mug leg\'s settle part to 0', async ({ page }) => {
  await withRoundingCash(page, async (methodName) => {
    const { tender, legId, pickItem, shows, rounding, finish } = await cashVoidSale(page, methodName);
    await pickItem('FIL-500', '€13.90');
    await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€13.90');
    await takePayment(page);
    const first = await legId(0);
    await expect(rounding(first)).toHaveCount(0);
    await shows('€13.90', '€9.52', '€9.50');
    await takePayment(page);
    const second = await legId(1);
    await expect(rounding(second)).toContainText('-€0.02');
    await shows('€23.40', '€0.00', '€0.00');
    await tender.getByTestId(`tender-leg-${first}-void`).click();
    await expect(tender.getByTestId(`tender-leg-${first}-status`)).toHaveText('Cancelled');
    await expect(tender.getByTestId(`tender-leg-${second}-status`)).not.toHaveText('Cancelled');
    await expect(rounding(second)).toHaveCount(0);
    await shows('€9.50', '€13.92', '€13.90');
    await takePayment(page);
    const third = await legId(2);
    await expect(rounding(third)).toContainText('-€0.02');
    await finish([950, 1390], [{ leg: 1, minor: -2 }]);
  });
});

test('#566 R4: a later cash leg whose pick is masked by a write-off still blocks voiding the earlier pick leg (#1018)', async ({ page }) => {
  await withRoundingCash(page, async (methodName) => {
    const admin = await superadmin(page);
    const { createPaymentMethod } = await admin('mutation ($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }', { input: {
      code: `e2e-card-${Date.now()}`, enabled: true, translations: [{ languageCode: 'en', name: 'Card (e2e)', description: '' }],
      handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: 'card' }] },
    } });
    try {
      const { tender, legId, pickItem, shows, rounding, finish } = await cashVoidSale(page, methodName, 2, '€32.95');
      const entry = tender.getByTestId('tender-entry-amount');
      await pickItem('TALLY-MUG', '€9.52');
      await expect(entry).toHaveText('€9.50');
      await takePayment(page);
      const first = await legId(0);
      await expect(rounding(first)).toContainText('-€0.02');
      await shows('€9.50', '€23.42', '€23.45');
      await pickItem('TALLY-MUG', '€9.52');
      await expect(entry).toHaveText('€9.55');
      await takePayment(page);
      const second = await legId(1);
      await expect(rounding(second)).toHaveText('Rounding€0.03');
      await shows('€19.05', '€13.90', '€13.90');
      await tender.getByTestId(/^tender-method-/).filter({ hasText: 'Card (e2e)' }).click();
      await typeAmount(page, '13.87');
      await takePayment(page);
      const remaining = page.getByTestId('cart').getByTestId('cart-remaining');
      await expect(remaining).toHaveText('€0.03');
      await tender.getByTestId(/^tender-method-/).filter({ hasText: methodName }).click();
      await expect(entry).toHaveText('€0.00');
      await takePayment(page);
      await expect(remaining).toHaveText('€0.00');
      await expect(rounding(second)).toHaveCount(0);
      await tender.getByTestId(`tender-leg-${first}-void`).click();
      await expect(tender.getByRole('alert')).toHaveText('Void the later cash payment first.');
      await expect(tender.getByTestId(`tender-leg-${first}-status`)).toHaveText('Captured');
      await expect(tender.getByTestId(`tender-leg-${second}-status`)).toHaveText('Captured');
      await shows('€32.92', '€0.00', '€0.00');
      await finish([950, 955, 1387], [{ leg: 0, minor: -2 }], 3292);
    } finally {
      const { deletePaymentMethod } = await admin('mutation ($id: ID!) { deletePaymentMethod(id: $id, force: true) { result message } }', { id: createPaymentMethod.id });
      expect(deletePaymentMethod.result).toBe('DELETED');
    }
  });
});

test('#566 R5: after the refusal, voiding the later settle leg first lets the pick leg void, and the sale settles at +1 (#1018)', async ({ page }) => {
  await withRoundingCash(page, async (methodName) => {
    const { tender, legId, pickItem, shows, rounding, finish } = await cashVoidSale(page, methodName, 2, '€32.95');
    await pickItem('TALLY-MUG', '€9.52');
    await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€9.50');
    await takePayment(page);
    const first = await legId(0);
    await expect(rounding(first)).toContainText('-€0.02');
    await shows('€9.50', '€23.42', '€23.45');
    await takePayment(page);
    const second = await legId(1);
    await expect(rounding(second)).toHaveText('Rounding€0.03');
    await shows('€32.95', '€0.00', '€0.00');
    await tender.getByTestId(`tender-leg-${second}-void`).click();
    await expect(tender.getByTestId(`tender-leg-${second}-status`)).toHaveText('Cancelled');
    await expect(tender.getByTestId(`tender-leg-${first}-status`)).toHaveText('Captured');
    await shows('€9.50', '€23.42', '€23.45');
    await tender.getByTestId(`tender-leg-${first}-void`).click();
    await expect(tender.getByTestId(`tender-leg-${first}-status`)).toHaveText('Cancelled');
    await shows('€0.00', '€32.94', '€32.95');
    await takePayment(page);
    const third = await legId(2);
    await expect(rounding(third)).toHaveText('Rounding€0.01');
    await finish([3295], [{ leg: 0, minor: 1 }], 3295);
  });
});

// TallyUI#3160: 99 % of the €1.02 left is €1.01, which 5c cash takes as €1.00; the leg must record that €1.00, not €1.01 tendered with €0.01 change.
test('#1233: a typed percent that settles a rounded cash rest records the rounded amount with no change', async ({ page }) => {
  test.setTimeout(120_000);
  await withRoundingCash(page, async (methodName) => {
    const commands: SentCommand[] = [];
    page.on('request', (request) => {
      if (request.method() === 'POST' && request.url().endsWith('/tally/v1/commands')) commands.push(...request.postDataJSON().commands);
    });
    const { tender, legId, rounding, finish } = await cashVoidSale(page, methodName);
    await typeAmount(page, '22.40');
    await takePayment(page);
    await expect(page.getByTestId('cart').getByTestId('cart-remaining')).toHaveText('€1.02');
    await tender.getByTestId('tender-split-chip').click();
    await tender.getByTestId('tender-percent').click();
    await tender.getByTestId('tender-percent-type').click();
    await typeAmount(page, '99');
    await expect(tender.getByTestId('tender-take')).toContainText('€1.00');
    await takePayment(page);
    // The paid headline shows either the change or Paid in full, so wait for it before checking that no change is shown.
    await expect(tender.getByTestId('tender-paid-in-full')).toBeVisible();
    await expect(tender.getByTestId('tender-change')).toHaveCount(0);
    await expect(rounding(await legId(1))).toContainText('-€0.02');
    await finish([2240, 100], [{ leg: 1, minor: -2 }]);
    const receipt = page.getByTestId('receipt');
    await expect(receipt.getByTestId('receipt-change')).toHaveText('€0.00');
    await expect(receipt.getByTestId('receipt-payment-cash')).toHaveText(['€22.40', '€1.00']);
    const { payments } = commands.find(({ type }) => type === 'order.create')!.payload as { payments: unknown[] };
    expect(payments[1]).toMatchObject({ amountMinor: 100, tenderedMinor: 100, changeMinor: 0 });
  });
});

type StoreVariant = {
  id: string; price: number; priceWithTax: number; useGlobalOutOfStockThreshold: boolean; outOfStockThreshold: number;
  stockLevels: { stockLocationId: string; stockOnHand: number; stockAllocated: number }[];
};
const STORE_VARIANT = `query ($sku: String!) { productVariants(options: { filter: { sku: { eq: $sku } } }) { items {
  id price priceWithTax useGlobalOutOfStockThreshold outOfStockThreshold stockLevels { stockLocationId stockOnHand stockAllocated } } }
  globalSettings { outOfStockThreshold } }`;
const UPDATE_VARIANTS = 'mutation ($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }';
const UPDATE_CHANNEL = 'mutation ($input: UpdateChannelInput!) { updateChannel(input: $input) { __typename ... on Channel { pricesIncludeTax } } }';

async function openProductsRow(page: Page, sku: string, variantId: string) {
  await signIn(page);
  await page.getByTestId('products-open').click();
  await page.getByTestId('products-search').fill(sku);
  const panel = page.getByTestId('products-panel');
  await expect(panel.locator('[data-testid^="product-row-"]')).toHaveCount(1);
  return { price: panel.getByTestId(`product-price-${variantId}`), stock: panel.getByTestId(`product-stock-${variantId}`) };
}
const productSave = (page: Page) => page.waitForResponse((response) => response.request().method() === 'POST'
  && response.url().endsWith('/admin-api') && (response.request().postData() ?? '').includes('UpdateProductVariants'));
const stockSave = (page: Page, variantId: string) => page.waitForResponse((response) => response.request().method() === 'POST' && response.url().endsWith(`/tally/v1/variants/${variantId}/stock`));

test('the Products panel writes a one-cent price edit as the price the merchant means, in both channel tax modes', async ({ browser, page }) => {
  test.setTimeout(4 * 60_000);
  const admin = await superadmin(page);
  // Espresso Cup: one tracked variant, Standard tax (19 % in the POS channel's zone, Germany).
  const sku = 'DRK-ESPRESSO';
  const read = async (): Promise<StoreVariant> => (await admin(STORE_VARIANT, { sku })).productVariants.items[0];
  const { activeChannel: channel } = await admin('{ activeChannel { id pricesIncludeTax } }');
  const seeded = await read();
  expect(seeded.priceWithTax).toBeGreaterThan(seeded.price);
  try {
    for (const mode of [false, true]) {
      const { updateChannel } = await admin(UPDATE_CHANNEL, { input: { id: channel.id, pricesIncludeTax: mode } });
      expect(updateChannel).toEqual({ __typename: 'Channel', pricesIncludeTax: mode });
      // A new context is a new till: it signs in and reads the channel's tax mode afresh.
      const context = await browser.newContext();
      await twoStepCheckout(context);
      try {
        const till = await context.newPage();
        const { price } = await openProductsRow(till, sku, seeded.id);
        const before = await read();
        const shown = (mode ? before.priceWithTax : before.price) / 100;
        await expect(price).toHaveValue(shown.toFixed(2));
        const saved = productSave(till);
        await price.fill((shown + 0.01).toFixed(2));
        await price.press('Enter');
        expect((await saved).ok()).toBe(true);
        await expect(till.getByTestId('products-save-error')).toHaveCount(0);
        const after = await read();
        expect(Math.abs(after.price - before.price)).toBeLessThanOrEqual(1);
        if (!mode) expect(after.price).toBe(before.price + 1);
        else expect(after.priceWithTax).toBe(before.priceWithTax + 1);
        expect(after.priceWithTax).toBeGreaterThan(after.price);
      } finally {
        await context.close();
      }
    }
  } finally {
    // Mode first: Vendure reads a written price in the channel's mode, and the seeded price was read in the seeded mode.
    await admin(UPDATE_CHANNEL, { input: { id: channel.id, pricesIncludeTax: channel.pricesIncludeTax } });
    await admin(UPDATE_VARIANTS, { input: [{ id: seeded.id, price: channel.pricesIncludeTax ? seeded.priceWithTax : seeded.price }] });
  }
  expect(await read()).toEqual(seeded);
});

test("the Products panel shows the price read-only when the channel's tax mode changed after the till signed in", async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const admin = await superadmin(page);
  const sku = 'DRK-ESPRESSO';
  const read = async (): Promise<StoreVariant> => (await admin(STORE_VARIANT, { sku })).productVariants.items[0];
  const seeded = await read();
  const { activeChannel: channel } = await admin('{ activeChannel { id pricesIncludeTax } }');
  const settingsRead = page.waitForResponse((response) => (response.request().postData() ?? '').includes('StoreSettingsChannel'));
  await signIn(page);
  // signIn returns before the store settings are read; once they are, the till holds the channel's current tax mode.
  expect((await settingsRead).ok()).toBe(true);
  try {
    await admin(UPDATE_CHANNEL, { input: { id: channel.id, pricesIncludeTax: !channel.pricesIncludeTax } });
    await page.getByTestId('products-open').click();
    await page.getByTestId('products-search').fill(sku);
    const panel = page.getByTestId('products-panel');
    await expect(panel.locator('[data-testid^="product-row-"]')).toHaveCount(1);
    // The stock input proves the access query answered and editing is allowed; only the price is gated on the tax mode.
    await expect(panel.getByTestId(`product-stock-${seeded.id}`)).toBeVisible();
    await expect(panel.getByTestId(`product-price-${seeded.id}`)).toHaveCount(0);
    await expect(panel.locator('[data-testid^="product-row-"]')).toContainText('€');
  } finally {
    await admin(UPDATE_CHANNEL, { input: { id: channel.id, pricesIncludeTax: channel.pricesIncludeTax } });
  }
  expect(await read()).toEqual(seeded);
});

test('the Products panel refuses a stock edit when another till changed the stock since the sync, and saves it after the refresh', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const admin = await superadmin(page);
  // Water Bottle: one tracked variant with one stock level in the POS channel.
  const sku = 'DRK-BOTTLE';
  const readAll = async () => admin(STORE_VARIANT, { sku });
  const read = async (): Promise<StoreVariant> => (await readAll()).productVariants.items[0];
  const seeded = await read();
  expect(seeded.stockLevels).toHaveLength(1);
  const [level] = seeded.stockLevels;
  const setOnHand = (stockOnHand: number) => admin(UPDATE_VARIANTS, {
    input: [{ id: seeded.id, stockLevels: [{ stockLocationId: level.stockLocationId, stockOnHand }] }] });
  try {
    const { stock } = await openProductsRow(page, sku, seeded.id);
    await expect(stock).toHaveValue(/^\d+$/);
    const shown = Number(await stock.inputValue());
    expect(shown).toBeGreaterThan(2);
    // Another till sells two units behind this till's back.
    await setOnHand(level.stockOnHand - 2);
    await stock.fill(String(shown + 5));
    const refused = stockSave(page, seeded.id);
    await stock.press('Enter');
    await expect(page.getByTestId('products-save-error')).toHaveText('Stock changed in the store. Check the new figure and try again.');
    expect((await refused).status()).toBe(409);
    expect((await read()).stockLevels[0].stockOnHand).toBe(level.stockOnHand - 2);
    await expect(stock).toHaveValue(String(shown - 2), { timeout: 30_000 });

    const saved = stockSave(page, seeded.id);
    await stock.fill(String(shown + 5));
    await stock.press('Enter');
    expect((await saved).status()).toBe(200);
    await expect(page.getByTestId('products-save-error')).toHaveCount(0);
    const { productVariants, globalSettings } = await readAll();
    const after: StoreVariant = productVariants.items[0];
    const threshold = after.useGlobalOutOfStockThreshold ? globalSettings.outOfStockThreshold : after.outOfStockThreshold;
    expect(after.stockLevels[0].stockOnHand).toBe(shown + 5 + after.stockLevels[0].stockAllocated + threshold);
    await expect(stock).toHaveValue(String(shown + 5), { timeout: 30_000 });
  } finally {
    await setOnHand(level.stockOnHand);
  }
  expect(await read()).toEqual(seeded);
  expect(cspConsole).toEqual([]);
});

test('a walk-in sale reads Guest in Orders and on its sheet, and the walk-in is never listed or offered', async ({ page }) => {
  await signIn(page);
  await openRegister(page);
  // No customer picked: the plugin puts the sale on its walk-in customer.
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const panel = page.getByTestId('orders-panel');
  await expect(panel.getByText(/· Synced$/)).toHaveCount(1, { timeout: 30_000 });
  await panel.getByTestId(/^order-open-/).first().click();
  await expect(page.getByTestId('order-sheet-customer')).toHaveText('Guest');
  // Vendure's order code, the sheet's heading, names the sale's row in the store's table.
  const code = await page.getByTestId('order-sheet-detail').getByText(/^[A-Z0-9]{16}$/).textContent();
  await page.getByTestId('order-sheet-close').click();
  await page.getByTestId('orders-scope-store').click();
  const row = panel.getByRole('button', { name: `Order ${code}`, exact: true });
  await expect(row).toContainText('Guest');
  await expect(row).not.toContainText('walk-in');
  await row.click();
  await expect(page.getByTestId('order-sheet-customer')).toHaveText('Guest');
  await page.getByTestId('order-sheet-close').click();

  await page.getByTestId('customers-open').click();
  await page.getByTestId('customers-search').fill('walk-in');
  await expect(page.getByTestId('customers-empty')).toHaveText('No customers match this search.');
  await expect(page.getByTestId('customers-panel').locator('[data-testid^="customers-row-"]')).toHaveCount(0);

  await page.getByTestId('customers-open').click();
  await page.getByTestId('customer-chip').click();
  const picker = page.getByTestId('customer-picker');
  await picker.getByLabel('Search customers', { exact: true }).fill('walk-in');
  await expect(picker.getByText('No customers found.', { exact: true })).toBeVisible();
  await expect(picker.getByText(/walk-in@/)).toHaveCount(0);
  expect(await cspViolations(page)).toEqual([]);
  expect(cspConsole).toEqual([]);
});
