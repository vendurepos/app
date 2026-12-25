import { expect, test, type Page, type Route } from '@playwright/test';
import { checkout, expectBalanceAsEntry, takePayment, twoStepCheckout, typeAmount } from './checkout';
import { chooseTillOrders, expectClosureCash, openRegister, openRegisterPanel } from './register';

// #595: a cash refund made in register session A whose answer is lost, sent again in session B: B's drawer pays it, so the
// till counts it in B, while the store counts it in A. Local only: the store must ask a manager for any variance at all
// (a threshold of 0), or neither close would be refused. From the repo root:
// VENDURE_REGISTER_APPROVAL_MINOR=0 E2E_SPECS=e2e/late-refund.spec.ts pnpm e2e --workers=1

const STORE_URL = process.env.E2E_STORE_URL ?? 'http://127.0.0.1:3100';
const CHANNEL_TOKEN = 'vendurepos-dev-pos';
const USERNAME = 'superadmin';
const PASSWORD = 'superadmin';
const LATE_NOTE = "Late refunds were made in an earlier session and confirmed in this one. They are in the expected amounts, but not in this report's refund, tax and rounding totals.";

type SentCommand = { id: string; type: string; payload: Record<string, unknown> };
type CommandResult = { id: string; status: string; error?: { code: string }; register?: { closure?: { expected?: Record<string, number>; variance?: Record<string, number> } } };

test.beforeEach(async ({ context }) => {
  expect(process.env.VENDURE_REGISTER_APPROVAL_MINOR, 'run with VENDURE_REGISTER_APPROVAL_MINOR=0 (see the file header)').toBe('0');
  test.setTimeout(4 * 60_000);
  await twoStepCheckout(context);
});

/** Every command the till sends, the store's answers that reached it, and what it asked the approvals route (never the sign-in). */
function capture(page: Page) {
  const commands: SentCommand[] = [];
  const results = new Map<string, CommandResult>();
  const approvals: { closureId?: string; counted?: unknown; variance?: unknown }[] = [];
  page.on('request', (sent) => {
    if (sent.method() !== 'POST') return;
    if (sent.url().endsWith('/tally/v1/commands')) commands.push(...sent.postDataJSON().commands);
    if (sent.url().endsWith('/tally/v1/register-approvals')) {
      const { closureId, counted, variance } = sent.postDataJSON();
      approvals.push({ closureId, counted, variance });
    }
  });
  page.on('response', async (response) => {
    if (response.request().method() !== 'POST' || !response.url().endsWith('/tally/v1/commands')) return;
    for (const result of ((await response.json().catch(() => ({}))).results ?? []) as CommandResult[]) results.set(result.id, result);
  });
  const sent = (type: string) => commands.filter((command) => command.type === type);
  /** Waits for the store's answer to the last command of this type. */
  async function answer(type: string, status: string) {
    await expect.poll(() => results.get(sent(type).at(-1)?.id ?? '')?.status, { timeout: 30_000 }).toBe(status);
    return results.get(sent(type).at(-1)!.id)!;
  }
  return { approvals, sent, answer };
}
type Till = ReturnType<typeof capture>;

async function signIn(page: Page) {
  await page.goto('/');
  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(USERNAME);
  await page.getByTestId('sign-in-password').fill(PASSWORD);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
}

/** The refunds Vendure holds for the till's sale. */
async function storeRefunds(page: Page, till: Till) {
  const token = JSON.parse((await page.evaluate(() => localStorage.getItem('vendurepos.session')))!).token;
  const found = await page.request.post(`${STORE_URL}/admin-api`, {
    headers: { Authorization: `Bearer ${token}`, 'vendure-token': CHANNEL_TOKEN },
    data: {
      query: 'query ($id: String!) { orders(options: { filter: { tallyClientOrderId: { eq: $id } } }) { items { payments { refunds { total state } } } } }',
      variables: { id: till.sent('order.create')[0].payload.clientOrderId },
    },
  });
  const orders = (await found.json()).data.orders.items as { payments: { refunds: { total: number; state: string }[] }[] }[];
  expect(orders).toHaveLength(1);
  return orders[0].payments.flatMap(({ refunds }) => refunds);
}

async function openSale(page: Page) {
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const panel = page.getByTestId('orders-panel');
  await expect(panel.getByText(/· Synced$/)).toHaveCount(1, { timeout: 30_000 });
  await panel.getByTestId(/^order-open-/).first().click();
  await expect(page.getByTestId('order-sheet')).toContainText('€19.04');
}

async function count(page: Page, amount: string) {
  await openRegisterPanel(page);
  await page.getByTestId('register-panel').getByTestId('register-panel-close').click();
  const sheet = page.getByTestId('register-count');
  await sheet.getByTestId('count-amount').fill(amount);
  await sheet.getByTestId('count-close').click();
}

async function approve(page: Page) {
  await page.getByTestId('approver-username').fill(USERNAME);
  await page.getByTestId('approver-password').fill(PASSWORD);
  await page.getByTestId('approver-confirm').click();
}

/** Session A up to the refund sent again in session B: two mugs sold in A, one refunded there with its answer lost, A closed. */
async function lateRefund(page: Page, till: Till, approval: 'here' | 'panel', noRegisterShot?: string, approvalShot?: string) {
  await signIn(page);
  await openRegister(page, '100.00');
  // Two mugs, €8.00 + 19 % = €9.52 each, paid in cash.
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  await expectBalanceAsEntry(page, '€19.04');
  await typeAmount(page, '19.04');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await till.answer('order.create', 'applied');

  // The refund reaches the store; only its answer is lost.
  await openSale(page);
  let lost = 0;
  const loseAnswer = async (route: Route) => {
    if (!(route.request().postData() ?? '').includes('"order.refund"')) return route.continue();
    const response = await route.fetch();
    expect((await response.json()).results[0].status).toBe('applied');
    lost++;
    return route.abort('failed');
  };
  await page.route('**/tally/v1/commands', loseAnswer);
  const sheet = page.getByTestId('refund-sheet');
  await sheet.getByTestId('refund-start').click();
  await sheet.getByTestId(/^refund-qty-/).first().fill('1');
  await sheet.getByTestId('refund-reason').fill('Damaged');
  await expect(sheet.getByTestId('refund-total')).toHaveText('Refund €9.52');
  await sheet.getByTestId('refund-submit').click();
  await expect(sheet.getByTestId('refund-message')).toContainText("The store hasn't answered yet.");
  expect(lost).toBe(1);
  await page.unroute('**/tally/v1/commands', loseAnswer);
  expect(await storeRefunds(page, till)).toEqual([{ total: 952, state: 'Settled' }]);
  await page.getByTestId('orders-open').click();

  // A closes on what the till expects, €119.04. The store has €9.52 less there, so it asks for a manager.
  await count(page, '119.04');
  await expectClosureCash(page, 'Expected', '€119.04');
  expect(await till.answer('register.closure.submit', 'rejected')).toMatchObject({ error: { code: 'register_approval_required' } });
  await page.getByTestId('closure-sheet').getByTestId('closure-done').click();

  // No register is open: the refund waits, and the order asks for an open register instead of sending it.
  await openSale(page);
  await expect(sheet.getByTestId('refund-needs-register')).toBeVisible();
  await expect(sheet.getByTestId('refund-message')).toBeVisible();
  await expect(sheet.getByTestId('refund-send-again')).toHaveCount(0);
  await sheet.getByTestId('refund-needs-register').scrollIntoViewIfNeeded();
  if (noRegisterShot) await page.screenshot({ path: noRegisterShot });
  await page.getByTestId('orders-open').click();
  expect(till.approvals).toEqual([]);

  // Approve A's refused close above Open register, or in the register panel once B is open.
  const notice = page.getByTestId('register-sync-notice');
  if (approval === 'here') {
    await expect(notice).toHaveText("A register close needs a manager's approval, and later till updates wait behind it. Approve it above Open register.");
    if (approvalShot) await page.screenshot({ path: approvalShot });
    await page.getByTestId('refused-close-approve').click();
  } else {
    await openRegister(page, '100.00');
    await expect(notice).toHaveText("A register close needs a manager's approval, and later till updates wait behind it. Open Register to approve it.");
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-reapprove').click();
  }
  await approve(page);
  const closed = await till.answer('register.closure.submit', 'applied');
  expect(closed.register!.closure).toMatchObject({ expected: { cash: 10952 }, variance: { cash: 952 } });
  expect(till.approvals).toEqual([{ closureId: till.sent('register.closure.submit')[0].payload.closureId }]);
  if (approval === 'here') {
    await expect(page.getByTestId('refused-close')).toHaveCount(0);
    await expect(notice).toHaveCount(0);
    await openRegister(page, '100.00');
  } else {
    await page.getByTestId('register-panel').getByTestId('register-panel-dismiss').click();
  }

  // Session B sends the same refund again, and the store answers with the one it holds.
  await openSale(page);
  await sheet.getByTestId('refund-send-again').click();
  await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €9.52 to the original payment.');
  const refunds = till.sent('order.refund');
  expect(refunds).toHaveLength(2);
  expect(refunds[1].id).toBe(refunds[0].id);
  expect(refunds[1].payload.clientRefundId).toBe(refunds[0].payload.clientRefundId);
  expect(await storeRefunds(page, till)).toEqual([{ total: 952, state: 'Settled' }]);
  await page.getByTestId('orders-open').click();
}

/** B closes €1.00 under the till's €90.48: −€10.52 against the store's €100.00, which the approval has to match. */
async function closeB(page: Page, till: Till, approval: Record<string, unknown>) {
  const closures = till.sent('register.closure.submit').length;
  await count(page, '89.48');
  await approve(page);
  await expectClosureCash(page, 'Expected', '€90.48');
  await expectClosureCash(page, 'Counted', '€89.48');
  await expect.poll(() => till.sent('register.closure.submit').length, { timeout: 30_000 }).toBe(closures + 1);
  const closed = await till.answer('register.closure.submit', 'applied');
  expect(closed.register!.closure).toMatchObject({ expected: { cash: 10000 }, variance: { cash: -1052 } });
  expect(till.sent('register.closure.submit').at(-1)!.payload).toMatchObject({ counted: { cash: 8948 }, tillExpected: { cash: 9048 } });
  expect(till.approvals).toHaveLength(2);
  expect(till.approvals[1]).toEqual(approval);
}

test('b1: a refund sent again in the next session comes out of that drawer, its card, its close and its printed Z', async ({ page }, testInfo) => {
  const till = capture(page);
  await lateRefund(page, till, 'here', testInfo.outputPath('order-no-register.png'), testInfo.outputPath('refused-close.png'));

  await page.getByTestId('reports-open').click();
  const drawer = page.getByTestId('reports-drawer');
  await expect(drawer.getByTestId('reports-drawer-late-refunds')).toHaveText('Late refunds · 1 €9.52');
  await expect(drawer.getByTestId('reports-drawer-cash-sales')).toHaveText('Cash sales · 0 €0.00');
  await expect(drawer.getByTestId('reports-drawer-expected')).toHaveText('Expected in drawer €90.48');
  await expect(drawer.getByTestId('reports-drawer-cash-refunds')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('reports-drawer-card.png') });
  await page.getByTestId('reports-open').click();

  await closeB(page, till, { counted: { cash: 8948 } });
  await page.getByTestId('closure-sheet').getByTestId('closure-print').click();
  const printed = page.frameLocator('#vendurepos-print').locator('p');
  await expect(printed.first()).toHaveText(/^Z report · Closure #\d+$/);
  const lines = await printed.allTextContents();
  expect(lines).toEqual(expect.arrayContaining(['Cash expected €90.48', 'Cash counted €89.48', 'Late refund €9.52', '  In cash €9.52', LATE_NOTE]));
  expect(await storeRefunds(page, till)).toEqual([{ total: 952, state: 'Settled' }]);
});

test('b2: a plugin that does not take counted figures gets the variance against its own expected', async ({ page }) => {
  // How a plugin 0.12.0 answers /info: without the counted form.
  let removed = 0;
  await page.route('**/tally/v1/info', async (route) => {
    const response = await route.fetch();
    const { registerApprovalCounted, ...info } = await response.json();
    if (registerApprovalCounted) removed++;
    await route.fulfill({ response, json: info });
  });
  const till = capture(page);
  await lateRefund(page, till, 'panel');
  await closeB(page, till, { variance: { cash: -1052 } });
  expect(removed).toBeGreaterThan(0);
});
