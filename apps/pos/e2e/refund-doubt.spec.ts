import { expect, test, type Page } from '@playwright/test';
import type { OrderRefundEnvelope } from '@tallyui/core';
import { checkout, expectBalanceAsEntry, takePayment, twoStepCheckout, typeAmount } from './checkout';
import { chooseTillOrders, openRegister } from './register';

const STORE_URL = process.env.E2E_STORE_URL ?? 'http://127.0.0.1:3100';
const CHANNEL_TOKEN = 'vendurepos-dev-pos';
const USERNAME = 'superadmin';
const PASSWORD = 'superadmin';

test.beforeEach(async ({ context }) => {
  test.setTimeout(4 * 60_000);
  await twoStepCheckout(context);
});

async function storeRefunds(page: Page, clientOrderId: string) {
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const found = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { id payments { refunds { total state } } } } }',
      variables: { id: clientOrderId },
    },
  });
  const orders = (await found.json()).data.orders.items as { id: string; payments: { refunds: { total: number; state: string }[] }[] }[];
  expect(orders).toHaveLength(1);
  return { orderId: orders[0].id, refunds: orders[0].payments.flatMap(({ refunds }) => refunds) };
}

test('ending an unreadable refund and approving the next one leaves payment to the cashier', async ({ page }, testInfo) => {
  const refunds: OrderRefundEnvelope[] = [];
  const approvals: Record<string, unknown>[] = [];
  await page.route('**/tally/v1/commands', async route => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    const { commands } = request.postDataJSON();
    if (commands.length !== 1 || commands[0].type !== 'order.refund') return route.continue();
    const refund: OrderRefundEnvelope = commands[0];
    refunds.push(refund);
    const { id, payload } = refund;
    if (refunds.length === 1) return route.fulfill({ status: 409,
      json: { code: 'needs_admin', id, reason: 'held_at_stripe', message: 'Stripe could not be read.' } });
    if (refunds.length === 2) return route.fulfill({ status: 200, json: { results: [{
      id, status: 'rejected', released: true,
      error: { code: 'refund_approval_required', message: 'A manager must approve this refund.', data: { orderId: payload.orderId, givenUpMinor: 952 } },
    }] } });
    return route.continue();
  });
  await page.route('**/tally/v1/register-approvals', async route => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    const { password, ...body } = request.postDataJSON();
    approvals.push(body);
    const { refundRelease, releasedBy, unreadConfirmed, refundInDoubt } = body;
    if (refundRelease && !('unreadConfirmed' in body)) {
      return route.fulfill({ status: 409, json: { code: 'refund_unreadable', message: '' } });
    }
    if (refundRelease && unreadConfirmed === true) return route.fulfill({ status: 200, json: { release: {
      stripe: 'not_readable', commandId: refundRelease.id, clientRefundId: refundRelease.payload.clientRefundId,
      releasedBy, approvedBy: '1', approvedByName: 'Mia Manager', releasedAt: new Date().toISOString(),
    } } });
    if (refundInDoubt) return route.fulfill({ status: 200, json: { refundApproval: {
      ...refundInDoubt, approvedBy: '1', approvedByName: 'Mia Manager', expiresAt: new Date(Date.now() + 15 * 60_000).toISOString(),
    } } });
    return route.continue();
  });

  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await openRegister(page, '100.00');
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  await expectBalanceAsEntry(page, '€19.04');
  await typeAmount(page, '19.04');
  await takePayment(page);
  const created = page.waitForResponse(response => response.url().endsWith('/tally/v1/commands')
    && response.request().method() === 'POST' && response.request().postDataJSON().commands.some(({ type }: { type: string }) => type === 'order.create'));
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  const creation = await created;
  const sale = creation.request().postDataJSON().commands.find(({ type }: { type: string }) => type === 'order.create');
  expect((await creation.json()).results).toContainEqual(expect.objectContaining({ id: sale.id, status: 'applied' }));
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const panel = page.getByTestId('orders-panel');
  await expect(panel.getByText(/· Synced$/)).toHaveCount(1, { timeout: 30_000 });
  await panel.getByTestId(/^order-open-/).first().click();
  await expect(page.getByTestId('order-sheet')).toContainText('€19.04');

  const sheet = page.getByTestId('refund-sheet');
  const quantity = sheet.getByTestId(/^refund-qty-/).first();
  const reason = sheet.getByTestId('refund-reason');
  const submit = sheet.getByTestId('refund-submit');
  const message = sheet.getByTestId('refund-message');
  const ask = sheet.getByTestId('refund-ask-manager');
  const password = page.getByTestId('refund-approver-password');
  const confirm = page.getByTestId('refund-approver-confirm');
  await sheet.getByTestId('refund-start').click();
  await quantity.fill('1');
  await reason.fill('Damaged');
  await expect(sheet.getByTestId('refund-total')).toHaveText('Refund €9.52');
  await submit.click();
  await expect(page.getByTestId('refund-needs-admin-release')).toBeVisible();
  await page.getByTestId('refund-needs-admin-release').click();
  await page.getByTestId('refund-release-dialog-reason').fill('Stripe could not be read.');
  await page.getByTestId('refund-release-dialog-confirm').click();
  await expect(page.getByTestId('refund-approver-title')).toHaveText('Manager approval');
  await expect(page.getByText('A manager signs in here to end this refund. The store checks first that nothing was paid back.', { exact: true })).toBeVisible();
  await expect(confirm).toHaveText('End refund');
  await page.getByTestId('refund-approver-username').fill(USERNAME);
  await password.fill(PASSWORD);
  await confirm.click();
  await expect(page.getByText("The store can't check this sale's card payment in Stripe, so it can't tell whether any of this €9.52 refund was paid back to the card. The customer may already have part or all of it. Look in the Stripe account that took the payment before you end this refund, and before anyone gives back cash. If the store has changed accounts, that may be the old one.", { exact: true })).toBeVisible();
  await expect(confirm).toHaveText('End refund anyway');
  await expect(password).toHaveValue('');
  await page.screenshot({ path: testInfo.outputPath('second-step.png') });
  await password.fill(PASSWORD);
  await confirm.click();
  await expect(message).toHaveText('A manager ended this refund without a full check at Stripe. The customer may already have part or all of €9.52 by card. The next refund for this order may need a manager.');
  expect(approvals).toMatchObject([{ refundRelease: { id: refunds[0].id } }, { refundRelease: { id: refunds[0].id }, unreadConfirmed: true }]);
  expect(approvals[0]).not.toHaveProperty('unreadConfirmed');

  await sheet.getByTestId('refund-start').click();
  await quantity.fill('1');
  await reason.fill('Damaged');
  await expect(sheet.getByTestId('refund-total')).toHaveText('Refund €9.52');
  const reload = page.waitForRequest(request => {
    if (refunds.length !== 2 || request.method() !== 'POST' || !request.url().endsWith('/admin-api')) return false;
    const { query, variables } = request.postDataJSON();
    return query.startsWith('query Order(') && variables.id === refunds[1].payload.orderId;
  });
  await submit.click();
  const refusal = "Nothing was refunded. The store can't check this sale's card payment in Stripe, and €9.52 of refunds on this sale was ended without knowing whether any of it was paid to the card. A manager must look in the Stripe account that took the payment, and approve this refund.";
  await expect(message).toHaveText(refusal);
  await expect(ask).toBeVisible();
  await message.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('refusal.png') });
  const response = await (await reload).response();
  await response!.finished();
  await expect(message).toHaveText(refusal);
  await expect(ask).toBeVisible();
  await ask.click();
  await expect(page.getByText("The store can't check this sale's card payment in Stripe. The customer may already have part or all of €9.52 by card. Look in the Stripe account that took the payment before you hand over cash. If the store has changed accounts, that may be the old one. Signing in here lets the store make one refund of €9.52 for this order in the next 15 minutes.", { exact: true })).toBeVisible();
  await expect(confirm).toHaveText('Approve refund');
  await page.screenshot({ path: testInfo.outputPath('approval.png') });
  await page.getByTestId('refund-approver-username').fill(USERNAME);
  await password.fill(PASSWORD);
  await confirm.click();
  await expect(message).toHaveText('Mia Manager approved this refund. Press Refund within 15 minutes.');
  await expect(ask).toHaveCount(0);
  await expect(quantity).toHaveValue('1');
  await expect(reason).toHaveValue('Damaged');
  expect(refunds).toHaveLength(2);
  const before = await storeRefunds(page, sale.payload.clientOrderId);
  expect(before.refunds).toEqual([]);
  await submit.click();
  await expect(message).toHaveText('Refunded €9.52 to the original payment.');
  expect(refunds).toHaveLength(3);
  expect(new Set(refunds.map(refund => refund.id)).size).toBe(3);
  expect(new Set(refunds.map(refund => refund.payload.clientRefundId)).size).toBe(3);
  expect(approvals[2].refundInDoubt).toMatchObject({ orderId: before.orderId, totalMinor: 952, givenUpMinor: 952 });
  expect((await storeRefunds(page, sale.payload.clientOrderId)).refunds).toEqual([{ total: 952, state: 'Settled' }]);
});
