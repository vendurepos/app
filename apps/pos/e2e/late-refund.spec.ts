import { expect, test, type Page, type Route } from '@playwright/test';
import { checkout, expectBalanceAsEntry, takePayment, twoStepCheckout, typeAmount } from './checkout';
import { chooseTillOrders, expectClosureCash, openRegister, openRegisterPanel } from './register';

// #595: register 7 and later count a refund whose answer was lost in the session that confirms it, while older plugins count it
// in the first session and approve the next count by variance or counted figures. #1344: a part-paid sale spans two
// closes, each counting its own payment. Run locally with a manager required for any variance.
// VENDURE_REGISTER_APPROVAL_MINOR=0 E2E_SPECS=e2e/late-refund.spec.ts pnpm e2e --workers=1

const STORE_URL = process.env.E2E_STORE_URL ?? 'http://127.0.0.1:3100';
const CHANNEL_TOKEN = 'vendurepos-dev-pos';
const USERNAME = 'superadmin';
const PASSWORD = 'superadmin';
const LATE_NOTE = "Late refunds were made in an earlier session and confirmed in this one. They are in the expected amounts, but not in this report's refund, tax and rounding totals.";
const NOTED_NOTE = 'These refunds were made in an earlier session and are in no figure of this report.';
const CASH_NOTE = 'Cash paid out before this session opened can show as a shortage where the drawer was next counted: at an earlier close, or at this opening.';

type SentCommand = { id: string; type: string; version: number; payload: Record<string, unknown> };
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
  const approvals: { closureId?: string; counted?: unknown; variance?: unknown; refundIds?: unknown; heldPayments?: unknown }[] = [];
  page.on('request', (sent) => {
    if (sent.method() !== 'POST') return;
    if (sent.url().endsWith('/tally/v1/commands')) commands.push(...sent.postDataJSON().commands);
    if (sent.url().endsWith('/tally/v1/register-approvals')) {
      const { closureId, counted, variance, refundIds, heldPayments } = sent.postDataJSON();
      approvals.push({ closureId, counted, variance, refundIds, heldPayments });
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

async function sellTwoMugs(page: Page, till: Till) {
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
}

/** Session A up to the refund sent again in session B: two mugs sold in A, one refunded there with its answer lost, A closed. */
async function lateRefund(page: Page, till: Till, approval: 'none' | 'here' | 'panel', noRegisterShot?: string, approvalShot?: string) {
  await sellTwoMugs(page, till);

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

  // A closes on what the till expects, €119.04. Older stores have €9.52 less there and ask for a manager.
  await count(page, '119.04');
  await expectClosureCash(page, 'Expected', '€119.04');
  if (approval === 'none') {
    const closed = await till.answer('register.closure.submit', 'applied');
    expect(closed.register!.closure).toMatchObject({ expected: { cash: 11904 }, variance: { cash: 0 } });
    expect(till.sent('register.closure.submit')[0]).toMatchObject({ version: 8, payload: { refundIds: [], heldPayments: [] } });
  } else {
    expect(await till.answer('register.closure.submit', 'rejected')).toMatchObject({ error: { code: 'register_approval_required' } });
  }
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
  } else if (approval === 'panel') {
    await openRegister(page, '100.00');
    await expect(notice).toHaveText("A register close needs a manager's approval, and later till updates wait behind it. Open Register to approve it.");
    await openRegisterPanel(page);
    await page.getByTestId('register-panel').getByTestId('register-panel-reapprove').click();
  }
  if (approval !== 'none') {
    await approve(page);
    const closed = await till.answer('register.closure.submit', 'applied');
    expect(closed.register!.closure).toMatchObject({ expected: { cash: 10952 }, variance: { cash: 952 } });
    expect(till.approvals).toEqual([{ closureId: till.sent('register.closure.submit')[0].payload.closureId }]);
  }
  if (approval !== 'panel') {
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

/** B closes €1.00 under the till's €90.48, or €10.52 under an older store's €100.00. */
async function closeB(page: Page, till: Till, { expected, variance }: { expected: number; variance: number }, approval: Record<string, unknown>) {
  const closures = till.sent('register.closure.submit').length;
  const approvals = till.approvals.length;
  await count(page, '89.48');
  await approve(page);
  await expectClosureCash(page, 'Expected', '€90.48');
  await expectClosureCash(page, 'Counted', '€89.48');
  await expect.poll(() => till.sent('register.closure.submit').length, { timeout: 30_000 }).toBe(closures + 1);
  const closed = await till.answer('register.closure.submit', 'applied');
  expect(closed.register!.closure).toMatchObject({ expected: { cash: expected }, variance: { cash: variance } });
  expect(till.sent('register.closure.submit').at(-1)!.payload).toMatchObject({ counted: { cash: 8948 }, tillExpected: { cash: 9048 } });
  expect(till.approvals).toHaveLength(approvals + 1);
  expect(till.approvals[approvals]).toEqual(approval);
}

test('b1: a refund sent again in the next session comes out of that drawer, its card, its close and its printed Z without a manager for the first close', async ({ page }, testInfo) => {
  const till = capture(page);
  await lateRefund(page, till, 'none', testInfo.outputPath('order-no-register.png'));

  await page.getByTestId('reports-open').click();
  const drawer = page.getByTestId('reports-drawer');
  await expect(drawer.getByTestId('reports-drawer-late-refunds')).toHaveText('Late refunds · 1 €9.52');
  await expect(drawer.getByTestId('reports-drawer-cash-sales')).toHaveText('Cash sales · 0 €0.00');
  await expect(drawer.getByTestId('reports-drawer-expected')).toHaveText('Expected in drawer €90.48');
  await expect(drawer.getByTestId('reports-drawer-cash-refunds')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('reports-drawer-card.png') });
  await page.getByTestId('reports-open').click();

  const refundIds = [till.sent('order.refund')[0].payload.clientRefundId];
  await closeB(page, till, { expected: 9048, variance: -100 }, { counted: { cash: 8948 }, refundIds, heldPayments: [] });
  expect(till.sent('register.closure.submit').at(-1)).toMatchObject({ version: 8, payload: { refundIds } });
  await page.getByTestId('closure-sheet').getByTestId('closure-print').click();
  const printed = page.frameLocator('#vendurepos-print').locator('p');
  await expect(printed.first()).toHaveText(/^Z report · Closure #\d+$/);
  const lines = await printed.allTextContents();
  expect(lines).toEqual(expect.arrayContaining(['Cash expected €90.48', 'Cash counted €89.48', 'Late refund €9.52', '  In cash €9.52', LATE_NOTE]));
  expect(await storeRefunds(page, till)).toEqual([{ total: 952, state: 'Settled' }]);
});

async function olderPlugin(page: Page, { counted }: { counted: boolean }) {
  let removed = 0;
  await page.route('**/tally/v1/info', async (route) => {
    const response = await route.fetch();
    const info = await response.json();
    const { contracts } = info;
    if (contracts.register.some((version: number) => version >= 7) || contracts['order.create'].some((version: number) => version >= 17) || (!counted && info.registerApprovalCounted)) removed++;
    contracts.register = contracts.register.filter((version: number) => version < 7);
    contracts['order.create'] = contracts['order.create'].filter((version: number) => version < 17);
    if (!counted) delete info.registerApprovalCounted;
    await route.fulfill({ response, json: info });
  });
  return () => removed;
}

test('b2: a plugin that does not take counted figures gets the variance against its own expected', async ({ page }) => {
  const removed = await olderPlugin(page, { counted: false }); // 0.12.0
  const till = capture(page);
  await lateRefund(page, till, 'panel');
  await closeB(page, till, { expected: 10000, variance: -1052 }, { variance: { cash: -1052 } });
  expect(removed()).toBeGreaterThan(0);
});

test('b3: a plugin without register 7 gets the counted figures alone', async ({ page }, testInfo) => {
  const removed = await olderPlugin(page, { counted: true }); // 0.19.0
  const till = capture(page);
  await lateRefund(page, till, 'here', undefined, testInfo.outputPath('refused-close.png'));
  await closeB(page, till, { expected: 10000, variance: -1052 }, { counted: { cash: 8948 } });
  expect(removed()).toBeGreaterThan(0);
});

test('c1: a part-paid sale parked over a close counts its first payment in that close and its second in the next', async ({ page }) => {
  const till = capture(page);
  await signIn(page);
  await openRegister(page, '100.00');
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await checkout(page);
  await typeAmount(page, '9.04');
  await takePayment(page);
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-paid')).toHaveText('€9.04');
  // The live-draft write is async; let it finish before reloading the till.
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await expect(cart.getByTestId('cart-restored')).toBeVisible();
  await cart.getByTestId('cart-restored-dismiss').click();

  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  await expect(panel.getByTestId('register-panel-expected')).toContainText('€109.04');
  await panel.getByTestId('register-panel-close').click();
  await expect(page.getByTestId('close-warning-partlyPaidSale')).toBeVisible();
  const sheet = page.getByTestId('register-count');
  await sheet.getByTestId('count-amount').fill('108.04');
  await sheet.getByTestId('count-close').click();
  await approve(page);
  await expectClosureCash(page, 'Expected', '€109.04');
  await expectClosureCash(page, 'Counted', '€108.04');
  const first = await till.answer('register.closure.submit', 'applied');
  expect(first.register!.closure).toMatchObject({ expected: { cash: 10904 }, variance: { cash: -100 } });
  expect(till.approvals).toEqual([{ counted: { cash: 10804 }, refundIds: [],
    heldPayments: [{ clientPaymentId: expect.any(String), method: 'cash', amountMinor: 904 }] }]);
  const closure = till.sent('register.closure.submit')[0];
  expect(closure).toMatchObject({ version: 8, payload: { heldPayments: till.approvals[0].heldPayments } });
  await page.getByTestId('closure-sheet').getByTestId('closure-done').click();

  // The till parks the closed session's sale when it starts again.
  await page.waitForTimeout(1500);
  await page.reload();
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await openRegister(page, '100.00');
  await expect(cart.getByTestId('cart-demoted-title')).toHaveText('1 sale from another session moved to Parked');
  await cart.getByTestId('cart-demoted-dismiss').click();
  await page.getByTestId('parked-open').click();
  await page.getByTestId(/^parked-resume-/).click();
  await checkout(page);
  await expectBalanceAsEntry(page, '€10.00');
  await typeAmount(page, '10.00');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await till.answer('order.create', 'applied');
  expect(till.sent('order.create')[0]).toMatchObject({ version: 17, payload: {
    payments: [{ amountMinor: 904, sessionId: closure.payload.sessionId }, { amountMinor: 1000 }],
  } });

  await count(page, '110.00');
  await expectClosureCash(page, 'Expected', '€110.00');
  await expect.poll(() => till.sent('register.closure.submit').length, { timeout: 30_000 }).toBe(2);
  const second = await till.answer('register.closure.submit', 'applied');
  expect(second.register!.closure).toMatchObject({ expected: { cash: 11000 }, variance: { cash: 0 } });
  expect(till.approvals).toHaveLength(1);
});

for (const [title, answer] of [
  ['d1: a refund answered after close and not yet paid comes out of the next drawer', 'not-yet'],
  ['d2: a refund answered after close and already paid is noted on the next Z without changing cash', 'paid-out'],
] as const) {
  test(title, async ({ page }, testInfo) => {
    const till = capture(page);
    await sellTwoMugs(page, till);
    await openSale(page);
    const held = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    await page.route('**/tally/v1/commands', async (route) => {
      if (!(route.request().postData() ?? '').includes('"order.refund"')) return route.continue();
      const response = await route.fetch();
      expect((await response.json()).results[0].status).toBe('applied');
      held.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    const sheet = page.getByTestId('refund-sheet');
    await sheet.getByTestId('refund-start').click();
    await sheet.getByTestId(/^refund-qty-/).first().fill('1');
    await sheet.getByTestId('refund-reason').fill('Damaged');
    await expect(sheet.getByTestId('refund-total')).toHaveText('Refund €9.52');
    await sheet.getByTestId('refund-submit').click();
    await held.promise;
    await page.getByTestId('orders-open').click();

    await count(page, '119.04');
    await expectClosureCash(page, 'Expected', '€119.04');
    await till.answer('register.closure.submit', 'applied');
    const closure = page.getByTestId('closure-sheet');
    const numberA = (await closure.getByTestId('closure-number').innerText()).match(/#(\d+)/)![1];
    await closure.getByTestId('closure-done').click();
    release.resolve();
    await till.answer('order.refund', 'applied');
    await openSale(page);
    await expect(page.getByTestId(/^order-sheet-refund-/)).toHaveText('Refunded €9.52 · Settled');
    await expect(sheet.getByTestId('refund-message')).toHaveCount(0);
    await page.getByTestId('orders-open').click();

    const card = page.getByTestId('open-register-card');
    const pick = card.getByTestId(/^open-register-late-refund-pick-/);
    await expect(pick).toHaveCount(1);
    await expect(pick).toHaveAccessibleName(/€9\.52/);
    await expect(card.getByTestId('open-register-late-refund-needed')).toBeVisible();
    if (answer === 'paid-out') await page.screenshot({ path: testInfo.outputPath('late-refund-question.png') });
    await card.getByTestId(new RegExp(`^open-register-late-refund-${answer}-`)).click();
    await openRegister(page, '100.00');
    if (answer === 'not-yet') {
      const refundIds = [till.sent('order.refund')[0].payload.clientRefundId];
      await closeB(page, till, { expected: 9048, variance: -100 }, { counted: { cash: 8948 }, refundIds, heldPayments: [] });
      expect(till.sent('register.closure.submit').at(-1)).toMatchObject({ version: 8, payload: { refundIds } });
    } else {
      await count(page, '100.00');
      await expectClosureCash(page, 'Expected', '€100.00');
      await expectClosureCash(page, 'Counted', '€100.00');
      await expect.poll(() => till.sent('register.closure.submit').length, { timeout: 30_000 }).toBe(2);
      const closed = await till.answer('register.closure.submit', 'applied');
      expect(closed.register!.closure).toMatchObject({ expected: { cash: 10000 }, variance: { cash: 0 } });
      expect(till.approvals).toEqual([]);
      expect(till.sent('register.closure.submit').at(-1)!.payload.refundIds).toEqual([]);
    }

    await closure.getByTestId('closure-print').click();
    const printed = page.frameLocator('#vendurepos-print').locator('p');
    await expect(printed.first()).toHaveText(/^Z report · Closure #\d+$/);
    const lines = await printed.allTextContents();
    if (answer === 'not-yet') {
      expect(lines).toEqual(expect.arrayContaining(['Cash expected €90.48', 'Late refund €9.52', '  In cash €9.52', LATE_NOTE]));
      expect(lines.filter(line => /^(Late refund,|  Made in closure #)/.test(line) || line === NOTED_NOTE || line === CASH_NOTE)).toEqual([]);
    } else {
      expect(lines).toEqual(expect.arrayContaining(['Cash expected €100.00', 'Late refund, paid out before this session €9.52',
        '  In cash €9.52', `  Made in closure #${numberA}`, NOTED_NOTE, CASH_NOTE]));
      expect(lines).not.toContain(LATE_NOTE);
    }
    expect(till.sent('order.refund')).toHaveLength(1);
    expect(await storeRefunds(page, till)).toEqual([{ total: 952, state: 'Settled' }]);
  });
}
