import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test, type Page } from '@playwright/test';
import { lineAction } from './cart-line';
import { checkout, expectBalanceAsEntry, takePayment, twoStepCheckout, typeAmount } from './checkout';
import { chooseTillOrders, openRegister } from './register';

// #1433: the till prices a refund with the store's own count of what is left, after an admin changed the order in Vendure.
// E2E_SPECS=e2e/refund-count.spec.ts pnpm e2e --workers=1

const STORE_URL = process.env.E2E_STORE_URL ?? 'http://127.0.0.1:3100';
const CHANNEL_TOKEN = 'vendurepos-dev-pos';
const USERNAME = 'superadmin';
const PASSWORD = 'superadmin';

type SentCommand = { id: string; type: string; payload: Record<string, unknown> };
type StoreOrder = { id: string; totalWithTax: number; lines: { id: string; quantity: number }[]; payments: { refunds: { total: number; state: string }[] }[] };

test.beforeEach(async ({ context }) => {
  test.setTimeout(4 * 60_000);
  await twoStepCheckout(context);
});

/** Every command the till sends, and the store's answers that reached it. */
function capture(page: Page) {
  const commands: SentCommand[] = [];
  const results = new Map<string, string>();
  page.on('request', (sent) => {
    if (sent.method() === 'POST' && sent.url().endsWith('/tally/v1/commands')) commands.push(...sent.postDataJSON().commands);
  });
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST' || !response.url().endsWith('/tally/v1/commands')) return;
    for (const result of (await response.json().catch(() => ({}))).results ?? []) results.set(result.id, result.status);
  });
  const sent = (type: string) => commands.filter((command) => command.type === type);
  /** Waits for the store to apply the last command of this type. */
  const applied = (type: string) => expect.poll(() => results.get(sent(type).at(-1)?.id ?? ''), { timeout: 30_000 }).toBe('applied');
  return { sent, applied };
}

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
}

/** The Admin API, as the till's own signed-in user. */
async function admin(page: Page, query: string, variables: Record<string, unknown>) {
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const response = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN }, data: { query, variables },
  });
  const body = await response.json();
  expect(body.errors).toBeUndefined();
  return body.data;
}

async function storeOrder(page: Page, clientOrderId: unknown): Promise<StoreOrder> {
  const { orders } = await admin(page, `query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items {
    id totalWithTax lines { id quantity } payments { refunds { total state } } } } }`, { id: clientOrderId });
  expect(orders.items).toHaveLength(1);
  return orders.items[0];
}

/** Vendure never reopens a delivered order, so this stands for a sale it has not delivered yet, as after a card capture without an answer. */
function storeUndelivered(clientOrderId: unknown) {
  const answer = execFileSync('docker', ['compose', 'exec', '-T', 'postgres', 'psql', '-X', '-U', 'vendure', '-d', process.env.VENDURE_DB_NAME ?? 'vendure',
    '-v', 'ON_ERROR_STOP=1', '-v', `sale=${clientOrderId}`], {
    cwd: resolve(__dirname, '../../../dev/vendure-store'),
    encoding: 'utf8',
    input: `UPDATE "order" SET state = 'PaymentSettled' WHERE "customFieldsTallyclientorderid" = :'sale' AND state = 'Delivered';`,
  });
  expect(answer.trim()).toBe('UPDATE 1');
}

test('(g1) one of two discounted mugs cancelled in Vendure: the till refunds the other at its own share, and no more', async ({ page }) => {
  const till = capture(page);
  await signIn(page);
  await openRegister(page, '100.00');
  // Two mugs at €8.00 net, €2.00 off the line: €14.00 + 19 % = €16.66, paid in cash.
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await lineAction(page, 'TALLY-MUG', 'discount');
  const group = page.getByTestId('cart').getByRole('group', { name: 'Discount on Tally Fixture Mug' });
  await group.getByRole('button', { name: 'Amount' }).click();
  await group.getByLabel('Discount value').fill('2.00');
  await group.getByRole('button', { name: 'Apply' }).click();
  await expect(group).toHaveCount(0);
  await checkout(page);
  await expectBalanceAsEntry(page, '€16.66');
  await typeAmount(page, '16.66');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await till.applied('order.create');

  const { clientOrderId } = till.sent('order.create')[0].payload;
  const sold = await storeOrder(page, clientOrderId);
  expect(sold).toMatchObject({ totalWithTax: 1666, lines: [{ quantity: 2 }] });
  const { cancelOrder } = await admin(page, `mutation ($input: CancelOrderInput!) { cancelOrder(input: $input) {
    ... on Order { id } ... on ErrorResult { errorCode message } } }`,
  { input: { orderId: sold.id, lines: [{ orderLineId: sold.lines[0].id, quantity: 1 }], reason: 'Cancelled in Vendure' } });
  expect(cancelOrder).toEqual({ id: sold.id });
  expect((await storeOrder(page, clientOrderId)).lines).toEqual([{ id: sold.lines[0].id, quantity: 1 }]);

  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const panel = page.getByTestId('orders-panel');
  await expect(panel.getByText(/· Synced$/)).toHaveCount(1, { timeout: 30_000 });
  await panel.getByTestId(/^order-open-/).first().click();
  const sheet = page.getByTestId('refund-sheet');
  await sheet.getByTestId('refund-start').click();
  await expect(sheet.getByTestId('refund-form')).toContainText('1 left to refund');
  await expect(sheet.getByTestId(/^refund-note-/)).toHaveCount(0);
  await sheet.getByTestId(/^refund-qty-/).fill('1');
  await sheet.getByTestId('refund-reason').fill('Damaged');
  await expect(sheet.getByTestId('refund-total')).toHaveText('Refund €8.33');
  await sheet.getByTestId('refund-submit').click();
  await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €8.33 to the original payment.');
  await till.applied('order.refund');
  expect((await storeOrder(page, clientOrderId)).payments.flatMap(({ refunds }) => refunds)).toEqual([{ total: 833, state: 'Settled' }]);

  // The other €8.33 can go back as an amount, and not a cent more.
  await sheet.getByTestId('refund-start').click();
  await sheet.getByTestId('refund-adjustment').fill('8.34');
  await sheet.getByTestId('refund-reason').fill('Goodwill');
  await expect(sheet.getByTestId('refund-total')).toHaveText('Only €8.33 is left to refund on this order.');
  await expect(sheet.getByTestId('refund-submit')).toBeDisabled();
  await sheet.getByTestId('refund-adjustment').fill('8.33');
  await expect(sheet.getByTestId('refund-submit')).toBeEnabled();
});

test('(g3) a mug added and paid in Vendure: the till refunds its own payment, and names the rest (#1457)', async ({ page }) => {
  const till = capture(page);
  await signIn(page);
  await openRegister(page, '100.00');
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await till.applied('order.create');

  const { clientOrderId } = till.sent('order.create')[0].payload;
  const { id } = await storeOrder(page, clientOrderId);
  const read = async () => (await admin(page, `query ($id: ID!) { order(id: $id) { state totalWithTax lines { quantity productVariant { id } }
    payments { amount state metadata refunds { total state } } } }`, { id })).order;
  const to = async (state: string) => expect((await admin(page, `mutation ($id: ID!, $state: String!) { transitionOrderToState(id: $id, state: $state) {
    ... on Order { state } ... on OrderStateTransitionError { transitionError } } }`, { id, state })).transitionOrderToState).toEqual({ state });
  storeUndelivered(clientOrderId);
  const sold = await read();
  await to('Modifying');
  const { modifyOrder } = await admin(page, `mutation ($input: ModifyOrderInput!) { modifyOrder(input: $input) {
    ... on Order { totalWithTax } ... on ErrorResult { errorCode message } } }`,
  { input: { dryRun: false, orderId: id, addItems: [{ productVariantId: sold.lines[0].productVariant.id, quantity: 1 }] } });
  expect(modifyOrder).toEqual({ totalWithTax: 1904 });
  await to('ArrangingAdditionalPayment');
  const { addManualPaymentToOrder } = await admin(page, `mutation ($input: ManualPaymentInput!) { addManualPaymentToOrder(input: $input) {
    ... on Order { id } ... on ErrorResult { errorCode message } } }`,
  { input: { orderId: id, method: 'bank-transfer', transactionId: 'added', metadata: {} } });
  expect(addManualPaymentToOrder).toEqual({ id });
  await to(sold.state);
  const tenders = async () => (await read()).payments.map(({ metadata, ...payment }: { metadata: { tender?: unknown } | null }) =>
    ({ ...payment, tender: Boolean(metadata?.tender) }));
  expect(await tenders()).toEqual(expect.arrayContaining([
    { amount: 952, state: 'Settled', tender: true, refunds: [] }, { amount: 952, state: 'Settled', tender: false, refunds: [] }]));

  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const panel = page.getByTestId('orders-panel');
  await expect(panel.getByText(/· Synced$/)).toHaveCount(1, { timeout: 30_000 });
  await panel.getByTestId(/^order-open-/).first().click();
  const sheet = page.getByTestId('refund-sheet');
  await sheet.getByTestId('refund-start').click();
  await expect(sheet.getByTestId('refund-elsewhere')).toHaveText("€9.52 of what is left to refund was not paid at the till. Refund that part in the store's dashboard.");
  const quantities = sheet.getByTestId(/^refund-qty-/);
  await expect(quantities).toHaveCount(2);
  await quantities.first().fill('1');
  await quantities.last().fill('1');
  await sheet.getByTestId('refund-reason').fill('Damaged');
  await expect(sheet.getByTestId('refund-total')).toHaveText('Only €9.52 is left to refund on this order.');
  await expect(sheet.getByTestId('refund-submit')).toBeDisabled();
  await quantities.last().fill('');
  await expect(sheet.getByTestId('refund-total')).toHaveText('Refund €9.52');
  await sheet.getByTestId('refund-submit').click();
  await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €9.52 to the original payment.');
  await till.applied('order.refund');
  expect(await tenders()).toEqual(expect.arrayContaining([
    { amount: 952, state: 'Settled', tender: true, refunds: [{ total: 952, state: 'Settled' }] }, { amount: 952, state: 'Settled', tender: false, refunds: [] }]));
});
