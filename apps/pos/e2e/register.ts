import { expect, type Locator, type Page } from '@playwright/test';

// The till's WIDE_MIN_WIDTH (components/till-screen.tsx): below it the catalogue and the cart are tabs.
const WIDE_MIN_WIDTH = 768;

// Space grid reads apart so tiles inserted while the catalogue fills can be detected.
const SETTLE_INTERVAL_MS = 150;

// A sale needs an open register session: opens this till's drawer with a float. On a narrow screen the open card is
// on the Cart tab, where the catalogue is hidden; on a wide one the catalogue is beside it, so it leaves the category
// tiles for All products.
// On a narrow screen it waits for the hidden catalogue's first sync, so a later tile press does not land while pages arrive (#776).
export async function openRegister(page: Page, float = '100.00') {
  const card = page.getByTestId('open-register-card');
  await card.getByTestId('open-register-amount').fill(float);
  await card.getByTestId('open-register-button').click();
  await expect(card).toHaveCount(0);
  await expect(page.getByTestId('register-open-panel')).toBeVisible();
  if ((page.viewportSize()?.width ?? 0) >= WIDE_MIN_WIDTH) await openAllProducts(page);
  else await waitForCatalogueSynced(page);
}

/**
 * The till opens on v2's category tiles (1.5a): opens All products from them, so the product tiles show. A catalogue
 * already on its products (a stored category, or All products already open) is left as it is.
 */
export async function openAllProducts(page: Page) {
  const all = page.getByTestId('category-tile-all');
  const product = page.locator('[data-testid^="product-tile-"]').first();
  await expect(all.or(product).first()).toBeVisible();
  if (await all.isVisible()) await all.click();
  await expect(product).toBeVisible();
  await waitForCatalogueSynced(page);
  await waitForProductGridSettled(page);
}

/** The grid renders only a window of tiles, so a tile further down is absent from the DOM until the grid scrolls. */
export async function productTile(page: Page, name: string): Promise<Locator> {
  const tile = page.getByTestId(`product-tile-${name}`);
  const grid = page.getByTestId('product-grid-list');
  await expect(async () => {
    if ((await tile.count()) === 0) {
      await grid.evaluate((el) => el.scrollBy(0, 400));
    }
    await expect(tile).toBeAttached({ timeout: 1_000 });
  }).toPass({ timeout: 20_000 });
  await tile.scrollIntoViewIfNeeded();
  return tile;
}

/** The app's `vendurepos.till_screen.syncing_catalogue` text, in one place for every check of it (#1137). */
export const CATALOGUE_SYNCING_TEXT = 'Syncing catalogue…';
/** The catalogue status row while it syncs. sign-in.spec.ts sees it match (#1137), so a renamed testid or reworded string fails there, not silently here. */
export const catalogueSyncing = (page: Page) => page.getByTestId('catalogue-status-row').getByText(CATALOGUE_SYNCING_TEXT, { exact: true });

// The catalogue fills page by page while it syncs, and a press while a page lands splits or hits a detached tile (Z9, #776).
// Call it once the catalogue is mounted (shown or hidden): with no status row in the DOM it passes at once.
export async function waitForCatalogueSynced(page: Page) {
  // Stay under the 60 s per-test timeout (playwright.config.ts) so this wait fails with its own assertion.
  await expect(catalogueSyncing(page)).toHaveCount(0, { timeout: 45_000 });
}

/** After the catalogue has synced, wait for the product tile order and positions to settle before the first press (#928). */
export async function waitForProductGridSettled(page: Page) {
  const tiles = page.locator('[data-testid^="product-tile-"]');
  let previous: string[] = [];
  let consecutive = 0;
  await expect
    .poll(async () => {
      const current = await tiles.evaluateAll(elements => elements
        .map(element => ({ testid: element.getAttribute('data-testid'), rect: element.getBoundingClientRect() }))
        .map(({ testid, rect }) => `${testid}@${Math.round(rect.left)},${Math.round(rect.top)}`));
      const unchanged = current.length === previous.length && current.every((id, index) => id === previous[index]);
      consecutive = current.length === 0 ? 0 : unchanged ? consecutive + 1 : 1;
      previous = current;
      return consecutive;
    }, {
      intervals: [SETTLE_INTERVAL_MS],
      timeout: 10_000,
      message: 'Expected the non-empty product grid to keep the same tile order and positions for three consecutive reads',
    })
    .toBe(3);
}

/** Wait until the target's box stays the same for three reads SETTLE_INTERVAL_MS apart, then return so a press does not land while layout moves it (#928). */
export async function waitForBoxSettled(target: Locator, message: string) {
  await expect(target).toBeVisible();
  let previous = '';
  let consecutive = 0;
  await expect
    .poll(async () => {
      const box = await target.boundingBox();
      const current = box ? `${Math.round(box.x)},${Math.round(box.y)},${Math.round(box.width)},${Math.round(box.height)}` : '';
      consecutive = current === '' ? 0 : current === previous ? consecutive + 1 : 1;
      previous = current;
      return consecutive;
    }, {
      intervals: [SETTLE_INTERVAL_MS],
      timeout: 10_000,
      message,
    })
    .toBe(3);
}

/** Open the register panel, then wait for its slide-in to end: TallyUI's side sheet slides in over 250 ms, and a press during the slide lands on the neighbouring footer button (app#1184 CI: Print X report came up on Close register). */
export async function openRegisterPanel(page: Page) {
  await page.getByTestId('register-open-panel').click();
  await waitForBoxSettled(page.getByTestId('register-panel'), 'Expected the register panel to finish sliding in');
}

/** Press the register bar's cashier button once its box has stopped moving: a press straight after a sign-in landed while the layout changed (#928, #1255). */
export async function openCashierSheet(page: Page) {
  const cashier = page.getByTestId('register-bar-cashier');
  await waitForBoxSettled(cashier, 'Expected the register bar cashier button to keep the same box for three consecutive reads');
  await cashier.click();
}

/** Wait for the dismiss button to stop moving as the centred sheet grows, then check that one press closed it (#1339). */
export async function dismissParkedSales(page: Page) {
  const dismiss = page.getByTestId('parked-sales-dismiss');
  await waitForBoxSettled(dismiss, 'Expected the parked sales dismiss button to keep the same box for three consecutive reads');
  await dismiss.click();
  await expect(page.getByTestId('parked-sales')).toHaveCount(0);
}

/** Park the sale from the open sheet and wait for the new row to appear before dismissing it (#1339). */
export async function parkSale(page: Page) {
  const park = page.getByTestId('parked-sales-park');
  await expect(park).toBeVisible();
  const rows = page.locator('[data-testid^="parked-row-"]');
  const count = await rows.count();
  await park.click();
  await expect(rows).toHaveCount(count + 1);
  await dismissParkedSales(page);
}

/** Press Orders' "This till" scope once its box has stopped moving, and check it took (#928: a press during layout went to orders-panel). */
export async function chooseTillOrders(page: Page) {
  const scope = page.getByTestId('orders-scope-till');
  await waitForBoxSettled(scope, "Expected Orders' This till scope to keep the same box for three consecutive reads");
  await scope.click();
  await expect(scope).toHaveAttribute('aria-pressed', 'true');
}

/**
 * The closure sheet's cash figure under `label` ("Counted" or "Expected") reads `amount`. TallyUI 4.0.0 draws each as a
 * card with the label above the figure, so the testID holds the amount alone and the label is the line before it.
 */
export async function expectClosureCash(page: Page, label: 'Counted' | 'Expected', amount: string) {
  const figure = page.getByTestId('closure-sheet').getByTestId(`closure-${label.toLowerCase()}-cash`);
  await expect(figure).toHaveText(amount);
  await expect(figure.locator('xpath=preceding-sibling::*[1]')).toHaveText(label);
}
