import { expect, test, type APIRequestContext, type BrowserContext, type Page } from '@playwright/test';
import { lineAction } from './cart-line';
import { checkout, expectBalanceAsEntry, takePayment, twoStepCheckout, typeAmount } from './checkout';
import { chooseTillOrders, expectClosureCash, openAllProducts, openRegister, openRegisterPanel } from './register';

test.beforeEach(async ({ context }, testInfo) => {
  if (!testInfo.tags.includes('@one-step')) await twoStepCheckout(context);
});

// #1004 step D, part 2: the whole money path on a store that keeps JPY at precision 2, so k = 2 - 0 = +2 and the store
// keeps yen in hundredths (raw 100 = ¥1). The till shows ISO yen; the store and the register wire carry raw. A fresh
// e2e store has no register sessions, so its /info advertises moneyUnits 'store' at register 6.
// Manager approval (u9) needs the store started with a raw threshold of 100 (¥1 at JPY-p2, €1.00 at EUR). From the repo root:
// VENDURE_REGISTER_APPROVAL_MINOR=100 E2E_SPECS=e2e/store-units.spec.ts pnpm e2e --workers=1
test.describe.configure({ mode: 'serial' });

const STORE_URL = process.env.E2E_STORE_URL ?? 'http://127.0.0.1:3100';
const CHANNEL_TOKEN = 'vendurepos-dev-pos';
const USERNAME = 'superadmin';
const PASSWORD = 'superadmin';
const ROUNDING_CASH = 'Cash (¥5)';
// Once a store lists its own payment methods the till offers only those, so plain cash is a method of its own too.
const EXACT_CASH = 'Cash (exact)';

type SentCommand = { id: string; type: string; payload: Record<string, unknown> };
type CommandResult = { id: string; status: string; register?: { closure?: { number: number; expected?: Record<string, number>; variance?: Record<string, number> } } };
type StoreOrder = {
  id: string; totalWithTax: number; lines: { id: string; productVariant: { sku: string } }[];
  surcharges: { sku: string; priceWithTax: number }[]; payments: { amount: number; refunds: { total: number; state: string }[] }[];
};
const ORDER = `query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items {
  id totalWithTax lines { id productVariant { sku } } surcharges { sku priceWithTax } payments { amount refunds { total state } } } } }`;

let request: APIRequestContext;
let original: { id: string; defaultCurrencyCode: string; availableCurrencyCodes: string[] };
const methodIds: string[] = [];
const methodCodes: string[] = [];
const variants: { id: string; sku: string; price: number }[] = [];
let yenPrices = false;

// Copied from store-precision.spec.ts: a fresh admin login for each use.
async function adminSession() {
  const login = await request.post(`${STORE_URL}/admin-api`, {
    headers: { 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: 'mutation($username: String!, $password: String!) { login(username: $username, password: $password) { __typename } }',
      variables: { username: USERNAME, password: PASSWORD },
    },
  });
  expect(login.ok()).toBe(true);
  expect((await login.json()).errors).toBeUndefined();
  const token = login.headers()['vendure-auth-token'];
  expect(token).toBeTruthy();
  return async (query: string, variables?: Record<string, unknown>) => {
    const response = await request.post(`${STORE_URL}/admin-api`, {
      headers: { 'vendure-token': CHANNEL_TOKEN, Authorization: `Bearer ${token}` },
      data: { query, variables },
    });
    expect(response.ok()).toBe(true);
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    return body.data;
  };
}

async function setCurrency(code: string, availableCurrencyCodes = [...new Set([...original.availableCurrencyCodes, code])]) {
  const admin = await adminSession();
  const { updateChannel } = await admin(`mutation($input: UpdateChannelInput!) { updateChannel(input: $input) {
    ... on Channel { defaultCurrencyCode } } }`, { input: { id: original.id, defaultCurrencyCode: code, availableCurrencyCodes } });
  expect(updateChannel.defaultCurrencyCode).toBe(code);
}

// Changing a channel's default currency relabels its price rows, so the yen prices are put back to the original raw
// figures while still on JPY, and then relabel back to the original currency.
async function restoreCurrency() {
  if (yenPrices) {
    const admin = await adminSession();
    await admin('mutation($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }', {
      input: variants.map(({ id, price }) => ({ id, prices: [{ currencyCode: 'JPY', price }] })),
    });
    yenPrices = false;
  }
  await setCurrency(original.defaultCurrencyCode, original.availableCurrencyCodes);
}

async function storeOrder(clientOrderId: string): Promise<StoreOrder> {
  const admin = await adminSession();
  const { orders } = await admin(ORDER, { id: clientOrderId });
  expect(orders.items).toHaveLength(1);
  return orders.items[0];
}

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext();
  const admin = await adminSession();
  original = (await admin('{ activeChannel { id defaultCurrencyCode availableCurrencyCodes } }')).activeChannel;
  // Every variant's EUR raw price, read while the channel is still on EUR.
  for (;;) {
    const { productVariants } = await admin(`query($skip: Int!) { productVariants(options: { skip: $skip, take: 100, sort: { id: ASC } }) {
      totalItems items { id sku price } } }`, { skip: variants.length });
    variants.push(...productVariants.items);
    if (variants.length >= productVariants.totalItems) break;
  }
  await setCurrency('JPY');
  yenPrices = true;
  // JPY raw = EUR raw × 100 (the mug's 800 cents become raw 80000, ¥800), except Filter Coffee at raw 130000: ¥1,300 net,
  // and 7 % of 1,300 is 91, so ¥1,391 gross, a whole yen (EUR's 1299 × 100 would gross up to ¥1,389.93).
  await admin('mutation($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }', {
    input: variants.map(({ id, sku, price }) => ({ id, prices: [{ currencyCode: 'JPY', price: sku === 'FIL-500' ? 130000 : price * 100 }] })),
  });
  // A cash method rounding to ¥5: roundingIncrement is in raw store units, 500 = ¥5 (as sign-in.spec.ts withRoundingCash).
  // Beside it, plain cash with no rounding.
  for (const [name, rounding] of [[ROUNDING_CASH, [{ name: 'roundingIncrement', value: '500' }, { name: 'roundingMode', value: 'nearest' }]], [EXACT_CASH, []]] as const) {
    const code = `e2e-cash-yen-${methodIds.length}-${Date.now()}`;
    methodIds.push((await admin('mutation ($input: CreatePaymentMethodInput!) { createPaymentMethod(input: $input) { id } }', { input: {
      code, enabled: true, translations: [{ languageCode: 'en', name, description: '' }],
      handler: { code: 'tally-pos', arguments: [{ name: 'tender', value: 'cash' }, ...rounding] },
    } })).createPaymentMethod.id);
    methodCodes.push(code);
  }
});

test.afterAll(async () => {
  try {
    await till?.context.close();
    for (const id of methodIds) {
      const admin = await adminSession();
      const { deletePaymentMethod } = await admin('mutation ($id: ID!) { deletePaymentMethod(id: $id, force: true) { result } }', { id });
      expect(deletePaymentMethod.result).toBe('DELETED');
    }
    if (original) await restoreCurrency();
  } finally {
    await request.dispose();
  }
});

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
}

// Every command the till sends, as on the wire, and the store's answer to it (sign-in.spec.ts's register day).
function captureCommands(page: Page) {
  const commands: SentCommand[] = [];
  const results = new Map<string, CommandResult & Record<string, unknown>>();
  page.on('request', (sent) => {
    if (sent.method() === 'POST' && sent.url().endsWith('/tally/v1/commands')) commands.push(...sent.postDataJSON().commands);
  });
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST' || !response.url().endsWith('/tally/v1/commands')) return;
    for (const result of ((await response.json().catch(() => ({}))).results ?? []) as CommandResult[]) results.set(result.id, result);
  });
  return { commands, results };
}

// u1 to u5 run on one till and one register session, so the page outlives each test.
let till: { context: BrowserContext; page: Page; commands: SentCommand[]; results: Map<string, CommandResult & Record<string, unknown>> };
let u1OrderId: string;
let u2OrderId: string;
let u4Close: { registerId: string; number: number };
let customer: { id: string; email: string };

async function openTillOrder(page: Page, total: string) {
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const panel = page.getByTestId('orders-panel');
  const row = panel.getByTestId(/^order-row-/).filter({ hasText: total });
  await expect(row).toHaveText(/· Synced$/, { timeout: 30_000 });
  const id = (await row.getAttribute('data-testid'))!.slice('order-row-'.length);
  await panel.getByTestId(`order-open-${id}`).click();
  await expect(page.getByTestId('order-sheet')).toContainText(total);
}

async function refund(page: Page, quantities: Record<string, string>, total: string) {
  const sheet = page.getByTestId('refund-sheet');
  await sheet.getByTestId('refund-start').click();
  for (const [lineId, quantity] of Object.entries(quantities)) await sheet.getByTestId(`refund-qty-${lineId}`).fill(quantity);
  await sheet.getByTestId('refund-reason').fill('Damaged');
  await expect(sheet.getByTestId('refund-total')).toHaveText(`Refund ${total}`);
  await sheet.getByTestId('refund-submit').click();
  await expect(sheet.getByTestId('refund-message')).toHaveText(`Refunded ${total} to the original payment.`);
  const sent = till.commands.filter(({ type }) => type === 'order.refund').at(-1)!;
  await expect.poll(() => till.results.get(sent.id)?.status).toBe('applied');
}

test('u1 sale: a JPY-p2 till signs in, opens with ¥10,000, sells ¥2,343 for ¥2,345 cash and the store keeps it raw', async ({ browser }) => {
  test.setTimeout(3 * 60_000);
  const context = await browser.newContext();
  await twoStepCheckout(context);
  const page = await context.newPage();
  till = { context, page, ...captureCommands(page) };
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await expect(page.getByTestId('sign-in-error')).toHaveCount(0);
  await expect(page.getByTestId('sale-settings-store-money')).toHaveCount(0);
  expect(JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).moneyPrecision).toBe(2);

  await openRegister(page, '10000');
  const open = till.commands.find(({ type }) => type === 'register.session.open')!;
  // ¥10,000 is raw 10000 × 100 = 1000000 on the register wire.
  expect(open.payload.countedFloatMinor).toBe(1000000);
  await expect.poll(() => till.results.get(open.id)?.status).toBe('applied');

  // Mug ¥800 + 19 % (152) = ¥952; Filter Coffee ¥1,300 + 7 % (91) = ¥1,391; together ¥2,343.
  const cart = page.getByTestId('cart');
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Filter Coffee').click();
  await expect(cart.getByTestId('cart-total')).toHaveText('¥2,343');
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await tender.getByTestId(/^tender-method-/).filter({ hasText: ROUNDING_CASH }).click();
  // Nearest ¥5: 2,343 → 2,345, a ¥2 cash rounding.
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('¥2,345');
  await typeAmount(page, '2345');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt.getByTestId('receipt-total')).toHaveText('¥2,345');
  expect(await receipt.innerText()).not.toMatch(/¥[\d,]*\.\d/);

  await expect.poll(() => till.commands.filter(({ type }) => type === 'order.create').length).toBe(1);
  u1OrderId = till.commands.find(({ type }) => type === 'order.create')!.payload.clientOrderId as string;
  await expect.poll(async () => (await (await adminSession())(ORDER, { id: u1OrderId })).orders.items.length, { timeout: 30_000 }).toBe(1);
  const order = await storeOrder(u1OrderId);
  // ¥2,345 = raw 234500; the ¥2 rounding = raw 200.
  expect(order.totalWithTax).toBe(234500);
  expect(order.surcharges.filter(({ sku }) => sku === 'TALLY-ROUNDING')).toHaveLength(0);
  expect(order.surcharges.filter(({ sku }) => sku === 'TALLY-CASH-ROUNDING').reduce((sum, row) => sum + row.priceWithTax, 0)).toBe(200);
  expect(order.payments.reduce((sum, { amount }) => sum + amount, 0)).toBe(234500);
  await receipt.getByTestId('new-sale').click();
});

test('u2 linked-discount partial refund: two mugs less ¥200 net, ¥1,666 cash, one mug refunded at ¥833', async () => {
  test.setTimeout(3 * 60_000);
  const { page } = till;
  const cart = page.getByTestId('cart');
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  // TallyUI's DiscountForm on the mug line, as sign-in.spec.ts's BUG 3 test: Amount, ¥200 net (before tax), Apply.
  await lineAction(page, 'TALLY-MUG', 'discount');
  const group = cart.getByRole('group', { name: 'Discount on Tally Fixture Mug' });
  await group.getByRole('button', { name: 'Amount' }).click();
  await group.getByLabel('Discount value').fill('200');
  await group.getByRole('button', { name: 'Apply' }).click();
  await expect(group).toHaveCount(0);
  // 2 × ¥800 = ¥1,600, less ¥200 = ¥1,400 net, 19 % tax ¥266 (exact): ¥1,666.
  await expect(cart.getByTestId('cart-total')).toHaveText('¥1,666');
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await tender.getByTestId(/^tender-method-/).filter({ hasText: EXACT_CASH }).click();
  await expectBalanceAsEntry(page, '¥1,666');
  await typeAmount(page, '1666');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt').getByTestId('receipt-total')).toHaveText('¥1,666');
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect.poll(() => till.commands.filter(({ type }) => type === 'order.create').length).toBe(2);
  u2OrderId = till.commands.filter(({ type }) => type === 'order.create')[1].payload.clientOrderId as string;

  await openTillOrder(page, '¥1,666');
  const { lines } = await storeOrder(u2OrderId);
  // The store's line for a refund: proratedLinePriceWithTax 2 × 95200 = 190400, less the TALLY-DISCOUNT net −20000 grossed
  // up by 19 %, −23800: 166600. One mug of two, sign-in.spec.ts's share rule round(1 × 166600 / 2) = 83300, ¥833
  // = (¥800 − ¥100) × 1.19.
  await refund(page, { [lines[0].id]: '1' }, '¥833');
  const order = await storeOrder(u2OrderId);
  expect(order.totalWithTax).toBe(166600);
  expect(order.payments.flatMap(({ refunds }) => refunds)).toEqual([{ total: 83300, state: 'Settled' }]);
  await page.getByTestId('orders-open').click();
});

test('u3 everything-left refund with rounding: the u1 mug at ¥952, then the coffee with the ¥2 rounding at ¥1,393', async () => {
  test.setTimeout(3 * 60_000);
  const { page } = till;
  await openTillOrder(page, '¥2,345');
  const { lines } = await storeOrder(u1OrderId);
  const mug = lines.find(({ productVariant }) => productVariant.sku === 'TALLY-MUG')!.id;
  const coffee = lines.find(({ productVariant }) => productVariant.sku === 'FIL-500')!.id;
  await refund(page, { [mug]: '1' }, '¥952');
  // The emptying refund carries the sale's ¥2 cash rounding back (sign-in.spec.ts order.refund v2): ¥1,391 + ¥2 = ¥1,393.
  await refund(page, { [coffee]: '1' }, '¥1,393');
  const order = await storeOrder(u1OrderId);
  // 95200 + 139300 = 234500, the whole sale.
  expect(order.payments.flatMap(({ refunds }) => refunds)).toEqual([{ total: 95200, state: 'Settled' }, { total: 139300, state: 'Settled' }]);
  expect(order.payments.flatMap(({ refunds }) => refunds).reduce((sum, { total }) => sum + total, 0)).toBe(234500);
  await page.getByTestId('orders-open').click();
});

test('u3b split tenders: ¥500 exact cash, then ¥891 on ¥5 cash rounds to ¥890; each leg whole yen, raw × 100 in Vendure, legs sum to the total', async () => {
  test.setTimeout(3 * 60_000);
  const { page } = till;
  const priorOrders = till.commands.filter(({ type }) => type === 'order.create').length;
  await page.getByTestId('product-tile-Filter Coffee').click();
  await expect(page.getByTestId('cart-total')).toHaveText('¥1,391');
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await tender.getByTestId(/^tender-method-/).filter({ hasText: EXACT_CASH }).click();
  await typeAmount(page, '500');
  await takePayment(page);
  await expect(tender.getByTestId('tender-complete')).toBeDisabled();
  await tender.getByTestId(/^tender-method-/).filter({ hasText: ROUNDING_CASH }).click();
  // Nearest ¥5 rounds the remaining ¥891 down by ¥1.
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('¥890');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt.getByTestId('receipt-total')).toHaveText('¥1,390');
  expect(await receipt.innerText()).not.toMatch(/¥[\d,]*\.\d/);

  await expect.poll(() => till.commands.filter(({ type }) => type === 'order.create').length).toBe(priorOrders + 1);
  const { payload } = till.commands.filter(({ type }) => type === 'order.create')[priorOrders];
  const payments = payload.payments as { amountMinor: number; method: string; methodId: string }[];
  expect(payments).toHaveLength(2);
  expect(payments.map(({ method, methodId }) => ({ method, methodId }))).toEqual([
    { method: 'cash', methodId: methodCodes[1] },  // EXACT_CASH, created second
    { method: 'cash', methodId: methodCodes[0] },  // ROUNDING_CASH
  ]);
  // order.create carries raw amounts: ¥500 = raw 50000, ¥890 = raw 89000.
  expect(payments.map(({ amountMinor }) => amountMinor)).toEqual([50000, 89000]);
  for (const { amountMinor } of payments) expect(amountMinor % 100).toBe(0);
  expect(payments.reduce((sum, { amountMinor }) => sum + amountMinor, 0)).toBe(payload.totalMinor);
  expect(payload.totalMinor).toBe(139000);

  const clientOrderId = payload.clientOrderId as string;
  await expect.poll(async () => (await (await adminSession())(ORDER, { id: clientOrderId })).orders.items.length, { timeout: 30_000 }).toBe(1);
  const order = await storeOrder(clientOrderId);
  expect(order.totalWithTax).toBe(139000);
  const amounts = order.payments.map(({ amount }) => amount);
  for (const amount of amounts) expect(amount % 100).toBe(0);
  expect(amounts.sort((left, right) => left - right)).toEqual([50000, 89000]);
  // Whole-yen legs convert exactly (× 100), so their sum is not one unit under the store total.
  // That case needs a fractional-yen total, which Filter Coffee at raw 130000 avoids on purpose.
  expect(amounts.reduce((sum, amount) => sum + amount, 0)).toBe(order.totalWithTax);
  expect(order.surcharges.filter(({ sku }) => sku === 'TALLY-CASH-ROUNDING').reduce((sum, row) => sum + row.priceWithTax, 0)).toBe(-100);
  await receipt.getByTestId('new-sale').click();
});

test('u4 close with count: the register closes on ¥12,223 counted, raw on the wire, and the Z report reads the same', async () => {
  test.setTimeout(3 * 60_000);
  const { page } = till;
  // One register session for u1–u3b, every leg cash and every refund back to its cash payment:
  // ¥10,000 float + ¥2,345 (u1) + ¥1,666 − ¥833 (u2) − ¥952 − ¥1,393 (u3) + ¥500 + ¥890 (u3b) = ¥12,223.
  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  await expect(panel.getByTestId('register-panel-expected')).toContainText('¥12,223');
  await panel.getByTestId('register-panel-close').click();
  const count = page.getByTestId('register-count');
  await count.getByTestId('count-amount').fill('12223');
  await count.getByTestId('count-close').click();
  const sheet = page.getByTestId('closure-sheet');
  await expectClosureCash(page, 'Expected', '¥12,223');
  await expectClosureCash(page, 'Counted', '¥12,223');
  await sheet.getByTestId('closure-print').click();
  const printed = await page.frameLocator('#vendurepos-print').locator('p').allTextContents();
  expect(printed).toEqual(expect.arrayContaining(['Cash expected ¥12,223', 'Cash counted ¥12,223', 'Cash variance ¥0']));
  await expect.poll(() => till.commands.some(({ type }) => type === 'register.closure.submit'), { timeout: 30_000 }).toBe(true);
  const closure = till.commands.find(({ type }) => type === 'register.closure.submit')!;
  // ¥12,223 = raw 1222300.
  expect(closure.payload).toMatchObject({ counted: { cash: 1222300 }, tillExpected: { cash: 1222300 } });
  await expect.poll(() => till.results.get(closure.id)?.status, { timeout: 30_000 }).toBe('applied');
  const storeClosure = till.results.get(closure.id)!.register!.closure!;
  // The store computes expected from the orders it stored in raw units (¥12,223 = raw 1222300), independently of tillExpected.
  expect(storeClosure).toMatchObject({ expected: { cash: 1222300 }, variance: { cash: 0 } });
  u4Close = { registerId: closure.payload.registerId as string, number: storeClosure.number };
  await sheet.getByTestId('closure-done').click();
  await expect(sheet).toHaveCount(0);
});

test('u5 reads in ISO: Orders › This till lists u1 at ¥2,345, u2 at ¥1,666 and u3b at ¥1,390, with no raw figure', async () => {
  const { page } = till;
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const rows = page.getByTestId('orders-panel').getByTestId(/^order-row-/);
  await expect(rows.filter({ hasText: '¥2,345' })).toHaveCount(1);
  await expect(rows.filter({ hasText: '¥1,666' })).toHaveCount(1);
  await expect(rows.filter({ hasText: '¥1,390' })).toHaveCount(1);
  for (const text of await rows.allInnerTexts()) {
    expect(text).not.toMatch(/234,?500|166,?600|139,?000/);
  }
});

test('u5c a second JPY till: till A prints its X report in yen, and after its close it reprints u4\'s Z from the store in yen', async ({ browser }) => {
  test.setTimeout(3 * 60_000);
  const context = await browser.newContext();
  await twoStepCheckout(context);
  try {
    const page = await context.newPage();
    const { commands, results } = captureCommands(page);
    await signIn(page);
    await openRegister(page, '1000');
    const open = commands.find(({ type }) => type === 'register.session.open')!;
    const registerB = open.payload.registerId as string;
    await expect.poll(() => results.get(open.id)?.status).toBe('applied');

    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await checkout(page);
    const tender = page.getByTestId('tender-pane');
    await tender.getByTestId(/^tender-method-/).filter({ hasText: EXACT_CASH }).click();
    await expectBalanceAsEntry(page, '¥952');
    await typeAmount(page, '952');
    await takePayment(page);
    await tender.getByTestId('tender-complete').click();
    const receipt = page.getByTestId('receipt');
    await expect(receipt.getByTestId('receipt-total')).toHaveText('¥952');
    await expect.poll(() => {
      const order = commands.find(({ type }) => type === 'order.create');
      return order && results.get(order.id)?.status;
    }, { timeout: 30_000 }).toBe('applied');
    await receipt.getByTestId('new-sale').click();

    await till.page.getByTestId('reports-open').click();
    const reports = till.page.getByTestId('reports-panel');
    await reports.getByTestId('reports-tab-closures').click();
    await reports.getByTestId('closures-filter-open').click();
    const row = reports.getByTestId(`closures-open-${registerB}`);
    await expect(row).toBeVisible({ timeout: 30_000 });
    await row.getByTestId(`closures-open-print-x-${registerB}`).click();
    const x = till.page.frameLocator('#vendurepos-print').locator('p');
    await expect(x.first()).toHaveText('X report · Register open');
    const printed = await x.allTextContents();
    expect(printed).toEqual(expect.arrayContaining(['Opening float ¥1,000', 'Sales 1', 'Cash expected ¥1,952']));
    for (const line of printed) expect(line).not.toMatch(/100,?000|195,?200|95,?200/);

    // Close till B so no JPY register session is left open for u6.
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
    const count = page.getByTestId('register-count');
    await count.getByTestId('count-amount').fill('1952');
    await count.getByTestId('count-close').click();
    await expectClosureCash(page, 'Expected', '¥1,952');
    await page.getByTestId('closure-sheet').getByTestId('closure-done').click();
    await expect.poll(() => commands.some(({ type }) => type === 'register.closure.submit'), { timeout: 30_000 }).toBe(true);
    const closure = commands.find(({ type }) => type === 'register.closure.submit')!;
    expect(closure.payload).toMatchObject({ counted: { cash: 195200 } });
    await expect.poll(() => results.get(closure.id)?.status, { timeout: 30_000 }).toBe('applied');

    // Only till A has a local copy of u4's closure, so till B reads it from the store.
    await page.getByTestId('register-bar-cashier').click();
    await page.getByTestId('closure-history-open').click();
    const history = page.getByTestId('closure-history');
    const suffix = `${u4Close.registerId}-${u4Close.number}`;
    await expect(history.getByTestId(`closure-history-row-${suffix}`)).toBeVisible({ timeout: 30_000 });
    await history.getByTestId(`closure-history-print-${suffix}`).click();
    const z = page.frameLocator('#vendurepos-print').locator('p');
    await expect(z.first()).toHaveText(`Z report · Closure #${u4Close.number}`);
    const reprinted = await z.allTextContents();
    expect(reprinted).toEqual(expect.arrayContaining(['Cash expected ¥12,223', 'Cash counted ¥12,223', 'Cash variance ¥0']));
    for (const line of reprinted) expect(line).not.toMatch(/1,?222,?300/);
  } finally {
    await context.close();
  }
});

test('u5d sales report: till A\'s register, read from the store, is ¥5,401 over 3 orders in yen', async () => {
  test.setTimeout(3 * 60_000);
  const { page } = till;
  const reports = page.getByTestId('reports-panel');
  if (!await reports.isVisible()) await page.getByTestId('reports-open').click();
  await reports.getByTestId('reports-tab-sales').click();
  await reports.getByTestId('sales-filter-register').click();
  await page.getByTestId(`sales-filter-register-option-${u4Close.registerId}`).click();
  await expect(reports.getByTestId('reports-till-only')).toHaveCount(0);
  await expect(reports.getByTestId('reports-categories-help')).toBeVisible();
  // Like the other report specs, "today" uses the till's timezone, so crossing midnight between u1 and u5d fails.
  const hero = reports.getByTestId('sales-hero');
  // Gross sales before refunds: ¥2,345 (u1) + ¥1,666 (u2) + ¥1,390 (u3b).
  await expect(hero.getByTestId('hero-total')).toHaveText('¥5,401');
  await expect(hero.getByTestId('hero-orders')).toHaveText('3');
  await expect(hero.getByTestId('hero-average')).toHaveText('¥1,800');
  await expect(hero).not.toContainText(/540,?100|180,?033/);
});

test('u7 reload mid-session: till A opens on ¥1,000, sells the mug to a customer, reloads, and sells it again; both sales raw on the wire and in the store', async () => {
  test.setTimeout(3 * 60_000);
  const admin = await adminSession();
  const email = `store-units-${Date.now()}@example.com`;
  const { createCustomer: { id } } = await admin('mutation ($input: CreateCustomerInput!) { createCustomer(input: $input) { ... on Customer { id } } }',
    { input: { emailAddress: email, firstName: 'Yen', lastName: 'Buyer' } });
  customer = { id, email };

  const { page, commands, results } = till;
  await page.goto('/');
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  const beforeOpen = commands.length;
  await openRegister(page, '1000');
  const open = commands.slice(beforeOpen).filter(({ type }) => type === 'register.session.open').at(-1)!;
  expect(open.payload.countedFloatMinor).toBe(100000);
  await expect.poll(() => results.get(open.id)?.status).toBe('applied');

  const sales: SentCommand[] = [];
  for (const reload of [false, true]) {
    if (reload) {
      await page.reload();
      await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
      await openAllProducts(page);
    }
    await page.getByTestId('customer-chip').click();
    const picker = page.getByTestId('customer-picker');
    await picker.getByLabel('Search customers', { exact: true }).fill(email);
    await picker.getByText(email, { exact: true }).click();
    await expect(page.getByTestId('sale-customer')).toHaveText('Yen Buyer');

    const beforeSale = commands.length;
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await checkout(page);
    const tender = page.getByTestId('tender-pane');
    await tender.getByTestId(/^tender-method-/).filter({ hasText: EXACT_CASH }).click();
    await expectBalanceAsEntry(page, '¥952');
    await typeAmount(page, '952');
    await takePayment(page);
    await tender.getByTestId('tender-complete').click();
    const receipt = page.getByTestId('receipt');
    await expect(receipt.getByTestId('receipt-total')).toHaveText('¥952');
    await expect.poll(() => commands.slice(beforeSale).some(({ type }) => type === 'order.create'), { timeout: 30_000 }).toBe(true);
    const order = commands.filter(({ type }) => type === 'order.create').at(-1)!;
    await expect.poll(() => results.get(order.id)?.status, { timeout: 30_000 }).toBe('applied');
    expect((order.payload.payments as { amountMinor: number }[])[0].amountMinor).toBe(95200);
    sales.push(order);
    await receipt.getByTestId('new-sale').click();
  }
  expect(sales[1].id).not.toBe(sales[0].id);
  for (const { payload } of sales) expect((await storeOrder(payload.clientOrderId as string)).totalWithTax).toBe(95200);
});

test('u8 customer orders: the customer sheet lists both sales at ¥952 from the store; its order sheet and Orders › Store read ¥952', async () => {
  test.setTimeout(3 * 60_000);
  const { page } = till;
  await page.getByTestId('customers-open').click();
  await page.getByTestId('customers-search').fill(customer.email);
  await page.getByTestId(`customers-edit-${customer.id}`).click();
  const orders = page.getByTestId('customer-sheet').getByTestId('customer-sheet-orders');
  const rows = orders.getByTestId(/^customer-sheet-order-/);
  await expect(rows).toHaveCount(2, { timeout: 30_000 });
  await expect(rows).toContainText(['¥952', '¥952']);
  await expect(orders).not.toContainText(/95,?200/);

  await rows.first().click();
  const panel = page.getByTestId('orders-panel');
  await expect(panel).toBeVisible();
  const sheet = page.getByTestId('order-sheet');
  // The sheet's JSON tab intentionally shows the store's raw record, so check for raw amounts only in the detail view.
  const detail = page.getByTestId('order-sheet-detail');
  await expect(detail).toContainText('¥952');
  await expect(detail).not.toContainText(/95,?200/);
  await sheet.getByTestId('order-sheet-close').click();
  await panel.getByTestId('orders-scope-store').click();
  const storeRows = panel.getByTestId(/^orders-row-/).filter({ hasText: 'Yen Buyer' });
  await expect(storeRows).toHaveCount(2, { timeout: 30_000 });
  await expect(storeRows).toContainText(['¥952', '¥952']);
  await expect(panel).not.toContainText(/95,?200/);
});

test('u9 manager approval: with the store\'s 100 raw threshold (¥1 at the till), till A counts ¥2,900 against ¥2,904; superadmin approves at the store, counted goes raw to register-approvals and the store keeps the variance raw −400', async () => {
  // TallyUI's use-register-session gives the store's threshold precedence over the till's own limit.
  // The app must convert 100 raw to ¥1 or a ¥4 variance would not trigger an approval request.
  expect(process.env.VENDURE_REGISTER_APPROVAL_MINOR, 'run with VENDURE_REGISTER_APPROVAL_MINOR=100 (see the file header)').toBe('100');
  test.setTimeout(3 * 60_000);
  const { page, commands, results } = till;
  const approvals: { sessionId: string; counted: unknown; variance: unknown }[] = [];
  page.on('request', (sent) => {
    if (sent.method() !== 'POST' || !sent.url().endsWith('/tally/v1/register-approvals')) return;
    const { sessionId, counted, variance } = sent.postDataJSON();
    approvals.push({ sessionId, counted, variance });
  });
  await page.goto('/');
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  await expect(panel.getByTestId('register-panel-expected')).toContainText('¥2,904');
  await panel.getByTestId('register-panel-close').click();
  const beforeClose = commands.length;
  const count = page.getByTestId('register-count');
  await count.getByTestId('count-amount').fill('2900');
  await count.getByTestId('count-close').click();
  await expect(page.getByTestId('approver-username')).toBeVisible();
  await expect(page.getByTestId('approver-name')).toHaveCount(0);
  await page.getByTestId('approver-username').fill(USERNAME);
  await page.getByTestId('approver-password').fill(PASSWORD);
  await page.getByTestId('approver-confirm').click();
  await expect.poll(() => approvals).toHaveLength(1);
  expect(approvals[0].counted).toEqual({ cash: 290000 });

  await expectClosureCash(page, 'Expected', '¥2,904');
  await expectClosureCash(page, 'Counted', '¥2,900');
  await expect.poll(() => commands.slice(beforeClose).some(({ type }) => type === 'register.closure.submit'), { timeout: 30_000 }).toBe(true);
  const closure = commands.filter(({ type }) => type === 'register.closure.submit').at(-1)!;
  expect(closure.payload).toMatchObject({ counted: { cash: 290000 }, tillExpected: { cash: 290400 } });
  expect(closure.payload.approval).toMatch(/.+/);
  await expect.poll(() => results.get(closure.id)?.status, { timeout: 30_000 }).toBe('applied');
  expect(results.get(closure.id)!.register!.closure).toMatchObject({ expected: { cash: 290400 }, variance: { cash: -400 } });
  const sheet = page.getByTestId('closure-sheet');
  await sheet.getByTestId('closure-done').click();
  await expect(sheet).toHaveCount(0);
});

test('u6 EUR control (k = 0): €100.00 float and a €9.52 mug go on the wire as ISO minor', async ({ browser }) => {
  test.setTimeout(3 * 60_000);
  await till?.context.close();
  await restoreCurrency();
  const context = await browser.newContext();
  await twoStepCheckout(context);
  try {
    const page = await context.newPage();
    const { commands, results } = captureCommands(page);
    await signIn(page);
    await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
    await openRegister(page, '100.00');
    const open = commands.find(({ type }) => type === 'register.session.open')!;
    expect(open.payload.countedFloatMinor).toBe(10000);
    await expect.poll(() => results.get(open.id)?.status).toBe('applied');
    await page.getByTestId('product-tile-Tally Fixture Mug').click();
    await checkout(page);
    const tender = page.getByTestId('tender-pane');
    await tender.getByTestId(/^tender-method-/).filter({ hasText: EXACT_CASH }).click();
    // €8.00 + 19 % = €9.52.
    await expectBalanceAsEntry(page, '€9.52');
    await typeAmount(page, '9.52');
    await takePayment(page);
    await tender.getByTestId('tender-complete').click();
    await expect(page.getByTestId('receipt').getByTestId('receipt-total')).toHaveText('€9.52');
    await expect.poll(() => commands.filter(({ type }) => type === 'order.create').length).toBe(1);
    const clientOrderId = commands.find(({ type }) => type === 'order.create')!.payload.clientOrderId as string;
    await expect.poll(async () => (await (await adminSession())(ORDER, { id: clientOrderId })).orders.items.length, { timeout: 30_000 }).toBe(1);
    expect((await storeOrder(clientOrderId)).totalWithTax).toBe(952);
  } finally {
    await context.close();
  }
});
