import { expect, test, type APIRequestContext, type Page } from '@playwright/test';
import { CART_LINES } from './cart-line';
import { openRegister } from './register';

const STORE_URL = process.env.E2E_STORE_URL ?? 'http://127.0.0.1:3100';
const CHANNEL_TOKEN = 'vendurepos-dev-pos';
const USERNAME = 'superadmin';
const PASSWORD = 'superadmin';

let request: APIRequestContext;
let original: { id: string; defaultCurrencyCode: string; availableCurrencyCodes: string[] };

// Vendure's logout ends every session of the user, and the app logs out when it refuses a store.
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

test.beforeAll(async ({ playwright }) => {
  request = await playwright.request.newContext();
  const admin = await adminSession();
  original = (await admin('{ activeChannel { id defaultCurrencyCode availableCurrencyCodes } }')).activeChannel;
});

test.afterAll(async () => {
  try {
    if (original) await setCurrency(original.defaultCurrencyCode, original.availableCurrencyCodes);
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

let commands: number;
test.beforeEach(async ({ page }) => {
  commands = 0;
  page.on('request', (sent) => {
    if (sent.method() === 'POST' && sent.url().endsWith('/tally/v1/commands')) commands++;
  });
});

// KWD has 3 ISO digits against the store's precision 2: k = 2 - 3 = -1, which the plugin never advertises in store units.
test('password sign-in refuses KWD at precision 2 (k < 0) without saving a session or sending commands', async ({ page }) => {
  await setCurrency('KWD');
  try {
    await signIn(page);
    await expect(page.getByTestId('sign-in-error')).toContainText('decimal places');
    await expect(page.getByTestId('signed-in-store')).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('vendurepos.session'))).toBeNull();
    expect(commands).toBe(0);
  } finally {
    await setCurrency(original.defaultCurrencyCode);
  }
});

// A fresh store at JPY p2 advertises moneyUnits 'store' (no legacy register sessions); without it the till still refuses.
test('password sign-in refuses JPY at precision 2 when /info does not advertise store units (#1041)', async ({ page }) => {
  // What the store itself answered, so the refusal is shown to come from the deleted field.
  const advertised: unknown[] = [];
  await page.route('**/tally/v1/info', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    advertised.push(body.moneyUnits);
    delete body.moneyUnits;
    await route.fulfill({ response, json: body });
  });
  await setCurrency('JPY');
  try {
    await signIn(page);
    await expect(page.getByTestId('sign-in-error')).toContainText('decimal places');
    await expect(page.getByTestId('signed-in-store')).toHaveCount(0);
    expect(await page.evaluate(() => localStorage.getItem('vendurepos.session'))).toBeNull();
    expect(commands).toBe(0);
    expect(advertised).toContain('store');
  } finally {
    await page.unrouteAll({ behavior: 'ignoreErrors' });
    await setCurrency(original.defaultCurrencyCode);
  }
});

test('a restored till waits without a cart or command POSTs after the store switches to JPY', async ({ page }) => {
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  try {
    await setCurrency('JPY');
    commands = 0;
    await page.reload();
    // The till signed in at EUR, so a JPY store is a changed currency, whatever it advertises.
    await expect(page.getByTestId('sale-settings-store-money')).toContainText('currency or money precision changed');
    await expect(page.getByTestId('cart')).toHaveCount(0);
    await page.waitForTimeout(5000);
    expect(commands).toBe(0);
  } finally {
    await setCurrency(original.defaultCurrencyCode);
  }
});

test('a restored pre-A1a session gains the store precision when the cart is ready', async ({ page }) => {
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await page.evaluate(() => {
    const saved = JSON.parse(localStorage.getItem('vendurepos.session')!);
    delete saved.moneyPrecision;
    localStorage.setItem('vendurepos.session', JSON.stringify(saved));
  });
  await page.reload();
  await expect(page.getByTestId('cart')).toBeVisible();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('vendurepos.session')!).moneyPrecision)).toBe(2);
});

test('a till signed in to EUR stops its money reads when the store switches to JPY mid-session', async ({ page }) => {
  test.setTimeout(90_000);
  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toHaveText(`Signed in to ${STORE_URL}`);
  await expect(page.getByTestId('cart')).toBeVisible();
  let pulls = 0;
  let counting = false;
  page.on('request', (sent) => {
    if (counting && sent.method() === 'POST' && sent.url().endsWith('/admin-api') &&
        /GetVariants|GetProductsMark/.test(sent.postData() ?? '')) pulls++;
  });
  await page.getByTestId('orders-open').click();
  await expect(page.getByTestId('orders-panel')).toBeVisible();
  try {
    await setCurrency('JPY');
    commands = 0;
    await expect(page.getByTestId('panel-store-money')).toContainText('currency or money precision changed', { timeout: 45_000 });
    await expect(page.getByTestId('orders-panel')).toHaveCount(0);
    await expect(page.getByTestId('sale-settings-store-money')).toContainText('currency or money precision changed');
    for (const panel of ['orders-open', 'customers-open', 'reports-open']) {
      await expect(page.getByTestId(panel)).toHaveCount(0);
    }
    counting = true;
    await page.getByTestId('sync-now').click();
    await page.getByTestId('products-open').click();
    await expect(page.getByTestId('panel-store-money')).toBeVisible();
    await page.getByTestId('store-health-open').click();
    await expect(page.getByTestId('panel-store-money')).toBeVisible();
    await expect(page.getByTestId('store-health-panel')).toHaveCount(0);
    await page.waitForTimeout(5000);
    expect(pulls).toBe(0);
    expect(commands).toBe(0);
  } finally {
    await setCurrency(original.defaultCurrencyCode);
  }
});

test('a cart left behind a store money hold waits for its own cashier (#1186)', async ({ page }) => {
  test.setTimeout(90_000);
  const admin = await adminSession();
  const suffix = Date.now();
  const { createRole: role } = await admin('mutation ($input: CreateRoleInput!) { createRole(input: $input) { id } }', {
    input: {
      code: `e2e-second-cashier-${suffix}`, description: 'E2E second cashier',
      permissions: ['TallyPosSell', 'ReadCatalog', 'ReadSettings', 'ReadCustomer'], channelIds: [original.id],
    },
  });
  const email = `second-cashier-${suffix}@e2e.example`;
  const password = 'second-cashier-password';
  await admin('mutation ($input: CreateAdministratorInput!) { createAdministrator(input: $input) { id } }', {
    input: { firstName: 'Second', lastName: 'Cashier', emailAddress: email, password, roleIds: [role.id] },
  });

  await signIn(page);
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openRegister(page);
  await page.getByTestId('product-tile-Tally Fixture Mug').click();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  // The cart writes its live draft asynchronously. Without this wait the test could pass with the sale dropped or not yet saved.
  await page.waitForTimeout(1500);
  try {
    await setCurrency('JPY');
    await expect(page.getByTestId('sale-settings-store-money')).toContainText('currency or money precision changed', { timeout: 45_000 });
    await page.getByTestId('register-bar-cashier').click();
    await page.getByTestId('sign-out').click();
    await expect(page.getByTestId('sign-in-submit')).toBeVisible();
  } finally {
    await setCurrency(original.defaultCurrencyCode);
  }

  await page.getByTestId('sign-in-url').fill(STORE_URL);
  await page.getByTestId('sign-in-email').fill(email);
  await page.getByTestId('sign-in-password').fill(password);
  await page.getByTestId('sign-in-channel_token').fill(CHANNEL_TOKEN);
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await page.getByTestId('register-bar-cashier').click();
  await expect(page.getByTestId('hand-to-0-open-carts')).toHaveText('1 open cart');
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  // The restore at mount is asynchronous.
  await page.waitForTimeout(1500);
  await expect(page.locator(CART_LINES)).toHaveCount(0);
});
