import fs from 'node:fs';
import { devices, expect, test, type Locator, type Page } from '@playwright/test';
import { COUPONS_NEED_CONNECTION } from '@tallyui/pos';
import { FONT_FACES } from '@tallyui/theme';
import { DEMO_CAPTURE_URL } from '../lib/demo/analytics';
import { CATALOGUE } from '../lib/demo/catalogue';
import { DEMO_FACETS, demoBrand } from '../lib/demo/facets';
import { DEMO_PUBLIC_NOTE, DEMO_STAFF_NOTE } from '../lib/demo/order-notes';
import { DEMO_CUSTOMER_NOTE, DEMO_FRONT_COUNTER, DEMO_INFO_NO_COUPONS_KEY, DEMO_INFO_NO_METHODS_KEY, DEMO_STORAGE_KEY, DemoStore } from '../lib/demo/store';
import { APP_EN } from '../lib/app-strings';
import { CART_LINES, lineAction, openQuantityPopover } from './cart-line';
import { checkout, COMPLETE_WHEN_PAID_KEY, expectBalanceAsEntry, takePayment, twoStepCheckout, typeAmount } from './checkout';
import { addCoupon, addOrderDiscount, enterCoupon } from './order-discount';
import { installPressLog, reportPressLog } from './press-log';
import { recordPrints } from './print-recorder';
import { chooseTillOrders, dismissParkedSales, expectClosureCash, openAllProducts, openRegister, openRegisterPanel, parkSale, productTile } from './register';
import { timedKeys, wedgeScan } from './wedge';
const OPEN_REGISTER_TEXT = APP_EN['vendurepos.pay_gate.open_register'];

// TallyUI 6.46.0 charge-form.tsx labels the name field by charge kind.
const CHARGE_NAME_LABEL: Record<string, string> = { Fee: 'Fee Name', Shipping: 'Shipping Method Title', 'Custom item': 'Name' };

/** Settings from the rail, on one of its sections (v2's tabs, parity 9.1). */
async function openSettings(page: Page, section: string) {
  await page.getByTestId('settings-open').click();
  await page.getByTestId(`settings-section-${section}`).click();
}

async function saveBarcodeSettings(page: Page, { gap, minLength }: { gap?: string; minLength?: string }) {
  await openSettings(page, 'barcode');
  if (gap) await page.getByTestId('scanner-key-gap').fill(gap);
  if (minLength) await page.getByTestId('scanner-min-length').fill(minLength);
  await page.getByTestId('settings-save').click();
  await expect(page.getByTestId('settings-saved')).toBeVisible();
  await page.getByTestId('settings-back').click();
}

declare global {
  interface Window {
    originalCreateElement: typeof document.createElement;
    scanTones: number[];
    __demoCollectionsRefused?: number;
    __demoFacetsRefused?: number;
    cameraStreams: MediaStream[];
    cameraSees: { code: string; format: string } | null;
    chooserCalls: { kind: string; options: unknown }[];
    HID: { prototype: { requestDevice(options: unknown): Promise<unknown[]>; getDevices(): Promise<unknown[]> } };
    Serial: { prototype: { requestPort(options?: unknown): Promise<unknown> } };
    USBDevice: { prototype: object };
    usbWrites: string;
    BluetoothDevice: { prototype: object };
    BluetoothRemoteGATTServer: { prototype: object };
    bluetoothWrites: string;
    bluetoothChoices: number;
    fakeScanner: EventTarget;
    keyTimes: { key: string; pressed: number; handled: number }[];
    ordersRequests: number; releaseOrders: () => void;
    orderRequestBodies: string[];
    couponPricing: 'ok' | 'hold' | 'down';
    releaseCouponPricing: () => void;
    customersRequests: number; releaseCustomers: () => void;
    productsRequests: number;
    heldSales: number; releaseSales: () => void;
  }
}

// lib/demo/fetch.ts's DEMO_STORE_ORIGIN, copied because fetch.ts imports a value from @tallyui/core, which Playwright's CommonJS loader cannot require.
const DEMO_STORE_ORIGIN = 'https://demo-store.vendurepos.invalid';
const DEMO_FACETS_REFUSED_KEY = 'vendurepos.demo.facets_refused';
const DEMO_CUSTOMER_NOTE_REFUSED_KEY = 'vendurepos.demo.customer_note_refused';
const DEMO_REPORT_VERSION_KEY = 'vendurepos.demo.report_version';

// The demo build (VA9), run by pnpm e2e:demo (scripts/e2e-demo.sh) against the demo export on :8098, with no Vendure
// store running: the simulated store answers in the page (lib/demo/install.ts).

// The mug is the catalogue's first variant, so the simulated store's variant id 1 (lib/demo/store.ts).
const MUG_VARIANT_ID = '1';
// lib/demo/store.ts's products(): a product's id is its CATALOGUE index + 1 (the store module imports @tallyui/core).
const MUG_PRODUCT_ID = String(CATALOGUE.findIndex((product) => product.name === 'Tally Fixture Mug') + 1);
const MUG_SEED_STOCK = CATALOGUE[0].variants[0].shopFloorStock;
// Order entries in the Orders panel: "<date> · <total> · <status>" (TallyUI's OrdersList).
const ORDER_ENTRY = /· (Synced|Waiting to sync|Not accepted)$/;
// The simulated store's 3 seeded orders as table rows, newest first.
const SEEDED_ORDERS = [/DEMO-000003.*€17\.84/, /DEMO-000002.*€23\.52/, /DEMO-000001.*€9\.52/];

// On demo.vendurepos.com (pnpm e2e:hosted) the demo records events at PostHog: answer them here, so no test run
// ever counts as a visitor.
test.beforeEach(async ({ context, page }, testInfo) => {
  if (!testInfo.tags.includes('@one-step')) await twoStepCheckout(context);
  await context.route(DEMO_CAPTURE_URL, (route) => route.fulfill({ status: 200, body: '' }));
  await installPressLog(page);
});

test.afterEach(async ({ page }, testInfo) => {
  await reportPressLog(page, testInfo);
});

type DemoState = {
  stock: Record<string, { quantity: number }>;
  orders: unknown[];
  closures: unknown[];
  sessions: Record<string, { registerId: string; status: string }>;
  products?: Record<string, { name?: string }>;
  variants?: Record<string, { price?: number }>;
};

/** The simulated store's saved state; null before its first write and after a reset. */
async function demoState(page: Page): Promise<DemoState | null> {
  return JSON.parse((await page.evaluate((key) => localStorage.getItem(key), DEMO_STORAGE_KEY)) ?? 'null');
}

async function mugStock(page: Page) {
  return (await demoState(page))?.stock[MUG_VARIANT_ID].quantity ?? MUG_SEED_STOCK;
}

async function expectSignedIn(page: Page) {
  await expect(page.getByTestId('register-bar-cashier')).toBeVisible();
  // The till opens on the category tiles (1.5a), or on a stored category's grid. The grid renders its tiles lazily (at
  // phone width the mug is past the first screenful), so wait for the first by name.
  await expect(page.getByTestId('category-tile-all').or(page.getByTestId('product-tile-Canvas Apron')).first()).toBeVisible();
}

/**
 * A product tile's in-cart badge shows `count`. TallyUI 4.0.0's InCartBadge keeps the count it changed from beside the
 * new one (aria-hidden, faded out, testID `<badge>-was`), so the badge's own text reads "12" at 2; the shown count is
 * its other child, and the badge's label names it.
 */
async function expectInCart(badge: Locator, count: number) {
  await expect(badge).toHaveAttribute('aria-label', `${count} in cart`);
  await expect(badge.locator(':scope > :not([data-testid])')).toHaveText(String(count));
}

test('the camera scan button adds what the camera sees once, follows the scan rules and lets the camera go while the catalogue is hidden', async ({ page }) => {
  await page.addInitScript(() => {
    window.cameraStreams = [];
    window.cameraSees = null;
    Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: {
      getUserMedia: async () => {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 48;
        canvas.getContext('2d')!.fillRect(0, 0, 64, 48);
        const stream = canvas.captureStream();
        window.cameraStreams.push(stream);
        return stream;
      },
    } });
    Object.assign(window, { BarcodeDetector: class {
      constructor({ formats }: { formats: string[] }) {
        const supported = ['aztec', 'code_128', 'code_39', 'code_93', 'codabar', 'data_matrix', 'ean_13', 'ean_8', 'itf', 'pdf417', 'qr_code', 'upc_a', 'upc_e'];
        if (formats.some((format) => !supported.includes(format))) throw new TypeError('Unsupported barcode format');
      }
      async detect(source: unknown) {
        if (!(source instanceof HTMLVideoElement)) throw new TypeError('Expected a video element');
        return window.cameraSees ? [{ rawValue: window.cameraSees.code, format: window.cameraSees.format }] : [];
      }
    } });
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('camera-scan-button').click();
  await expect(page.getByTestId('camera-scanner-panel')).toBeVisible();
  // The demo signs in with no barcode field, so the camera reads the SKU, as the wedge test types it.
  const mug = { code: 'TALLY-MUG', format: 'code_128' };
  await page.evaluate((seen) => { window.cameraSees = seen; }, mug);
  const line = page.getByTestId('cart-line-TALLY-MUG');
  const inCart = page.getByTestId(`in-cart-${MUG_PRODUCT_ID}`);
  await expect(line).toBeVisible();
  await expectInCart(inCart, 1);
  await page.waitForTimeout(2000);
  await expectInCart(inCart, 1);
  await page.evaluate(() => { window.cameraSees = null; });
  await page.waitForTimeout(1500);
  await page.evaluate((seen) => { window.cameraSees = seen; }, mug);
  await expectInCart(inCart, 2);
  await page.evaluate(() => { window.cameraSees = { code: 'NO-SUCH-CODE', format: 'qr_code' }; });
  await expect(page.getByTestId('scan-not-found')).toHaveText('No products match "NO-SUCH-CODE".');
  await expectInCart(inCart, 2);
  await page.evaluate(() => { window.cameraSees = null; });
  const streamsBeforeHide = await page.evaluate(() => window.cameraStreams.length);
  expect(streamsBeforeHide).toBeGreaterThan(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('tab-cart').click();
  await expect.poll(() => page.evaluate(() => window.cameraStreams.every((stream) =>
    stream.getTracks().every((track) => track.readyState === 'ended')))).toBe(true);
  await page.evaluate((seen) => { window.cameraSees = seen; }, mug);
  await page.waitForTimeout(1000);
  await expect(line).toBeVisible();
  if (await inCart.count()) await expectInCart(inCart, 2);
  else await expect(line.getByTestId('quantity-popover-trigger')).toHaveText('2');
  await page.evaluate(() => { window.cameraSees = null; });
  await page.getByTestId('tab-products').click();
  await expect(page.getByTestId('camera-scanner-panel')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.cameraStreams.length)).toBe(streamsBeforeHide + 1);
  await expect.poll(() => page.evaluate(() => window.cameraStreams.at(-1)!.getTracks().some((track) =>
    track.readyState === 'live'))).toBe(true);
});

test("Settings takes the scanner's prefix and suffix off each scan, and scan sounds tell a hit from a miss", async ({ page }) => {
  await page.addInitScript(() => {
    window.scanTones = [];
    window.AudioContext = class {
      state = 'running';
      currentTime = 0;
      destination = {};
      createOscillator() {
        return { frequency: { setValueAtTime(f: number) { window.scanTones.push(f); } }, connect() {}, start() {}, stop() {} };
      }
      createGain() {
        return { gain: { setValueAtTime() {}, linearRampToValueAtTime() {} }, connect() {} };
      }
      resume() { return Promise.resolve(); }
    } as unknown as typeof AudioContext;
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await openSettings(page, 'barcode');
  await page.getByTestId('scanner-prefix').fill('*');
  await page.getByTestId('scanner-suffix').fill('#');
  await expect(page.getByTestId('scan-sounds-toggle')).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('scan-sounds-toggle').click();
  await expect(page.getByTestId('scan-sounds-toggle')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('settings-back').click();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe('INPUT');
  await wedgeScan(page, '*TALLY-MUG#');
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
  expect(await page.evaluate(() => window.scanTones)).toEqual([880, 1320]);
  await wedgeScan(page, '*NO-SUCH-CODE#');
  await expect(page.getByTestId('scan-not-found')).toHaveText('No products match "NO-SUCH-CODE".');
  expect(await page.evaluate(() => window.scanTones)).toEqual([880, 1320, 330, 220]);
  await page.reload();
  await openSettings(page, 'barcode');
  await expect(page.getByTestId('scanner-prefix')).toHaveValue('*');
  await expect(page.getByTestId('scanner-suffix')).toHaveValue('#');
  await expect(page.getByTestId('scan-sounds-toggle')).toHaveAttribute('aria-checked', 'true');
});

test("Settings' barcode test shows a scan and its last key, and adds nothing to the sale", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await openSettings(page, 'barcode');
  await page.getByTestId('scanner-prefix').fill('*');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe('INPUT');
  await expect(page.getByTestId('scanner-test-code')).toHaveText('None yet');
  await wedgeScan(page, '*TALLY-MUG');
  await expect(page.getByTestId('scanner-test-code')).toHaveText('TALLY-MUG');
  await expect(page.getByTestId('scanner-test-key')).toContainText('Enter');
  await page.getByTestId('scanner-prefix').fill('');
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('cart')).not.toContainText('Tally Fixture Mug');
  // The till listens again once it has the focus back.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe('INPUT');
  await wedgeScan(page, 'TALLY-MUG');
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
});

test("Settings › Barcode scanning offers a direct connection, and Connect opens the browser's HID-POS and serial choosers", async ({ page }) => {
  await page.addInitScript(() => {
    window.chooserCalls = [];
    window.HID.prototype.requestDevice = async (options) => {
      window.chooserCalls.push({ kind: 'hid', options });
      return [];
    };
    window.Serial.prototype.requestPort = async (options) => {
      window.chooserCalls.push({ kind: 'serial', options });
      throw new DOMException('No port selected by the user.', 'NotFoundError');
    };
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'barcode');
  await expect(page.getByTestId('direct-scanner-hid-status')).toHaveText('Not connected');
  await expect(page.getByTestId('direct-scanner-serial-status')).toHaveText('Not connected');
  await expect(page.getByTestId('direct-scanner-unsupported')).toHaveCount(0);
  await page.getByTestId('direct-scanner-hid-connect').click();
  await page.getByTestId('direct-scanner-serial-connect').click();
  await expect.poll(() => page.evaluate(() => window.chooserCalls[0])).toEqual({ kind: 'hid', options: { filters: [{ usagePage: 140 }] } });
  await expect.poll(() => page.evaluate(() => window.chooserCalls[1]?.kind)).toBe('serial');
  await expect(page.getByTestId('direct-scanner-error')).toHaveCount(0);
  await expect(page.getByTestId('direct-scanner-hid-status')).toHaveText('Not connected');
  await expect(page.getByTestId('direct-scanner-serial-status')).toHaveText('Not connected');
  await page.getByTestId('direct-scanner').scrollIntoViewIfNeeded();
  // The demo-pairs size; the PNG is made docs/v2-parity/demo-pairs/11-settings-barcode-scanning-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('11-settings-barcode-scanning-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
});

test('a scanner connected directly over HID-POS adds to the sale, is reopened after a reload, and Disconnect forgets it', async ({ page }) => {
  await page.addInitScript(() => {
    const fake = new class extends EventTarget {
      vendorId = 0x0c2e; productId = 0x0b61; productName = 'Fake HID-POS scanner';
      opened = false; collections = [];
      async open() {
        if (this.opened) throw new DOMException('Failed to open the device.', 'InvalidStateError');
        this.opened = true;
      }
      async close() { this.opened = false; }
    }();
    window.fakeScanner = fake;
    window.HID.prototype.requestDevice = async () => [fake];
    window.HID.prototype.getDevices = async () => [fake];
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'barcode');
  await page.getByTestId('direct-scanner-hid-connect').click();
  await expect(page.getByTestId('direct-scanner-hid-status')).toHaveText('Connected');
  await expect(page.getByTestId('direct-scanner-hid-disconnect')).toBeVisible();
  await page.getByTestId('settings-back').click();
  const wedgeDelay = await page.evaluate(async () => {
    (document.activeElement as HTMLElement | null)?.blur();
    const addedDirectly = new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        if (!document.querySelector('[data-testid="cart"]')?.textContent?.includes('Tally Fixture Mug')) return;
        observer.disconnect(); resolve();
      });
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
    });
    const data = new DataView(Uint8Array.from([9, ...Array.from('TALLY-MUG', (char) => char.charCodeAt(0))]).buffer);
    const reportedAt = performance.now();
    window.fakeScanner.dispatchEvent(Object.assign(new Event('inputreport'), { data, reportId: 0 }));
    await addedDirectly;
    // First prove the direct report added; then send the wedge copy with wedgeScan's default key actions.
    const delay = performance.now() - reportedAt;
    for (const key of [...'TALLY-MUG', 'Enter']) {
      const target = document.activeElement ?? document.body;
      const init = { key, bubbles: true, cancelable: true };
      const typed = target.dispatchEvent(new KeyboardEvent('keydown', init));
      if (typed && key.length === 1 && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) {
        document.execCommand('insertText', false, key);
      } else if (typed && key === 'Enter' && target instanceof HTMLButtonElement) target.click();
      target.dispatchEvent(new KeyboardEvent('keyup', init));
    }
    return delay;
  });
  // The wedge copy must land inside SCAN_DEDUP_WINDOW_MS (500 ms, @tallyui/pos) of the direct report, or a quantity of 2 would be right;
  // 400 leaves room for the keys typed after it. Not a speed check: a loaded machine measured 128 ms.
  expect(wedgeDelay).toBeLessThan(400);
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
  await expect(page.getByTestId('cart-line-TALLY-MUG').getByTestId('quantity-popover-trigger')).toHaveText('1');
  await page.reload();
  await openSettings(page, 'barcode');
  await expect(page.getByTestId('direct-scanner-hid-status')).toHaveText('Connected');
  await page.getByTestId('direct-scanner-hid-disconnect').click();
  await expect(page.getByTestId('direct-scanner-hid-status')).toHaveText('Not connected');
  await page.reload();
  await openSettings(page, 'barcode');
  await expect(page.getByTestId('direct-scanner-hid-status')).toHaveText('Not connected');
});

test('a browser without WebHID or Web Serial shows the plain fallback, not Connect buttons', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'hid', { get: () => undefined, configurable: true });
    Object.defineProperty(Navigator.prototype, 'serial', { get: () => undefined, configurable: true });
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'barcode');
  await expect(page.getByTestId('direct-scanner-unsupported')).toHaveText("This browser can't connect a scanner directly. Pair the scanner as a keyboard instead, or use Chrome or Edge on a computer.");
  await expect(page.getByTestId('direct-scanner-hid-connect')).toHaveCount(0);
  await expect(page.getByTestId('direct-scanner-serial-connect')).toHaveCount(0);
});

test('Settings opens beside the rail, and a scan there adds nothing to the sale', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('settings-open').click();
  await expect(page.getByTestId('settings-section-general')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('nav-rail')).toBeVisible();
  await expect(page.getByTestId('nav-item-settings')).toHaveAttribute('aria-current', 'page');
  await expect(page).not.toHaveURL(/\/settings$/);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe('INPUT');
  await wedgeScan(page, 'TALLY-MUG');
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('nav-item-settings')).not.toHaveAttribute('aria-current', 'page');
  await expect(page.getByTestId('cart')).toBeVisible();
  await expect(page.getByTestId('cart')).not.toContainText('Tally Fixture Mug');
});

test('Support at the foot of the rail opens the quick start, GitHub issues and the version, and a scan closes it and adds', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  // apps/pos/app.json's version, v2's rail foot.
  await expect(page.getByTestId('nav-rail-footer').getByTestId('nav-version')).toHaveText('v0.1.0');
  // The version line sits below Support.
  const versionBox = await page.getByTestId('nav-version').boundingBox();
  const supportOpenBox = await page.getByTestId('support-open').boundingBox();
  expect(versionBox!.y).toBeGreaterThan(supportOpenBox!.y);
  await page.getByTestId('support-open').click();
  await expect(page.getByTestId('support-sheet')).toBeVisible();
  await expect(page.getByTestId('support-quickstart')).toHaveAttribute('href', 'https://vendurepos.com/docs/quick-start');
  await expect(page.getByTestId('support-issues')).toHaveAttribute('href', 'https://github.com/vendurepos/app/issues');
  // apps/pos/app.json's version.
  await expect(page.getByTestId('support-version')).toHaveText('VendurePOS 0.1.0');
  // The foot of the rail: Support sits below Settings.
  const settingsBox = await page.getByTestId('settings-open').boundingBox();
  const supportBox = await page.getByTestId('support-open').boundingBox();
  expect(supportBox!.y).toBeGreaterThan(settingsBox!.y);
  // A scan closes the sheet and adds (docs/scan-policy.md, "A new surface").
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe('INPUT');
  await wedgeScan(page, 'TALLY-MUG');
  await expect(page.getByTestId('support-sheet')).toHaveCount(0);
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
});

test('At phone width the drawer carries the version at its foot', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('register-bar-menu').click();
  await expect(page.getByTestId('nav-drawer-footer').getByTestId('nav-version')).toHaveText('v0.1.0');
});

test('a scan on the demo sign-in screen adds nothing to the next sale', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('sign-out').click();
  await expect(page.getByTestId('demo-enter')).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe('INPUT');
  await wedgeScan(page, 'TALLY-MUG');
  // #585: count every open-register card rendered from here on; the drawer opened above stays open, so there must be none.
  await page.evaluate(() => {
    const w = window as unknown as { __openCardSeen?: number };
    w.__openCardSeen = 0;
    new MutationObserver(() => {
      if (document.querySelector('[data-testid="open-register-card"]')) w.__openCardSeen = (w.__openCardSeen ?? 0) + 1;
    }).observe(document.body, { childList: true, subtree: true });
  });
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await expect(page.getByTestId('register-open-panel')).toBeVisible();
  await expect(page.getByTestId('open-register-card')).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __openCardSeen?: number }).__openCardSeen)).toBe(0);
  await expect(page.getByTestId('cart')).not.toContainText('Tally Fixture Mug');
  await expect(page.getByTestId('scan-not-found')).toHaveCount(0);
});

test('a scan at checkout leaves a typed payment amount alone, and the keyboard still types one', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await page.getByTestId('tender-method-cash').click();
  await page.keyboard.type('200', { delay: 60 });
  await expect(page.getByTestId('tender-entry-amount')).toHaveText('€2.00');
  await wedgeScan(page, '400638133393');
  await expect(page.getByTestId('scan-not-found')).toBeVisible();
  await expect(page.getByTestId('tender-entry-amount')).toHaveText('€2.00');
});

test('a scanner that sends Enter twice does not take the payment', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await page.getByTestId('tender-method-cash').click();
  await page.keyboard.type('200', { delay: 60 });
  await expect(page.getByTestId('tender-entry-amount')).toHaveText('€2.00');
  await crossingKeys(page, [{ on: 'tender-take', keys: [...'400638133393', 'Enter', 'Enter'] }], 'tender-pane');
  await expect(page.getByTestId('scan-not-found')).toContainText('400638133393');
  await page.waitForTimeout(300);
  await expect(page.getByTestId('tender-entry-amount')).toHaveText('€2.00');
  const legs = page.locator('[data-testid^="tender-leg-"]');
  await expect(legs).toHaveCount(0);
  await takePayment(page);
  await expect(legs.first()).toBeVisible();
});

test('a scan with the quantity keypad open leaves the quantity alone', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const line = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  await openQuantityPopover(page, line);
  await wedgeScan(page, '400638133393');
  await expect(page.getByTestId('scan-not-found')).toBeVisible();
  await page.getByTestId('quantity-popover-done').click();
  await expect(line.getByTestId('quantity-popover-trigger')).toHaveText('1');
  await openQuantityPopover(page, line);
  await page.keyboard.type('3', { delay: 60 });
  await expect(page.getByTestId('quantity-popover-qty-value')).toHaveText('3');
  await page.getByTestId('quantity-popover-done').click();
  await expect(line.getByTestId('quantity-popover-trigger')).toHaveText('3');
});

test('a scan with the quantity keypad open adds the item', async ({ page }) => {
  await demoTill(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  const mug = cart.getByTestId('cart-line-TALLY-MUG');
  await openQuantityPopover(page, mug);
  await wedgeScan(page, 'APP-APRON');
  await expect(cart.getByTestId('cart-line-APP-APRON').getByTestId('quantity-popover-trigger')).toHaveText('1');
  await expect(mug.getByTestId('quantity-popover-trigger')).toHaveText('1');
});

test('a price typed on the keypad while the page is busy is not taken for a scan', async ({ page }) => {
  // Added before the app's own listeners, so it sees each real key as the page starts to handle it.
  await page.addInitScript(() => {
    window.keyTimes = [];
    window.addEventListener('keydown', (event) => {
      if (event.isTrusted) window.keyTimes.push({ key: event.key, pressed: event.timeStamp, handled: performance.now() });
    }, true);
  });
  await demoTill(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const line = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  await line.getByTestId('price-popover-trigger').click();
  await expect(page.getByTestId('price-popover-value')).toBeVisible();
  await page.evaluate(() => { window.keyTimes = []; });

  const cdp = await page.context().newCDPSession(page);
  const typed = [...'1234.56', 'Enter'];
  // Long enough for every key at 100 ms apart: none is handled until all are pressed.
  const busy = page.evaluate(() => { const start = performance.now(); while (performance.now() - start < 1_200); });
  await page.waitForTimeout(60);
  // Not awaited one by one: the busy page answers none of them until it is free.
  const sent: Promise<unknown>[] = [];
  for (const key of typed) {
    const code = key === 'Enter' ? 'Enter' : key === '.' ? 'Period' : `Digit${key}`;
    const windowsVirtualKeyCode = key === 'Enter' ? 13 : key === '.' ? 190 : key.charCodeAt(0);
    const press = { key, code, windowsVirtualKeyCode };
    sent.push(cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', text: key === 'Enter' ? '\r' : key, ...press }));
    sent.push(cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...press }));
    await page.waitForTimeout(100);
  }
  await Promise.all(sent);
  await busy;

  const times = await page.evaluate(() => window.keyTimes);
  expect(times.map(({ key }) => key)).toEqual(typed);
  // The page was busy: it handled the first key only after the last one was pressed.
  expect(times[0].handled).toBeGreaterThan(times[times.length - 1].pressed);
  await expect(page.getByTestId('price-popover-value')).toHaveCount(0);
  await expect(line).toContainText('€1,234.56');
});

test('a price whose first two keys come fast is written, not taken for a scan (TallyUI #3466)', async ({ page }) => {
  await demoTill(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const line = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  await line.getByTestId('price-popover-trigger').click();
  await expect(page.getByTestId('price-popover-value')).toBeVisible();
  await timedKeys(page, [...'1234.56', 'Enter'], [10, 120, 120, 120, 120, 120, 120]);
  await expect(page.getByTestId('price-popover-value')).toHaveCount(0);
  await expect(line).toContainText('€1,234.56');
});

test('the cart keypads go by the scanner settings without a reload', async ({ page }) => {
  await demoTill(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const line = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  await saveBarcodeSettings(page, { gap: '10' });
  await line.getByTestId('price-popover-trigger').click();
  await expect(page.getByTestId('price-popover-value')).toBeVisible();
  await timedKeys(page, [...'1234.56', 'Enter'], Array(7).fill(15));
  await expect(page.getByTestId('price-popover-value')).toHaveCount(0);
  await expect(line).toContainText('€1,234.56');

  await saveBarcodeSettings(page, { gap: '24', minLength: '12' });
  await line.getByTestId('price-popover-trigger').click();
  await expect(page.getByTestId('price-popover-value')).toBeVisible();
  await timedKeys(page, [...'2345.67', 'Enter'], Array(7).fill(15));
  await expect(page.getByTestId('price-popover-value')).toHaveCount(0);
  await expect(line).toContainText('€2,345.67');
});

test('a short scan into an open keypad changes neither the price nor the quantity', async ({ page }) => {
  await demoTill(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await saveBarcodeSettings(page, { minLength: '4' });
  const line = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  const unchanged = 'Remove1Tally Fixture Mug€8.00€8.00';
  // Waits for the total: the cart shows it once it has measured its width.
  await expect(line).toHaveText(unchanged);
  await line.getByTestId('price-popover-trigger').click();
  const price = page.getByTestId('price-popover-value');
  await expect(price).toBeVisible();
  await wedgeScan(page, '40063');
  await expect(page.getByTestId('scan-not-found')).toContainText('40063');
  if (await price.isVisible()) await page.keyboard.press('Escape');
  await expect(price).toHaveCount(0);
  await expect(line).toHaveText(unchanged);

  await openQuantityPopover(page, line);
  await wedgeScan(page, '40064');
  await expect(page.getByTestId('scan-not-found')).toContainText('40064');
  const quantity = page.getByTestId('quantity-popover');
  if (await quantity.isVisible()) await page.keyboard.press('Escape');
  await expect(quantity).toHaveCount(0);
  await expect(line.getByTestId('quantity-popover-trigger')).toHaveText('1');
  await expect(line).toHaveText(unchanged);
});

test("an unmatched scan's notice is a line above the catalogue and the cart, however long the code", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const catalogue = page.getByTestId('till-catalogue');
  const cart = page.getByTestId('till-cart');
  const notice = page.getByTestId('scan-not-found');
  const catalogueBefore = (await catalogue.boundingBox())!;
  const cartBefore = (await cart.boundingBox())!;

  for (const code of ['4006381333931', '1234567890'.repeat(15)]) {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await wedgeScan(page, code);
    await expect(notice).toContainText(code);
    const catalogueBox = (await catalogue.boundingBox())!;
    const cartBox = (await cart.boundingBox())!;
    const noticeBox = (await notice.boundingBox())!;
    expect(catalogueBox.x).toBe(catalogueBefore.x);
    expect(catalogueBox.width).toBe(catalogueBefore.width);
    expect(cartBox.x).toBe(cartBefore.x);
    expect(cartBox.width).toBe(cartBefore.width);
    expect(noticeBox.y + noticeBox.height).toBeLessThanOrEqual(catalogueBox.y);
    expect(noticeBox.y + noticeBox.height).toBeLessThanOrEqual(cartBox.y);
    expect(noticeBox.x + noticeBox.width).toBeLessThanOrEqual(960);
  }
  await page.screenshot({ path: test.info().outputPath('1226-scan-notice-vendurepos.png') });
});

async function orderEntries(page: Page) {
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const entries = page.getByTestId('orders-panel').getByText(ORDER_ENTRY);
  return entries;
}

async function storeRows(page: Page) {
  await page.getByTestId('orders-scope-store').click();
  return page.getByTestId('orders-panel').locator('[data-testid^="orders-row-"]');
}

test("the Orders panel lists the store's orders by day, and searches and filters them", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('orders-open').click();
  const rows = await storeRows(page);
  await expect.poll(() => rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-testid'))))
    .toEqual(['orders-row-3', 'orders-row-2', 'orders-row-1']);
  await expect(page.getByTestId('orders-row-2')).toContainText('cashier@demo.vendurepos.com');
  await expect(page.locator('[data-testid^="orders-day-"]')).toHaveCount(3);
  await expect(page.getByTestId('orders-count')).toHaveText('Showing 3 of 3 orders');
  await expect(page.getByTestId('orders-more')).toHaveCount(0);

  await page.getByTestId('orders-search').fill('demo-000002');
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute('data-testid', 'orders-row-2');
  await page.getByTestId('orders-search').fill('');
  await expect(rows).toHaveCount(3);
  await page.getByTestId('order-filter-status').click();
  await expect(page.getByTestId('order-filter-status-PaymentAuthorized')).toHaveText('Payment authorized');
  await expect(page.getByTestId('order-filter-status-PaymentSettled')).toHaveText('Payment settled');
  await expect(page.getByTestId('order-filter-status-PartiallyShipped')).toHaveText('Partially shipped');
  await expect(page.getByTestId('order-filter-status-Shipped')).toHaveText('Shipped');
  await expect(page.getByTestId('order-filter-status-PartiallyDelivered')).toHaveText('Partially delivered');
  await expect(page.getByTestId('order-filter-status-Delivered')).toHaveText('Delivered');
  await expect(page.getByTestId('order-filter-status-Cancelled')).toHaveText('Cancelled');
  await page.getByTestId('order-filter-status-Cancelled').click();
  await expect(page.getByTestId('order-filter-status')).toHaveText('Cancelled');
  await expect(page.getByTestId('orders-store-empty')).toHaveText('No orders match this search and these filters.');
  await page.getByTestId('order-filter-status-remove').click();
  await expect(rows).toHaveCount(3);

  await page.getByTestId('order-filter-customer').click();
  await page.getByTestId('order-filter-customer-search').fill('Love');
  await page.getByTestId('order-filter-customer-c1').click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute('data-testid', 'orders-row-3');
  await expect(page.getByTestId('order-filter-customer')).toHaveText('Ada Lovelace');
  await page.getByTestId('orders-row-3').click();
  await expect(page.getByTestId('order-sheet-detail')).toContainText('DEMO-000003');
  await page.getByTestId('order-sheet-close').click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute('data-testid', 'orders-row-3');
  await expect(page.getByTestId('order-filter-customer')).toHaveText('Ada Lovelace');

  await chooseTillOrders(page);
  await expect(page.getByTestId('orders-empty')).toBeVisible();
  await expect(page.getByTestId('orders-search')).toHaveCount(0);
  await page.getByTestId('orders-open').click();
  await page.getByTestId('orders-open').click();
  await expect(page.getByTestId('orders-scope-till')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('orders-empty')).toBeVisible();
  await expect(page.getByTestId('orders-search')).toHaveCount(0);
});

test('the Orders table marks each order POS or Online, as v2\'s orders', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('orders-open').click();
  await page.getByTestId('orders-scope-store').click();
  await expect(page.getByTestId('orders-via-1')).toHaveText('Online');
  await expect(page.getByTestId('orders-via-1')).toHaveAttribute('aria-label', 'Made online');
  for (const id of ['2', '3']) {
    await expect(page.getByTestId(`orders-via-${id}`)).toHaveText('POS');
    await expect(page.getByTestId(`orders-via-${id}`)).toHaveAttribute('aria-label', 'Made at the till');
  }
  await page.screenshot({ path: test.info().outputPath('07l-orders-via-vendurepos.png') });
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('orders-via-1')).toBeVisible();
});

test("the Orders refresh beside the count reads the list again, and waits while it loads, as v2's 07b", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('orders-open').click();
  const rows = await storeRows(page);
  await expect(rows).toHaveCount(3);
  await expect(page.getByTestId('orders-count')).toHaveText('Showing 3 of 3 orders');
  await expect(page.getByTestId('orders-refresh')).toBeEnabled();
  await expect(page.getByTestId('orders-refresh')).toHaveAttribute('aria-label', 'Refresh orders');
  // Count the store's order-list reads from here on, and hold each one until the test lets it go.
  await page.evaluate(() => {
    const pass = window.fetch;
    window.ordersRequests = 0;
    window.releaseOrders = () => {};
    window.fetch = async (input, init) => {
      if (typeof init?.body === 'string' && init.body.includes('query Orders(')) {
        window.ordersRequests++;
        await new Promise<void>((resolve) => { window.releaseOrders = resolve; });
      }
      return pass(input, init);
    };
  });
  await page.getByTestId('orders-refresh').click();
  await expect.poll(() => page.evaluate(() => window.ordersRequests)).toBe(1);
  await expect(page.getByTestId('orders-refresh')).toBeDisabled();
  await page.getByTestId('orders-refresh').click({ force: true });
  await page.evaluate(() => window.releaseOrders());
  await expect(page.getByTestId('orders-refresh')).toBeEnabled();
  await expect(page.getByTestId('orders-count')).toHaveText('Showing 3 of 3 orders');
  await expect(rows).toHaveCount(3);
  expect(await page.evaluate(() => window.ordersRequests)).toBe(1);
});

test("the Customers panel lists the store's customers by surname, searches them, and a scan closes it and adds", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customers-open').click();
  const rows = page.getByTestId('customers-panel').locator('[data-testid^="customers-row-"]');
  await expect.poll(() => rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-testid')))).toEqual([
    'customers-row-c2', 'customers-row-c4', 'customers-row-c6', 'customers-row-c5',
    'customers-row-c1', 'customers-row-c7', 'customers-row-c3', 'customers-row-c8',
  ]);
  await expect(page.getByTestId('customers-row-c1')).toContainText('ada@demo.vendurepos.com');
  await expect(page.getByTestId('customers-row-c1')).toContainText('12 Engine Row');
  await expect(page.getByTestId('customers-row-c1')).toContainText('AL');
  await expect(page.getByTestId('customers-count')).toHaveText('Showing 8 of 8 customers');
  await expect(page.getByTestId('customers-more')).toHaveCount(0);
  await expect(page.getByPlaceholder('Name, email or phone', { exact: true })).toBeVisible();
  await expect(page.getByTestId('customers-add')).toHaveText('Add customer');
  await expect(page.getByTestId('customers-edit-c1')).toHaveText('Edit');
  await expect(page.getByTestId('customers-edit-c1')).toHaveAttribute('aria-label', 'Edit Ada Lovelace');

  await page.getByTestId('customers-search').fill('MEAD');
  await expect(rows).toHaveCount(1);
  await expect(rows).toHaveAttribute('data-testid', 'customers-row-c7');
  await page.getByTestId('customers-search').fill('nobody');
  await expect(page.getByTestId('customers-empty')).toHaveText('No customers match this search.');
  await page.getByTestId('customers-search').fill('');
  await expect(rows).toHaveCount(8);

  await page.getByTestId('customers-open').click();
  await expect(page.getByTestId('customers-panel')).toHaveCount(0);
  await page.getByTestId('customers-open').click();
  await expect(page.getByTestId('customers-panel')).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, 'TALLY-MUG');
  await expect(page.getByTestId('customers-panel')).toHaveCount(0);
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
});

test("the Customers refresh beside the count reads the list again, and waits while it loads, as v2's 06c", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customers-open').click();
  const rows = page.getByTestId('customers-panel').locator('[data-testid^="customers-row-"]');
  await expect(rows).toHaveCount(8);
  await expect(page.getByTestId('customers-count')).toHaveText('Showing 8 of 8 customers');
  await expect(page.getByTestId('customers-refresh')).toBeEnabled();
  await expect(page.getByTestId('customers-refresh')).toHaveAttribute('aria-label', 'Refresh customers');
  await page.getByTestId('customers-refresh').scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('06j-customers-refresh-vendurepos.png') });
  // Count the store's customer-list reads from here on, and hold each one until the test lets it go.
  await page.evaluate(() => {
    const pass = window.fetch;
    window.customersRequests = 0;
    window.releaseCustomers = () => {};
    window.fetch = async (input, init) => {
      if (typeof init?.body === 'string' && init.body.includes('query CustomerList(')) {
        window.customersRequests++;
        await new Promise<void>((resolve) => { window.releaseCustomers = resolve; });
      }
      return pass(input, init);
    };
  });
  await page.getByTestId('customers-refresh').click();
  await expect.poll(() => page.evaluate(() => window.customersRequests)).toBe(1);
  await expect(page.getByTestId('customers-refresh')).toBeDisabled();
  await page.getByTestId('customers-refresh').click({ force: true });
  await page.evaluate(() => window.releaseCustomers());
  await expect(page.getByTestId('customers-refresh')).toBeEnabled();
  await expect(page.getByTestId('customers-count')).toHaveText('Showing 8 of 8 customers');
  await expect(rows).toHaveCount(8);
  expect(await page.evaluate(() => window.customersRequests)).toBe(1);
});

test("the Customers panel sorts by its headers on the store, as v2's customers table", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customers-open').click();
  const rows = page.getByTestId('customers-panel').locator('[data-testid^="customers-row-"]');
  const order = () => rows.evaluateAll(elements => elements.map(element => element.getAttribute('data-testid')!.replace('customers-row-', '')));
  await expect(page.getByTestId('customers-sort-lastName')).toContainText('▲');
  await expect(page.getByTestId('customers-sort-firstName')).not.toContainText(/[▲▼]/);
  await expect(page.getByTestId('customers-sort-lastName')).toHaveText('Last name ▲');
  await expect(page.getByTestId('customers-sort-lastName')).toHaveAttribute('aria-label', 'Sort by Last name');
  await expect(page.getByTestId('customers-panel').getByText('Billing address', { exact: true })).toBeVisible();
  await expect.poll(order).toEqual(['c2', 'c4', 'c6', 'c5', 'c1', 'c7', 'c3', 'c8']);

  await page.getByTestId('customers-sort-lastName').click();
  await expect(page.getByTestId('customers-sort-lastName')).toContainText('▼');
  await expect.poll(order).toEqual(['c8', 'c3', 'c7', 'c1', 'c5', 'c6', 'c4', 'c2']);
  await page.getByTestId('customers-sort-firstName').click();
  await expect(page.getByTestId('customers-sort-firstName')).toContainText('▲');
  await expect(page.getByTestId('customers-sort-lastName')).not.toContainText(/[▲▼]/);
  await expect.poll(order).toEqual(['c1', 'c3', 'c5', 'c6', 'c8', 'c2', 'c4', 'c7']);
  await page.getByTestId('customers-sort-emailAddress').click();
  await page.getByTestId('customers-sort-emailAddress').click();
  await expect(page.getByTestId('customers-sort-emailAddress')).toContainText('▼');
  await expect.poll(order).toEqual(['c7', 'c4', 'c2', 'c8', 'c6', 'c5', 'c3', 'c1']);

  await page.getByTestId('customers-sort-createdAt').click();
  await expect(page.getByTestId('customers-sort-createdAt')).toContainText('▲');
  await expect.poll(order).toEqual(['c1', 'c2', 'c3', 'c4', 'c5', 'c6', 'c7', 'c8']);
  await page.getByTestId('customers-sort-createdAt').click();
  await expect(page.getByTestId('customers-sort-createdAt')).toContainText('▼');
  await expect.poll(order).toEqual(['c8', 'c7', 'c6', 'c5', 'c4', 'c3', 'c2', 'c1']);
  await expect(page.getByTestId('customers-count')).toHaveText('Showing 8 of 8 customers');
  await page.screenshot({ path: test.info().outputPath('06e-customers-header-sort-vendurepos.png') });

  await page.getByTestId('customers-search').fill('ar');
  await expect.poll(order).toEqual(['c7', 'c5']);
  await expect(page.getByTestId('customers-sort-createdAt')).toContainText('▼');
});

test("the customer sheet shows the customer's groups read-only, as v2's role row; a customer with no group shows none", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customers-open').click();
  const sheet = page.getByTestId('customer-sheet');
  await page.getByTestId('customers-edit-c3').click();
  await expect(sheet.getByTestId('customer-sheet-groups-value')).toHaveText('Coffee club, Trade');
  await expect(sheet.getByTestId('customer-sheet-groups').getByText('Set in Vendure', { exact: true })).toBeVisible();
  await expect(sheet.getByTestId('customer-sheet-groups').getByText('Groups', { exact: true })).toBeVisible();
  await expect(sheet.getByTestId('customer-sheet-groups').getByRole('textbox')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('06f-customer-groups.png') });
  await page.getByTestId('customer-sheet-close').click();
  await page.getByTestId('customers-edit-c2').click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('customer-sheet-groups')).toHaveCount(0);
  await page.getByTestId('customer-sheet-close').click();
  await page.getByTestId('customers-add').click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('customer-sheet-groups')).toHaveCount(0);
});

test("the customer sheet says addresses are edited in Vendure when the store keeps Address custom fields", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.evaluate(() => {
    const pass = window.fetch;
    window.fetch = async (input, init) => {
      if (typeof init?.body === 'string' && init.body.includes('query AddressCustomFields')) {
        const data = { globalSettings: { serverConfig: { customFieldConfig: { Address: [{ name: 'vatNumber' }] } } } };
        return new Response(JSON.stringify({ data }), { headers: { 'Content-Type': 'application/json' } });
      }
      return pass(input, init);
    };
  });
  await page.getByTestId('customers-open').click();
  await page.getByTestId('customers-edit-c3').click();
  const sheet = page.getByTestId('customer-sheet');
  const notice = sheet.getByTestId('customer-sheet-address-vendure');
  await expect(notice).toBeVisible();
  await expect(notice).toHaveText('This store keeps extra address fields. Edit addresses in Vendure.');
  await expect(sheet.locator('[data-testid^="customer-form-addresses"]')).toHaveCount(0);
});

test('the customer sheet body scrolls on a short screen; Save and Close stay on screen', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customers-open').click();
  const sheet = page.getByTestId('customer-sheet');
  // c3 (Alan Turing) has a seeded address, so the address editor makes the sheet taller than the window.
  await page.getByTestId('customers-edit-c3').click();
  await expect(sheet.getByTestId('customer-sheet-save')).toBeInViewport();
  await expect(sheet.getByTestId('customer-sheet-close')).toBeInViewport();
  const orders = sheet.getByTestId('customer-sheet-orders');
  await orders.scrollIntoViewIfNeeded();
  await expect(orders).toBeInViewport();
  await expect(sheet.getByTestId('customer-sheet-close')).toBeInViewport();
  // An empty address line 1 is refused before any request; the refusal shows on screen, not below the order history.
  await sheet.getByTestId('customer-form-addresses-billing-edit').click();
  await expect(sheet.getByTestId('customer-form-addresses-billing-address1')).toBeVisible();
  // A Vendure address has no email (#461).
  await expect(sheet.getByTestId('customer-form-addresses-billing-email')).toHaveCount(0);
  await sheet.getByTestId('customer-form-addresses-billing-address1').fill('');
  await expect(sheet.getByTestId('customer-sheet-address-unsaved')).toHaveText('Save or undo the address changes before removing an address.');
  await sheet.getByTestId('customer-sheet-save').click();
  await expect(sheet.getByTestId('customer-sheet-error')).toBeVisible();
  await expect(sheet.getByTestId('customer-sheet-error')).toBeInViewport();
  await expect(sheet.getByTestId('customer-sheet-error')).toHaveText('An address needs its first address line and its country.');
  await sheet.getByTestId('customer-sheet-close').click();
  await expect(sheet).toBeHidden();
});

test("the customer sheet shows the customer's account read-only, as v2's username row: registered and verified, not verified, or a guest", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customers-open').click();
  const sheet = page.getByTestId('customer-sheet');
  await page.getByTestId('customers-edit-c3').click();
  await expect(sheet.getByTestId('customer-sheet-account-value')).toHaveText('Registered · email verified');
  await expect(sheet.getByTestId('customer-sheet-account').getByText('Account', { exact: true })).toBeVisible();
  await expect(sheet.getByTestId('customer-sheet-account').getByText('Set in Vendure', { exact: true })).toBeVisible();
  await expect(sheet.getByTestId('customer-sheet-account').getByRole('textbox')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('06h-customer-account.png') });
  await page.getByTestId('customer-sheet-close').click();
  await page.getByTestId('customers-edit-c8').click();
  await expect(sheet.getByTestId('customer-sheet-account-value')).toHaveText('Registered · not verified');
  await page.getByTestId('customer-sheet-close').click();
  await page.getByTestId('customers-edit-c7').click();
  await expect(sheet.getByTestId('customer-sheet-account-value')).toHaveText('Guest');
  await page.getByTestId('customer-sheet-close').click();
  await page.getByTestId('customers-add').click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('customer-sheet-account')).toHaveCount(0);
});

test("the customer sheet shows the customer's Vendure custom fields read-only, as v2's tax ID; an empty field reads —", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customers-open').click();
  const sheet = page.getByTestId('customer-sheet');
  await page.getByTestId('customers-edit-c1').click();
  await expect(sheet.getByTestId('customer-sheet-field-taxId-value')).toHaveText('GB123456789');
  await expect(sheet.getByTestId('customer-sheet-field-taxId').getByText('Set in Vendure', { exact: true })).toBeVisible();
  await expect(sheet.getByTestId('customer-sheet-field-wholesale-value')).toHaveText('Yes');
  await expect(sheet.getByTestId('customer-sheet-field-creditLimit')).toHaveCount(0);
  await expect(sheet.getByTestId('customer-sheet-fields').getByRole('textbox')).toHaveCount(0);
  await sheet.getByTestId('customer-sheet-fields').scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('06k-customer-fields.png') });
  await page.getByTestId('customer-sheet-close').click();
  await page.getByTestId('customers-edit-c3').click();
  await expect(sheet.getByTestId('customer-sheet-field-taxId-value')).toHaveText('—');
  await expect(sheet.getByTestId('customer-sheet-field-wholesale-value')).toHaveText('No');
  await page.getByTestId('customer-sheet-close').click();
  await page.getByTestId('customers-add').click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('customer-sheet-fields')).toHaveCount(0);
});

test("the customer sheet lists a customer's staff notes and adds one; notes are never on a receipt or a print", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customers-open').click();
  const sheet = page.getByTestId('customer-sheet');
  const notes = sheet.getByTestId('customer-sheet-notes').getByTestId(/^customer-sheet-note-cn/);
  const input = sheet.getByTestId('customer-sheet-note-input');
  const added = 'Ask about the grinder service';
  await page.getByTestId('customers-edit-c1').click();
  await expect(notes).toHaveText([`Staff note: ${DEMO_CUSTOMER_NOTE}`]);
  await expect(sheet.getByTestId('customer-sheet-note-add')).toBeDisabled();
  await expect(input).toHaveAttribute('placeholder', 'Add a staff note');
  await expect(input).toHaveAttribute('aria-label', 'Staff note');
  await expect(sheet.getByTestId('customer-sheet-note-add')).toHaveText('Add note');
  await expect(sheet.getByTestId('customer-sheet-save')).toHaveText('Save');
  await expect(sheet.getByTestId('customer-sheet-close')).toHaveText('Close');
  await input.fill(added);
  await sheet.getByTestId('customer-sheet-note-add').click();
  await expect(notes).toHaveText([`Staff note: ${DEMO_CUSTOMER_NOTE}`, `Staff note: ${added}`]);
  await expect(input).toHaveValue('');
  await page.screenshot({ path: test.info().outputPath('06g-customer-notes-vendurepos.png') });
  await expect(sheet).toHaveAttribute('data-print', 'hide');
  await page.getByTestId('customer-sheet-close').click();
  await page.getByTestId('customers-edit-c1').click();
  await expect(notes).toHaveText([`Staff note: ${DEMO_CUSTOMER_NOTE}`, `Staff note: ${added}`]);
  await page.getByTestId('customer-sheet-close').click();
  await page.getByTestId('customers-open').click();
  await expect(page.getByTestId('customers-panel')).toHaveCount(0);

  await page.getByTestId('customer-chip').click();
  await page.getByLabel('Search customers').fill('ada');
  await page.getByTestId('customer-picker').getByText('Ada Lovelace', { exact: true }).click();
  await expect(page.getByTestId('sale-customer')).toContainText('Ada Lovelace');
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt-customer')).toHaveText('Customer: Ada Lovelace');
  await expect(page.getByText(DEMO_CUSTOMER_NOTE)).toHaveCount(0);
  await expect(page.getByText(added)).toHaveCount(0);

  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect(await orderEntries(page)).toHaveText([/€9\.52 · Synced$/]);
  await page.getByTestId('orders-panel').getByTestId(/^order-open-/).click();
  await page.getByTestId('order-sheet-receipt').click();
  await expect(page.getByTestId('order-receipt')).toBeVisible();
  await expect(page.getByText(DEMO_CUSTOMER_NOTE)).toHaveCount(0);
  await expect(page.getByText(added)).toHaveCount(0);
});

test('the customer sheet shows a refused note as words, keeps the typed note and adds nothing (#930)', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.addInitScript(key => localStorage.setItem(key, '1'), DEMO_CUSTOMER_NOTE_REFUSED_KEY);
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customers-open').click();
  await page.getByTestId('customers-edit-c1').click();
  const sheet = page.getByTestId('customer-sheet');
  const notes = sheet.getByTestId('customer-sheet-notes').getByTestId(/^customer-sheet-note-cn/);
  const input = sheet.getByTestId('customer-sheet-note-input');
  const error = sheet.getByTestId('customer-sheet-note-error');
  const draft = 'Ask about the grinder service';
  await expect(notes).toHaveText([`Staff note: ${DEMO_CUSTOMER_NOTE}`]);
  await input.fill(draft);
  await sheet.getByTestId('customer-sheet-note-add').click();
  await expect(error).toHaveText("This till's role can't add notes to the store's customers. Ask the store's admin to add the Update customer permission.");
  await expect(error).toHaveAttribute('role', 'alert');
  await expect(notes).toHaveText([`Staff note: ${DEMO_CUSTOMER_NOTE}`]);
  await expect(input).toHaveValue(draft);
});

test("the customer sheet lists the customer's five newest orders, and a tap opens the order's sheet", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  // Ada Lovelace (c1) has seeded order DEMO-000003; a till sale to her adds DEMO-000004, her newest.
  await page.getByTestId('customer-chip').click();
  await page.getByLabel('Search customers').fill('ada');
  await page.getByTestId('customer-picker').getByText('Ada Lovelace', { exact: true }).click();
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect(await orderEntries(page)).toHaveText([/€9\.52 · Synced$/]);
  await page.getByTestId('orders-scope-store').click();

  await page.getByTestId('customers-open').click();
  const sheet = page.getByTestId('customer-sheet');
  const orders = sheet.getByTestId('customer-sheet-orders').getByTestId(/^customer-sheet-order-\d+$/);
  await page.getByTestId('customers-edit-c2').click();
  await expect(sheet.getByTestId('customer-sheet-orders-empty')).toHaveText('No orders yet');
  await expect(orders).toHaveCount(0);
  await page.getByTestId('customer-sheet-close').click();
  await page.getByTestId('customers-edit-c1').click();
  await expect(orders).toHaveText([/^DEMO-000004.*Payment settled€9\.52$/, /^DEMO-000003.*Payment settled€17\.84$/]);
  await expect(sheet.getByTestId('customer-sheet-orders-empty')).toHaveCount(0);
  await expect(sheet.getByLabel('Order DEMO-000004')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('06i-customer-orders-vendurepos.png') });

  await orders.first().click();
  await expect(page.getByTestId('customers-panel')).toHaveCount(0);
  await expect(page.getByTestId('orders-panel')).toBeVisible();
  await expect(page.getByTestId('order-sheet-detail')).toContainText('DEMO-000004');
  await page.getByTestId('order-sheet-close').click();
  await expect(page.getByTestId('order-sheet-detail')).toHaveCount(0);
  await expect(page.getByTestId('orders-panel').locator('[data-testid^="orders-row-"]')).toHaveCount(4);
});

test('The sale\'s customer picker shows v2\'s avatars and a Guest row, and Guest takes the customer off', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customer-chip').click();
  await page.getByLabel('Search customers').fill('ada');
  const picker = page.getByTestId('customer-picker');
  await expect(picker.getByTestId('customer-picker-option-guest')).toBeVisible();
  // avatarInitials('Ada Lovelace') in TallyUI 5.0.0 is 'AL'.
  await expect(picker.getByText('AL', { exact: true })).toBeVisible();
  await picker.getByText('Ada Lovelace', { exact: true }).click();
  await expect(page.getByTestId('sale-customer')).toHaveText('Ada Lovelace');

  await page.getByTestId('customer-chip').click();
  await picker.getByTestId('customer-picker-option-guest').click();
  await expect(page.getByTestId('sale-customer')).toHaveCount(0);
  await expect(page.getByTestId('customer-chip')).toContainText('Guest');
  await expect(picker).toHaveCount(0);
});

test('the Customers panel adds and edits customers on the store; a refused save leaves the row as the store has it', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customers-open').click();
  const sheet = page.getByTestId('customer-sheet');
  const save = page.getByTestId('customer-sheet-save');
  const error = page.getByTestId('customer-sheet-error');
  await page.getByTestId('customers-add').click();
  await expect(sheet.getByText('New customer', { exact: true })).toBeVisible();
  await sheet.getByPlaceholder('First name', { exact: true }).fill('Mary');
  await sheet.getByPlaceholder('Last name', { exact: true }).fill('Anning');
  await sheet.getByPlaceholder('email@example.com', { exact: true }).fill('mary@demo.vendurepos.com');
  await sheet.getByPlaceholder('Phone number', { exact: true }).fill('+44 1297 000000');
  await save.click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('customers-count')).toHaveText('Showing 9 of 9 customers');
  await expect(page.getByTestId('customers-panel').locator('[data-testid^="customers-row-"]').filter({ hasText: 'mary@demo.vendurepos.com' })).toHaveCount(1);

  await page.evaluate(() => {
    const target = window as typeof window & { __releaseCustomerSave: () => void; __restoreCustomerFetch: () => void };
    const originalFetch = window.fetch;
    const gate = new Promise<void>(resolve => { target.__releaseCustomerSave = resolve; });
    target.__restoreCustomerFetch = () => { window.fetch = originalFetch; };
    window.fetch = async (...args) => {
      if (String(args[1]?.body).includes('createCustomer')) await gate;
      return originalFetch(...args);
    };
  });
  await page.getByTestId('customers-add').click();
  await sheet.getByPlaceholder('email@example.com', { exact: true }).fill('hold@demo.vendurepos.com');
  await save.click();
  await expect(page.getByTestId('customer-sheet-close')).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(sheet).toBeVisible();
  await page.evaluate(() => (window as typeof window & { __releaseCustomerSave: () => void }).__releaseCustomerSave());
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('customers-count')).toHaveText('Showing 10 of 10 customers');
  await expect(page.getByTestId('customers-panel').locator('[data-testid^="customers-row-"]').filter({ hasText: 'hold@demo.vendurepos.com' })).toHaveCount(1);
  await page.evaluate(() => (window as typeof window & { __restoreCustomerFetch: () => void }).__restoreCustomerFetch());

  await page.getByTestId('customers-add').click();
  await sheet.getByPlaceholder('email@example.com', { exact: true }).fill('ada@demo.vendurepos.com');
  await save.click();
  await expect(error).toHaveText('The email address is not available.');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByPlaceholder('email@example.com', { exact: true })).toHaveValue('ada@demo.vendurepos.com');
  await page.getByTestId('customer-sheet-close').click();
  await expect(page.getByTestId('customers-count')).toHaveText('Showing 10 of 10 customers');

  await page.getByTestId('customers-edit-c1').click();
  await expect(sheet.getByText('Edit Ada Lovelace', { exact: true })).toBeVisible();
  await expect(sheet.getByPlaceholder('First name', { exact: true })).toHaveValue('Ada');
  await expect(save).toBeDisabled();
  await sheet.getByPlaceholder('Last name', { exact: true }).fill('King');
  await expect(save).toBeEnabled();
  await page.screenshot({ path: test.info().outputPath('06d-customer-edit.png') });
  await save.click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('customers-row-c1')).toContainText('King');
  await page.getByTestId('customers-edit-c1').click();
  await sheet.getByPlaceholder('email@example.com', { exact: true }).fill('mary@demo.vendurepos.com');
  await save.click();
  await expect(error).toHaveText('The email address is not available.');
  await expect(sheet).toBeVisible();
  await expect(sheet.getByPlaceholder('email@example.com', { exact: true })).toHaveValue('mary@demo.vendurepos.com');
  await page.getByTestId('customer-sheet-close').click();
  await expect(page.getByTestId('customers-row-c1')).toContainText('ada@demo.vendurepos.com');

  await page.context().setOffline(true);
  await page.getByTestId('customers-add').click();
  await expect(page.getByTestId('customer-sheet-offline')).toBeVisible();
  await expect(page.getByTestId('customer-sheet-offline')).toHaveText('The till is offline. Customers are saved straight to the store, so connect to add or change one.');
  await sheet.getByPlaceholder('email@example.com', { exact: true }).fill('offline@demo.vendurepos.com');
  await expect(save).toBeDisabled();
  await page.context().setOffline(false);
  await expect(save).toBeEnabled();
  await page.getByTestId('customer-sheet-close').click();
  await page.getByTestId('customers-edit-c1').click();
  await expect(sheet).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, 'TALLY-MUG');
  await expect(page.getByTestId('customers-panel')).toHaveCount(0);
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
});

test("the customer sheet removes one saved address from Vendure after a confirm naming it; offline it can't, and a refused remove leaves it in place", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customers-open').click();
  const sheet = page.getByTestId('customer-sheet');
  const address = page.getByTestId('customer-sheet-address-a6');
  const remove = page.getByTestId('customer-sheet-address-remove-a6');
  const confirm = page.getByTestId('customer-sheet-address-confirm');
  // TallyUI's address editor shows a saved address as one summary line that starts with the street.
  const editorAddress = sheet.getByText(/^353 Volume Way, /);
  await page.getByTestId('customers-edit-c6').click();
  await expect(address).toContainText('Billing and shipping: 353 Volume Way, Stanford');
  await expect(remove).toHaveText('Remove');
  await expect(remove).toHaveAttribute('aria-label', 'Remove 353 Volume Way, Stanford');

  await page.context().setOffline(true);
  await expect(remove).toBeDisabled();
  await expect(page.getByTestId('customer-sheet-offline')).toBeVisible();
  await page.context().setOffline(false);
  await expect(remove).toBeEnabled();

  await page.evaluate(() => {
    const target = window as typeof window & { __restoreAddressFetch: () => void };
    const originalFetch = window.fetch;
    target.__restoreAddressFetch = () => { window.fetch = originalFetch; };
    window.fetch = async (...args) => String(args[1]?.body).includes('deleteCustomerAddress')
      ? new Response(JSON.stringify({ errors: [{ message: 'Address is in use' }] }), { headers: { 'Content-Type': 'application/json' } })
      : originalFetch(...args);
  });
  await remove.click();
  await expect(confirm).toContainText("Remove 353 Volume Way, Stanford from Donald Knuth's account in Vendure?");
  await expect(confirm).toContainText('the customer has no other saved address');
  await expect(page.getByTestId('customer-sheet-address-confirm-remove')).toHaveText('Remove address');
  await expect(page.getByTestId('customer-sheet-address-confirm-keep')).toHaveText('Keep');
  await page.getByTestId('customer-sheet-address-confirm-remove').click();
  await expect(page.getByTestId('customer-sheet-address-error')).toHaveText("The store didn't remove this address, so it is still saved: Address is in use.");
  await expect(address).toBeVisible();
  await page.evaluate(() => (window as typeof window & { __restoreAddressFetch: () => void }).__restoreAddressFetch());

  // TallyUI's own billing-row Remove opens the same confirm, which holds back a pending Save, and Keep leaves the address as it was.
  const phone = sheet.getByPlaceholder('Phone number', { exact: true });
  const phoneBefore = await phone.inputValue();
  await phone.fill(`${phoneBefore}1`);
  await expect(page.getByTestId('customer-sheet-save')).toBeEnabled();
  await sheet.getByTestId('customer-form-addresses-billing-remove').click();
  await expect(confirm).toContainText('Remove 353 Volume Way, Stanford');
  await expect(page.getByTestId('customer-sheet-save')).toBeDisabled();
  await page.getByTestId('customer-sheet-address-confirm-keep').click();
  await expect(editorAddress).toBeVisible();
  await expect(page.getByTestId('customer-sheet-address-unsaved')).toHaveCount(0);
  await phone.fill(phoneBefore);

  await remove.click();
  await page.getByTestId('customer-sheet-address-confirm-remove').click();
  await expect(page.getByTestId('customer-sheet-saved-addresses')).toHaveCount(0);
  // The editor's Add billing button shows only once the address read has answered with no address.
  await expect(sheet.getByTestId('customer-form-addresses-billing-add')).toBeVisible();
  await expect(editorAddress).toHaveCount(0);
  await page.getByTestId('customer-sheet-close').click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('customers-row-c6')).not.toContainText('353 Volume Way');
  await page.getByTestId('customers-edit-c6').click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('customer-form-addresses-billing-add')).toBeVisible();
  await expect(page.getByTestId('customer-sheet-saved-addresses')).toHaveCount(0);
});

test("a role without Delete customer sees no Remove on the customer sheet, as the plugin's till role", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vendurepos.demo.till_role', '1'));
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customers-open').click();
  const sheet = page.getByTestId('customer-sheet');
  await page.getByTestId('customers-edit-c1').click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText(/^12 Engine Row, /)).toBeVisible();
  await expect(page.getByTestId('customer-sheet-saved-addresses')).toHaveCount(0);
  await expect(sheet.locator('[data-testid^="customer-sheet-address-remove-"]')).toHaveCount(0);
});

test("Settings › Product search names the store's custom fields, and the till and the Products panel find products by them", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const search = page.getByRole('searchbox');
  const mug = page.getByTestId('product-tile-Tally Fixture Mug');
  const beans = page.getByTestId('product-tile-Espresso Beans');
  await search.fill('Mug');
  await expect(mug).toBeVisible();
  await search.fill('stoneware');
  await expect(mug).toHaveCount(0);

  await openSettings(page, 'general');
  const product = page.getByTestId('search-fields-product');
  const save = page.getByTestId('search-fields-save');
  const error = page.getByTestId('search-fields-error');
  await product.fill('nosuchfield');
  await save.click();
  await expect(error).toContainText('no custom field named "nosuchfield"');
  await product.fill('tags');
  await save.click();
  await expect(error).toContainText('cannot be searched');
  await product.fill('material');
  await page.getByTestId('search-fields-variant').fill('supplierCode');
  await save.click();
  await expect(page.getByTestId('search-fields-saved')).toBeVisible();
  await page.getByTestId('settings-back').click();

  await search.fill('stoneware');
  await expect(mug).toBeVisible();
  await expect(beans).toHaveCount(0);
  await search.fill('SUP-0002');
  await expect(beans).toBeVisible();
  await page.getByTestId('products-open').click();
  await page.getByTestId('products-search').fill('stoneware');
  const panel = page.getByTestId('products-panel');
  await expect(panel).toContainText('Tally Fixture Mug');
  await expect(panel).not.toContainText('Espresso Beans');
});

test('saving Product search keeps the sale in progress: the cart and the open tender pane', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const total = await page.getByTestId('cart-total').textContent();

  await openSettings(page, 'general');
  await page.getByTestId('search-fields-product').fill('material');
  await page.getByTestId('search-fields-save').click();
  await expect(page.getByTestId('search-fields-saved')).toBeVisible();
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
  await expect(page.getByTestId('cart-total')).toHaveText(total!);

  await checkout(page);
  await expect(page.getByTestId('tender-pane')).toBeVisible();
  await openSettings(page, 'general');
  await page.getByTestId('search-fields-product').fill('');
  await page.getByTestId('search-fields-save').click();
  await expect(page.getByTestId('search-fields-saved')).toBeVisible();
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('tender-pane')).toBeVisible();
  await expect(page.getByTestId('cart-total')).toHaveText(total!);
});

test("the Products panel lists the catalogue's variants with SKU, price and stock, searches them, and a scan closes it and adds", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  // The count is top-level rows: a multi-variant product is one "N variations" row (10.2j), so it counts products.
  await expect(page.getByTestId('products-count')).toHaveText(`Showing 25 of ${CATALOGUE.length} products`);
  const mug = panel.getByTestId(`product-row-${MUG_VARIANT_ID}`);

  await page.getByTestId('products-search').fill('TALLY-MUG');
  await expect(panel.locator('[data-testid^="product-row-"]')).toHaveCount(1);
  await expect(page.getByTestId('products-count')).toHaveText('Showing 1 of 1 product');
  for (const text of ['Tally Fixture Mug', 'TALLY-MUG']) await expect(mug).toContainText(text);
  await expect(mug.getByTestId(`product-price-${MUG_VARIANT_ID}`)).toHaveValue('8.00');
  await expect(mug.getByTestId(`product-stock-${MUG_VARIANT_ID}`)).toHaveValue(String(MUG_SEED_STOCK));

  await page.getByTestId('products-open').click();
  await expect(panel).toHaveCount(0);
  await page.getByTestId('products-open').click();
  await expect(panel).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, 'TALLY-MUG');
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
});

test("the Products refresh beside the count pulls the catalogue again, as v2's 08", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const count = `Showing 25 of ${CATALOGUE.length} products`;
  await expect(page.getByTestId('products-count')).toHaveText(count);
  await page.mouse.move(480, 0); // off the rail, so its tooltip does not cover the search
  await page.screenshot({ path: test.info().outputPath('08i-products-refresh-vendurepos.png') });
  await expect(page.getByTestId('products-refresh')).toHaveAttribute('aria-label', 'Refresh products');
  // Count the catalogue pulls from here on: each opens with the connector's GetProductsMark, and GetProducts follows only on a change.
  await page.evaluate(() => {
    const pass = window.fetch;
    window.productsRequests = 0;
    window.fetch = async (input, init) => {
      if (typeof init?.body === 'string' && init.body.includes('query GetProductsMark(')) window.productsRequests++;
      return pass(input, init);
    };
  });
  await page.getByTestId('products-refresh').click();
  await expect.poll(() => page.evaluate(() => window.productsRequests)).toBeGreaterThanOrEqual(1);
  await expect(page.getByTestId('products-count')).toHaveText(count);
});

test("the Products panel shows each variant's image, stock status and categories, as v2's products table", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  // The mug is past the first page of 25, so it is searched for, then the search is cleared for the shot.
  await page.getByTestId('products-search').fill('TALLY-MUG');
  await expect(panel.getByTestId(`product-image-${MUG_VARIANT_ID}`)).toBeVisible();
  await expect(panel.getByTestId(`product-stock-status-${MUG_VARIANT_ID}`)).toHaveText('In stock');
  await expect(panel.getByTestId(`product-categories-${MUG_VARIANT_ID}`)).not.toHaveText('—');
  await expect(panel.getByTestId(`product-categories-${MUG_VARIANT_ID}`)).toHaveText(/\w/);
  await expect(panel.getByText('Stock status', { exact: true })).toBeVisible();
  await expect(panel.getByText('Categories', { exact: true })).toBeVisible();
  await page.getByTestId('products-search').fill('');
  await expect(page.getByTestId('products-count')).toHaveText(/^Showing 25 of /);
  // The demo-pairs size, as 10e; the PNG is made docs/v2-parity/demo-pairs/08-products-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.screenshot({ path: test.info().outputPath('08-products-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
});

const glyph = (icon: Locator) => icon.locator('path').first().getAttribute('d');

test("the Products panel filters by In Stock and by category, as v2's filter pills", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  // v2's pill glyphs (08-products-wcpos): the shop on In Stock and the folder on Category.
  await expect(panel.getByTestId('filter-chip-inStock').getByTestId('chip-icon-inStock')).toBeVisible();
  await expect(panel.getByTestId('filter-chip-category').getByTestId('chip-icon-category')).toBeVisible();
  expect(await glyph(panel.getByTestId('chip-icon-inStock'))).not.toBe(await glyph(panel.getByTestId('chip-icon-category')));
  await expect(panel.getByTestId('filter-chip-inStock')).toHaveAttribute('aria-pressed', 'false');
  await expect(panel.getByTestId('filter-chip-featured')).toHaveCount(0);
  await page.getByTestId('products-search').fill('TALLY-MUG');
  const stock = panel.getByTestId(`product-stock-${MUG_VARIANT_ID}`);
  await stock.fill('0');
  await stock.press('Enter');
  await expect.poll(async () => (await demoState(page))?.stock[MUG_VARIANT_ID].quantity).toBe(0);
  await expect(panel.getByTestId(`product-stock-status-${MUG_VARIANT_ID}`)).toHaveText('Out of stock');
  await panel.getByTestId('filter-chip-inStock').click();
  await expect(panel.getByTestId(`product-row-${MUG_VARIANT_ID}`)).toHaveCount(0);
  await expect(panel.getByTestId('products-empty')).toHaveText('No products match this search.');
  await panel.getByTestId('filter-chip-inStock').click();
  await expect(panel.getByTestId(`product-row-${MUG_VARIANT_ID}`)).toBeVisible();
  await page.getByTestId('products-search').fill('');
  await panel.getByTestId('filter-chip-category').click();
  await panel.getByTestId('products-category-picker').getByText('Drinkware', { exact: true }).click();
  await expect(panel.getByTestId('products-category-picker')).toHaveCount(0);
  await expect(panel.getByTestId('products-category-chip')).toContainText('Drinkware');
  const pickedIcon = panel.getByTestId('products-category-chip').getByTestId('products-category-chip-icon');
  await expect(pickedIcon).toBeVisible();
  expect(await glyph(pickedIcon)).toBe(await glyph(panel.getByTestId('chip-icon-category')));
  // One top-level row per Drinkware product: Enamel Cup's two variants are one group row (10.2j).
  const n = CATALOGUE.filter(product => product.category === 'Drinkware').length;
  await expect(panel.locator('[data-testid^="product-categories-"]')).toHaveText(Array(n).fill('Drinkware'));
  await expect(panel.getByTestId('products-count')).toHaveText(`Showing ${n} of ${n} products`);
  // The demo-pairs size; the PNG is made docs/v2-parity/demo-pairs/08f-products-filters-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.screenshot({ path: test.info().outputPath('08f-products-filters-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await panel.getByTestId('products-category-chip').getByText('Drinkware', { exact: true }).click();
  await expect(panel.getByTestId('products-category-chip')).toHaveCount(0);
  await expect(panel.getByTestId('products-count')).toHaveText(/^Showing 25 of /);
});

test("the Products panel filters by each public facet, one pill per facet, as v2's Tags and Brands pills", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  const brandId = DEMO_FACETS.find(f => f.code === 'brand')!.id;
  const brand = panel.getByTestId(`products-facet-${brandId}`);
  await expect(brand).toBeVisible();
  await expect(brand).toHaveText('Brand');
  await expect(brand.getByTestId(`products-facet-icon-${brandId}`)).toBeVisible();
  expect(await glyph(brand.getByTestId(`products-facet-icon-${brandId}`))).toBe(await glyph(panel.getByTestId('chip-icon-category')));
  await expect(panel.getByTestId(`products-facet-${DEMO_FACETS.find(f => f.isPrivate)!.id}`)).toHaveCount(0);
  await expect(panel.getByTestId(`products-facet-${DEMO_FACETS.find(f => f.code === 'category')!.id}`)).toHaveCount(0);
  await expect(panel.getByTestId('products-facet-pills')).toHaveCSS('overflow-x', 'auto');
  await brand.click();
  const picker = panel.getByTestId(`products-facet-picker-${brandId}`);
  await expect(picker).toBeVisible();
  await picker.getByText('Tally', { exact: true }).click();
  await expect(picker).toHaveCount(0);
  await expect(brand).toContainText('Brand: Tally');
  await expect(brand.getByTestId(`products-facet-icon-${brandId}`)).toBeVisible();
  expect(await glyph(brand.getByTestId(`products-facet-icon-${brandId}`))).toBe(await glyph(panel.getByTestId('chip-icon-category')));
  const n = CATALOGUE.filter(p => demoBrand(p) === 'Tally').length; // top-level rows: products (10.2j)
  await expect(panel.getByTestId('products-count')).toHaveText(`Showing ${Math.min(n, 25)} of ${n} products`);
  // The demo-pairs size; the PNG is made docs/v2-parity/demo-pairs/08h-products-facets-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.screenshot({ path: test.info().outputPath('08h-products-facets-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await brand.click();
  await expect(brand).toHaveText('Brand');
  await expect(brand.getByTestId(`products-facet-icon-${brandId}`)).toBeVisible();
  await expect(panel.getByTestId('products-count')).toHaveText(/^Showing 25 of /);
});

test("the sell screen filters by each public facet, as v2's Tag and Brand pills, for this session only (1.6c)", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await openAllProducts(page);
  const till = page.getByTestId('till-catalogue');
  const brandId = DEMO_FACETS.find(f => f.code === 'brand')!.id;
  const brand = till.getByTestId(`filter-chip-group-${brandId}`);
  await expect(brand).toHaveText('Brand');
  // v2's pill glyphs (02d): the folder on each facet pill, the shop on In Stock.
  await expect(brand.getByTestId(`chip-icon-group-${brandId}`)).toBeVisible();
  await expect(till.getByTestId('chip-icon-inStock')).toBeVisible();
  await expect(till.getByTestId(`filter-chip-group-${DEMO_FACETS.find(f => f.isPrivate)!.id}`)).toHaveCount(0);
  await expect(till.getByTestId(`filter-chip-group-${DEMO_FACETS.find(f => f.code === 'category')!.id}`)).toHaveCount(0);
  await brand.click();
  await page.getByTestId(`filter-chip-group-${brandId}-6`).click(); // Tally (lib/demo/facets.ts)
  await expect(brand).toHaveText('Tally');
  await expect(brand.getByTestId(`chip-icon-group-${brandId}`)).toBeVisible();
  const tally = CATALOGUE.filter(p => demoBrand(p) === 'Tally').map(p => `product-tile-${p.name}`);
  await expect(till.getByTestId('product-tile-Canvas Apron')).toHaveCount(0);
  await expect.poll(() => till.locator('[data-testid^="product-tile-"]').evaluateAll(tiles => tiles.map(tile => tile.dataset.testid)))
    .toEqual(expect.arrayContaining(tally));
  expect((await till.locator('[data-testid^="product-tile-"]').evaluateAll(tiles => tiles.map(tile => tile.dataset.testid!)))
    .every(id => id.startsWith('product-tile-Tally '))).toBe(true);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.screenshot({ path: test.info().outputPath('1.6c-facet-pills-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await till.getByTestId(`filter-chip-group-${brandId}-remove`).click();
  await expect(brand).toHaveText('Brand');
  await expect(till.getByTestId('product-tile-Canvas Apron')).toBeVisible();
  await page.getByTestId(`filter-chip-group-${brandId}`).click();
  await page.getByTestId(`filter-chip-group-${brandId}-6`).click();
  await expect(till.getByTestId('product-tile-Canvas Apron')).toHaveCount(0);
  // The pick is the session's alone (10.2i): a reload clears it.
  await page.reload();
  await expectSignedIn(page);
  await openAllProducts(page);
  await expect(brand).toHaveText('Brand');
  await expect(till.getByTestId('product-tile-Canvas Apron')).toBeVisible();
  // v2's 02d pair: the Brand pill's picker open (#664).
  await page.setViewportSize({ width: 960, height: 600 });
  await expect(till.locator('[data-testid^="product-tile-"]').first()).toBeInViewport();
  await brand.click();
  const tallyOption = page.getByTestId(`filter-chip-group-${brandId}-6`);
  await expect(tallyOption).toBeVisible();
  // The picker measures itself at opacity 0, then fades in under the pill: wait until it is fully shown.
  await expect.poll(() => tallyOption.evaluate(element => {
    for (let node: Element | null = element; node; node = node.parentElement) if (Number(getComputedStyle(node).opacity) < 1) return false;
    return true;
  })).toBe(true);
  await page.screenshot({ path: test.info().outputPath('02d-sell-tag-filter-vendurepos.png') });
});

test('a till that starts offline still shows its facet pills and the Brands card after one online run', async ({ page }) => {
  const brandId = DEMO_FACETS.find(f => f.code === 'brand')!.id;
  const till = page.getByTestId('till-catalogue');
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect.poll(async () => (await demoState(page))?.orders.length).toBe(4);
  await openAllProducts(page);
  await expect(till.getByTestId(`filter-chip-group-${brandId}`)).toHaveText('Brand');

  await page.evaluate(key => localStorage.setItem(key, '1'), DEMO_FACETS_REFUSED_KEY);
  await page.reload();
  await expectSignedIn(page);
  await expect.poll(() => page.evaluate(() => window.__demoFacetsRefused ?? 0)).toBeGreaterThanOrEqual(1);
  await openAllProducts(page);
  await expect(till.getByTestId(`filter-chip-group-${brandId}`)).toHaveText('Brand');
  await expect(till.getByTestId(`filter-chip-group-${DEMO_FACETS.find(f => f.isPrivate)!.id}`)).toHaveCount(0);
  await page.getByTestId('reports-open').click();
  await page.context().setOffline(true);
  await expect(page.getByTestId('reports-till-only')).toHaveText('This till only, offline');
  await expect(page.getByTestId('card-brands-legend-0')).toContainText('Tally');
  await page.context().setOffline(false);
});

test('with nothing stored, a till that starts with the facet read refused shows no facet pills', async ({ page }) => {
  const brandId = DEMO_FACETS.find(f => f.code === 'brand')!.id;
  const till = page.getByTestId('till-catalogue');
  await page.addInitScript(key => localStorage.setItem(key, '1'), DEMO_FACETS_REFUSED_KEY);
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await openAllProducts(page);
  await expect.poll(() => page.evaluate(() => window.__demoFacetsRefused ?? 0)).toBeGreaterThanOrEqual(1);
  await expect(till.locator('[data-testid^="product-tile-"]').first()).toBeVisible();
  await expect(till.getByTestId(`filter-chip-group-${brandId}`)).toHaveCount(0);
});

test("the Products panel sorts by its headers, across every page, as v2's products table", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  const rows = panel.locator('[data-testid^="product-row-"]');
  const variants = CATALOGUE.flatMap(p => p.variants).sort((a, b) => a.priceMinor - b.priceMinor);
  const cheapestSku = variants[0].sku;
  const dearestSku = variants[variants.length - 1].sku;
  await expect(panel.getByTestId('products-count')).toHaveText(`Showing 25 of ${CATALOGUE.length} products`);
  const unsortedFirst = await rows.first().getAttribute('data-testid');
  await panel.getByTestId('product-table-sort-price').click();
  await expect(rows.first()).toContainText(cheapestSku);
  // TallyUI 6.25.0: a sorted header shows a chevron in product-table-sort-<column>-<asc|desc>, not a ▲/▼ in its text.
  await expect(panel.getByTestId('product-table-sort-price-asc')).toBeVisible();
  await expect(panel.getByTestId('products-count')).toHaveText(/^Showing 25 of /);
  await panel.getByTestId('product-table-sort-price').click();
  // The dearest variant's product has two variants, so its group row leads (10.2j); opened, the dearest variant is its first row.
  const dearestProductId = String(CATALOGUE.findIndex(p => p.variants.some(v => v.sku === dearestSku)) + 1);
  await expect(rows.first()).toHaveAttribute('data-testid', `product-row-group-${dearestProductId}`);
  await panel.getByTestId(`product-variations-${dearestProductId}`).click();
  await expect(rows.nth(1)).toContainText(dearestSku);
  await panel.getByTestId(`product-variations-${dearestProductId}`).click();
  await expect(panel.getByTestId('product-table-sort-price-desc')).toBeVisible();
  await page.setViewportSize({ width: 960, height: 600 });
  await page.screenshot({ path: test.info().outputPath('08g-products-header-sort-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await panel.getByTestId('product-table-sort-price').click();
  await expect(rows.first()).toHaveAttribute('data-testid', unsortedFirst ?? '');
  await expect(panel.getByTestId('product-table-sort-price-asc')).toHaveCount(0);
  await expect(panel.getByTestId('product-table-sort-price-desc')).toHaveCount(0);
  await panel.getByTestId('product-table-sort-name').click();
  await expect(panel.getByTestId('product-table-sort-name-asc')).toBeVisible();
  // The alphabetically last product is the last unsorted row, beyond the first 25: Name ▼ brings it to the top.
  const lastByName = [...CATALOGUE].sort((a, b) => a.name.localeCompare(b.name)).at(-1)!.name;
  await panel.getByTestId('product-table-sort-name').click();
  await expect(panel.getByTestId('product-table-sort-name-desc')).toBeVisible();
  await expect(rows.first()).toContainText(lastByName);
});

test("the Products panel edits the mug's price and stock inline, and the sell screen sells it at the new price", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  await page.getByTestId('products-search').fill('TALLY-MUG');
  const price = panel.getByTestId(`product-price-${MUG_VARIANT_ID}`);
  const stock = panel.getByTestId(`product-stock-${MUG_VARIANT_ID}`);

  await expect(price).toHaveValue('8.00');
  await price.fill('abc');
  await price.press('Tab');
  await expect(page.getByTestId('products-save-error')).toHaveText('Enter a price such as 9.50.');
  await expect(price).toHaveValue('8.00');

  await price.fill('9.50');
  await price.press('Tab');
  await stock.fill('12');
  await stock.press('Enter');
  await expect.poll(async () => (await demoState(page))?.stock[MUG_VARIANT_ID].quantity).toBe(12);
  await expect(price).toHaveValue('9.50');
  await expect(stock).toHaveValue('12');
  await expect(page.getByTestId('products-save-error')).toHaveCount(0);

  await page.getByTestId('products-open').click();
  await expect(page.getByTestId('product-tile-Tally Fixture Mug')).toContainText('€9.50');
});

test('a scan with the focus in a stock quantity never becomes the stock count (#1232)', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  await page.getByTestId('products-search').fill('TALLY-MUG');
  const stock = panel.getByTestId(`product-stock-${MUG_VARIANT_ID}`);
  await stock.focus();
  await wedgeScan(page, '40063813');
  await expect(page.getByTestId('scan-not-found')).toBeVisible();
  await expect(panel).toHaveCount(0);

  await page.getByTestId('products-open').click();
  await page.getByTestId('products-search').fill('TALLY-MUG');
  await expect(stock).toHaveValue(String(MUG_SEED_STOCK));
  expect(await mugStock(page)).toBe(MUG_SEED_STOCK);
});

/** Opens the Products panel on the mug and returns the panel with its stock and price fields. */
async function mugInProducts(page: Page) {
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  await page.getByTestId('products-search').fill('TALLY-MUG');
  const stock = panel.getByTestId(`product-stock-${MUG_VARIANT_ID}`);
  await expect(stock).toBeVisible();
  return { panel, stock, price: panel.getByTestId(`product-price-${MUG_VARIANT_ID}`) };
}

async function demoTill(page: Page) {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
}

test('a scan ending in Tab with the focus in a stock quantity or a price changes neither (#1244)', async ({ page }) => {
  await demoTill(page);
  for (const end of [['Tab'], ['Tab', 'Enter']]) {
    const { panel, stock } = await mugInProducts(page);
    await stock.focus();
    await wedgeScan(page, '40063813', end);
    await expect(page.getByTestId('scan-not-found')).toBeVisible();
    await expect(panel).toHaveCount(0);
    await mugInProducts(page);
    await expect(stock).toHaveValue(String(MUG_SEED_STOCK));
    expect(await mugStock(page)).toBe(MUG_SEED_STOCK);
    await page.getByTestId('products-open').click();
    await expect(panel).toHaveCount(0);
  }

  const { panel, price } = await mugInProducts(page);
  await price.focus();
  await wedgeScan(page, '40063813', ['Tab']);
  await expect(page.getByTestId('scan-not-found')).toBeVisible();
  await expect(panel).toHaveCount(0);
  await mugInProducts(page);
  await expect(price).toHaveValue('8.00');
});

test('a digit typed into a stock quantity just before the focus leaves is saved with the rest (#1244)', async ({ page }) => {
  await demoTill(page);
  const { stock } = await mugInProducts(page);
  await stock.fill('1');
  // One synchronous step, so the focus leaves while the listener still holds the 2.
  await page.evaluate((id) => {
    const field = document.querySelector<HTMLInputElement>(`[data-testid="${id}"]`)!;
    field.setSelectionRange(field.value.length, field.value.length);
    const typed = field.dispatchEvent(new KeyboardEvent('keydown', { key: '2', bubbles: true, cancelable: true }));
    if (typed) document.execCommand('insertText', false, '2');
    document.querySelector<HTMLElement>('[data-testid="products-search"]')!.focus();
  }, `product-stock-${MUG_VARIANT_ID}`);
  await expect.poll(() => mugStock(page)).toBe(12);
  await expect(stock).toHaveValue('12');
  await expect(page.getByTestId('products-save-error')).toHaveCount(0);
});

test('a scan whose focus leaves a stock quantity halfway never becomes the stock count (#1244)', async ({ page }) => {
  await demoTill(page);
  const { panel, stock } = await mugInProducts(page);
  await crossingKeys(page, [
    { on: `product-stock-${MUG_VARIANT_ID}`, keys: [...'4006'] },
    { on: 'products-refresh', keys: [...'3813', 'Enter'] },
  ], 'products-panel');
  await expect(page.getByTestId('scan-not-found')).toBeVisible();
  await expect(panel).toHaveCount(0);
  await mugInProducts(page);
  await expect(stock).toHaveValue(String(MUG_SEED_STOCK));
  expect(await mugStock(page)).toBe(MUG_SEED_STOCK);
});

test('the Products panel edits one variant of a multi-variant product, and its sibling keeps its price and stock', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  await page.getByTestId('products-search').fill('Espresso Beans');
  // One "2 variations" group row (10.2j); opened, its two variant rows follow it.
  await expect(panel.locator('[data-testid^="product-row-"]')).toHaveCount(1);
  await panel.getByTestId(`product-variations-${CATALOGUE.findIndex(p => p.name === 'Espresso Beans') + 1}`).click();
  await expect(panel.locator('[data-testid^="product-row-"]')).toHaveCount(3);
  // lib/demo/store.ts assigns variant ids sequentially across the catalogue, starting at 1.
  const variants = CATALOGUE.flatMap(product => product.variants);
  const [smallId, largeId] = ['ESP-250', 'ESP-1000'].map(sku => String(variants.findIndex(variant => variant.sku === sku) + 1));
  for (const id of [smallId, largeId]) {
    const row = panel.getByTestId(`product-row-${id}`);
    await expect(row.getByTestId(`product-price-${id}`)).toBeVisible();
    await expect(row.getByTestId(`product-stock-${id}`)).toBeVisible();
  }
  const price = panel.getByTestId(`product-price-${largeId}`);
  const stock = panel.getByTestId(`product-stock-${largeId}`);
  await price.fill('31.50');
  await price.press('Tab');
  await stock.fill('7');
  await stock.press('Enter');
  await expect.poll(async () => (await demoState(page))?.stock[largeId].quantity).toBe(7);
  await expect(price).toHaveValue('31.50');
  await expect(stock).toHaveValue('7');
  await expect(panel.getByTestId(`product-price-${smallId}`)).toHaveValue('8.99');
  await expect(panel.getByTestId(`product-stock-${smallId}`)).toHaveValue('20');
  await expect(page.getByTestId('products-save-error')).toHaveCount(0);
  // The demo-pairs size, as 10e; the PNG is made docs/v2-parity/demo-pairs/08e-products-variant-edit-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.screenshot({ path: test.info().outputPath('08e-products-variant-edit-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await page.getByTestId('products-open').click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId('cart')).toBeVisible();
});

/**
 * Opens the edit sheet's regular price keypad and waits for its store read. TallyUI takes keys during that read; it
 * refuses them, and closes the keypad, when the field is idle or its change was already sent.
 */
async function openSheetPrice(page: Page) {
  const keypad = page.getByTestId('product-edit-basePrice-panel');
  await expect(async () => {
    if ((await keypad.count()) === 0) await page.getByTestId('product-edit-basePrice').click({ timeout: 2_000 });
    await expect(keypad).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 15_000 });
  await expect(page.getByTestId('product-edit-sheet').getByTestId('product-edit-busy')).toHaveCount(0);
  return keypad;
}

/** Types a regular price into the edit sheet's keypad at human speed, and commits it. */
async function typeSheetPrice(page: Page, price: string) {
  const keypad = await openSheetPrice(page);
  await page.keyboard.type(price, { delay: 60 });
  await expect(page.getByTestId('product-edit-basePrice-value')).toHaveText(price);
  await page.getByTestId('product-edit-basePrice-done').click();
  await expect(keypad).toHaveCount(0);
}

test("a scan with the edit sheet's price keypad open adds the item and changes no price", async ({ page }) => {
  await demoTill(page);
  const mugPrice = async () => (await demoState(page))?.variants?.[MUG_VARIANT_ID]?.price;
  const openMugPrice = async () => {
    const { panel } = await mugInProducts(page);
    await panel.getByTestId(`product-edit-${MUG_VARIANT_ID}`).click();
    const keypad = await openSheetPrice(page);
    // The keypad shows the price just read from the store.
    await expect(page.getByTestId('product-edit-basePrice-value')).toHaveText('8.00');
    return [keypad, page.getByTestId('product-edit-sheet'), panel];
  };
  const covers = await openMugPrice();
  await wedgeScan(page, 'TALLY-MUG');
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  for (const cover of covers) await expect(cover).toHaveCount(0);
  expect(await mugPrice()).toBeUndefined();

  await openMugPrice();
  await wedgeScan(page, '400638133393');
  await expect(page.getByTestId('scan-not-found')).toBeVisible();
  for (const cover of covers) await expect(cover).toHaveCount(0);
  expect(await mugPrice()).toBeUndefined();
});

test('the Products panel row chevron opens the product edit sheet: rename and reprice the mug, and the till re-pulls it (10.2n)', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  await page.getByTestId('products-search').fill('TALLY-MUG');
  const mugProductId = String(CATALOGUE.findIndex(p => p.name === 'Tally Fixture Mug') + 1);
  await panel.getByTestId(`product-edit-${MUG_VARIANT_ID}`).click();
  const sheet = page.getByTestId('product-edit-sheet');
  const name = sheet.getByTestId('product-edit-sheet-input-name');
  await expect(name).toHaveValue('Tally Fixture Mug');
  await name.fill('Tally Studio Mug');
  await sheet.getByTestId('product-edit-sheet-save-name').click();
  await expect.poll(async () => (await demoState(page))?.products?.[mugProductId]?.name).toBe('Tally Studio Mug');
  await expect(sheet).toContainText('Edit Tally Studio Mug');

  const price = sheet.getByTestId('product-edit-basePrice');
  await expect(price).toHaveText('€8.00');
  await typeSheetPrice(page, '9.25');
  await expect.poll(async () => (await demoState(page))?.variants?.[MUG_VARIANT_ID]?.price).toBe(925);
  await expect(price).toHaveText('€9.25');
  // The demo-pairs size, as 10e; the PNG is made docs/v2-parity/demo-pairs/08k-product-edit-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.screenshot({ path: test.info().outputPath('08k-product-edit-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);

  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(panel.getByTestId(`product-row-${MUG_VARIANT_ID}`)).toContainText('Tally Studio Mug');
  await expect(panel.getByTestId(`product-price-${MUG_VARIANT_ID}`)).toHaveValue('9.25');
  await page.getByTestId('products-open').click();
  await expect(page.getByTestId('product-tile-Tally Studio Mug')).toContainText('€9.25');
});

test("a variant row's chevron edits that variant's price, and the product's group row keeps the price read-only (10.2n)", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  await page.getByTestId('products-search').fill('Espresso Beans');
  const productId = String(CATALOGUE.findIndex(product => product.name === 'Espresso Beans') + 1);
  const variants = CATALOGUE.flatMap(product => product.variants);
  const [smallId, largeId] = ['ESP-250', 'ESP-1000'].map(sku => String(variants.findIndex(variant => variant.sku === sku) + 1));
  await panel.getByTestId(`product-variations-${productId}`).click();
  await panel.getByTestId(`product-edit-${largeId}`).click();
  const sheet = page.getByTestId('product-edit-sheet');
  const price = sheet.getByTestId('product-edit-basePrice');
  await expect(price).toHaveText('€29.99');
  await typeSheetPrice(page, '31.75');
  await expect.poll(async () => (await demoState(page))?.variants?.[largeId]?.price).toBe(3175);
  expect((await demoState(page))?.variants?.[smallId]?.price).toBeUndefined();
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(sheet).toHaveCount(0);
  await expect(panel.getByTestId(`product-price-${largeId}`)).toHaveValue('31.75');
  await expect(panel.getByTestId(`product-price-${smallId}`)).toHaveValue('8.99');

  await panel.getByTestId(`product-edit-group-${productId}`).click();
  await expect(sheet.getByTestId('product-edit-sheet-input-name')).toHaveValue('Espresso Beans');
  await expect(sheet.getByTestId('product-edit-locked').first()).toBeVisible();
  await expect(sheet.getByTestId('product-edit-basePrice')).toHaveCount(0);
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
});

test('a lone variant row of a multi-variant product also opens its product sheet: rename it there (#883)', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  const productId = String(CATALOGUE.findIndex(product => product.name === 'Espresso Beans') + 1);
  const variants = CATALOGUE.flatMap(product => product.variants);
  const largeId = String(variants.findIndex(variant => variant.sku === 'ESP-1000') + 1);
  await page.getByTestId('products-search').fill('ESP-1000');
  await expect(panel.getByTestId(`product-variations-${productId}`)).toHaveCount(0);
  await expect(panel.getByTestId(`product-edit-${largeId}`)).toBeVisible();
  await expect(panel.getByTestId(`product-edit-product-${largeId}`)).toBeVisible();
  await panel.getByTestId(`product-edit-product-${largeId}`).click();
  const sheet = page.getByTestId('product-edit-sheet');
  const name = sheet.getByTestId('product-edit-sheet-input-name');
  await expect(name).toHaveValue('Espresso Beans');
  await expect(sheet.getByTestId('product-edit-basePrice')).toHaveCount(0);
  await name.fill('Espresso Beans Dark');
  await sheet.getByTestId('product-edit-sheet-save-name').click();
  await expect.poll(async () => (await demoState(page))?.products?.[productId]?.name).toBe('Espresso Beans Dark');
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
  await panel.getByTestId(`product-edit-${largeId}`).click();
  await expect(name).toHaveCount(0);
  await expect(sheet.getByTestId('product-edit-basePrice')).toBeVisible();
  await sheet.getByRole('button', { name: 'Close', exact: true }).click();
});

test('a till whose role cannot edit the catalogue gets no product edit chevron (10.2n)', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vendurepos.demo.catalogue_readonly', '1'));
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  await page.getByTestId('products-search').fill('TALLY-MUG');
  await expect(panel.getByTestId(`product-row-${MUG_VARIANT_ID}`)).toBeVisible();
  // The chevron appears only after two async reads; wait so the absence below is not vacuous.
  await page.waitForTimeout(1500);
  await expect(panel.locator('[data-testid^="product-edit-"]')).toHaveCount(0);
  await expect(panel.getByTestId(`product-price-${MUG_VARIANT_ID}`)).toHaveCount(0);
});

test("the Products panel groups a multi-variant product under one 'N variations' row that opens to its variants, as v2's products table", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  const rows = panel.locator('[data-testid^="product-row-"]');
  await page.getByTestId('products-search').fill('Espresso Beans');
  // lib/demo/store.ts: a product's id is its CATALOGUE index + 1, and variant ids run sequentially across the catalogue from 1.
  const beans = CATALOGUE.find(p => p.name === 'Espresso Beans')!;
  const productId = String(CATALOGUE.indexOf(beans) + 1);
  const variantIds = beans.variants.map(v => String(CATALOGUE.flatMap(p => p.variants).indexOf(v) + 1));
  // The range runs from the cheapest variant's price to the dearest's: ESP-250 at 899 and ESP-1000 at 2999 minor units, €8.99 – €29.99.
  const minor = beans.variants.map(v => v.priceMinor);
  const euro = (n: number) => `€${(n / 100).toFixed(2)}`;
  const group = panel.getByTestId(`product-row-group-${productId}`);
  await expect(rows).toHaveCount(1);
  await expect(group).toContainText('Espresso Beans');
  await expect(group).toContainText(`${euro(Math.min(...minor))} – ${euro(Math.max(...minor))}`);
  const toggle = panel.getByTestId(`product-variations-${productId}`);
  await expect(toggle).toHaveText(`${beans.variants.length} variations ›`);
  await expect(toggle).toHaveAccessibleName('Show variations of Espresso Beans');
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  for (const id of variantIds) await expect(panel.getByTestId(`product-row-${id}`)).toHaveCount(0);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toHaveText(`${beans.variants.length} variations ⌄`);
  await expect(rows).toHaveCount(1 + variantIds.length);
  for (const [i, id] of variantIds.entries()) {
    await expect(panel.getByTestId(`product-row-${id}`).getByTestId(`product-price-${id}`)).toHaveValue((minor[i] / 100).toFixed(2));
  }
  // The demo-pairs size, as 10e; the PNG is made docs/v2-parity/demo-pairs/08j-products-variations-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  // CHECKLIST 10.2l: at this size the range once wrapped to "€8.99 –" over "€29.99" (v2's 08 wraps too); we keep it on one line.
  // One line is a box under 1.5 line heights (two would be 2); RN-web may leave line-height `normal`, then 1.5 × the font size stands in.
  const range = panel.getByTestId(`product-price-range-${productId}`);
  const lineHeight = await range.evaluate(el => {
    const style = getComputedStyle(el);
    return style.lineHeight === 'normal' ? 1.5 * parseFloat(style.fontSize) : parseFloat(style.lineHeight);
  });
  expect((await range.boundingBox())!.height).toBeLessThan(1.5 * lineHeight);
  await page.screenshot({ path: test.info().outputPath('08j-products-variations-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);

  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  for (const id of variantIds) await expect(panel.getByTestId(`product-row-${id}`)).toHaveCount(0);
  // Cleared, the count is top-level rows: one per CATALOGUE product (30), the page is 25.
  await page.getByTestId('products-search').fill('');
  await expect(panel.getByTestId('products-count')).toHaveText(`Showing ${Math.min(25, CATALOGUE.length)} of ${CATALOGUE.length} products`);
});

test("the Products panel shows a grouped product's option summary under its name, as v2's products table", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('products-open').click();
  const panel = page.getByTestId('products-panel');
  // lib/demo/store.ts: a product's id is its CATALOGUE index + 1. One line per option group, in the group order.
  const lines = (name: string) => panel.getByTestId(`product-options-${CATALOGUE.findIndex(p => p.name === name) + 1}`).locator(':scope > *');
  await page.getByTestId('products-search').fill('Tally T-Shirt');
  await expect(lines('Tally T-Shirt')).toHaveText(['Size: S, M, L', 'Colour: Black, White']);
  await page.getByTestId('products-search').fill('Espresso Beans');
  await expect(lines('Espresso Beans')).toHaveText(['Size: 250 g, 1 kg']);
  // A plain row has no summary: a single-variant product, or a T-shirt variant an exact SKU search leaves alone (it still carries the product's summary).
  for (const term of ['TALLY-MUG', 'TEE-S-BLK']) {
    await page.getByTestId('products-search').fill(term);
    await expect(panel.locator('[data-testid^="product-row-"]')).toHaveCount(1);
    await expect(panel.locator('[data-testid^="product-row-group-"]')).toHaveCount(0);
    await expect(panel.locator('[data-testid^="product-options-"]')).toHaveCount(0);
  }
});

test("Store health shows Ready to sell, nothing waiting, the products on this device and the store's totals, and a scan closes it and adds", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-panel')).toBeVisible();
  await expect(page.getByTestId('nav-item-health-badge')).toHaveCount(0);
  await expect(page.getByTestId('store-health-storage')).toHaveText(/^\d+(\.\d)? (B|KB|MB|GB)$/);
  await expect(page.getByTestId('store-health-stuck-orders')).toHaveCount(0);
  await expect(page.getByTestId('store-health-ready')).toHaveText('✓ Ready to sell');
  await expect(page.getByTestId('store-health-waiting')).toHaveText('0');
  await expect(page.getByTestId('store-health-count-products')).toHaveText(String(CATALOGUE.length));
  // The simulated store's own totals (lib/demo/store.ts), fresh demo: every product, the seeded orders.
  const demoStore = new DemoStore();
  await expect(page.getByTestId('store-health-server-products')).toHaveText(String(demoStore.products().length));
  await expect(page.getByTestId('store-health-server-orders')).toHaveText(String(demoStore.orderSummaries().length));
  await expect(page.getByTestId('store-health-coverage-products')).toHaveAttribute('aria-valuenow', '100');
  await expect(page.getByTestId('store-health-count-variants')).toHaveText(String(CATALOGUE.flatMap(product => product.variants).length));
  await expect(page.getByTestId('store-health-server-variants')).toHaveText(String(demoStore.products().flatMap(product => product.variants).length));
  await expect(page.getByTestId('store-health-coverage-variants')).toHaveAttribute('aria-valuenow', '100');
  await page.mouse.move(480, 0);
  // 10.3m: each collection's size, measured when the panel opens; variants live in their product's document.
  await expect(page.getByTestId('store-health-size-products')).toHaveText(/^≈ \d+ (B|KB|MB)$/);
  await expect(page.getByTestId('store-health-size-variants')).toHaveText('in Products');
  for (const key of ['orders', 'refunds', 'parked', 'closures']) {
    await expect(page.getByTestId(`store-health-size-${key}`)).toHaveText(/^(0 B|≈ \d+ (B|KB|MB))$/);
  }
  await page.screenshot({ path: test.info().outputPath('13m-store-health-size-vendurepos.png') });
  await page.screenshot({ path: test.info().outputPath('13l-store-health-variants-vendurepos.png') });
  await expect(page.getByTestId('store-health-server-refunds')).toHaveText('—');
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-panel')).toHaveCount(0);
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-panel')).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, 'TALLY-MUG');
  await expect(page.getByTestId('store-health-panel')).toHaveCount(0);
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
});

test('Store health checks everything now, and Clear & re-download empties and refills the products and the till still sells', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-panel')).toBeVisible();
  await expect(page.getByTestId('store-health-ready')).toHaveText('✓ Ready to sell');
  const checkNow = page.getByTestId('store-health-check-now');
  await checkNow.click();
  await expect(checkNow).toHaveText('Check everything now');
  await expect(checkNow).toBeEnabled();
  const redownload = page.getByTestId('store-health-redownload');
  const confirm = page.getByTestId('store-health-redownload-confirm');
  await expect(page.getByTestId('store-health-size-products')).toHaveText(/^≈ \d+ (B|KB|MB)$/);
  const sizeBefore = await page.getByTestId('store-health-size-products').innerText();
  await redownload.click();
  await expect(confirm).toBeVisible();
  await expect(confirm).toContainText(`${CATALOGUE.length} products are removed`);
  await page.getByTestId('store-health-redownload-cancel').click();
  await expect(confirm).toHaveCount(0);
  // Cancel starts nothing: sampled for a second, the button never reads Re-downloading….
  const words: (string | null)[] = [];
  await expect.poll(async () => words.push(await redownload.textContent()), { intervals: [50] }).toBeGreaterThanOrEqual(20);
  expect([...new Set(words)]).toEqual(['Clear & re-download']);
  await redownload.click();
  await page.getByTestId('store-health-redownload-yes').click();
  // The button returns only on the restarted sync's first pull, so the count and Ready below are the refilled ones.
  await expect(redownload).toHaveText('Clear & re-download');
  await expect(page.getByTestId('store-health-count-products')).toHaveText(String(CATALOGUE.length));
  // 10.3m: measured again on the refilled catalogue, not the empty one.
  await expect(page.getByTestId('store-health-size-products')).toHaveText(sizeBefore);
  await expect(page.getByTestId('store-health-ready')).toHaveText('✓ Ready to sell');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, 'TALLY-MUG');
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
});

test("Store health › Sync cadence keeps this till's choice, and Custom clamps to TallyUI's limits", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('sync-cadence-standard')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('sync-cadence-standard-summary')).toHaveText('Every 60 s, up to 100 records a check, 60 checks an hour');
  await page.getByTestId('sync-cadence-eco').click();
  await expect(page.getByTestId('sync-cadence-eco')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('sync-cadence-standard')).toHaveAttribute('aria-checked', 'false');
  await page.reload();
  await expectSignedIn(page);
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('sync-cadence-eco')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('sync-cadence-custom').click();
  await page.getByTestId('sync-cadence-custom-seconds').fill('2');
  await page.getByTestId('sync-cadence-custom-records').fill('500');
  await page.getByTestId('sync-cadence-custom-save').click();
  await expect(page.getByTestId('sync-cadence-custom-summary')).toHaveText('Every 5 s, 100 records a check, 720 checks an hour');
  await expect(page.getByTestId('sync-cadence-custom')).toHaveAttribute('aria-checked', 'true');
  await page.setViewportSize({ width: 960, height: 600 });
  await page.getByTestId('sync-cadence').scrollIntoViewIfNeeded();
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('13j-store-health-sync-cadence-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await page.getByTestId('sync-cadence-standard').click();
  await page.reload();
  await expectSignedIn(page);
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('sync-cadence-standard')).toHaveAttribute('aria-checked', 'true');
});

test('Notifications at the foot of the rail shows the empty state and closes', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('notifications-open').click();
  await expect(page.getByTestId('notifications-sheet')).toBeVisible();
  await expect(page.getByTestId('notifications-empty')).toContainText('No notifications');
  await expect(page.getByTestId('notifications-empty')).toContainText('Plugin updates and notices about VendurePOS arrive here.');
  await expect(page.getByTestId('notifications-about')).toHaveAttribute('href', 'https://vendurepos.com/docs/notifications');
  await expect(page.getByTestId('notifications-about')).toHaveText('About notifications');
  await page.getByTestId('notifications-close').click();
  await expect(page.getByTestId('notifications-sheet')).toHaveCount(0);
});

test("a store on an older plugin names refunds in the bell's plugin-update notice, as v2's notifications", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vendurepos.demo.info_no_refund', '1'));
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('notifications-open').click();
  await expect(page.getByTestId('notification-plugin-update')).toContainText('so refunds are held back.');
  await page.screenshot({ path: test.info().outputPath('13j-notifications-plugin-update-vendurepos.png') });
});

test("the demo opens a seeded order and the till's own sale from the Orders panel", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await page.getByTestId('orders-open').click();
  await (await storeRows(page)).filter({ hasText: 'DEMO-000002' }).click();
  const detail = page.getByTestId('order-sheet-detail');
  await expect(detail).toContainText('DEMO-000002');
  await expect(detail).toContainText('€23.52');
  for (const sku of ['ESP-250', 'FIL-500']) {
    const product = CATALOGUE.find(product => product.variants.some(variant => variant.sku === sku))!;
    await expect(detail).toContainText(product.name);
  }
  await expect(detail).toContainText('€23.52 · Settled');
  await expect(page.getByTestId('refund-start')).toBeVisible();
  await page.getByTestId('order-sheet-close').click();
  for (const id of ['3', '2', '1']) await expect(page.getByTestId(`orders-row-${id}`)).toBeVisible();
  await page.getByTestId('orders-open').click();

  const mug = CATALOGUE.find(product => product.variants.some(variant => variant.sku === 'TALLY-MUG'))!;
  await (await productTile(page, mug.name)).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect(await orderEntries(page)).toHaveText([/€9\.52 · Synced$/]);
  await page.getByTestId('orders-panel').getByTestId(/^order-open-/).click();
  await expect(detail).toContainText('Cash €9.52 · Settled');
  await expect(page.getByTestId('order-sheet-payment-paid')).toContainText('€9.52');
  await expect(page.getByTestId('order-sheet-payment-remaining')).toContainText('€0.00');
  await expect(detail).toContainText(mug.name);
  await page.screenshot({ path: test.info().outputPath('07j-order-payment-vendurepos.png') });
});

test("the order sheet ends in a JSON tab, as v2's order dialog (7.5)", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('orders-open').click();
  await (await storeRows(page)).filter({ hasText: 'DEMO-000002' }).click();
  const viewTab = page.getByTestId('order-sheet-tabs-tab-view');
  const jsonTab = page.getByTestId('order-sheet-tabs-tab-json');
  const detail = page.getByTestId('order-sheet-detail');
  const json = page.getByTestId('order-sheet-tabs-json');
  await expect(viewTab).toBeVisible();
  await expect(jsonTab).toBeVisible();
  await expect(detail).toBeVisible();
  await expect(detail).toContainText('DEMO-000002');
  await expect(json).toBeHidden();

  await jsonTab.click();
  await expect(json).toBeVisible();
  await expect(json).toContainText('DEMO-000002');
  await expect(page.getByTestId('order-sheet-tabs-json-copy-root')).toBeVisible();
  await expect(detail).toBeHidden();
  await page.screenshot({ path: test.info().outputPath('07k-order-json-vendurepos.png') });

  await viewTab.click();
  await expect(detail).toBeVisible();
  await expect(detail).toContainText('DEMO-000002');
  await expect(json).toBeHidden();
  await page.getByTestId('order-sheet-close').click();
  await expect(detail).toHaveCount(0);
});

test("the order sheet shows Vendure's state, and a storefront order's fulfilment; a till order lists none", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await page.getByTestId('orders-open').click();
  await (await storeRows(page)).filter({ hasText: 'DEMO-000001' }).click();
  await expect(page.getByTestId('order-sheet-state')).toHaveText('● Shipped');
  await expect(page.getByTestId('order-sheet-fulfilment-f1')).toHaveText('Fulfilment: Courier · Shipped · Tracking DEMO-TRACK-0001');
  await expect(page.getByTestId('refund-start')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('07i-order-fulfilment-vendurepos.png') });
  await page.getByTestId('order-sheet-close').click();

  await (await storeRows(page)).filter({ hasText: 'DEMO-000002' }).click();
  await expect(page.getByTestId('order-sheet-state')).toHaveText('● Payment settled');
  await expect(page.getByTestId('order-sheet-fulfilments')).toHaveCount(0);
});

test("the order sheet shows the order's notes, a private one as Staff note, never on its receipt or a print, as v2's order notes", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('orders-open').click();
  await (await storeRows(page)).filter({ hasText: 'DEMO-000002' }).click();
  const notes = page.getByTestId('order-sheet-notes');
  await expect(notes.getByTestId(/^order-sheet-order-note-/)).toHaveText([`Note: ${DEMO_PUBLIC_NOTE}`, `Staff note: ${DEMO_STAFF_NOTE}`]);
  await expect(notes).toHaveAttribute('data-print', 'hide');
  await page.screenshot({ path: test.info().outputPath('07f-order-notes-vendurepos.png') });
  await page.getByTestId('order-sheet-receipt').click();
  await expect(page.getByTestId('order-receipt')).toBeVisible();
  await expect(page.getByText(DEMO_STAFF_NOTE)).toHaveCount(0);
  await expect(page.getByText(DEMO_PUBLIC_NOTE)).toHaveCount(0);
});

test("the order details show the store's own order fields, and Sync reads the order again", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.evaluate(() => {
    const pass = window.fetch;
    window.orderRequestBodies = [];
    window.fetch = async (input, init) => {
      if (typeof init?.body === 'string') window.orderRequestBodies.push(init.body);
      return pass(input, init);
    };
  });
  const reads = () => page.evaluate(() => ['Order', 'OrderNotes', 'OrderCustomFields'].map(name =>
    window.orderRequestBodies.filter(body => body.includes(`query ${name}(`)).length));
  await page.getByTestId('orders-open').click();
  await (await storeRows(page)).filter({ hasText: 'DEMO-000002' }).click();
  const fields = page.getByTestId('order-sheet-fields');
  await expect(fields).toHaveText('PO number: PO-2041');
  const sync = page.getByTestId('order-detail-sync');
  await expect(sync).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('07n-order-fields-sync-vendurepos.png') });
  const before = await reads();
  await sync.click();
  await expect.poll(reads).toEqual(before.map(count => count + 1));
  await expect(sync).toBeEnabled();
  await expect(page.getByTestId('order-sheet-detail')).toContainText('DEMO-000002');
  await expect(fields).toHaveText('PO number: PO-2041');
  await page.getByTestId('order-sheet-receipt').click();
  await expect(page.getByTestId('order-receipt')).toBeVisible();
  await expect(page.getByText('PO-2041')).toHaveCount(0);
});

test("the order sheet lists the sale's fee and shipping under Items, the fee inside Subtotal, as v2's order detail", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  const form = cart.getByRole('group', { name: 'Add charge' });
  for (const [kind, name, amount, taxClass] of [['Fee', 'Gift wrap', '2.00', 'Reduced DE'], ['Shipping', 'Courier', '5.00']]) {
    await cart.getByTestId('add-charge').click();
    await form.getByRole('button', { name: kind, exact: true }).click();
    await form.getByLabel(CHARGE_NAME_LABEL[kind], { exact: true }).fill(name);
    await form.getByLabel('Amount', { exact: true }).fill(amount);
    if (taxClass) await form.getByRole('group', { name: 'Tax class' }).getByRole('button', { name: taxClass, exact: true }).click();
    await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
    await expect(form).toHaveCount(0);
  }
  await checkout(page);
  await page.getByTestId('tender-method-card-terminal').click();
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  const total = (await receipt.getByTestId('receipt-total').textContent())!.trim();
  await receipt.getByTestId('new-sale').click();
  await expect(await orderEntries(page)).toHaveText([/ · Synced$/]);
  await page.getByTestId('orders-panel').getByTestId(/^order-open-/).click();
  const detail = page.getByTestId('order-sheet-detail');
  // The fee is Reduced DE 7 % (€2.14 gross) and inside Subtotal (€9.52 + €2.14); shipping is Standard DE 19 %, outside it.
  // Items is a Qty / Item / Total table (TallyUI 6.45.0 OrderDetail): the fee and the shipping are rows of their own.
  await expect(detail.getByTestId('order-detail-line-1')).toHaveText(/^1\s*Gift wrap\s*€2\.14$/);
  await expect(detail.getByTestId('order-detail-line-2')).toHaveText(/^1\s*Courier\s*€5\.95$/);
  await expect(detail).toContainText('Subtotal€11.66');
  await expect(detail).toContainText(`Total${total}`);
  await page.screenshot({ path: test.info().outputPath('07g-order-charges-vendurepos.png') });
});

test("the Orders register filter lists the store's registers by name, as v2's orders", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const drawer = await page.evaluate(() => localStorage.getItem('vendurepos.bound_register_id'));
  expect(drawer).toBeTruthy();
  // The header reads "VendurePOS · <register>" (test 'the header bar names the till's register…'); the register part is the listed name.
  await expect(page.getByTestId('register-bar-name')).toHaveText(/^VendurePOS · /);
  const place = (await page.getByTestId('register-bar-name').textContent())!.trim().replace(/^VendurePOS · /, '');
  expect(place).not.toBe('This device');

  const mug = CATALOGUE.find(product => product.variants.some(variant => variant.sku === 'TALLY-MUG'))!;
  await (await productTile(page, mug.name)).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect(await orderEntries(page)).toHaveText([/€9\.52 · Synced$/]);

  const rows = await storeRows(page);
  await expect(rows.and(page.getByTestId('orders-row-4'))).toBeVisible();
  await expect(rows.and(page.getByTestId('orders-row-1'))).toBeVisible();
  await page.getByTestId('order-filter-register').click();
  const menu = page.getByTestId('order-filter-register-menu');
  // Front desk, 2026-11-20: the bound drawer under its listed name (the header's), no "This device" beside it.
  await expect(menu.getByTestId(/^order-filter-register-/)).toHaveText([place, 'Front counter']);
  await expect(menu.getByTestId(`order-filter-register-${drawer}`)).toHaveText(place);
  await expect(menu.getByText('This device', { exact: true })).toHaveCount(0);
  await expect(menu.getByTestId('order-filter-register-demo-front-counter')).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath('07h-orders-register-filter-vendurepos.png') });

  await menu.getByTestId('order-filter-register-demo-front-counter').click();
  await expect(page.getByTestId('orders-store-empty')).toBeVisible();
  await expect(page.getByTestId('orders-row-4')).toHaveCount(0);
  await page.getByTestId('order-filter-register').click();
  await menu.getByTestId(`order-filter-register-${drawer}`).click();
  await expect(page.getByTestId('orders-row-4')).toBeVisible();
  await expect(page.getByTestId('orders-row-1')).toHaveCount(0);
});

test('on a phone, a sale brought back after a reload opens on the Cart tab with its notice (#1114)', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '5.00');
  await takePayment(page);
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-paid')).toHaveText('€5.00');
  // The live-draft write is async; let it finish before reloading the till.
  await page.waitForTimeout(1500);

  // A phone opens the till on the Products tab; the restored sale switches it to the Cart tab.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  // Not expectSignedIn: it waits on the Products tab, which the restore hides.
  await expect(cart.getByTestId('cart-restored')).toBeVisible();
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();

  // The cashier still picks the tab after that.
  await page.getByTestId('tab-products').click();
  await expect(page.getByTestId('till-catalogue')).toBeVisible();
  await page.getByTestId('tab-cart').click();
  await cart.getByTestId('cart-restored-dismiss').click();
  await expect(cart.getByTestId('cart-restored')).toHaveCount(0);
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
});

test('a cart with no payment comes back after a reload without a notice, and Store health counts only the parked sale', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByTestId('parked-open').click();
  await parkSale(page);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');

  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  // The live-draft write is async; let it finish before reloading the till.
  await page.waitForTimeout(1500);
  await page.reload();
  await expectSignedIn(page);

  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expect(cart.getByTestId('cart-restored')).toHaveCount(0);
  await expect(cart.getByTestId('cart-demoted')).toHaveCount(0);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');

  // Restore removes the live draft and autosave writes it again. Let that land or the count below could pass without the fix.
  await page.waitForTimeout(1500);
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-panel')).toBeVisible();
  await expect(page.getByTestId('store-health-count-parked')).toHaveText('1');
  await page.screenshot({ path: test.info().outputPath('13n-store-health-parked-vendurepos.png') });
});

test("a till sale is stamped with the till's drawer, and the Orders register filter finds it", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const ids = await page.evaluate(() => ({ device: localStorage.getItem('vendurepos.register_id'), drawer: localStorage.getItem('vendurepos.bound_register_id') }));
  expect(ids.device).toBeTruthy();
  expect(ids.drawer).toBeTruthy();
  expect(ids.drawer).not.toBe(ids.device);

  const mug = CATALOGUE.find(product => product.variants.some(variant => variant.sku === 'TALLY-MUG'))!;
  await (await productTile(page, mug.name)).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect(await orderEntries(page)).toHaveText([/€9\.52 · Synced$/]);

  const rows = await storeRows(page);
  await expect(rows.and(page.getByTestId('orders-row-4'))).toBeVisible();
  await expect(rows.and(page.getByTestId('orders-row-1'))).toBeVisible();
  await page.getByTestId('order-filter-register').click();
  await page.getByTestId(`order-filter-register-${ids.drawer}`).click();
  // The filtered list first (the unfiltered one is still on screen until the refetch), then the till's sale in it.
  await expect(rows.and(page.getByTestId('orders-row-1'))).toHaveCount(0);
  await expect(rows.and(page.getByTestId('orders-row-4'))).toBeVisible();
});

test('a register rebind mid-tender leaves the sale on the drawer its tender pinned, with its session', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const drawer = await page.evaluate(() => localStorage.getItem('vendurepos.bound_register_id'));
  expect(drawer).toBeTruthy();
  expect(drawer).not.toBe('demo-front-counter');

  const mug = CATALOGUE.find(product => product.variants.some(variant => variant.sku === 'TALLY-MUG'))!;
  await (await productTile(page, mug.name)).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');

  await page.evaluate(() => localStorage.setItem('vendurepos.bound_register_id', 'demo-front-counter'));
  await openSettings(page, 'general');
  await page.getByTestId('settings-back').click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('vendurepos.bound_register_id'))).toBe('demo-front-counter');

  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();

  const state = await demoState(page);
  const sale = state!.orders.at(-1)! as { registerId?: string; sessionId?: string };
  // Front desk, 2026-11-20: the drawer taken at tender start stays, and the sale's register and its session name it.
  expect(sale.registerId).toBe(drawer);
  expect(state!.sessions[sale.sessionId!].registerId).toBe(drawer);
});

test('a sale with cash taken, reloaded and then its register closed, is in no list until a session opens, then is in Unfinished with its cash and completes once (#1115)', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '5.00');
  await takePayment(page);
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-paid')).toHaveText('€5.00');
  // The live-draft write is async; let it finish before reloading the till.
  await page.waitForTimeout(1500);
  await page.reload();
  await expectSignedIn(page);
  await expect(cart.getByTestId('cart-restored')).toBeVisible();
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await cart.getByTestId('cart-restored-dismiss').click();

  // After a reload the sale is at the cart stage, so the register closes with only a warning.
  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  await expect(panel.getByTestId('register-panel-expected')).toContainText('€105.00');
  await panel.getByTestId('register-panel-close').click();
  await expect(page.getByTestId('close-warning-partlyPaidSale')).toBeVisible();
  const count = page.getByTestId('register-count');
  await count.getByTestId('count-amount').fill('105.00');
  await count.getByTestId('count-close').click();
  const sheet = page.getByTestId('closure-sheet');
  await expectClosureCash(page, 'Expected', '€105.00');
  await sheet.getByTestId('closure-done').click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('open-register-card')).toBeVisible();
  // The live-draft write is async; let it finish before reloading the till.
  await page.waitForTimeout(1500);
  await page.reload();
  await expectSignedIn(page);
  await expect(page.getByTestId('open-register-card')).toBeVisible();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await expect(cart.getByTestId('cart-demoted')).toHaveCount(0);
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toHaveCount(0);

  await openRegister(page);
  await expect(cart.getByTestId('cart-demoted').getByTestId('cart-demoted-title')).toHaveText('1 sale from another session moved to Parked');
  await cart.getByTestId('cart-demoted-dismiss').click();
  await expect(cart.getByTestId('cart-demoted')).toHaveCount(0);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toHaveCount(0);
  await resumeAndCompleteUnfinishedMugSale(page);
});

test('a sale with cash taken, then rebound to another open drawer and reloaded, is in Unfinished at once with its cash and completes once (#1115)', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const drawer = await page.evaluate(() => localStorage.getItem('vendurepos.bound_register_id'));
  expect(drawer).toBeTruthy();
  expect(drawer).not.toBe('demo-front-counter');
  await rebindTill(page, 'demo-front-counter');
  await openRegister(page);
  await rebindTill(page, drawer!);
  await expect(page.getByTestId('open-register-card')).toHaveCount(0);

  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '5.00');
  await takePayment(page);
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-paid')).toHaveText('€5.00');
  await rebindTill(page, 'demo-front-counter');
  // The live-draft write is async; let it finish before reloading the till.
  await page.waitForTimeout(1500);
  await page.reload();
  await expectSignedIn(page);
  await expect(page.getByTestId('open-register-card')).toHaveCount(0);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toHaveCount(0);
  await expect(cart.getByTestId('cart-demoted').getByTestId('cart-demoted-title')).toHaveText('1 sale from another register moved to Parked');
  await cart.getByTestId('cart-demoted-open').click();
  await expect(page.locator('[data-testid^="parked-unfinished-"]')).toHaveCount(1);
  await dismissParkedSales(page);
  await resumeAndCompleteUnfinishedMugSale(page);
});

async function rebindTill(page: Page, registerId: string) {
  await page.evaluate(id => localStorage.setItem('vendurepos.bound_register_id', id), registerId);
  await openSettings(page, 'general');
  await page.getByTestId('settings-back').click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('vendurepos.bound_register_id'))).toBe(registerId);
}

async function resumeAndCompleteUnfinishedMugSale(page: Page) {
  await page.getByTestId('parked-open').click();
  const unfinished = page.locator('[data-testid^="parked-unfinished-"]');
  await expect(unfinished).toHaveCount(1);
  await expect(unfinished).toHaveText('Unfinished: the till stopped during this sale');
  await page.locator('[data-testid^="parked-resume-"]').click();
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  const before = (await demoState(page))!.orders.length;
  await checkout(page);
  await expect(cart.getByTestId('cart-paid')).toHaveText('€5.00');
  await expectBalanceAsEntry(page, '€4.52');
  await typeAmount(page, '4.52');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expectSaleStored(page);
  expect((await demoState(page))!.orders.length).toBe(before + 1);
  expect(await newestOrderPaymentMethods(page)).toEqual(['cash', 'cash']);
  expect(await newestOrderPaymentAmounts(page)).toEqual([500, 452]);
  // Each leg counts in the session that took it: this session took only the €4.52.
  await page.getByTestId('new-sale').click();
  await openRegisterPanel(page);
  await expect(page.getByTestId('register-panel').getByTestId('register-panel-expected')).toContainText('€104.52');
}

test("the order sheet names the customer, and the sale's day, time and cashier, as v2's order detail", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('orders-open').click();
  await (await storeRows(page)).filter({ hasText: 'DEMO-000003' }).click();
  const customer = page.getByTestId('order-sheet-customer');
  const meta = page.getByTestId('order-sheet-meta');
  await expect(customer).toHaveText('Ada Lovelace');
  await expect(meta).toContainText('· cashier@demo.vendurepos.com');
  await expect(meta).toHaveText(/^[^·]+ · [^·]+ · cashier@demo\.vendurepos\.com$/);
  await page.screenshot({ path: test.info().outputPath('07e-order-sheet-header-vendurepos.png') });
  await expect(page.getByTestId('order-customer-email')).toHaveText('ada@demo.vendurepos.com');
  await page.getByTestId('order-sheet-close').click();
  await (await storeRows(page)).filter({ hasText: 'DEMO-000002' }).click();
  await expect(customer).toHaveText('Guest');
  await expect(page.getByTestId('order-customer')).toHaveCount(0);
  await page.getByTestId('order-sheet-close').click();
  await page.getByTestId('orders-open').click();

  const mug = CATALOGUE.find(product => product.variants.some(variant => variant.sku === 'TALLY-MUG'))!;
  await (await productTile(page, mug.name)).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect(await orderEntries(page)).toHaveText([/€9\.52 · Synced$/]);
  await page.getByTestId('orders-panel').getByTestId(/^order-open-/).click();
  await expect(customer).toHaveText('Guest');
  await expect(meta).toHaveText(/^Today · [^·]+ · [^·]+ · [^·]+$/);
  await expect(meta).not.toContainText('Front counter');
  // The restored register segment names the drawer the sale was stamped with (#370), as the header names it.
  await expect(page.getByTestId('register-bar-name')).toHaveText(/^VendurePOS · /);
  const place = (await page.getByTestId('register-bar-name').textContent())!.trim().replace(/^VendurePOS · /, '');
  await expect(meta).toHaveText(new RegExp(` · ${place.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
});

// Front desk, 2026-11-15: a scan that closes the Orders panel drops the open order too, so Orders reopens on the list.
test('a scan over an open order closes the Orders panel, and Orders reopens on the list', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('orders-open').click();
  await (await storeRows(page)).filter({ hasText: 'DEMO-000002' }).click();
  await expect(page.getByTestId('order-sheet-detail')).toContainText('DEMO-000002');
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect.poll(() => page.evaluate(() => document.activeElement?.tagName)).not.toBe('INPUT');
  await wedgeScan(page, 'TALLY-MUG');
  await expect(page.getByTestId('orders-panel')).toHaveCount(0);
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
  await page.getByTestId('orders-open').click();
  await expect((await storeRows(page)).filter({ hasText: 'DEMO-000002' })).toBeVisible();
  await expect(page.getByTestId('order-sheet-detail')).toHaveCount(0);
});

test("a demo cashier reprints a finished sale's receipt from the order sheet and prints it alone", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  // One mug, €9.52, paid from €10.00 in cash.
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '10.00');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  const live = page.getByTestId('receipt');
  await expect(live.getByTestId('receipt-total')).toHaveText('€9.52');
  await expect(live.getByTestId('receipt-change')).toHaveText('€0.48');
  // lib/demo/store.ts's DEMO_INFO.receiptStore.
  const address = ['12 Market Street', 'Dublin 2', '020 915 0100'];
  for (const line of address) await expect(live.getByTestId('receipt-store-address')).toContainText(line);
  const tendered = await live.getByTestId('receipt-payment-cash').textContent();
  await live.getByTestId('new-sale').click();

  // The reprint, built from the order the store holds, shows what the live receipt showed.
  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await page.getByTestId('orders-panel').getByTestId(/^order-open-/).click();
  await page.getByTestId('order-sheet-receipt').click();
  const reprint = page.getByTestId('order-receipt');
  await expect(reprint.getByTestId('order-receipt-total')).toHaveText('€9.52');
  await expect(reprint.getByTestId('order-receipt-payment-cash')).toHaveText(tendered!);
  await expect(reprint.getByTestId('order-receipt-change')).toHaveText('€0.48');
  await expect(reprint.getByTestId('order-receipt-order')).toContainText('DEMO-');
  for (const line of address) await expect(reprint.getByTestId('order-receipt-store-address')).toContainText(line);

  await recordPrints(page);
  await reprint.getByTestId('order-receipt-print').click();
  await expect(page.getByTestId('receipt-dialog')).toBeVisible();
  await page.getByTestId('receipt-print-button').click();
  await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(1);
  expect(await page.evaluate(() => window.printJobs)).toBe(1);
  expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
  expect(await page.evaluate(() => window.pagePrints)).toBe(0);
  // What the dialog printed: TallyUI's Standard body with the receipt's line and money, and none of the till around it.
  const printed = await page.evaluate(() => window.printedHtml.at(-1) ?? '');
  for (const text of ['Tally Fixture Mug', '€9.52', tendered!, '€0.48', ...address]) expect(printed).toContain(text);
  for (const chrome of ['New sale', 'Print receipt', 'Sign out', 'Back to order']) expect(printed).not.toContain(chrome);

  await reprint.getByTestId('order-receipt-back').click();
  await expect(page.getByTestId('order-sheet-detail')).toBeVisible();

  // A seeded order reprints too.
  await page.getByTestId('order-sheet-close').click();
  await (await storeRows(page)).filter({ hasText: 'DEMO-000002' }).click();
  await page.getByTestId('order-sheet-receipt').click();
  await expect(page.getByTestId('order-receipt').getByTestId('order-receipt-total')).toHaveText('€23.52');
});

// ADR 0012: the sheet's preview and the dialog print are one string, TallyUI's Standard body over the receipt.
test("Print receipt on a Standard template shows the sale's items and totals in the print preview", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await recordPrints(page);

  // One mug, €9.52, paid from €10.00 in cash.
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '10.00');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  const live = page.getByTestId('receipt');
  await expect(live.getByTestId('receipt-total')).toHaveText('€9.52');
  await expect(live.getByTestId('receipt-payment-cash')).toHaveText('€10.00');
  await expect(live.getByTestId('receipt-change')).toHaveText('€0.48');

  await live.getByTestId('receipt-print').click();
  await expect(page.getByTestId('receipt-dialog')).toBeVisible();
  await expect(page.getByTestId('receipt-template-select')).toHaveText('Standard receipt');
  const preview = page.frameLocator('iframe[data-testid="receipt-preview"]');
  // A row of TallyUI's body by its first cell's exact label (so Cash is not Cashier, nor Total Subtotal).
  const row = (label: string) => preview.locator('tr').filter({ has: preview.getByRole('cell', { name: label, exact: true }) });
  await expect(preview.locator('body')).toContainText('Tally Fixture Mug');
  // lib/demo/fetch.ts's DEMO_STORE_NAME (see DEMO_STORE_ORIGIN above for why it is not imported).
  await expect(preview.locator('h1')).toHaveText('VendurePOS demo store');
  for (const line of ['12 Market Street', 'Dublin 2', '020 915 0100']) await expect(preview.locator('body')).toContainText(line);
  await expect(row('Total')).toContainText('€9.52');
  // Cash is what the sale took (TallyUI 6.53.0); the note handed over is on its own row.
  await expect(row('Cash')).toContainText('€9.52');
  await expect(row('Tendered')).toContainText('€10.00');
  await expect(row('Change')).toContainText('€0.48');
  // G1 (TallyUI 6.21.0): the Order row is the store's code once the demo store numbers the sale, never the local id.
  await expect(row('Order').locator('td').nth(1)).toHaveText(/^DEMO-\d+$/);
  // G4: the preview's srcDoc renders in standards mode; the print frame must size its cells the same.
  const previewCellFontSize = await preview.locator('td').first().evaluate((cell) => getComputedStyle(cell).fontSize);
  const previewHtml = await preview.locator('body').innerHTML();
  const zoom = page.getByTestId('receipt-preview-zoom-value');
  await expect(zoom).toHaveText(/^\d+%$/);
  await expect(zoom).not.toHaveText('100%');
  expect(await preview.owner().evaluate((frame: HTMLIFrameElement) => frame.offsetWidth)).toBe(794);
  // The demo-pairs size; the PNG is made docs/v2-parity/demo-pairs/11e-receipt-standard-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('11e-receipt-standard-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  const fitZoom = Number.parseInt(await zoom.innerText(), 10);
  await page.getByTestId('receipt-preview-zoom-in').click();
  await expect.poll(async () => Number.parseInt(await zoom.innerText(), 10)).toBeGreaterThan(fitZoom);

  await page.getByTestId('receipt-print-button').click();
  await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(1);
  expect(await page.evaluate(() => window.printJobs)).toBe(1);
  expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
  expect(await page.evaluate(() => window.pagePrints)).toBe(0);
  // Byte for byte what the preview showed: both are standardReceiptHtml's one string, through the same parser.
  const printed = await page.evaluate(() => window.printedHtml[0]);
  expect(printed).toBe(previewHtml);
  expect(/<tr><td>Order<\/td><td[^>]*>([^<]*)<\/td><\/tr>/.exec(printed)?.[1]).toMatch(/^DEMO-\d+$/);
  expect(await page.evaluate(() => window.printedModes)).toEqual(['CSS1Compat']);
  expect(await page.evaluate(() => window.printedCellFontSizes)).toEqual([previewCellFontSize]);
});

test('a long receipt is shown whole in the print preview, with no scroll bar inside it', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  for (const name of ['Canvas Apron', 'Chocolate Biscuits', 'Cold Brew', 'Cork Coaster Set', 'Espresso Cup', 'Filter Coffee', 'House Blend', 'Leather Keyring']) {
    await (await productTile(page, name)).click();
  }
  await checkout(page);
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('receipt-print').click();

  const preview = page.frameLocator('iframe[data-testid="receipt-preview"]');
  await expect(preview.locator('body')).toContainText('DEMO-');
  await expect.poll(() => preview.owner().evaluate((frame: HTMLIFrameElement) => frame.offsetHeight)).toBeGreaterThan(480);
  const { scrollHeight, clientHeight } = await preview.locator('html').evaluate((root) => ({
    scrollHeight: root.scrollHeight, clientHeight: root.clientHeight,
  }));
  expect(scrollHeight).toBeLessThanOrEqual(clientHeight);
});

test('an applied sale with a tax_rate_mismatch warning shows its till notice (app#528)', async ({ page }) => {
  await page.goto('/demo');
  // The plugin's per-rate warning on the store's result, as order-create.service.ts sends it in `warnings`. Wrapped
  // before sign-in: @tallyui/pos's createHttpCommandTransport reads globalThis.fetch once, when it is made.
  await page.evaluate(() => {
    const inner = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await inner(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method !== 'POST' || !url.endsWith('/tally/v1/commands') || !String(init.body).includes('"order.create"')) return response;
      const body = await response.json();
      for (const result of body.results) {
        if (result.status === 'applied') result.warnings = [...result.warnings ?? [], { code: 'tax_rate_mismatch', ratePpm: 190000, expectedMinor: 152, serverMinor: 147 }];
      }
      return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
    };
  });
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await sellMug(page);
  await page.getByTestId('new-sale').click();
  await orderEntries(page);
  const panel = page.getByTestId('orders-panel');
  // The order is listed under "Needs attention" and again under "Recent", each with its notice.
  await expect(panel.getByText('Tax at 19%: store €1.47 vs POS €1.52', { exact: true })).toHaveCount(2);
  await expect(panel.getByText('Needs attention', { exact: true })).toBeVisible();
});

test('a discounted sale whose rounding line is inside the tolerance is not listed as needing attention (app#528)', async ({ page }) => {
  await page.goto('/demo');
  // Wrap before sign-in: @tallyui/pos's createHttpCommandTransport reads globalThis.fetch once, when it is made.
  await page.evaluate(() => {
    const inner = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const response = await inner(input, init);
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method !== 'POST' || !url.endsWith('/tally/v1/commands') || !String(init.body).includes('"order.create"')) return response;
      const body = await response.json();
      for (const result of body.results) {
        if (result.status === 'applied') result.warnings = [...result.warnings ?? [], { code: 'total_mismatch', expectedMinor: 4997, serverMinor: 4995, bridgeMinor: 2 }];
      }
      return new Response(JSON.stringify(body), { status: response.status, headers: response.headers });
    };
  });
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByTestId('product-tile-Canvas Apron').click();
  // The order discount spreads across both lines, so both count as discounted; the price keypad sets a new unit price instead.
  const cart = page.getByTestId('cart');
  await addOrderDiscount(page, 'Amount', '1.00');
  await expect(cart.getByTestId('checkout')).toHaveText('Checkout €49.97');
  await checkout(page);
  await expect(cart.getByTestId('cart-total')).toHaveText('€49.97');
  await typeAmount(page, '50.00');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expectSaleStored(page);
  await page.getByTestId('new-sale').click();
  await orderEntries(page);
  const panel = page.getByTestId('orders-panel');
  // If both lines count as discounted, T = ⌈(2 + 2)/2⌉ = 2 with the connector's discountsAreTaxedRows, against ⌈2/2⌉ = 1
  // without it, so a bridge of 2 is a notice only when the flag reaches the panel. This test checks the panel's verdict,
  // not how many lines the connector counted.
  await expect(panel.getByText('Store calculated €49.95; a rounding line of +€0.02 brought it to €49.97', { exact: true })).toHaveCount(1);
  await expect(panel.getByText('Needs attention', { exact: true })).toHaveCount(0);
  await expect(page.getByTestId('orders-scope-till-count')).toHaveCount(0);
});

test('a demo cashier emails the receipt after a sale', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await sellMug(page);

  // Offered once the demo store has the order and its code.
  const button = page.getByTestId('receipt-email');
  await expect(button).toBeVisible();
  await button.click();
  const panel = page.getByTestId('receipt-email-panel');
  await expect(panel.getByTestId('receipt-email-form')).toBeVisible();
  const address = panel.getByTestId('receipt-email-address');
  await expect(address).toHaveValue('');

  await address.fill('not-an-address');
  await panel.getByTestId('receipt-email-send').click();
  await expect(panel.getByTestId('receipt-email-error')).toHaveText('Enter an email address.');
  await address.fill('customer@example.com');
  await panel.getByTestId('receipt-email-send').click();
  await expect(panel.getByTestId('receipt-email-sent')).toHaveText('Email sent');

  // Closed and opened again: a fresh form, to send again.
  await button.click();
  await expect(panel).toBeHidden();
  await button.click();
  await expect(panel.getByTestId('receipt-email-address')).toHaveValue('');
  await expect(panel.getByTestId('receipt-email-sent')).toBeHidden();
});

test("a demo cashier emails a finished sale's receipt from the order sheet", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await sellMug(page);
  await page.getByTestId('new-sale').click();

  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  await page.getByTestId('orders-panel').getByTestId(/^order-open-/).click();
  await page.getByTestId('order-sheet-receipt').click();
  await page.getByTestId('order-receipt-email').click();
  const panel = page.getByTestId('order-receipt-email-panel');
  await expect(panel.getByTestId('receipt-email-form')).toBeVisible();

  // The printed reprint carries no form.
  await page.emulateMedia({ media: 'print' });
  await expect(page.getByTestId('order-receipt')).toBeVisible();
  await expect(panel.getByTestId('receipt-email-form')).toBeHidden();
  await page.emulateMedia({ media: 'screen' });

  await panel.getByTestId('receipt-email-address').fill('customer@example.com');
  await panel.getByTestId('receipt-email-send').click();
  await expect(panel.getByTestId('receipt-email-sent')).toHaveText('Email sent');
});

test("Reports shows the till's sale for today, and a scan closes it and adds", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  // The store's figures (8.1f) include the sale once it has reached the demo store: 3 seeded orders and this one.
  await expect.poll(async () => (await demoState(page))?.orders.length).toBe(4);

  await page.getByTestId('reports-open').click();
  await expect(page.getByTestId('reports-panel')).toBeVisible();
  await expect(page.getByTestId('hero-total')).toContainText('€9.52');
  await expect(page.getByTestId('card-orders-figure')).toHaveText('1');
  // The store's report v3 (8.1q): its median and largest order in the Orders card (the hero's tiles are this till's
  // order spread, so they stay out), and its sales by collection in the Categories card.
  await expect(page.getByTestId('hero-median')).toHaveCount(0);
  await expect(page.getByTestId('hero-largest')).toHaveCount(0);
  await expect(page.getByTestId('card-orders-median')).toContainText('€9.52');
  await expect(page.getByTestId('card-orders-largest')).toContainText('€9.52');
  await expect(page.getByTestId('reports-till-only')).toHaveCount(0);
  await expect(page.getByTestId('card-categories')).toContainText('Drinkware');
  await expect(page.getByTestId('card-categories')).toContainText('€9.52');
  await expect(page.getByTestId('reports-categories-help')).toHaveText('Categories: a product in several collections counts in each.');
  await expect(page.getByTestId('reports-print-summary')).toHaveText('Print summary');
  await expect(page.getByTestId('reports-export-csv')).toHaveText('Export CSV');
  await expect(page.getByTestId('card-products')).toContainText('€9.52');
  await page.getByTestId('reports-print-summary').click();
  const summary = await page.frameLocator('#vendurepos-print').locator('p').allTextContents();
  expect(summary.slice(0, 1)).toEqual(['Sales summary']);
  expect(summary).toEqual(expect.arrayContaining(['Total €9.52', 'Orders 1', 'Items 1', 'Payments']));
  await expect(page.getByTestId('reports-print-error')).toHaveCount(0);
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('reports-export-csv').click()]);
  expect(download.suggestedFilename()).toMatch(/^sales-summary-(\d{4}-\d{2}-\d{2})-\1\.csv$/);
  const csv = fs.readFileSync(await download.path(), 'utf8');
  expect(csv.startsWith('"Section","Name","Quantity","Amount"')).toBe(true);
  expect(csv).toContain('"Summary","Total","","9.52"');
  expect(csv).toContain('"Products","Tally Fixture Mug","1",');
  await expect(page.getByTestId('reports-export-error')).toHaveCount(0);
  // The store's figures carry no till-only marker (8.1n).
  expect(summary[1]).not.toMatch(/^This till only/);
  expect(csv).not.toContain('"Scope"');
  // The demo-pairs size, as 10d; the PNG is made docs/v2-parity/demo-pairs/10e-reports-export-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.getByTestId('reports-export-csv').scrollIntoViewIfNeeded();
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('10e-reports-export-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await expect(page.getByTestId('reports-close')).toHaveCount(0);
  await expect(page.getByTestId('reports-panel')).not.toContainText('Back to sale');
  await expect(page.getByTestId('sales-hero')).not.toContainText('—');
  await expect(page.getByTestId('hero-compare')).toHaveCount(1);
  await expect(page.getByTestId('hero-compare')).toContainText('vs yesterday');
  await page.getByTestId('hero-compare').click();
  await expect(page.getByTestId('hero-compare')).toHaveText(/vs last \w+day/);
  await expect(page.getByTestId('hero-chart').locator('[data-testid^="hero-hour-bar-"]')).toHaveCount(24);
  // v2 10-reports: By hour | Running total. One sale today: by hour, one bar is full; as a running total, the last hour holds the whole day.
  const barHeight = (i: number) => page.getByTestId(`hero-hour-bar-${i}`).evaluate((el) => (el as HTMLElement).style.height);
  const fullBars = async () => (await Promise.all(Array.from({ length: 24 }, (_, i) => barHeight(i)))).filter((h) => h === '100%').length;
  await expect(page.getByTestId('hero-shape-bars')).toHaveText('By hour');
  await expect.poll(fullBars).toBe(1);
  await page.getByTestId('hero-shape-running').click();
  await expect.poll(() => barHeight(23)).toBe('100%');
  await expect.poll(fullBars).toBeGreaterThanOrEqual(1);
  await page.getByTestId('hero-shape-bars').click();
  await expect.poll(fullBars).toBe(1);
  await page.getByTestId('reports-open').click();
  await expect(page.getByTestId('reports-panel')).toHaveCount(0);
  await page.getByTestId('reports-open').click();
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, 'TALLY-MUG');
  await expect(page.getByTestId('reports-panel')).toHaveCount(0);
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
});

test("Reports › a card's head opens its panel as v2: Payments, Products, Taxes and Refunds with Close and Export CSV; Orders opens the Orders screen", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect.poll(async () => (await demoState(page))?.orders.length).toBe(4);
  await page.getByTestId('reports-open').click();
  await expect(page.getByTestId('reports-panel')).toBeVisible();

  const panel = page.getByTestId('detail-panel');
  await page.getByTestId('card-payments-open').click();
  await expect(panel).toBeVisible();
  await expect(panel).toContainText('Sales by payment method');
  // The store's figures: the period only, no till-only marker (8.1n).
  await expect(page.getByTestId('detail-panel-scope')).toHaveText(/^\d{4}-\d{2}-\d{2}$/);
  await expect(page.getByTestId('detail-panel-total')).toContainText('Total');
  await expect(page.getByTestId('detail-panel-status')).toHaveText(/^(1 order|\d+ orders) · /);
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('detail-panel-export').click()]);
  expect(download.suggestedFilename()).toMatch(/^sales-payments-(\d{4}-\d{2}-\d{2})-\1\.csv$/);
  const csv = fs.readFileSync(await download.path(), 'utf8');
  expect(csv.split('\r\n')[0]).toBe('"Method","Orders","Amount","Share"');
  await expect(page.getByTestId('reports-export-error')).toHaveCount(0);
  await page.getByTestId('detail-panel-close').click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId('reports-panel')).toBeVisible();

  await page.getByTestId('card-products-open').click();
  await expect(panel).toContainText('Top products');
  await expect(page.getByTestId('detail-panel-table')).toContainText('€9.52');
  await page.getByTestId('detail-panel-close').click();
  await expect(panel).toHaveCount(0);

  await page.getByTestId('card-where-sold-open').click();
  await expect(panel).toContainText('Channels');
  await expect(page.getByTestId('detail-panel-table')).toContainText('In store');
  const [channelsDownload] = await Promise.all([page.waitForEvent('download'), page.getByTestId('detail-panel-export').click()]);
  expect(channelsDownload.suggestedFilename()).toMatch(/^sales-channels-(\d{4}-\d{2}-\d{2})-\1\.csv$/);
  const channelsCsv = fs.readFileSync(await channelsDownload.path(), 'utf8');
  expect(channelsCsv.split('\r\n')[0]).toBe('"Channel","Orders","Amount","Share"');
  await page.getByTestId('detail-panel-close').click();
  await expect(panel).toHaveCount(0);

  // The demo-pairs size, as 10d/10e, set before the sheet opens so it lays out at that width;
  // the PNG is made docs/v2-parity/demo-pairs/10h-reports-card-panel-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.getByTestId('card-taxes-open').click();
  await expect(panel).toContainText('Taxes collected');
  // Let the sheet's slide-in settle before the shot.
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath('10h-reports-card-panel-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await page.getByTestId('detail-panel-close').click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByTestId('card-categories')).toBeVisible();
  await expect(page.getByTestId('card-brands')).toBeVisible();
  await expect(page.getByTestId('card-cashiers')).toBeVisible();

  // The Orders screen stands in for Orders; Refunds opens its panel once the store's figures are in, here with no refund.
  await page.getByTestId('card-orders-open').click();
  await expect(page.getByTestId('reports-panel')).toHaveCount(0);
  await expect(page.getByTestId('orders-panel')).toBeVisible();
  await page.getByTestId('reports-open').click();
  await expect(page.getByTestId('reports-panel')).toBeVisible();
  await expect(page.getByTestId('reports-till-only')).toHaveCount(0);
  await page.getByTestId('card-refunds-open').click();
  await expect(panel.getByText('Refunds', { exact: true })).toBeVisible();
  await expect(page.getByTestId('detail-panel-row-0')).toHaveCount(0);
  await expect(page.getByTestId('orders-panel')).toHaveCount(0);
});

test("Reports shows the store's figures online, and this till's only when offline", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect.poll(async () => (await demoState(page))?.orders.length).toBe(4);
  await page.getByTestId('reports-open').click();
  await expect(page.getByTestId('reports-panel')).toBeVisible();

  // Store mode: the store's gross for the mug (€9.52), never the till's net (€8.00), and no sync statuses.
  await expect(page.getByTestId('hero-total')).toContainText('€9.52');
  await expect(page.getByTestId('hero-median')).toHaveCount(0);
  await expect(page.getByTestId('card-orders-median')).toContainText('€9.52');
  await expect(page.getByTestId('card-categories')).toContainText('€9.52');
  await expect(page.getByTestId('card-categories')).not.toContainText('€8.00');
  await expect(page.getByTestId('card-products')).toContainText('€9.52');
  await expect(page.getByTestId('card-products')).not.toContainText('€8.00');
  await expect(page.getByTestId('card-where-sold')).toBeVisible();
  const legend = page.getByTestId('card-where-sold-legend-0');
  await expect(legend).toContainText('In store');
  await expect(legend).toContainText('€9.52');
  await expect(page.getByTestId('card-where-sold-legend-1')).toHaveCount(0);
  const storeCashierLegend = page.getByTestId('card-cashiers-legend-0');
  await expect(storeCashierLegend).toContainText('cashier@demo.vendurepos.com');
  await expect(storeCashierLegend).toContainText('€9.52');
  await expect(page.getByTestId('card-cashiers-legend-1')).toHaveCount(0);
  await page.getByTestId('card-cashiers-open').click();
  await expect(page.getByTestId('detail-panel')).toContainText('Sales by cashier');
  await expect(page.getByTestId('detail-panel-scope')).not.toContainText('This till only');
  await expect(page.getByTestId('detail-panel-table')).toContainText('cashier@demo.vendurepos.com');
  await page.getByTestId('detail-panel-close').click();
  await expect(page.getByTestId('detail-panel')).toHaveCount(0);
  const storeBrandLegend = page.getByTestId('card-brands-legend-0');
  await expect(storeBrandLegend).toContainText('Tally');
  await expect(storeBrandLegend).toContainText('€9.52');
  await expect(page.getByTestId('card-brands-legend-1')).toHaveCount(0);
  await page.getByTestId('card-brands-open').click();
  await expect(page.getByTestId('detail-panel')).toContainText('Sales by brand');
  await expect(page.getByTestId('detail-panel-scope')).not.toContainText('This till only');
  await expect(page.getByTestId('detail-panel-table')).toContainText('€9.52');
  await expect(page.getByTestId('detail-panel-table')).not.toContainText('€8.00');
  await page.getByTestId('detail-panel-close').click();
  await expect(page.getByTestId('detail-panel')).toHaveCount(0);
  await page.getByTestId('sales-filter-status').click();
  await expect(page.getByTestId('sales-filter-status-option-all')).toBeVisible();
  await expect(page.getByTestId('sales-filter-status-option-all')).toHaveText('All');
  await expect(page.getByTestId('sales-filter-status-option-applied')).toHaveCount(0);
  await expect(page.getByTestId('sales-filter-status-option-pending')).toHaveCount(0);
  await page.getByTestId('sales-filter-status-option-all').click();

  // Offline: this till's own figures, under the line that says so.
  await page.context().setOffline(true);
  await expect(page.getByTestId('reports-till-only')).toHaveText('This till only, offline');
  await expect(page.getByTestId('hero-median')).toHaveText('€9.52');
  await expect(page.getByTestId('card-categories')).toBeVisible();
  await expect(page.getByTestId('card-products')).toContainText('€8.00');
  await expect(page.getByTestId('card-products')).not.toContainText('€9.52');
  await page.getByTestId('sales-filter-status').click();
  await expect(page.getByTestId('sales-filter-status-option-applied')).toBeVisible();
  await expect(page.getByTestId('sales-filter-status-option-all')).toHaveText('All');
  await expect(page.getByTestId('sales-filter-status-option-applied')).toHaveText('Synced');
  await expect(page.getByTestId('sales-filter-status-option-pending')).toHaveText('Waiting to sync');
  await page.getByTestId('sales-filter-status-option-all').click();
  await expect(page.getByTestId('sales-filter-status')).toHaveText('All');
  await expect(legend).toContainText('In store');
  await expect(legend).toContainText('€9.52');
  const cashierLegend = page.getByTestId('card-cashiers-legend-0');
  await expect(cashierLegend).toContainText('cashier@demo.vendurepos.com');
  await expect(cashierLegend).toContainText('€9.52');
  await expect(page.getByTestId('card-cashiers-legend-1')).toHaveCount(0);
  const brandLegend = page.getByTestId('card-brands-legend-0');
  await expect(brandLegend).toContainText('Tally');
  await expect(brandLegend).toContainText('€8.00');
  await expect(page.getByTestId('card-brands-legend-1')).toHaveCount(0);

  await page.getByTestId('card-cashiers-open').click();
  await expect(page.getByTestId('detail-panel')).toContainText('Sales by cashier');
  await expect(page.getByTestId('detail-panel-scope')).toHaveText(/ · This till only, offline$/);
  await expect(page.getByTestId('detail-panel-table')).toContainText('cashier@demo.vendurepos.com');
  const [cashiersDownload] = await Promise.all([page.waitForEvent('download'), page.getByTestId('detail-panel-export').click()]);
  expect(cashiersDownload.suggestedFilename()).toMatch(/^sales-cashiers-this-till-(\d{4}-\d{2}-\d{2})-\1\.csv$/);
  const cashiersCsv = fs.readFileSync(await cashiersDownload.path(), 'utf8');
  expect(cashiersCsv.split('\r\n')[0]).toBe('"Cashier","Orders","Avg order","Amount"');
  await page.getByTestId('detail-panel-close').click();
  await expect(page.getByTestId('detail-panel')).toHaveCount(0);

  await page.getByTestId('card-brands-open').click();
  await expect(page.getByTestId('detail-panel')).toContainText('Sales by brand');
  await expect(page.getByTestId('detail-panel-scope')).toHaveText(/ · This till only, offline$/);
  await expect(page.getByTestId('detail-panel-table')).toContainText('Tally');
  const [brandsDownload] = await Promise.all([page.waitForEvent('download'), page.getByTestId('detail-panel-export').click()]);
  expect(brandsDownload.suggestedFilename()).toMatch(/^sales-brands-this-till-(\d{4}-\d{2}-\d{2})-\1\.csv$/);
  const brandsCsv = fs.readFileSync(await brandsDownload.path(), 'utf8');
  expect(brandsCsv.split('\r\n')[0]).toBe('"Brand","Qty","Amount","Cost","Profit","Margin %","Share"');
  await page.getByTestId('detail-panel-close').click();
  await expect(page.getByTestId('detail-panel')).toHaveCount(0);

  await page.getByTestId('card-where-sold-open').click();
  const [channelsDownload] = await Promise.all([page.waitForEvent('download'), page.getByTestId('detail-panel-export').click()]);
  expect(channelsDownload.suggestedFilename()).toMatch(/^sales-channels-this-till-(\d{4}-\d{2}-\d{2})-\1\.csv$/);
  await page.getByTestId('detail-panel-close').click();
  await expect(page.getByTestId('detail-panel')).toHaveCount(0);

  // A till-only Categories panel, open when the store's figures come back.
  await page.getByTestId('card-categories-open').click();
  await expect(page.getByTestId('detail-panel')).toContainText('Sales by category');
  await expect(page.getByTestId('detail-panel-scope')).toHaveText(/ · This till only, offline$/);
  await expect(page.getByTestId('detail-panel-table')).toContainText('€8.00');

  // Back online: the store's figures again. The report v3 has categories (8.1q), so the card stays and its panel
  // shows the store's figures, as the Products panel does; never the till's under the store's scope.
  await page.context().setOffline(false);
  await expect(page.getByTestId('reports-till-only')).toHaveCount(0);
  await expect(page.getByTestId('hero-median')).toHaveCount(0);
  await expect(page.getByTestId('card-categories')).toBeVisible();
  await expect(page.getByTestId('detail-panel-scope')).toHaveText(/^\d{4}-\d{2}-\d{2}$/);
  await expect(page.getByTestId('detail-panel-table')).toContainText('€9.52');
  await expect(page.getByTestId('detail-panel-table')).not.toContainText('€8.00');
  await expect(page.getByTestId('card-cashiers-legend-0')).toContainText('cashier@demo.vendurepos.com');
  await expect(storeBrandLegend).toContainText('€9.52');
  await page.getByTestId('detail-panel-close').click();
  await expect(page.getByTestId('detail-panel')).toHaveCount(0);

  await page.context().setOffline(true);
  await expect(page.getByTestId('reports-till-only')).toBeVisible();
  await page.getByTestId('card-brands-open').click();
  await expect(page.getByTestId('detail-panel')).toContainText('Sales by brand');
  await page.context().setOffline(false);
  // The Brands panel stays open and switches to the store's gross (€9.52), not the till's net (€8.00).
  await expect(page.getByTestId('card-categories')).toContainText('€9.52');
  await expect(page.getByTestId('detail-panel')).toContainText('Sales by brand');
  await expect(page.getByTestId('detail-panel-scope')).not.toContainText('This till only');
  await expect(page.getByTestId('detail-panel-table')).toContainText('€9.52');
  await expect(page.getByTestId('detail-panel-table')).not.toContainText('€8.00');
  await page.getByTestId('detail-panel-close').click();
  await expect(page.getByTestId('detail-panel')).toHaveCount(0);
});

// Sells two mugs and refunds one of them (€9.52, "Damaged").
async function refundOneMug(page: Page) {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€19.04');
  await typeAmount(page, '19.04');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();

  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const orders = page.getByTestId('orders-panel');
  await expect(orders.getByText(/· Synced$/)).toHaveCount(1);
  await orders.getByTestId(/^order-open-/).first().click();
  const sheet = page.getByTestId('refund-sheet');
  await sheet.getByTestId('refund-start').click();
  await sheet.getByTestId(/^refund-qty-/).first().fill('1');
  await sheet.getByTestId('refund-reason').fill('Damaged');
  await expect(sheet.getByTestId('refund-total')).toHaveText('Refund €9.52');
  await sheet.getByTestId('refund-submit').click();
  await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €9.52 to the original payment.');
}

// The same, then opens Reports.
async function reportsAfterRefund(page: Page) {
  await refundOneMug(page);
  await page.getByTestId('reports-open').click();
  await expect(page.getByTestId('reports-panel')).toBeVisible();
}

test("Reports › the store's Refunds card opens the Refunds panel with the store's refunds", async ({ page }) => {
  await reportsAfterRefund(page);
  await expect(page.getByTestId('card-refunds')).toContainText('€9.52');
  await expect(page.getByTestId('reports-till-only')).toHaveCount(0);
  await page.setViewportSize({ width: 960, height: 600 });
  await page.getByTestId('card-refunds-open').click();
  await expect(page.getByTestId('detail-panel').getByText('Refunds', { exact: true })).toBeVisible();
  await expect(page.getByTestId('detail-panel-scope')).toHaveText(/^\d{4}-\d{2}-\d{2}$/);
  const row = page.getByTestId('detail-panel-row-0');
  await expect(row).toContainText('#DEMO-');
  await expect(row).toContainText(/\d{2}:\d{2}/);
  await expect(row).toContainText('Damaged');
  await expect(row).toContainText('€9.52');
  await expect(page.getByTestId('detail-panel-row-1')).toHaveCount(0);
  await expect(page.getByTestId('detail-panel-total')).toContainText('€9.52');
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath('10s-reports-refunds-store-vendurepos.png') });
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('detail-panel-export').click()]);
  expect(download.suggestedFilename()).toMatch(/^sales-refunds-(\d{4}-\d{2}-\d{2})-\1\.csv$/);

  // The row opens its order (#1387); the order sheet shows the reference without the #.
  const reference = (await row.textContent())!.match(/#(DEMO-\d{6})/)![1];
  await page.getByTestId('detail-panel-row-0-open').click();
  await expect(page.getByTestId('detail-panel')).toHaveCount(0);
  await expect(page.getByTestId('reports-panel')).toHaveCount(0);
  await expect(page.getByTestId('order-sheet-detail')).toContainText(reference);
});

test("Reports › a refund the card processor reversed is listed as reversed in the store's Refunds panel", async ({ page }) => {
  await refundOneMug(page);
  // The demo store has no failed refunds: its v7 answer gets the correction the plugin sends when the store saw one fail.
  await page.evaluate(() => {
    const pass = window.fetch;
    window.fetch = async (input, init) => {
      const response = await pass(input, init);
      if (!String(input).includes('/tally/v1/reports/sales/v7')) return response;
      const report = await response.json();
      const [refund] = report.refundRows;
      // The comparison period has no refund.
      if (!refund) return Response.json(report);
      report.refundRows.push({ ...refund, kind: 'correction', amountMinor: -refund.amountMinor, at: new Date(Date.parse(refund.at) + 60_000).toISOString() });
      report.refunds.totalMinor = 0;
      report.byDay.at(-1).refundsMinor = 0;
      report.byHour.at(-1).refundsMinor = 0;
      return Response.json(report);
    };
  });
  await page.getByTestId('reports-open').click();
  await expect(page.getByTestId('card-refunds')).toContainText('€0.00');
  await expect(page.getByTestId('card-refunds')).not.toContainText('None in this period');
  await expect(page.getByTestId('reports-till-only')).toHaveCount(0);
  await page.setViewportSize({ width: 960, height: 600 });
  await page.getByTestId('card-refunds-open').click();
  await expect(page.getByTestId('detail-panel').getByText('Refunds', { exact: true })).toBeVisible();
  const reversed = page.getByTestId('detail-panel-row-0');
  await expect(reversed).toContainText('Refund reversed');
  await expect(reversed).toContainText('Damaged');
  await expect(reversed).toContainText(/[-−]€9\.52/);
  const refund = page.getByTestId('detail-panel-row-1');
  await expect(refund).toContainText('Damaged');
  await expect(refund).toContainText('€9.52');
  await expect(refund).not.toContainText('Refund reversed');
  await expect(page.getByTestId('detail-panel-row-2')).toHaveCount(0);
  await expect(page.getByTestId('detail-panel-total')).toContainText('€0.00');
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath('10t-reports-refund-reversed-vendurepos.png') });
});

test("Reports › this till's Refunds card opens the Refunds panel: each refund's order, time, reason and amount, and its CSV", async ({ page }) => {
  await reportsAfterRefund(page);
  await page.context().setOffline(true);
  const marker = page.getByTestId('reports-till-only');
  await expect(marker).toHaveText('This till only, offline');
  await page.setViewportSize({ width: 960, height: 600 });
  await page.getByTestId('card-refunds-open').click();
  const panel = page.getByTestId('detail-panel');
  await expect(panel.getByText('Refunds', { exact: true })).toBeVisible();
  await expect(page.getByTestId('detail-panel-scope')).toHaveText(/ · This till only, offline$/);
  const row = page.getByTestId('detail-panel-row-0');
  await expect(row).toContainText('#DEMO-');
  await expect(row).toContainText(/\d{2}:\d{2}/);
  await expect(row).toContainText('Damaged');
  await expect(row).toContainText('€9.52');
  await expect(page.getByTestId('detail-panel-row-1')).toHaveCount(0);
  await expect(page.getByTestId('detail-panel-total')).toContainText('€9.52');
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath('10r-reports-refunds-panel-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);

  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('detail-panel-export').click()]);
  expect(download.suggestedFilename()).toMatch(/^sales-refunds-this-till-(\d{4}-\d{2}-\d{2})-\1\.csv$/);
  const csv = fs.readFileSync(await download.path(), 'utf8');
  expect(csv.split('\r\n')[0]).toBe('"Order","Time","Reason","Amount"');
  expect(csv.split('\r\n')[1]).toMatch(/^"#DEMO-[^"]*","\d{2}:\d{2}[^"]*","Damaged",/);
  expect(csv.split('\r\n')[1]).toContain('9.52');

  // Back online the panel stays open and switches to the store's refunds, as the Brands panel does.
  await page.context().setOffline(false);
  await expect(marker).toHaveCount(0);
  await expect(page.getByTestId('detail-panel-scope')).not.toContainText('This till only');
  await expect(row).toContainText('€9.52');
  await page.getByTestId('detail-panel-close').click();
  await expect(panel).toHaveCount(0);
});

// The demo answers v7, which shows every card. The v4 switch is the only browser path
// to a hidden store card, so we can check that its open panel stays closed (#654).
test('a store card the report hides closes its open panel, and it stays closed (#654)', async ({ page }) => {
  await page.addInitScript(key => localStorage.setItem(key, '4'), DEMO_REPORT_VERSION_KEY);
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect.poll(async () => (await demoState(page))?.orders.length).toBe(4);
  await page.getByTestId('reports-open').click();
  await expect(page.getByTestId('reports-panel')).toBeVisible();

  await expect(page.getByTestId('card-categories')).toContainText('€9.52');
  await expect(page.getByTestId('card-brands')).toHaveCount(0);
  await expect(page.getByTestId('card-cashiers')).toHaveCount(0);

  await page.context().setOffline(true);
  await expect(page.getByTestId('reports-till-only')).toHaveText('This till only, offline');
  await expect(page.getByTestId('card-brands-legend-0')).toContainText('Tally');
  await page.getByTestId('card-brands-open').click();
  await expect(page.getByTestId('detail-panel')).toContainText('Sales by brand');
  await expect(page.getByTestId('detail-panel-scope')).toHaveText(/ · This till only, offline$/);

  await page.context().setOffline(false);
  await expect(page.getByTestId('reports-till-only')).toHaveCount(0);
  await expect(page.getByTestId('card-categories')).toContainText('€9.52');
  await expect(page.getByTestId('card-brands')).toHaveCount(0);
  await expect(page.getByTestId('detail-panel')).toHaveCount(0);

  await page.context().setOffline(true);
  await expect(page.getByTestId('reports-till-only')).toBeVisible();
  await expect(page.getByTestId('card-brands-legend-0')).toContainText('Tally');
  await expect(page.getByTestId('detail-panel')).toHaveCount(0);
  await page.context().setOffline(false);
});

test("Reports' Categories card names the till's categories", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect.poll(async () => (await demoState(page))?.orders.length).toBe(4);

  await page.getByTestId('reports-open').click();
  await expect(page.getByTestId('reports-panel')).toBeVisible();
  await expect(page.getByTestId('reports-till-only')).toHaveCount(0);
  const categories = page.getByTestId('card-categories');
  await expect(categories).toContainText('Drinkware');
  await page.context().setOffline(true);
  await expect(page.getByTestId('reports-till-only')).toHaveText('This till only, offline');
  await expect(categories).toContainText('Drinkware');
  await expect(categories).toContainText('€8.00');
  await expect(categories).not.toContainText('Uncategorised');
  await page.context().setOffline(false);
});

test('Reports names a store cashier this till never saw by its id', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expect.poll(async () => (await demoState(page))?.orders.length).toBe(4);
  // The store's copy of the sale now names another till's cashier; this till's own order keeps its cashier.
  await page.evaluate((key) => {
    const state = JSON.parse(localStorage.getItem(key)!);
    state.orders[state.orders.length - 1].cashierRef = 'till-2@demo.vendurepos.com';
    localStorage.setItem(key, JSON.stringify(state));
  }, DEMO_STORAGE_KEY);
  await page.reload();
  await expectSignedIn(page);
  await page.getByTestId('reports-open').click();
  const legend = page.getByTestId('card-cashiers-legend-0');
  await expect(legend).toContainText('till-2@demo.vendurepos.com');
  await expect(legend).toContainText('€9.52');
  await expect(legend).not.toContainText('Unknown');

  // Offline: the till's own figures never take the store's cashier.
  await page.context().setOffline(true);
  await expect(page.getByTestId('reports-till-only')).toBeVisible();
  await expect(legend).toContainText('cashier@demo.vendurepos.com');
});

test("the store view's cashier filter lists another till's cashiers, and keeps them while one is picked", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  for (const orderCount of [4, 5]) {
    await (await productTile(page, 'Tally Fixture Mug')).click();
    await checkout(page);
    await typeAmount(page, '9.52');
    await takePayment(page);
    await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
    await page.getByTestId('receipt').getByTestId('new-sale').click();
    await expect.poll(async () => (await demoState(page))?.orders.length).toBe(orderCount);
  }
  await page.evaluate((key) => {
    const state = JSON.parse(localStorage.getItem(key)!);
    state.orders[3].cashierRef = 'till-2@demo.vendurepos.com';
    state.orders[4].cashierRef = 'till-3@demo.vendurepos.com';
    localStorage.setItem(key, JSON.stringify(state));
  }, DEMO_STORAGE_KEY);
  await page.reload();
  await expectSignedIn(page);
  await page.getByTestId('reports-open').click();
  const secondRow = page.getByTestId('card-cashiers-legend-1');
  await expect(secondRow).toBeVisible();

  const filter = page.getByTestId('sales-filter-cashier');
  const tillThree = page.getByTestId('sales-filter-cashier-option-till-3@demo.vendurepos.com');
  const localCashier = page.getByTestId('sales-filter-cashier-option-cashier@demo.vendurepos.com');
  await filter.click();
  await expect(tillThree).toBeVisible();
  await expect(localCashier).toBeVisible();
  await expect(page.locator('[data-testid^="sales-filter-cashier-option-"]:not([data-testid$="-check"])')).toHaveText(['Everyone', 'cashier@demo.vendurepos.com', 'till-2@demo.vendurepos.com', 'till-3@demo.vendurepos.com']);
  await page.screenshot({ path: test.info().outputPath('10q-reports-filters-vendurepos.png') });
  await filter.click();
  const registerFilter = page.getByTestId('sales-filter-register');
  await registerFilter.click();
  await expect(page.getByTestId('sales-filter-register-option-all')).toHaveText('All registers');
  await expect(page.getByRole('radio', { name: 'All', exact: true })).toHaveCount(0);
  await registerFilter.click();
  await filter.click();
  await tillThree.click();
  const firstRow = page.getByTestId('card-cashiers-legend-0');
  await expect(firstRow).toContainText('till-3@demo.vendurepos.com');
  await expect(firstRow).toContainText('€9.52');
  await expect(secondRow).toHaveCount(0);

  await filter.click();
  await expect(page.getByTestId('sales-filter-cashier-option-till-2@demo.vendurepos.com')).toBeVisible();
  await page.getByTestId('sales-filter-cashier-option-all').click();
  await expect(secondRow).toBeVisible();
  await page.context().setOffline(true);
  await expect(page.getByTestId('reports-till-only')).toBeVisible();
  await filter.click();
  await expect(localCashier).toBeVisible();
  await expect(tillThree).toHaveCount(0);
});

test("Reports shows this till's figures only when the store refuses the report", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vendurepos.demo.report_forbidden', '1'));
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('reports-open').click();
  await expect(page.getByTestId('reports-panel')).toBeVisible();
  await expect(page.getByTestId('reports-till-only')).toHaveText('This till only');
  // Loading reads the same line, so the store's answer is checked too.
  await expect(page.getByTestId('reports-till-only')).toHaveAttribute('data-status', 'forbidden');
  await expect(page.getByTestId('card-categories')).toBeVisible();
  await expect(page.getByTestId('hero-median')).toBeVisible();
  // The print and the CSV say so too, so a till-only export cannot pass for the store's (8.1n).
  await page.getByTestId('reports-print-summary').click();
  const summary = await page.frameLocator('#vendurepos-print').locator('p').allTextContents();
  expect(summary.slice(0, 2)).toEqual(['Sales summary', 'This till only']);
  const [download] = await Promise.all([page.waitForEvent('download'), page.getByTestId('reports-export-csv').click()]);
  expect(download.suggestedFilename()).toMatch(/^sales-summary-this-till-(\d{4}-\d{2}-\d{2})-\1\.csv$/);
  const csv = fs.readFileSync(await download.path(), 'utf8');
  expect(csv.split('\r\n')[1]).toBe('"Scope","This till only","",""');
  await expect(page.getByTestId('reports-print-error')).toHaveCount(0);
  await expect(page.getByTestId('reports-export-error')).toHaveCount(0);
  // A till-only panel says so on screen and in its file name (8.1n).
  await page.getByTestId('card-categories-open').click();
  await expect(page.getByTestId('detail-panel')).toContainText('Sales by category');
  await expect(page.getByTestId('detail-panel-scope')).toHaveText(/^(\d{4}-\d{2}-\d{2}) · This till only$/);
  const [panelDownload] = await Promise.all([page.waitForEvent('download'), page.getByTestId('detail-panel-export').click()]);
  expect(panelDownload.suggestedFilename()).toMatch(/^sales-categories-this-till-(\d{4}-\d{2}-\d{2})-\1\.csv$/);
  await page.getByTestId('detail-panel-close').click();
  await expect(page.getByTestId('detail-panel')).toHaveCount(0);
});

test('Reports opens on the drawer card: since, float + cash sales = expected, Print X-report and the register panel', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();

  await page.getByTestId('reports-open').click();
  const drawer = page.getByTestId('reports-drawer');
  await expect(drawer.getByTestId('reports-drawer-status')).toHaveText(/^Register · Open since \d{2}:\d{2} · .+$/);
  await expect(drawer.getByTestId('reports-drawer-float')).toHaveText('Opening float €100.00');
  await expect(drawer.getByTestId('reports-drawer-cash-sales')).toHaveText('Cash sales · 1 €9.52');
  await expect(drawer.getByTestId('reports-drawer-expected')).toHaveText('Expected in drawer €109.52');

  await expect(drawer.getByTestId('reports-drawer-print-x')).toHaveText('Print X-report');
  await drawer.getByTestId('reports-drawer-print-x').click();
  await expect(page.frameLocator('#vendurepos-print').locator('p', { hasText: 'X report · Register open' })).toHaveCount(1);
  await expect(page.locator('#vendurepos-print')).toHaveAttribute('title', 'X report');
  const printed = await page.frameLocator('#vendurepos-print').locator('p').allTextContents();
  expect(printed).toEqual(expect.arrayContaining(['X report · Register open', 'Opening float €100.00']));
  expect(printed).not.toContain(APP_EN['vendurepos.x_report_notice.failed_refunds_unchecked']);
  await expect(drawer.getByTestId('reports-drawer-print-error')).toHaveCount(0);

  await expect(drawer.getByTestId('reports-drawer-open-register')).toHaveAttribute('aria-label', 'Open the register panel');
  await drawer.getByTestId('reports-drawer-open-register').click();
  await expect(page.getByTestId('register-panel')).toBeVisible();
});

test('a demo cashier refunds a mug from the order sheet; stock comes back and expected cash drops', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  // Two mugs, €8.00 + 19 % = €9.52 each, paid in cash.
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€19.04');
  await typeAmount(page, '19.04');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  const sold = await mugStock(page);

  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const panel = page.getByTestId('orders-panel');
  await expect(panel.getByText(/· Synced$/)).toHaveCount(1);
  await panel.getByTestId(/^order-open-/).first().click();
  const sheet = page.getByTestId('refund-sheet');
  const refundOneMug = async () => {
    await sheet.getByTestId(/^refund-qty-/).first().fill('1');
    await sheet.getByTestId('refund-reason').fill('Damaged');
    await expect(sheet.getByTestId('refund-total')).toHaveText('Refund €9.52');
    await sheet.getByTestId('refund-submit').click();
    await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €9.52 to the original payment.');
  };
  await sheet.getByTestId('refund-start').click();
  await refundOneMug();
  expect(sold).toBe(MUG_SEED_STOCK - 2);
  await expect.poll(() => mugStock(page)).toBe(MUG_SEED_STOCK - 1);

  // The sheet re-read the order: one mug is left, and refunding it leaves nothing to refund.
  await sheet.getByTestId('refund-start').click();
  await expect(sheet.getByTestId('refund-form')).toContainText('1 left to refund');
  await refundOneMug();
  await expect(sheet.getByTestId('refund-start')).toHaveCount(0);

  // €100.00 float + €19.04 cash sale − €19.04 cash refunded.
  await page.getByTestId('orders-open').click();
  await openRegisterPanel(page);
  await expect(page.getByTestId('register-panel').getByTestId('register-panel-expected')).toContainText('€100.00');
});

test('a demo cashier refunds the shipping and a custom amount, and keeps some back', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  const form = cart.getByRole('group', { name: 'Add charge' });
  await cart.getByTestId('add-charge').click();
  await form.getByRole('button', { name: 'Shipping', exact: true }).click();
  await form.getByLabel(CHARGE_NAME_LABEL.Shipping, { exact: true }).fill('Courier');
  await form.getByLabel('Amount', { exact: true }).fill('5.00');
  await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  await expect(form).toHaveCount(0);
  await checkout(page);
  await expectBalanceAsEntry(page, '€24.99');
  await typeAmount(page, '24.99');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();

  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const panel = page.getByTestId('orders-panel');
  await expect(panel.getByText(/· Synced$/)).toHaveCount(1);
  await panel.getByTestId(/^order-open-/).first().click();
  const sheet = page.getByTestId('refund-sheet');
  const start = sheet.getByTestId('refund-start');
  const total = sheet.getByTestId('refund-total');
  const submit = sheet.getByTestId('refund-submit');
  const shipping = sheet.getByTestId('refund-shipping');
  const adjustment = sheet.getByTestId('refund-adjustment');
  const quantity = sheet.getByTestId(/^refund-qty-/).first();
  const reason = sheet.getByTestId('refund-reason');
  const message = sheet.getByTestId('refund-message');
  await start.click();
  await expect(total).toHaveText('Pick items or enter an amount to refund.');
  await expect(submit).toBeDisabled();
  await expect(sheet.getByTestId('refund-form')).toContainText('Up to €5.95');
  await reason.fill('Damaged');
  await shipping.fill('6.00');
  await expect(total).toHaveText('Only €5.95 of shipping is left to refund.');
  await expect(submit).toBeDisabled();
  await shipping.fill('5.95');
  await adjustment.fill('abc');
  await expect(total).toHaveText('Enter the amount as a number.');
  await quantity.fill('1');
  await sheet.getByTestId('refund-cancel').click();
  await start.click();
  await expect(quantity).toHaveValue('');
  await expect(shipping).toHaveValue('');
  await expect(adjustment).toHaveValue('');
  await expect(reason).toHaveValue('');
  await reason.fill('Damaged');
  await shipping.fill('5.95');
  await quantity.fill('1');
  await adjustment.fill('-1.00');
  await expect(total).toHaveText('Refund €14.47');
  await page.screenshot({ path: test.info().outputPath('07r-refund-shipping-amount-vendurepos.png') });
  await submit.click();
  await expect(message).toHaveText('Refunded €14.47 to the original payment.');

  await start.click();
  await expect(shipping).toHaveCount(0);
  await expect(adjustment).toHaveValue('');
  await reason.fill('Damaged');
  await adjustment.fill('11.00');
  await expect(total).toHaveText('Only €10.52 is left to refund at the till.');
  await expect(submit).toBeDisabled();
  await adjustment.fill('');
  await quantity.fill('1');
  await expect(total).toHaveText('Refund €9.52');
  await submit.click();
  await expect(message).toHaveText('Refunded €9.52 to the original payment.');

  await expect(start).toBeVisible();
  await start.click();
  await expect(sheet.getByTestId('refund-restock')).toHaveCount(0);
  await adjustment.fill('1.00');
  await reason.fill('Goodwill');
  await submit.click();
  await expect(message).toHaveText('Refunded €1.00 to the original payment.');
  await expect(start).toHaveCount(0);
  await page.getByTestId('orders-open').click();
  await openRegisterPanel(page);
  await expect(page.getByTestId('register-panel').getByTestId('register-panel-expected')).toContainText('€100.00');
});

test('the demo signs in with one click, sells, runs a register day, keeps it over a reload and resets, all in the page', async ({ page }) => {
  test.setTimeout(3 * 60_000);
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  const cspConsole: string[] = [];
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error') consoleErrors.push(message.text());
    if (/Content Security Policy/i.test(message.text())) cspConsole.push(message.text());
  });

  // The served CSP still lets the SQLite worker compile its wasm, on a script response as on the page.
  const script = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith('.js'));
  await page.goto('/');
  const origin = new URL(page.url()).origin;
  expect((await script).headers()['content-security-policy']).toContain("'wasm-unsafe-eval'");

  // The public credentials and one click to sign in, then the 10 seeded products.
  await expect(page).toHaveURL(/\/demo$/);
  // Headings in order (Lighthouse heading-order): the header's h1, then the card's h2, and nothing deeper.
  await expect(page.getByRole('heading', { level: 1, name: 'Demo' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'VendurePOS demo store' })).toBeVisible();
  await expect(page.getByRole('heading', { level: 3 })).toHaveCount(0);
  const credentials = page.getByTestId('demo-credentials');
  await expect(credentials).toContainText(`Store URL ${DEMO_STORE_ORIGIN}`);
  await expect(credentials).toContainText('Email cashier@demo.vendurepos.com');
  await expect(credentials).toContainText('Password demo1234');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  expect(await page.getByTestId('sign-in-email').count()).toBe(0);
  await openAllProducts(page);
  // The whole seed is on the till: the In Stock pill (on by default) is tapped off to show the shelf's sold-out products too.
  await page.getByTestId('filter-chip-inStock').click();
  for (const { name } of CATALOGUE) await expect(page.getByText(name, { exact: true }).first()).toBeVisible();
  expect(CATALOGUE).toHaveLength(30);

  // A sale: the register opened with €100.00, 2 × mug for cash, €8.00 × 2 + 19 % = €19.04.
  await openRegister(page);
  const cart = page.getByTestId('cart');
  const tender = page.getByTestId('tender-pane');
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const line = cart.getByTestId('cart-line-TALLY-MUG');
  await expect(line).toBeVisible();
  const inCart = page.getByTestId(`in-cart-${MUG_PRODUCT_ID}`);
  await expectInCart(inCart, 1);
  await openQuantityPopover(page, line);
  await page.getByTestId('quantity-popover-keypad-key-2').click();
  await page.getByTestId('quantity-popover-done').click();
  await expectInCart(inCart, 2);
  await checkout(page);
  await expectBalanceAsEntry(page, '€19.04');
  await typeAmount(page, '19.04');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt').getByTestId('receipt-total')).toContainText('€19.04');
  const reference = (await page.getByTestId('receipt-order').innerText()).match(/^Order (\S+)/)![1];
  expect(reference).toHaveLength(8);
  await page.getByTestId('new-sale').click();

  // Settled: synced in the Orders panel, nothing pending and nothing needing attention.
  const entries = await orderEntries(page);
  await expect(entries).toHaveText([/€19\.04 · Synced$/]);
  await expect(page.getByTestId('orders-panel').getByText('Needs attention', { exact: true })).toHaveCount(0);
  await expect(page.getByTestId('sync-status')).toHaveCount(0);
  await expect(page.getByTestId('orders-rejected')).toHaveCount(0);
  await expect(page.getByTestId('orders-panel')).toContainText(reference);
  // The store table also lists this sale, newest first as order 4; its store code differs from the local receipt reference.
  await expect(await storeRows(page)).toHaveText([/DEMO-000004/, ...SEEDED_ORDERS]);
  await page.getByTestId('orders-open').click();
  expect(await mugStock(page)).toBe(MUG_SEED_STOCK - 2);

  // A register day: counted and closed, €100.00 + €19.04 expected, and the Z report.
  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  await expect(panel.getByTestId('register-panel-expected')).toContainText('€119.04');
  await panel.getByTestId('register-panel-close').click();
  const count = page.getByTestId('register-count');
  await count.getByTestId('count-amount').fill('119.04');
  await expect(count.getByTestId('count-close')).toHaveText('Close & print');
  await count.getByTestId('count-close').click();
  const sheet = page.getByTestId('closure-sheet');
  await expectClosureCash(page, 'Expected', '€119.04');
  await expectClosureCash(page, 'Counted', '€119.04');
  await expect(page.getByTestId('closure-blind-counted')).toHaveCount(0);
  await expect(page.locator('#vendurepos-print')).toHaveAttribute('title', 'Z report #1');
  const printed = await page.frameLocator('#vendurepos-print').locator('p').allTextContents();
  expect(printed).toEqual(expect.arrayContaining([
    'Z report · Closure #1', 'Sales 1', 'Sales total €19.04', 'Opening float €100.00', 'Cash sales €19.04',
    'Cash expected €119.04', 'Cash counted €119.04', 'Cash variance €0.00',
  ]));
  await page.evaluate(() => document.getElementById('vendurepos-print')!.remove());
  await sheet.getByTestId('closure-print').click();
  await expect(page.locator('#vendurepos-print')).toHaveAttribute('title', 'Z report #1');
  // The simulated store applied the closure (held until the session's order went, lib/closure-hold.ts).
  await expect.poll(async () => (await demoState(page))?.closures.length, { timeout: 30_000 }).toBe(1);
  await sheet.getByTestId('closure-done').click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('register-open-panel')).toHaveCount(0);

  // A reload keeps it all: still signed in, the one order once, the stock 2 down, the register closed.
  await page.reload();
  await expectSignedIn(page);
  await expect(await orderEntries(page)).toHaveText([/€19\.04 · Synced$/]);
  await page.getByTestId('orders-open').click();
  // Three historic orders are seeded on the simulated server.
  expect((await demoState(page))!.orders).toHaveLength(4);
  expect(await mugStock(page)).toBe(MUG_SEED_STOCK - 2);
  await expect(page.getByTestId('open-register-card')).toBeVisible();
  await expect(page.getByTestId('register-open-panel')).toHaveCount(0);

  // Nothing left the page's own origin, and nothing broke the CSP.
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.filter((url) => new URL(url).origin !== origin && url !== DEMO_CAPTURE_URL)).toEqual([]);
  expect(cspConsole).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('a second close prints its own Z report, and a print that fails says so', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const sheet = page.getByTestId('closure-sheet');
  const frame = page.locator('#vendurepos-print');
  const lines = page.frameLocator('#vendurepos-print').locator('p');
  const failed = page.getByTestId('closure-print-failed');

  await openRegister(page, '100.00');
  await openRegisterPanel(page);
  await page.getByTestId('register-panel-close').click();
  await page.getByTestId('count-amount').fill('100.00');
  await page.getByTestId('count-close').click();
  await expect(frame).toHaveAttribute('title', 'Z report #1');
  await sheet.getByTestId('closure-done').click();

  await openRegister(page, '50.00');
  await openRegisterPanel(page);
  await page.getByTestId('register-panel-close').click();
  await page.getByTestId('count-amount').fill('50.00');
  await page.evaluate(() => {
    window.originalCreateElement = document.createElement;
    document.createElement = (tag: string, options?: ElementCreationOptions) => {
      if (tag === 'iframe') throw new Error('Print failed');
      return window.originalCreateElement.call(document, tag, options);
    };
  });
  await page.getByTestId('count-close').click();
  await expect(failed).toHaveText("The Z report didn't print. Use Print the Z report to try again.");
  await expect(sheet).toBeVisible();
  await page.evaluate(() => { document.createElement = window.originalCreateElement; });
  await sheet.getByTestId('closure-print').click();
  await expect(failed).toHaveCount(0);
  await expect(frame).toHaveAttribute('title', 'Z report #2');
  expect(await lines.allTextContents()).toContain('Cash counted €50.00');
  await sheet.getByTestId('closure-done').click();

  await openRegister(page, '20.00');
  await openRegisterPanel(page);
  await page.getByTestId('register-panel-close').click();
  await page.getByTestId('count-amount').fill('20.00');
  await page.getByTestId('count-close').click();
  await expect(frame).toHaveAttribute('title', 'Z report #3');
  expect(await lines.allTextContents()).toContain('Cash counted €20.00');
});

test('a till without the approve permission counts blind; after closing it sees what it counted, sent for review, and no expected figure', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vendurepos.demo.till_role', '1'));
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  await expect(panel).toBeVisible();
  await expect(panel.getByTestId('register-panel-expected')).toHaveCount(0);
  await panel.getByTestId('register-panel-close').click();
  const count = page.getByTestId('register-count');
  await count.getByTestId('count-amount').fill('100.00');
  await expect(count.getByTestId('count-variance')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('09j-register-count-blind-vendurepos.png') });
  await expect(count.getByTestId('count-close')).toHaveText('Close register');
  await count.getByTestId('count-close').click();

  const sheet = page.getByTestId('closure-sheet');
  await expect(page.getByTestId('closure-blind-counted')).toHaveText('Cash counted €100.00 · sent for review');
  await expect(sheet.getByTestId('closure-figures')).toHaveCount(0);
  await expect(sheet.getByTestId('closure-expected-cash')).toHaveCount(0);
  await expect(sheet.getByTestId('closure-print')).toHaveCount(0);
  await expect(sheet).not.toContainText(/Expected|variance/i);
  await expect(page.locator('#vendurepos-print')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('09k-register-closed-blind-vendurepos.png') });
  await sheet.getByTestId('closure-done').click();
  const card = page.getByTestId('open-register-card');
  await expect(card).toBeVisible();
  const lastClosure = card.getByTestId('open-register-last-closure');
  await expect(lastClosure).toContainText('Closure 1');
  await expect(lastClosure).not.toContainText('€');
  await expect(card.getByTestId('open-register-chip-last')).toHaveCount(0);
});

test("at phone width the Products and Cart tabs are a bar at the foot, with the cart's count over its icon", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const bar = page.getByTestId('phone-tab-bar');
  const cart = page.getByTestId('tab-cart');
  const products = page.getByTestId('tab-products');
  const count = page.getByTestId('tab-cart-count');
  const barBox = (await bar.boundingBox())!;
  const catalogue = (await page.getByTestId('till-catalogue').boundingBox())!;
  expect(Math.abs(barBox.y + barBox.height - 844)).toBeLessThanOrEqual(1);
  expect(barBox.y).toBeGreaterThan(catalogue.y);
  await expect(count).toHaveCount(0);

  await cart.click();
  await openRegister(page);
  await products.click();
  const search = page.getByRole('searchbox');
  await search.fill('Mug');
  const mug = await productTile(page, 'Tally Fixture Mug');
  await mug.click();
  await expectInCart(count, 1);
  await mug.click();
  await expectInCart(count, 2);
  await cart.click();
  await expect(page.getByTestId('checkout')).toBeVisible();
  await products.click();
  await expect(search).toHaveValue('Mug');

  await cart.click();
  await expect(cart).toHaveAttribute('aria-selected', 'true');
  const button = (await page.getByTestId('checkout').boundingBox())!;
  expect(button.y + button.height).toBeLessThanOrEqual((await bar.boundingBox())!.y);
  await page.screenshot({ path: test.info().outputPath('02p-sell-phone-vendurepos.png') });

  await checkout(page);
  await typeAmount(page, '19.04');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt).toBeVisible();
  await expect(bar).toBeVisible();
  await page.emulateMedia({ media: 'print' });
  await expect(bar).toBeHidden();
  await expect(receipt).toBeVisible();
  await page.emulateMedia({ media: 'screen' });
  await page.setViewportSize({ width: 1280, height: 800 });
  await expect(bar).toHaveCount(0);
});

test('at phone width the Cart tab does not count the finished sale on the paid screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const cart = page.getByTestId('tab-cart');
  const products = page.getByTestId('tab-products');
  const count = page.getByTestId('tab-cart-count');
  await cart.click();
  await openRegister(page);
  await products.click();
  const search = page.getByRole('searchbox');
  await search.fill('Mug');
  const mug = await productTile(page, 'Tally Fixture Mug');
  await mug.click();
  await expectInCart(count, 1);

  await cart.click();
  await checkout(page);
  await typeAmount(page, '20.00');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt).toBeVisible();
  await expect(count).toHaveCount(0);
  await expect(cart).toHaveAccessibleName('Cart');

  await products.click();
  await expect(receipt).toBeHidden();
  await cart.click();
  await expect(receipt).toBeVisible();
  await receipt.getByTestId('new-sale').click();
  await products.click();
  await search.fill('Mug');
  await mug.click();
  await expectInCart(count, 1);
  await expect(cart).toHaveAccessibleName(/^Cart \(1\)/);
});

test('checkout at phone width has no Products and Cart bar, also when the window narrows during it', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();

  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  const bar = page.getByTestId('phone-tab-bar');
  await expect(tender).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(tender).toBeVisible();
  await expect(bar).toHaveCount(0);

  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(bar).toBeVisible();
  await expect(page.getByTestId('tab-cart')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible();

  await checkout(page);
  await expect(bar).toHaveCount(0);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect(bar).toBeVisible();
});

test('one click from a fresh visit at phone width', async ({ page }) => {
  const requests: string[] = [];
  page.on('request', (request) => requests.push(request.url()));
  const cspConsole: string[] = [];
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) cspConsole.push(message.text());
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/demo');
  const origin = new URL(page.url()).origin;
  await expect(page.getByTestId('demo-enter')).toBeInViewport();
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await expect(page.getByTestId('signed-in-store')).toHaveCount(0);
  await page.getByTestId('tab-cart').click();
  await page.getByTestId('open-register-amount').fill('100.00');
  await page.getByTestId('open-register-button').click();
  await expect(page.getByTestId('register-open-panel')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  // The v2 frame: Sign out is in the cashier sheet and Settings in the drawer, each one tap behind the bar.
  await expect(page.getByTestId('register-bar-cashier')).toBeInViewport();
  await expect(page.getByTestId('register-bar-menu')).toBeInViewport();
  await page.getByTestId('register-bar-cashier').click();
  await expect(page.getByTestId('sign-out')).toBeInViewport();
  await expect(page.getByTestId('sign-out')).toBeEnabled();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('cashier-sheet')).toHaveCount(0);
  await page.getByTestId('register-bar-menu').click();
  await expect(page.getByTestId('settings-open')).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('nav-drawer')).toHaveCount(0);
  await expect(page.getByTestId('register-open-panel')).toBeInViewport();
  await openRegisterPanel(page);
  await expect(page.getByTestId('register-panel-dismiss')).toBeInViewport();
  await page.getByTestId('register-panel-dismiss').click();
  await expect(page.getByTestId('register-panel')).toHaveCount(0);
  expect(requests.length).toBeGreaterThan(0);
  expect(requests.filter((url) => new URL(url).origin !== origin && url !== DEMO_CAPTURE_URL)).toEqual([]);
  expect(cspConsole).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test('the sign-in screen links to the demo', async ({ page }) => {
  const cspConsole: string[] = [];
  const consoleErrors: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) cspConsole.push(message.text());
    if (message.type() === 'error') consoleErrors.push(message.text());
  });
  await page.goto('/sign-in');
  await expect(page.getByTestId('sign-in-email')).toBeVisible();
  await expect(page.getByTestId('sign-in-try-demo')).toBeVisible();
  await expect(page.getByRole('heading', { level: 2, name: 'Sign in to Vendure' })).toBeVisible();
  await expect(page.getByTestId('sign-in-kind-password')).toHaveText('Email and password');
  await expect(page.getByTestId('sign-in-kind-api-key')).toHaveText('Device key');
  await expect(page.getByText('Barcode field (optional)')).toBeVisible();
  await expect(page.getByTestId('sign-in-submit')).toHaveText('Sign in');
  await expect(page.getByTestId('sign-in-try-demo')).toHaveText('Try the demo');
  // The worker makes this docs/v2-parity/demo-pairs/12-sign-in-vendurepos.webp.
  await page.setViewportSize({ width: 960, height: 600 });
  // #765: at 960×600 the heading is whole at the top, and the demo link is reached by scrolling.
  await expect(page.getByRole('heading', { level: 2, name: 'Sign in to Vendure' })).toBeInViewport({ ratio: 1 });
  await page.getByTestId('sign-in-try-demo').scrollIntoViewIfNeeded();
  await expect(page.getByTestId('sign-in-try-demo')).toBeInViewport({ ratio: 1 });
  await page.getByRole('heading', { level: 2, name: 'Sign in to Vendure' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('12-sign-in-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await page.getByTestId('sign-in-try-demo').click();
  await expect(page).toHaveURL(/\/demo$/);
  await page.goto('/sign-in');
  await page.getByTestId('sign-in-url').fill(DEMO_STORE_ORIGIN);
  await page.getByTestId('sign-in-email').fill('cashier@demo.vendurepos.com');
  await page.getByTestId('sign-in-password').fill('demo1234');
  await page.getByTestId('sign-in-submit').click();
  await expectSignedIn(page);
  expect(cspConsole).toEqual([]);
  expect(consoleErrors).toEqual([]);
});

test("a sign-in error shows the catalogue's English with its values filled, and the button reads Signing in… meanwhile (9.3)", async ({ page }) => {
  await page.goto('/sign-in');
  await page.getByTestId('sign-in-kind-api-key').click();
  let release!: () => void;
  const gate = new Promise<void>(r => { release = r; });
  await page.route('http://127.0.0.1:9/**', async route => { await gate; await route.abort(); });
  await page.getByTestId('sign-in-url').fill('http://127.0.0.1:9');
  await page.getByTestId('sign-in-api_key').fill('not-a-key');
  await page.getByTestId('sign-in-submit').click();
  await expect(page.getByTestId('sign-in-submit')).toHaveText('Signing in…');
  release();
  await expect(page.getByTestId('sign-in-error')).toHaveText('Could not reach Vendure at http://127.0.0.1:9: Failed to fetch');
  await expect(page.getByTestId('sign-in-submit')).toHaveText('Sign in');
});

test('the demo export serves a sitemap, a robots.txt that names it, and share tags with a canonical', async ({ page, request }) => {
  const sitemap = await request.get('/sitemap.xml');
  expect(sitemap.status()).toBe(200);
  expect(sitemap.headers()['content-type']).toContain('xml');
  const xml = await sitemap.text();
  expect(xml).toContain('<loc>https://demo.vendurepos.com/</loc>');
  expect(xml).toContain('<loc>https://demo.vendurepos.com/demo</loc>');
  const robots = await request.get('/robots.txt');
  expect(robots.headers()['content-type']).toContain('text/plain');
  expect(await robots.text()).toContain('Sitemap: https://demo.vendurepos.com/sitemap.xml');
  await page.goto('/demo');
  await expect(page.locator('link[rel="canonical"]')).toHaveAttribute('href', 'https://demo.vendurepos.com/demo');
  await expect(page.locator('meta[property="og:image"]')).toHaveAttribute('content', 'https://vendurepos.com/opengraph-image');
  await expect(page.locator('meta[property="og:url"]')).toHaveAttribute('content', 'https://demo.vendurepos.com/demo');
  await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute('content', 'summary_large_image');
});

test('a storage start failure replaces the sale with its notice, a Reload button and the error to report', async ({ page }) => {
  // No SQLite wasm: the worker's storage cannot start, so the order store's open fails (lib/storage-start-failure.ts).
  await page.route('**/sqlite3.wasm', (route) => route.abort());
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expect(page.getByTestId('storage-failure')).toHaveText("Local storage didn't start. Reload this page.", { timeout: 30_000 });
  await expect(page.getByTestId('storage-failure-reload')).toBeVisible();
  await expect(page.getByTestId('storage-failure-detail')).toContainText('StorageWorkerStartError');
  await expect(page.getByTestId('signed-in-store')).toHaveCount(0);
});

test("Settings keeps the scanner's shortest code for this till", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openSettings(page, 'barcode');
  const gap = page.getByTestId('scanner-key-gap');
  await expect(gap).toHaveValue('24');
  await expect(page.getByTestId('scanner-min-length')).toHaveValue('8');
  await gap.fill('60');
  await page.getByTestId('scanner-min-length').fill('5');
  await page.getByTestId('settings-save').click();
  await expect(page.getByTestId('settings-error')).toHaveText('Enter a gap from 10 to 50 ms.');
  await page.reload();
  await openSettings(page, 'barcode');
  await expect(gap).toHaveValue('24');
  await expect(page.getByTestId('scanner-min-length')).toHaveValue('8');
  await page.getByTestId('scanner-min-length').fill('3');
  await page.getByTestId('settings-save').click();
  await expect(page.getByTestId('settings-error')).toBeVisible();
  await gap.fill('40');
  await page.getByTestId('scanner-min-length').fill('5');
  await page.getByTestId('settings-save').click();
  await expect(page.getByTestId('settings-saved')).toBeVisible();
  // Back while the stack is till → Settings: one till, whose register still opens (a pushed second till couldn't).
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('signed-in-store')).toHaveCount(1);
  await expect(page.getByTestId('open-register-card').getByTestId('open-register-amount')).toBeEditable();
  await openSettings(page, 'barcode');
  await page.reload();
  await openSettings(page, 'barcode');
  await expect(page.getByTestId('scanner-min-length')).toHaveValue('5');
  await expect(gap).toHaveValue('40');
  await expect(gap).toBeInViewport();
  await expect(page.getByTestId('scanner-min-length')).toBeInViewport();
  await page.screenshot({ path: test.info().outputPath('11-settings-barcode-scanning-vendurepos.png') });
  await expect(page.getByTestId('settings-barcode-field')).toContainText('Barcode custom field:');
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await expect(page.getByTestId('signed-in-store')).toHaveCount(1);
  await expect(page.getByTestId('open-register-card').getByTestId('open-register-amount')).toBeEditable();
});

test('Settings shows one section at a time, General first, and stacks behind Menu at phone width', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await page.getByTestId('settings-open').click();
  await expect(page.getByTestId('settings-section-general')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('catalogue-settings-auto')).toBeVisible();
  await expect(page.getByTestId('price-edit-toggle')).toHaveAttribute('role', 'switch');
  await expect(page.getByTestId('price-edit-toggle')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('price-edit-toggle').click();
  await expect(page.getByTestId('price-edit-toggle')).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('price-edit-toggle').click();
  await expect(page.getByTestId('price-edit-toggle')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('scanner-min-length')).toHaveCount(0);
  await expect(page.getByTestId('variance-limit')).toHaveCount(0);
  await page.getByTestId('settings-section-register').click();
  await expect(page.getByTestId('variance-limit')).toBeVisible();
  await expect(page.getByTestId('catalogue-settings-auto')).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('variance-limit')).toBeVisible();
  await expect(page.getByTestId('settings-section-general')).toHaveCount(0);
  // A pick from Menu shows its section, and the list goes with no Done (9.1b).
  await page.getByText('Menu', { exact: true }).click();
  await page.getByTestId('settings-section-barcode').click();
  await expect(page.getByTestId('scanner-min-length')).toBeVisible();
  await expect(page.getByTestId('settings-section-general')).toHaveCount(0);
  await page.getByText('Menu', { exact: true }).click();
  await page.getByTestId('settings-section-register').click();
  await expect(page.getByTestId('variance-limit')).toBeVisible();
  await expect(page.getByTestId('settings-section-general')).toHaveCount(0);
});

test('at split width, Settings keeps its list beside each picked section, the same list throughout (9.1b)', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expect(page.getByTestId('signed-in-store')).toBeVisible();
  await openSettings(page, 'register');
  await expect(page.getByTestId('variance-limit')).toBeVisible();
  await expect(page.getByTestId('settings-section-general')).toBeVisible();
  await page.getByTestId('settings-section-barcode').click();
  await expect(page.getByTestId('scanner-min-length')).toBeVisible();
  await expect(page.getByTestId('settings-section-general')).toBeVisible();
  // The picked item keeps focus: a remounted layout would replace the list, and focus would fall back to the page.
  await expect(page.getByTestId('settings-section-barcode')).toBeFocused();
});

test('on a phone, a pick from Menu keeps the same Settings layout, and picking the section already shown closes Menu too (9.1c)', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await page.getByTestId('settings-open').click();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('settings-section-general')).toHaveCount(0);
  await expect(page.getByTestId('catalogue-settings-auto')).toBeVisible();
  // A remount would replace this node, and the mark would go with it.
  await page.getByTestId('settings-layout').evaluate((el) => { el.dataset.probe = '1'; });
  await page.getByText('Menu', { exact: true }).click();
  await page.getByTestId('settings-section-barcode').click();
  await expect(page.getByTestId('scanner-min-length')).toBeVisible();
  await expect(page.getByTestId('settings-section-general')).toHaveCount(0);
  await expect(page.getByTestId('settings-layout')).toHaveAttribute('data-probe', '1');
  await page.getByText('Menu', { exact: true }).click();
  await page.getByTestId('settings-section-barcode').click();
  await expect(page.getByTestId('scanner-min-length')).toBeVisible();
  await expect(page.getByTestId('settings-section-general')).toHaveCount(0);
  await page.getByText('Menu', { exact: true }).click();
  await expect(page.getByTestId('settings-section-register')).toBeVisible();
  await page.getByText('Done', { exact: true }).click();
  await expect(page.getByTestId('scanner-min-length')).toBeVisible();
  await expect(page.getByTestId('settings-section-general')).toHaveCount(0);
});

test('Settings keeps the tile size for this till, and the grid takes it at once', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'general');
  await expect(page.getByTestId('catalogue-settings-auto')).toHaveAttribute('aria-checked', 'true');
  // Auto off puts the slider at v2's 4 a row; one step left is three.
  await page.getByTestId('catalogue-settings-auto').click();
  const thumb = page.getByTestId('catalogue-settings-tile-size').getByRole('slider');
  await expect(thumb).toHaveAttribute('aria-valuenow', '4');
  await thumb.focus();
  await page.keyboard.press('ArrowLeft');
  await expect(thumb).toHaveAttribute('aria-valuenow', '3');
  await page.getByTestId('settings-back').click();

  // All products is a level, whose back poster takes the grid's first slot.
  const tiles = page.locator('[data-testid="category-level-parent"], [data-testid^="product-tile-"]:not([data-testid*="-stack"])');
  for (const reload of [false, true]) {
    if (reload) {
      await page.reload();
      await expectSignedIn(page);
    }
    await openAllProducts(page);
    await expect(tiles.nth(3)).toBeVisible();
    await expect(async () => {
      const first = await tiles.nth(0).boundingBox();
      const second = await tiles.nth(1).boundingBox();
      const third = await tiles.nth(2).boundingBox();
      const fourth = await tiles.nth(3).boundingBox();
      expect(first).not.toBeNull();
      expect(second?.y).toBe(first!.y);
      expect(third?.y).toBe(first!.y);
      expect(fourth?.y).toBeGreaterThan(first!.y);
    }).toPass();
  }

  await openSettings(page, 'general');
  await page.getByTestId('catalogue-settings-auto').click();
  await page.getByTestId('settings-back').click();
  await expect(tiles.nth(3)).toBeVisible();
  await expect(async () => {
    const first = await tiles.nth(0).boundingBox();
    const fourth = await tiles.nth(3).boundingBox();
    expect(first).not.toBeNull();
    expect(fourth?.y).toBe(first!.y);
  }).toPass();
});

test('Settings › General › Products keeps the tile fields for this till, and the grid takes them at once', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openAllProducts(page);
  const mug = await productTile(page, 'Tally Fixture Mug');
  await expect(mug).not.toContainText('TALLY-MUG');
  const price = (await mug.innerText()).match(/€\d+\.\d{2}/)![0];

  await openSettings(page, 'general');
  const sku = page.getByTestId('catalogue-settings-field-sku');
  const priceSwitch = page.getByTestId('catalogue-settings-field-price');
  await expect(sku).toHaveAttribute('aria-checked', 'false');
  await expect(priceSwitch).toHaveAttribute('aria-checked', 'true');
  await sku.click();
  await priceSwitch.click();
  await expect(sku).toHaveAttribute('aria-checked', 'true');
  await expect(priceSwitch).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('catalogue-settings').scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('02f-product-tile-fields-vendurepos.png') });
  await page.getByTestId('settings-back').click();
  await productTile(page, 'Tally Fixture Mug');
  await expect(mug).toContainText('SKU TALLY-MUG');
  await expect(mug).not.toContainText(price);
  await page.screenshot({ path: test.info().outputPath('02f-product-tile-fields-grid-vendurepos.png') });

  await page.reload();
  await expectSignedIn(page);
  await openAllProducts(page);
  await productTile(page, 'Tally Fixture Mug');
  await expect(mug).toContainText('SKU TALLY-MUG');
  await expect(mug).not.toContainText(price);

  await openSettings(page, 'general');
  await sku.click();
  await priceSwitch.click();
  await page.getByTestId('settings-back').click();
  await productTile(page, 'Tally Fixture Mug');
  await expect(mug).toContainText(price);
  await expect(mug).not.toContainText('TALLY-MUG');
});

test('Settings › General › Products keeps Browse by and Variations for this till, and the till takes them at once', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const browse = page.getByTestId('category-browse');
  const chip = page.locator('[data-testid^="category-nav-"]').first();
  const search = page.getByPlaceholder('Search products');
  const tee = page.getByTestId('product-tile-Tally T-Shirt');
  const setting = (id: string) => page.getByTestId(id);

  await openSettings(page, 'general');
  await expect(setting('category-browse-setting-tiles')).toHaveAttribute('aria-pressed', 'true');
  await expect(setting('variations-setting-drill')).toHaveAttribute('aria-pressed', 'true');
  for (const id of ['category-browse-setting-chips', 'variations-setting-popover']) {
    await setting(id).click();
    await expect(setting(id)).toHaveAttribute('aria-pressed', 'true');
  }
  await page.getByTestId('settings-back').click();
  await expect(browse).toHaveCount(0);
  await expect(chip).toBeVisible();

  await search.fill('T-Shirt');
  // The search lands 250 ms after the last keystroke (1.10): click once it has, or the popover opens on a tile the filter then remounts.
  await expect(page.getByTestId('catalogue-count')).toHaveText(`Showing 1 of ${CATALOGUE.length}`);
  await expect(page.getByTestId('catalogue-foot').getByTestId('signed-in-store')).toBeVisible();
  await expect(page.getByTestId('catalogue-foot').getByTestId('sync-now')).toBeVisible();
  await expect(page.getByTestId('catalogue-footer')).toHaveCount(0);
  // Under Chips TallyUI draws no tally, so the app's own count is the one line under the grid (#1204).
  await expect(page.getByText(/^Showing \d+ of \d+$/)).toHaveCount(1);
  await tee.click();
  const overlay = page.getByTestId('variation-popover-overlay');
  await expect(overlay).toBeVisible();
  await expect(page.getByTestId('variations-parent-tile')).toHaveCount(0);
  // The popover is drawn at opacity 0 until it has been placed by its tile.
  await expect(page.getByTestId('variation-popover').locator('xpath=..')).toHaveCSS('opacity', '1');
  await page.screenshot({ path: test.info().outputPath('02f-product-browse-variations-vendurepos.png') });
  await page.keyboard.press('Escape');
  await expect(overlay).toHaveCount(0);

  await page.reload();
  await expectSignedIn(page);
  await expect(chip).toBeVisible();
  await expect(browse).toHaveCount(0);
  await openSettings(page, 'general');
  await setting('variations-setting-list').click();
  await page.getByTestId('settings-back').click();
  await search.fill('T-Shirt');
  await tee.click();
  // TallyUI 5.0.0's grid list chooser has no testIDs (variation-row-* are the table's rows): its label and a variant's SKU.
  const chooser = page.getByLabel('Choose variant');
  await expect(chooser.getByRole('button', { name: /TEE-S-BLK/ })).toBeVisible();
  // At 600 high the open chooser squeezes the category tiles to nothing: its own Cancel closes it.
  await chooser.getByRole('button', { name: 'Cancel' }).click();
  await expect(chooser).toHaveCount(0);

  await openSettings(page, 'general');
  await setting('category-browse-setting-tiles').click();
  await setting('variations-setting-drill').click();
  await page.getByTestId('settings-back').click();
  await search.fill('');
  await expect(browse).toBeVisible();
  await search.fill('T-Shirt');
  await tee.click();
  await expect(page.getByTestId('variations-parent-tile')).toBeVisible();
});

test('Settings keeps the product sort for this till, and the grid takes it on return', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openAllProducts(page);
  const firstTile = page.locator('[data-testid^="product-tile-"]:not([data-testid*="-stack"])').first();
  await expect(firstTile).toHaveAttribute('data-testid', 'product-tile-Canvas Apron');
  await openSettings(page, 'general');
  await expect(page.getByTestId('product-sort-name-asc')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('product-sort-price-desc').click();
  await expect(page.getByTestId('product-sort-price-desc')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('settings-back').click();
  // The demo store's dearest product: the hoodie at €49.99.
  await expect(firstTile).toHaveAttribute('data-testid', 'product-tile-Tally Hoodie');
  await openSettings(page, 'general');
  await page.getByTestId('product-sort-name-asc').click();
  await page.getByTestId('settings-back').click();
  await expect(firstTile).toHaveAttribute('data-testid', 'product-tile-Canvas Apron');
});

test('Settings › General puts the cart on the left or the right of the till', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const cartLeft = async () => {
    const cart = await page.getByTestId('till-cart').boundingBox();
    const catalogue = await page.getByTestId('till-catalogue').boundingBox();
    return cart && catalogue ? cart.x < catalogue.x : null;
  };
  await expect.poll(cartLeft).toBe(false);
  await openSettings(page, 'general');
  await expect(page.getByTestId('cart-side-right')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('cart-side-left').click();
  await expect(page.getByTestId('cart-side-left')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('settings-back').click();
  await expect.poll(cartLeft).toBe(true);
  await openSettings(page, 'general');
  await page.getByTestId('cart-side-right').click();
  await page.getByTestId('settings-back').click();
  await expect.poll(cartLeft).toBe(false);
});

test('on a wide till the register bar heads the cart column, and goes back on top for a panel, the tender, the receipt and a phone', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();

  const cart = page.getByTestId('till-cart');
  const catalogue = page.getByTestId('till-catalogue');
  const bar = page.getByTestId('register-bar');
  const rect = async (id: string) => {
    const element = page.getByTestId(id);
    await expect(element).toBeVisible();
    const box = await element.boundingBox();
    expect(box).not.toBeNull();
    return box!;
  };
  const expectBarInCart = async () => {
    await expect(cart.getByTestId('register-bar')).toBeVisible();
    await expect(bar).toBeVisible();
    await expect(cart).toBeVisible();
    await expect(catalogue).toBeVisible();
    await expect(cart.getByTestId('register-open-panel')).toBeInViewport();
    await expect(cart.getByTestId('register-bar-cashier')).toBeInViewport();
    const footer = catalogue.getByTestId('catalogue-footer');
    for (const id of ['signed-in-store', 'last-synced', 'sync-now']) {
      await expect(footer.getByTestId(id)).toBeVisible();
      await expect(footer.getByTestId(id)).toBeInViewport();
    }
    await expect(async () => {
      const [barBox, cartBox, catalogueBox, footerBox, storeBox, lastSyncedBox, syncBox] = await page.evaluate(() => {
        const cartColumn = document.querySelector('[data-testid="till-cart"]')!;
        const catalogueColumn = document.querySelector('[data-testid="till-catalogue"]')!;
        const foot = catalogueColumn.querySelector('[data-testid="catalogue-footer"]')!;
        return [
          cartColumn.querySelector('[data-testid="register-bar"]'), cartColumn, catalogueColumn, foot,
          foot.querySelector('[data-testid="signed-in-store"]'),
          foot.querySelector('[data-testid="last-synced"]'),
          foot.querySelector('[data-testid="sync-now"]'),
        ].map(element => {
          const { x, y, width, bottom, right } = element!.getBoundingClientRect();
          return { x, y, width, bottom, right };
        });
      });
      expect(barBox.y).toBe(cartBox.y);
      expect(barBox.y).toBe(catalogueBox.y);
      expect(Math.abs(barBox.width - cartBox.width)).toBeLessThanOrEqual(2);
      expect(Math.abs(footerBox.bottom - catalogueBox.bottom)).toBeLessThanOrEqual(2);
      expect(storeBox.bottom).toBeLessThanOrEqual(lastSyncedBox.y + 1);
      expect(syncBox.x).toBeGreaterThanOrEqual(lastSyncedBox.right);
    }).toPass({ timeout: 10_000 });
    await expect(page.getByTestId('signed-in-store')).toHaveCount(1);
    await expect(page.getByTestId('sync-now')).toHaveCount(1);
  };
  const expectBarOnTop = async () => {
    await expect(cart.getByTestId('register-bar')).toHaveCount(0);
    await expect(bar).toHaveCount(1);
    await expect(bar.getByTestId('signed-in-store')).toBeVisible();
    await expect(bar.getByTestId('sync-now')).toBeVisible();
    const barBox = await rect('register-bar');
    expect(barBox.width).toBeGreaterThan(600);
    return barBox.y + barBox.height;
  };

  await expectBarInCart();
  await page.setViewportSize({ width: 960, height: 600 });
  await expectBarInCart();
  expect((await rect('catalogue-footer')).height).toBeLessThanOrEqual(60);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.getByTestId('orders-open').click();
  const ordersBarBottom = await expectBarOnTop();
  expect((await rect('orders-panel')).y).toBeGreaterThanOrEqual(ordersBarBottom);
  await page.getByTestId('orders-open').click();
  await expectBarInCart();
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();

  await openSettings(page, 'general');
  await expect(page.getByTestId('cart-side-right')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('cart-side-left').click();
  await expect(page.getByTestId('cart-side-left')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('settings-back').click();
  await expectBarInCart();
  await expect.poll(async () => (await rect('till-cart')).x < (await rect('till-catalogue')).x).toBe(true);
  await openSettings(page, 'general');
  await page.getByTestId('cart-side-right').click();
  await page.getByTestId('settings-back').click();
  await expect.poll(async () => (await rect('till-cart')).x > (await rect('till-catalogue')).x).toBe(true);

  await openSettings(page, 'theme');
  await page.getByTestId('scale-spacious').click();
  await expect(page.getByTestId('scale-spacious')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('settings-back').click();
  await page.setViewportSize({ width: 820, height: 1180 });
  await expectBarOnTop();
  await page.setViewportSize({ width: 1024, height: 768 });
  await expect(cart.getByTestId('register-bar')).toBeVisible();
  await openSettings(page, 'theme');
  await page.getByTestId('scale-auto').click();
  await expect(page.getByTestId('scale-auto')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('settings-back').click();
  await page.setViewportSize({ width: 1280, height: 720 });

  await checkout(page);
  const tenderBarBottom = await expectBarOnTop();
  expect((await rect('tender-pane')).y).toBeGreaterThanOrEqual(tenderBarBottom);
  await typeAmount(page, '10.00');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expectBarOnTop();
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await expectBarInCart();

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('register-bar-menu')).toBeVisible();
  await expect.poll(async () => (await rect('register-bar')).width).toBe(390);
  await expect(page.getByTestId('signed-in-store')).toHaveCount(0);

  await page.setViewportSize({ width: 1024, height: 440 });
  await expect(catalogue).toBeVisible();
  await expect(cart).toBeVisible();
  await expect(bar).toBeVisible();
  await expect(cart.getByTestId('register-bar')).toHaveCount(0);
  await expect(bar).toHaveCount(1);
  await expect.poll(async () => (await rect('register-bar')).width > (await rect('till-cart')).width).toBe(true);
});

test("Settings › General › Cart columns show an item's image and SKU, and Split splits a line", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page); // so the shot shows the cart lines, not the open-register card
  // The demo store gives the mug its bundled image and the TALLY-MUG SKU.
  const product = await productTile(page, 'Tally Fixture Mug');
  await product.click();
  await product.click();
  const cart = page.getByTestId('cart');
  const lines = cart.getByTestId('cart-line-TALLY-MUG');
  await expect(lines).toHaveCount(1);
  await expect(lines.getByTestId('quantity-popover-trigger')).toHaveText('2');
  for (const id of ['cart-line-image', 'cart-line-sku', 'cart-line-split']) {
    await expect(cart.getByTestId(id)).toHaveCount(0);
  }
  const total = await cart.getByTestId('cart-total').innerText();
  const priceHead = page.getByTestId('till-cart').getByRole('columnheader').getByText('Price', { exact: true });
  await expect(priceHead).toBeVisible();
  await openSettings(page, 'general');
  for (const id of ['image', 'name-sku', 'quantity-split']) {
    const toggle = page.getByTestId(`cart-column-${id}`);
    await expect(toggle).toHaveAttribute('aria-checked', 'false');
    await toggle.click();
    await expect(toggle).toHaveAttribute('aria-checked', 'true');
  }
  for (const [column, option] of [['quantity', 'quantity-split'], ['name', 'name-sku']]) {
    await page.getByTestId(`cart-column-${column}`).click();
    await expect(page.getByTestId(`cart-column-${column}`)).toHaveAttribute('aria-checked', 'false');
    await expect(page.getByTestId(`cart-column-${option}`)).toBeDisabled();
    await page.getByTestId(`cart-column-${column}`).click();
    await expect(page.getByTestId(`cart-column-${column}`)).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId(`cart-column-${option}`)).toBeEnabled();
    await expect(page.getByTestId(`cart-column-${option}`)).toHaveAttribute('aria-checked', 'true');
  }
  await page.getByTestId('cart-column-quantity').scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('04h-cart-columns-settings.png') });
  await page.getByTestId('settings-back').click();
  await expect(lines.getByTestId('cart-line-image')).toBeVisible();
  await expect(lines.getByTestId('cart-line-sku')).toHaveText('TALLY-MUG');
  await page.screenshot({ path: test.info().outputPath('04h-cart-columns-cart.png') });
  await lines.getByTestId('cart-line-split').click();
  await expect(lines).toHaveCount(2);
  await expect(lines.getByTestId('cart-line-sku')).toHaveText(['TALLY-MUG', 'TALLY-MUG']);
  await expect(lines.getByTestId('quantity-popover-trigger')).toHaveText(['1', '1']);
  await expect(cart.getByTestId('cart-total')).toHaveText(total);
  await product.click();
  await expect(lines).toHaveCount(3);
  await expect(lines.getByTestId('quantity-popover-trigger')).toHaveText(['1', '1', '1']);
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await wedgeScan(page, 'TALLY-MUG');
  await expect(lines).toHaveCount(4);
  await expect(lines.getByTestId('quantity-popover-trigger')).toHaveText(['1', '1', '1', '1']);
  await openSettings(page, 'general');
  await page.getByTestId('cart-column-price').click();
  await expect(page.getByTestId('cart-column-price')).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('settings-back').click();
  // Exact heads: the empty image slot proves the heads follow the saved columns; Price is off.
  await expect(page.getByTestId('till-cart').getByRole('columnheader')).toHaveText(['Qty', '', 'Item', 'Total']);
  await page.reload();
  await expectSignedIn(page);
  await openSettings(page, 'general');
  for (const id of ['quantity', 'quantity-split', 'image', 'name', 'name-sku', 'total']) {
    await expect(page.getByTestId(`cart-column-${id}`)).toHaveAttribute('aria-checked', 'true');
  }
  for (const id of ['sku', 'price']) {
    await expect(page.getByTestId(`cart-column-${id}`)).toHaveAttribute('aria-checked', 'false');
  }
});

test('Settings › General › Cart columns move up and down, and the cart draws its columns in the saved order (9.10b)', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const heads = page.getByTestId('till-cart').getByRole('columnheader');
  await expect(heads).toHaveText(['Qty', 'Item', 'Price', 'Total']);
  await openSettings(page, 'general');
  await expect(page.getByRole('button', { name: 'Move Qty up' })).toBeDisabled();
  await expect(page.getByRole('button', { name: 'Move Total down' })).toBeDisabled();
  await page.getByRole('button', { name: 'Move Total up' }).click();
  await expect(page.getByRole('button', { name: 'Move Total down' })).toBeEnabled();
  await expect(page.getByRole('button', { name: 'Move Price down' })).toBeDisabled();
  await page.getByRole('button', { name: 'Move Price down' }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('9.10b-cart-column-order-vendurepos.png') });
  await page.getByTestId('settings-back').click();
  await expect(heads).toHaveText(['Qty', 'Item', 'Total', 'Price']);
  await page.reload();
  await expectSignedIn(page);
  await expect(heads).toHaveText(['Qty', 'Item', 'Total', 'Price']);
  await openSettings(page, 'general');
  await expect(page.getByRole('button', { name: 'Move Price down' })).toBeDisabled();
});

test('Settings › General › Cart sorts the items newest or oldest at top', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('product-tile-Canvas Apron').click();
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  const lineOrder = () => cart.locator('[data-testid="cart-line-APP-APRON"], [data-testid="cart-line-TALLY-MUG"]')
    .evaluateAll(els => els.map(el => el.getAttribute('data-testid')));
  await expect.poll(lineOrder).toEqual(['cart-line-APP-APRON', 'cart-line-TALLY-MUG']);
  await openSettings(page, 'general');
  await expect(page.getByTestId('cart-sort-oldest')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('cart-sort-newest').click();
  await expect(page.getByTestId('cart-sort-newest')).toHaveAttribute('aria-pressed', 'true');
  await page.getByText('Sort items', { exact: true }).scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('04h-cart-sort-vendurepos.png') });
  await page.getByTestId('settings-back').click();
  await expect.poll(lineOrder).toEqual(['cart-line-TALLY-MUG', 'cart-line-APP-APRON']);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await expect(cart.getByTestId('cart-line-TALLY-MUG').getByTestId('quantity-popover-trigger')).toHaveText('2');
  await expect.poll(lineOrder).toEqual(['cart-line-TALLY-MUG', 'cart-line-APP-APRON']);
  await openSettings(page, 'general');
  await page.getByTestId('cart-sort-oldest').click();
  await page.getByTestId('settings-back').click();
  await expect.poll(lineOrder).toEqual(['cart-line-APP-APRON', 'cart-line-TALLY-MUG']);
});

test('Settings › General › Restore default cart settings puts every cart setting back, after a confirm', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'general');
  const quickDefault = await page.getByTestId('quick-discounts').inputValue();
  await page.getByTestId('cart-side-left').click();
  await page.getByTestId('cart-sort-newest').click();
  await page.getByTestId('cart-column-image').click();
  await expect(page.getByTestId('cart-column-image')).toHaveAttribute('aria-checked', 'true');
  const topPressed = await page.getByTestId('open-orders-top').getAttribute('aria-pressed') === 'true';
  const openOrdersDefault = topPressed ? 'open-orders-top' : 'open-orders-bottom';
  await page.getByTestId(topPressed ? 'open-orders-bottom' : 'open-orders-top').click();
  await page.getByTestId('quick-discounts').fill('7');
  await page.getByTestId('quick-discounts-save').click();

  await page.getByTestId('settings-section-printing').click();
  await expect(page.getByTestId('complete-when-paid-toggle')).toHaveAttribute('aria-checked', 'false');
  const showDefault = await page.getByTestId('auto-show-receipt-toggle').getAttribute('aria-checked');
  await page.getByTestId('auto-show-receipt-toggle').click();
  const printDefault = await page.getByTestId('auto-print-toggle').getAttribute('aria-checked');
  await page.getByTestId('auto-print-toggle').click();
  await page.getByTestId('settings-section-general').click();
  await page.getByTestId('cart-settings-restore').click();
  await page.getByTestId('cart-settings-restore-cancel').click();
  await expect(page.getByTestId('cart-settings-restore-confirm')).toHaveCount(0);
  await expect(page.getByTestId('cart-side-left')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('cart-settings-restore').click();
  await expect(page.getByTestId('cart-settings-restore-confirm')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('04h-cart-restore-vendurepos.png') });
  await page.getByTestId('cart-settings-restore-yes').click();

  for (const id of ['cart-side-right', 'cart-sort-oldest', openOrdersDefault]) {
    await expect(page.getByTestId(id)).toHaveAttribute('aria-pressed', 'true');
  }
  await expect(page.getByTestId('cart-column-image')).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('quick-discounts')).toHaveValue(quickDefault);
  await page.getByTestId('settings-section-printing').click();
  await expect(page.getByTestId('complete-when-paid-toggle')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('auto-show-receipt-toggle')).toHaveAttribute('aria-checked', showDefault!);
  await expect(page.getByTestId('auto-print-toggle')).toHaveAttribute('aria-checked', printDefault!);
  await page.getByTestId('settings-back').click();
  const cartLeft = async () => {
    const cart = await page.getByTestId('till-cart').boundingBox();
    const catalogue = await page.getByTestId('till-catalogue').boundingBox();
    return cart && catalogue ? cart.x < catalogue.x : null;
  };
  await expect.poll(cartLeft).toBe(false);
});

test("Complete sale when paid (default on): cash over the total completes the sale, and the change is the paid screen's headline", { tag: '@one-step' }, async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '10.00');
  await takePayment(page);
  await expect(page.getByTestId('receipt')).toBeVisible();
  const change = await page.getByTestId('receipt-change').innerText();
  await expect(page.getByTestId('paid-headline').getByTestId('tender-change')).toHaveText(`Change ${change}`);
  await expect(page.getByTestId('tender-pane')).toHaveCount(0);
  await page.getByTestId('new-sale').click();
  await expect(page.getByTestId('cart-total')).toHaveText('€0.00');
});

test('Complete sale when paid: an exact payment completes with no change headline', { tag: '@one-step' }, async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await expect(page.getByTestId('receipt-total')).toBeVisible();
  await expect(page.getByTestId('paid-headline')).toHaveCount(0);
});

test('Complete sale when paid: a split payment completes on the leg that pays it off', { tag: '@one-step' }, async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '5.00');
  await takePayment(page);
  await expectBalanceAsEntry(page, '€4.52');
  await expect(page.getByTestId('receipt')).toHaveCount(0);
  await typeAmount(page, '5.00');
  await takePayment(page);
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect(page.getByTestId('tender-pane')).toHaveCount(0);
  await expect(page.getByTestId('paid-headline').getByTestId('tender-change')).toHaveText('Change €0.48');
  await expect(page.getByTestId('receipt-change')).toHaveText('€0.48');
});

test('Complete sale when paid with Show receipt off: change holds the paid screen; no change goes straight to a new sale', { tag: '@one-step' }, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('vendurepos.till.autoShowReceipt', '0'));
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '10.00');
  await takePayment(page);
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect(page.getByTestId('tender-pane')).toHaveCount(0);
  await expect(page.getByTestId('paid-headline').getByTestId('tender-change')).toHaveText('Change €0.48');
  await expect(page.getByTestId('receipt')).toBeVisible();
  await page.getByTestId('new-sale').click();

  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await expect(page.getByTestId('cart-total')).toHaveText('€0.00');
  await expect(page.getByTestId('receipt')).toHaveCount(0);
});

test('Complete sale when paid, turned off in Settings › Printing, keeps the Complete step', { tag: '@one-step' }, async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'printing');
  const toggle = page.getByTestId('complete-when-paid-toggle');
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await toggle.click();
  expect(await page.evaluate((key) => localStorage.getItem(key), COMPLETE_WHEN_PAID_KEY)).toBe('0');
  await page.getByTestId('settings-back').click();
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  const tender = page.getByTestId('tender-pane');
  await expect(tender).toBeVisible();
  await expect(tender.getByTestId('tender-complete')).toBeEnabled();
  await expect(page.getByTestId('receipt')).toHaveCount(0);
  await page.locator('[data-testid^="tender-leg-"][data-testid$="-void"]').click();
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
});

test('With Complete sale when paid off, Back on a paid sale completes it once', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  const tender = page.getByTestId('tender-pane');
  await expect(tender.getByTestId('tender-complete')).toBeEnabled();
  await expect(page.getByTestId('receipt')).toHaveCount(0);
  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt).toBeVisible();
  await expect(receipt.getByTestId('receipt-total')).toHaveText('€9.52');
  await expect(page.getByTestId('tender-cancel-view')).toHaveCount(0);
  await page.getByTestId('new-sale').click();
  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  await expect(panel.getByTestId('register-panel-session-sales')).toContainText('1 sale');
  await expect(panel.getByTestId('register-panel-expected')).toContainText('€109.52');
});

/** One mug in the tender, €9.52, in a till with a €100 float. */
async function tenderMug(page: Page) {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await expect(page.getByTestId('tender-methods').getByRole('button')).toHaveCount(3);
}

async function goOffline(page: Page) {
  await page.context().setOffline(true);
  await expect(page.getByTestId('register-bar-pill')).toHaveText('Offline');
}

async function goOnline(page: Page) {
  await page.context().setOffline(false);
  await expect(page.getByTestId('register-bar-pill')).toHaveCount(0);
}

/** The pane says the till is offline, and each of the demo store's three tiles that its payment is sent later. */
async function expectTilesSentLater(page: Page) {
  await expect(page.getByTestId('tender-offline')).toHaveText('Offline');
  for (const id of ['cash', 'card-terminal', 'voucher']) {
    await expect(page.getByTestId(`tender-method-${id}-sent-later`)).toHaveText('Sent when back onlineStore may refuse');
  }
}

/** From the receipt: the store has one order more than `before`, one cash payment of €9.52, and the drawer expects it. */
async function expectOneCashSale(page: Page, before: number) {
  await expectSaleStored(page);
  expect(await newestOrderPaymentMethods(page)).toEqual(['cash']);
  expect(await newestOrderPaymentAmounts(page)).toEqual([952]);
  await page.getByTestId('new-sale').click();
  await openRegisterPanel(page);
  await expect(page.getByTestId('register-panel-session-sales')).toContainText('1 sale');
  await expect(page.getByTestId('register-panel-expected')).toContainText('€109.52');
  expect((await demoState(page))!.orders.length).toBe(before + 1);
}

test('Offline, the tender says so; Back on a paid sale asks before cancelling, and Complete sale sells it once', async ({ page }) => {
  await tenderMug(page);
  const before = (await demoState(page))!.orders.length;
  await goOffline(page);
  await expectTilesSentLater(page);
  const toast = page.getByTestId('connectivity-toast');
  await expect(toast).toContainText('Device went offline');
  await expect(toast).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('05e-checkout-offline-vendurepos.png') });

  await typeAmount(page, '9.52');
  await takePayment(page);
  const tender = page.getByTestId('tender-pane');
  await expect(tender.getByTestId('tender-complete')).toBeEnabled();
  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByTestId('tender-cancel-view')).toBeVisible();
  await expect(page.getByTestId('receipt')).toHaveCount(0);
  await expect(page.getByTestId('cart').getByTestId('cart-paid')).toHaveText('€9.52');
  await page.getByTestId('tender-cancel-keep').click();
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt').getByTestId('receipt-total')).toHaveText('€9.52');
  await goOnline(page);
  await expectOneCashSale(page, before);
});

test('Offline, with Complete sale when paid on, Take still completes the sale at once', { tag: '@one-step' }, async ({ page }) => {
  await tenderMug(page);
  const before = (await demoState(page))!.orders.length;
  await goOffline(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await expect(page.getByTestId('receipt').getByTestId('receipt-total')).toHaveText('€9.52');
  await expect(page.getByTestId('tender-pane')).toHaveCount(0);
  await goOnline(page);
  await expectOneCashSale(page, before);
});

test('Offline, Back leaves an unpaid tender, and on a part-paid one it asks before cancelling', async ({ page }) => {
  await tenderMug(page);
  const before = (await demoState(page))!.orders.length;
  await goOffline(page);
  await expectTilesSentLater(page);
  const tender = page.getByTestId('tender-pane');
  const cart = page.getByTestId('cart');
  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(cart.getByTestId('checkout')).toBeVisible();
  await expect(tender).toHaveCount(0);
  await expect(cart.getByTestId('cart-paid')).toHaveCount(0);

  await checkout(page);
  await typeAmount(page, '5.00');
  await takePayment(page);
  await expectBalanceAsEntry(page, '€4.52');
  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByTestId('tender-cancel-view')).toBeVisible();
  await page.getByTestId('tender-cancel-keep').click();
  await expect(page.getByTestId('tender-methods').getByRole('button')).toHaveCount(3);
  await expect(cart.getByTestId('cart-paid')).toHaveText('€5.00');
  await goOnline(page);
  expect((await demoState(page))!.orders.length).toBe(before);
});

test('Back online with the tender open, the offline lines go and Back completes the paid sale once', async ({ page }) => {
  await tenderMug(page);
  const before = (await demoState(page))!.orders.length;
  await goOffline(page);
  await expectTilesSentLater(page);
  await goOnline(page);
  const tender = page.getByTestId('tender-pane');
  await expect(tender.getByTestId('tender-methods').getByRole('button')).toHaveCount(3);
  await expect(tender.locator('[data-testid$="-sent-later"]')).toHaveCount(0);
  await expect(tender.getByTestId('tender-offline')).toHaveCount(0);

  await goOffline(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await expect(tender.getByTestId('tender-complete')).toBeEnabled();
  await expect(tender.getByTestId('tender-offline')).toBeVisible();
  await goOnline(page);
  await expect(tender.getByTestId('tender-offline')).toHaveCount(0);
  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(page.getByTestId('receipt').getByTestId('receipt-total')).toHaveText('€9.52');
  await expect(page.getByTestId('tender-cancel-view')).toHaveCount(0);
  await expectOneCashSale(page, before);
});

test('With Complete sale when paid off, a fully paid sale survives a reload, cannot be paid again and completes once', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const before = (await demoState(page))!.orders.length;
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  const tender = page.getByTestId('tender-pane');
  await expect(tender.getByTestId('tender-complete')).toBeEnabled();
  await expect(page.getByTestId('receipt')).toHaveCount(0);

  // The live-draft write is async; let it finish before reloading the till.
  await page.waitForTimeout(1500);
  await page.reload();
  await expectSignedIn(page);
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-restored')).toBeVisible();
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  expect((await demoState(page))!.orders.length).toBe(before);

  await checkout(page);
  await expect(tender.getByTestId('tender-complete')).toBeEnabled();
  await expect(cart.getByTestId('cart-paid')).toHaveText('€9.52');
  await expect(tender.getByTestId('tender-methods')).toHaveCount(0);
  await expect(tender.getByTestId('tender-take')).toHaveCount(0);
  await tender.getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt).toBeVisible();
  await expect(receipt.getByTestId('receipt-total')).toHaveText('€9.52');
  await expectSaleStored(page);
  expect((await demoState(page))!.orders.length).toBe(before + 1);
  expect(await newestOrderPaymentMethods(page)).toEqual(['cash']);
  expect(await newestOrderPaymentAmounts(page)).toEqual([952]);

  await page.getByTestId('new-sale').click();
  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  await expect(panel.getByTestId('register-panel-session-sales')).toContainText('1 sale');
  await expect(panel.getByTestId('register-panel-expected')).toContainText('€109.52');
});

test('Settings › General picks the register this device is at, and the till follows it', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const bound = () => page.evaluate(() => localStorage.getItem('vendurepos.bound_register_id'));
  const own = await bound();
  expect(own).toBeTruthy();
  await openSettings(page, 'general');
  const choices = page.getByRole('radiogroup', { name: 'Which register is this device at?' });
  await expect(choices.getByRole('radio')).toHaveCount(2);
  await expect(choices.getByRole('radio', { name: /This device/ })).toBeChecked();
  await expect(page.getByTestId('register-choice-own')).toContainText('This device');
  await expect(page.getByTestId('register-choice-own')).toHaveAttribute('aria-checked', 'true');
  await expect(page.getByTestId('register-choice-demo-front-counter')).toContainText('Front counter');
  await page.getByTestId('register-choice-demo-front-counter').click();
  await expect(page.getByTestId('register-choice-demo-front-counter')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('settings-back').click();
  await expect.poll(bound).toBe('demo-front-counter');
  // Front counter has no session: the till offers to open it.
  await expect(page.getByTestId('open-register-card')).toBeVisible();
  await openSettings(page, 'general');
  await page.getByTestId('register-choice-own').click();
  await expect(page.getByTestId('register-choice-own')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('settings-back').click();
  await expect.poll(bound).toBe(own);
  await openSettings(page, 'general');
  await page.getByTestId('register-choice-demo-front-counter').click();
  await page.getByTestId('settings-back').click();
  await expect.poll(bound).toBe('demo-front-counter');
  // The till opens the register it is now bound to.
  await openRegister(page);
  // The picker reads the register list once, when Settings opens: wait until the store holds the open session.
  await expect.poll(async () => Object.values((await demoState(page))?.sessions ?? {}).some((s) => s.registerId === 'demo-front-counter' && s.status === 'open')).toBe(true);
  await openSettings(page, 'general');
  await expect(page.getByTestId('register-choice-demo-front-counter-status')).toContainText('Open since');
  await expect(page.getByTestId('register-choice-own-status')).toHaveCount(0);
  // A live session holds the till to its register.
  await page.getByTestId('register-choice-own').click();
  await expect(page.getByTestId('register-choice-refused')).toHaveText('Close the register first');
  await expect(page.getByTestId('register-choice-demo-front-counter')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('settings-back').click();
  await expect.poll(bound).toBe('demo-front-counter');
});

test('a counting register holds the till to it until it is closed', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await openRegisterPanel(page);
  await page.getByTestId('register-panel-close').click();
  await expect(page.getByTestId('count-amount')).toBeVisible();
  await openSettings(page, 'general');
  await page.getByTestId('register-choice-demo-front-counter').click();
  await expect(page.getByTestId('register-choice-refused')).toHaveText('Close the register first');
  await expect(page.getByTestId('register-choice-own')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('settings-back').click();
  await expect.poll(() => page.evaluate(() => localStorage.getItem('vendurepos.bound_register_id'))).not.toBe('demo-front-counter');
});

test('the count warns about a parked sale before the register closes', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await openRegisterPanel(page);
  await page.getByTestId('register-panel-close').click();
  await expect(page.getByTestId('count-amount')).toBeVisible();
  await expect(page.getByTestId('close-warnings')).toHaveCount(0);
  await page.getByTestId('count-back').click();
  await expect(page.getByTestId('count-amount')).toHaveCount(0);

  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByTestId('parked-open').click();
  await parkSale(page);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');

  await openRegisterPanel(page);
  await page.getByTestId('register-panel-close').click();
  await expect(page.getByTestId('close-warnings')).toBeVisible();
  await expect(page.getByTestId('close-warning-parkedSales')).toHaveText('1 parked sale');
  await expect(page.getByTestId('close-warnings-title')).toHaveText('Before you close');
  await expect(page.getByTestId('close-warnings-follow-up')).toHaveText('Go back to selling to finish them, or count and close anyway.');
  await expect(page.getByTestId('close-warning-partlyPaidSale')).toHaveCount(0);
  await expect(page.getByTestId('count-amount')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('09i-register-close-warnings-vendurepos.png') });
});

test('the count warns about a parked sale that is partly paid', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await checkout(page);
  await typeAmount(page, '5.00');
  await takePayment(page);
  await expect(cart.getByTestId('cart-paid')).toHaveText('€5.00');
  // The live-draft write is async; let it finish before reloading the till.
  await page.waitForTimeout(1500);
  await page.reload();
  await expectSignedIn(page);
  await expect(cart.getByTestId('cart-restored')).toBeVisible();
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await cart.getByTestId('cart-restored-dismiss').click();

  await page.getByTestId('new-sale-tab').click();
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  await expect(cart.getByTestId('cart-paid')).toHaveCount(0);
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toHaveCount(0);

  await openRegisterPanel(page);
  await page.getByTestId('register-panel-close').click();
  await expect(page.getByTestId('close-warning-parkedSales')).toHaveText('1 parked sale');
  await expect(page.getByTestId('close-warning-partlyPaidSale')).toBeVisible();
  await expect(page.getByTestId('close-warning-partlyPaidSale')).toHaveText('A sale is partly paid');
  await page.screenshot({ path: test.info().outputPath('09i-register-close-warnings-partly-paid.png') });

  const count = page.getByTestId('register-count');
  await count.getByTestId('count-amount').fill('105.00');
  await count.getByTestId('count-close').click();
  await expectClosureCash(page, 'Expected', '€105.00');
});

test('the register panel names the register the till is at', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'general');
  await page.getByTestId('register-choice-demo-front-counter').click();
  await page.getByTestId('settings-back').click();
  await openRegister(page);
  await openRegisterPanel(page);
  await expect(page.getByTestId('register-panel-title')).toHaveText('Front counter');
  await page.getByTestId('register-panel-close').click();
  await expect(page.getByTestId('count-title')).toHaveText('Close Front counter');
  await expect(page.getByTestId('count-description')).toHaveText(/ · Open since \d{2}:\d{2} · /);
});

test("the sync log in Settings keeps a till update's outcome, never its figures", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page, '10.00');
  await openSettings(page, 'sync-log');
  const log = page.getByTestId('sync-log');
  await expect(log.getByTestId('sync-log-entry').filter({ hasText: 'Register command result' }).first()).toContainText('status=applied');
  // The open's result carries the session's expected cash, which a blind count hides from the cashier.
  await expect(log).not.toContainText('expected');
  await page.getByTestId('sync-log-filter-errors').click();
  await expect(log.getByTestId('sync-log-entry').filter({ hasText: 'Register command result' })).toHaveCount(0);
  await page.getByTestId('sync-log-filter-all').click();
  await expect(log.getByTestId('sync-log-entry').first()).toBeVisible();
});

test("the sync log's Actions preset shows what the cashier did, and Errors hides it", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page, '10.00');
  await openSettings(page, 'sync-log');
  const entries = page.getByTestId('sync-log-entry');
  await page.getByTestId('sync-log-filter-actions').click();
  const opened = entries.filter({ hasText: 'Register session opened' }).first();
  await expect(opened).toBeVisible();
  await expect(opened).toHaveText(/Register session opened.* · \S+$/);
  await expect(entries.filter({ hasText: 'Register command result' })).toHaveCount(0);
  await page.mouse.move(0, 0);
  // Let the chips' colour transition settle before the shot.
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath('13k-store-health-log-presets-vendurepos.png') });
  await page.getByTestId('sync-log-filter-errors').click();
  await expect(entries.filter({ hasText: 'Register session opened' })).toHaveCount(0);
  await page.getByTestId('sync-log-filter-all').click();
  await expect(entries.filter({ hasText: 'Register command result' }).first()).toBeVisible();
});

test("over the till's limit, a close needs a typed approver, recorded as typed", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'register');
  await page.getByTestId('variance-limit').fill('1.00');
  await page.getByTestId('variance-save').click();
  await expect(page.getByTestId('variance-saved')).toBeVisible();
  await page.getByTestId('settings-back').click();

  const card = page.getByTestId('open-register-card');
  await card.getByTestId('open-register-amount').fill('100.00');
  await card.getByTestId('open-register-button').click();
  await openRegisterPanel(page);
  await page.getByTestId('register-panel-close').click();
  await page.getByTestId('count-amount').fill('90.00');
  await page.getByTestId('count-close').click();
  await expect(page.getByTestId('approver-name')).toBeVisible();
  await expect(page.getByText('Manager approval', { exact: true })).toBeVisible();
  await expect(page.getByText("This count is over the till's limit. Type the name of the manager who approves it. The name is recorded as typed, not verified.", { exact: true })).toBeVisible();
  await expect(page.getByText('Approved by (typed name)', { exact: true })).toBeVisible();
  await expect(page.getByTestId('approver-name')).toHaveAttribute('aria-label', 'Approved by (typed name)');
  await expect(page.getByTestId('approver-confirm')).toHaveText('Approve');
  await expect(page.getByTestId('approver-cancel')).toHaveText('Cancel');
  await expect(page.getByTestId('approver-confirm')).toBeDisabled();
  await page.getByTestId('approver-cancel').click();
  await expect(page.getByText('Approval was not granted. The count is unchanged.')).toBeVisible();
  await expect(page.getByTestId('count-amount')).toHaveValue('90.00');
  await page.getByTestId('count-close').click();
  await page.getByTestId('approver-name').fill('Sam');
  await page.getByTestId('approver-confirm').click();
  const sheet = page.getByTestId('closure-sheet');
  await expect(sheet.getByTestId('closure-approved-by')).toHaveText('Approved by Sam (typed)');
  await expect(page.locator('#vendurepos-print')).toHaveAttribute('title', 'Z report #1');
  await sheet.getByTestId('closure-done').click();

  await openSettings(page, 'register');
  await page.getByTestId('variance-limit').fill('');
  await page.getByTestId('variance-save').click();
  await expect(page.getByTestId('variance-saved')).toBeVisible();
  await page.getByTestId('settings-back').click();
});

test('the till says it went offline and came back, on the bar and in a toast', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const pill = page.getByTestId('register-bar-pill');
  const toast = page.getByTestId('connectivity-toast');
  await expect(pill).toHaveCount(0);
  await page.context().setOffline(true);
  await expect(pill).toHaveText('Offline');
  await expect(toast).toContainText('Device went offline', { timeout: 10_000 });
  await expect(toast).toContainText('Nothing to do — keep selling. Changes send automatically when the connection returns.', { timeout: 10_000 });
  await page.screenshot({ path: test.info().outputPath('12-offline-toast-vendurepos.png') });
  await expect(pill).toHaveText('Offline');
  await page.getByTestId('product-tile-Canvas Apron').click();
  await expect(page.getByTestId('cart').getByTestId('cart-line-APP-APRON')).toBeVisible();
  await page.context().setOffline(false);
  await expect(pill).toHaveCount(0);
  await expect(toast).toContainText('Connection restored', { timeout: 15_000 });
  await page.getByTestId('orders-open').click();
  await expect(page.getByTestId('orders-panel')).toBeVisible();
  await expect(toast).toBeVisible();
});

test("the offline toast leaves the till's own toasts in view while orders wait to send", async ({ page }) => {
  // The demo store runs in the page, so hold order.create to keep the sync row up when the link drops.
  await page.addInitScript(() => {
    window.heldSales = 0;
    window.releaseSales = () => {};
    const hold = (pass: typeof fetch): typeof fetch => async (input, init) => {
      if (typeof init?.body === 'string' && init.body.includes('order.create')) {
        window.heldSales++;
        await new Promise<void>((resolve) => { window.releaseSales = resolve; });
      }
      return pass(input, init);
    };
    let current = window.fetch;
    Object.defineProperty(window, 'fetch', { configurable: true, get: () => current, set: (next: typeof fetch) => { current = hold(next); } });
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect.poll(() => page.evaluate(() => window.heldSales)).toBe(1);
  await page.getByTestId('new-sale').click();
  const sync = page.getByTestId('sync-status');
  await expect(sync).toBeVisible();
  await page.context().setOffline(true);
  const toast = page.getByTestId('connectivity-toast');
  await expect(toast).toContainText('Device went offline', { timeout: 10_000 });
  await page.getByTestId('product-tile-Canvas Apron').click();
  await expect.poll(async () => {
    const [add, offline, syncVisible] = await Promise.all([
      page.getByTestId('add-toast').boundingBox(), toast.boundingBox(), sync.isVisible(),
    ]);
    return syncVisible && add !== null && offline !== null && add.y + add.height <= offline.y;
  }).toBe(true);
  await page.context().setOffline(false);
  await page.evaluate(() => window.releaseSales());
});

// TallyUI 6.27.0: a close-by time at or before the opening is due the next day, so the register opens before it.
test('a register opened before its Close by time becomes overdue once the clock passes it, and its Close register starts the count', async ({ page }) => {
  await page.clock.install({ time: new Date(2026, 0, 15, 9, 0) });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await openSettings(page, 'register');
  await page.getByTestId('close-by-time').fill('10:00');
  await page.getByTestId('close-by-save').click();
  await expect(page.getByTestId('close-by-saved')).toBeVisible();
  await expect(page.getByTestId('close-by-time')).toHaveValue('10:00');
  await expect(page.getByTestId('register-bar')).toBeVisible();
  await expect(page.getByTestId('register-bar-pill')).toHaveCount(0);
  await page.clock.setSystemTime(new Date(2026, 0, 15, 10, 30));
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('register-column-overdue')).toContainText('This register is overdue for closing.');
  await expect(page.getByTestId('register-bar-pill')).toHaveText('Overdue');
  await page.setViewportSize({ width: 960, height: 600 });
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('09f-register-overdue-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await page.getByTestId('register-column-close-overdue').click();
  await expect(page.getByTestId('register-count')).toBeVisible();
});

test('an opening float set in Settings prefills Open register and offers it as a chip', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'register');
  await page.getByTestId('opening-float').fill('150');
  await page.getByTestId('opening-float-save').click();
  await expect(page.getByTestId('opening-float-saved')).toBeVisible();
  await expect(page.getByTestId('opening-float')).toHaveValue('150.00');
  await page.getByTestId('settings-back').click();

  const card = page.getByTestId('open-register-card');
  await expect(card.getByTestId('open-register-amount')).toHaveValue('150.00');
  await expect(card.getByTestId('open-register-chip-configured')).toContainText('150.00');
  await page.setViewportSize({ width: 960, height: 600 });
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('09g-register-open-float-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await card.getByTestId('open-register-amount').fill('90.00');
  await expect(card.getByTestId('opening-variance')).toBeVisible();
  await card.getByTestId('open-register-chip-configured').click();
  await expect(card.getByTestId('open-register-amount')).toHaveValue('150.00');
  await expect(card.getByTestId('opening-variance')).toHaveCount(0);

  await openSettings(page, 'register');
  await page.getByTestId('opening-float').fill('');
  await page.getByTestId('opening-float-save').click();
  await expect(page.getByTestId('opening-float-saved')).toBeVisible();
  await page.getByTestId('settings-back').click();
});

async function crossingKeys(page: Page, steps: { on: string; keys: string[] }[], container = 'open-register-card') {
  // Keep focus changes and keys synchronous so Playwright round trips cannot exceed the scanner's key gap.
  await page.evaluate(({ steps, container }) => {
    for (const { on, keys } of steps) {
      document.querySelector<HTMLElement>(`[data-testid="${container}"] [data-testid="${on}"]`)!.focus();
      for (const key of keys) {
        const target = document.activeElement ?? document.body;
        const init = { key, bubbles: true, cancelable: true };
        const typed = target.dispatchEvent(new KeyboardEvent('keydown', init));
        if (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement) {
          if (typed && key.length === 1) document.execCommand('insertText', false, key);
        } else if (typed && key === 'Enter' && target instanceof HTMLElement) {
          target.click();
        }
        target.dispatchEvent(new KeyboardEvent('keyup', init));
      }
    }
  }, { steps, container });
}

test('Tab in the opening float in the middle of a scan: the whole code scans and the register stays shut', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const card = page.getByTestId('open-register-card');
  const amount = card.getByTestId('open-register-amount');
  await amount.fill('');
  await crossingKeys(page, [
    { on: 'open-register-amount', keys: [...'4006', 'Tab'] },
    { on: 'open-register-button', keys: [...'38133393', 'Enter'] },
  ]);
  await expect(page.getByTestId('scan-not-found')).toContainText('400638133393');
  await expect(amount).toHaveValue('4006');
  await expect(card).toBeVisible();
});

test('a scan that leaves the opening float before Tab changes no amount', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const card = page.getByTestId('open-register-card');
  const amount = card.getByTestId('open-register-amount');
  await amount.fill('90.00');
  await crossingKeys(page, [
    { on: 'open-register-amount', keys: [...'4006'] },
    { on: 'open-register-button', keys: ['Tab', ...'38133393', 'Enter'] },
  ]);
  await expect(page.getByTestId('scan-not-found')).toContainText('400638133393');
  await expect(amount).toHaveValue('90.00');
  await expect(card).toBeVisible();
});

test("a digit typed just before a float chip is pressed does not join the chip's amount", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'register');
  await page.getByTestId('opening-float').fill('150');
  await page.getByTestId('opening-float-save').click();
  await expect(page.getByTestId('opening-float-saved')).toBeVisible();
  await expect(page.getByTestId('opening-float')).toHaveValue('150.00');
  await page.getByTestId('settings-back').click();

  const card = page.getByTestId('open-register-card');
  const amount = card.getByTestId('open-register-amount');
  await amount.fill('90.00');
  await amount.selectText();
  await page.evaluate(() => {
    const card = document.querySelector('[data-testid="open-register-card"]')!;
    const input = card.querySelector<HTMLInputElement>('[data-testid="open-register-amount"]')!;
    const init = { key: '5', bubbles: true, cancelable: true };
    if (input.dispatchEvent(new KeyboardEvent('keydown', init))) document.execCommand('insertText', false, '5');
    input.dispatchEvent(new KeyboardEvent('keyup', init));
    card.querySelector<HTMLElement>('[data-testid="open-register-chip-configured"]')!.click();
  });
  // Wait past the held digit's release time to check it never reaches the amount set by the chip.
  await page.waitForTimeout(300);
  await expect(amount).toHaveValue('150.00');
});

test('a demo till prints an X report mid-shift and stays open', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const card = page.getByTestId('open-register-card');
  await card.getByTestId('open-register-amount').fill('100.00');
  await card.getByTestId('open-register-button').click();
  // v2 prints the X report from the register panel's footer (parity 6.2).
  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  await panel.getByTestId('register-panel-print').click();
  await expect(page.frameLocator('#vendurepos-print').locator('p', { hasText: 'X report · Register open' })).toHaveCount(1);
  const printed = await page.frameLocator('#vendurepos-print').locator('p').allTextContents();
  expect(printed).toEqual(expect.arrayContaining([
    'X report · Register open', 'Sales 0', 'Opening float €100.00', 'Cash expected €100.00',
  ]));
  expect(printed).not.toContain(APP_EN['vendurepos.x_report_notice.failed_refunds_unchecked']);
  await expect(panel.getByTestId('register-panel-print-error')).toHaveCount(0);
  await panel.getByTestId('register-panel-dismiss').click();
  await expect(page.getByTestId('register-open-panel')).toBeVisible();
});

test("the register panel is v2's side sheet: store and session age, the drawer hero, other tenders and Print X-report", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  // One mug by card, €8.00 + 19 % = €9.52.
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await page.getByTestId('tender-method-card-terminal').click();
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('new-sale').click();

  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  await expect(panel.getByTestId('register-panel-title')).toHaveText('Register');
  const description = panel.getByTestId('register-panel-description');
  await expect(description).toHaveText(/· open since \d{1,2}:\d{2} · \d+ m · Cashier$/);
  // lib/demo/fetch.ts's DEMO_STORE_NAME (see DEMO_STORE_ORIGIN above for why it is not imported).
  await expect(description).toContainText('VendurePOS demo store');
  await expect(panel.getByTestId('register-panel-hero')).toContainText('€100.00');
  await expect(panel.getByTestId('register-panel-hero')).toContainText('in the drawer');
  await expect(panel.getByTestId('register-panel-session-sales')).toContainText('1 sale');
  await expect(panel.getByTestId('register-panel-other-tenders')).toBeVisible();
  await expect(panel.getByTestId('register-panel-other-tenders')).toContainText('€9.52');
  await expect(panel.getByTestId('register-panel-print')).toBeVisible();
  await expect(panel.getByTestId('register-panel-footer').getByTestId('register-panel-close')).toBeVisible();
  const box = (await panel.boundingBox())!;
  expect(box.x).toBeGreaterThan(page.viewportSize()!.width / 2);
  // Again after the register list has answered (a few hundred ms after the panel opens): the till's own register has no device name, so never the "Register 1a2b3c4d" id fallback (CHECKLIST 6.6c).
  await page.waitForTimeout(1500);
  await expect(panel.getByTestId('register-panel-title')).toHaveText('Register');
  await panel.getByTestId('register-panel-dismiss').click();

  // The cashier sheet no longer has an X report: v2's avatar sheet has none.
  await page.getByTestId('register-bar-cashier').click();
  await expect(page.getByTestId('cashier-sheet')).toBeVisible();
  await expect(page.getByTestId('register-print-x')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('cashier-sheet')).toHaveCount(0);
});

test('the cashier sheet says since when the cashier is on the till, and the minutes go up while it is open', async ({ page }) => {
  await page.clock.install({ time: new Date(2026, 0, 15, 9, 0) });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await page.getByTestId('register-bar-cashier').click();
  const line = page.getByTestId('cashier-on-till');
  await expect(line).toHaveText(/^VendurePOS demo store · since 09:0\d · \d m$/);
  const [, since, age] = (await line.innerText()).split(' · ');
  const minutes = Number.parseInt(age, 10);
  await page.clock.fastForward('05:00');
  await expect.poll(async () => Number.parseInt((await line.innerText()).split(' · ')[2], 10)).toBeGreaterThanOrEqual(minutes + 5);

  await page.reload();
  await expectSignedIn(page);
  await page.getByTestId('register-bar-cashier').click();
  await expect(line).toContainText(` · ${since} · `);
});

test('the cashier sheet shows the register and since in its header, your sales today and the drawer, Pay in and Close register', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await page.getByTestId('receipt').getByTestId('new-sale').click();

  await page.getByTestId('register-bar-cashier').click();
  const sheet = page.getByTestId('cashier-sheet');
  await expect(sheet.getByTestId('cashier-shift-since')).toHaveText(/^Register · open since \d{2}:\d{2}$/);
  await expect(sheet.getByTestId('cashier-shift-sales-today')).toHaveText('€9.52');
  await expect(sheet.getByTestId('cashier-shift-drawer')).toHaveText('€109.52');

  await sheet.getByTestId('cashier-shift-pay-in').click();
  const movement = page.getByTestId('movement-sheet');
  // v2's paid-in reason chips, in v2's order (CHECKLIST 6.3); the shot is v2's 09c, amount still empty.
  await expect(movement.getByTestId('movement-reason-chips').getByRole('button')).toHaveText(['Float', 'Change', 'Bank', 'Other…']);
  await page.setViewportSize({ width: 960, height: 600 });
  await page.mouse.move(480, 0);
  // Let the dialog's fade-in settle before the shot.
  await page.waitForTimeout(500);
  await page.screenshot({ path: test.info().outputPath('09c-register-paid-in-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await movement.getByTestId('movement-amount').fill('5.00');
  await movement.getByTestId('movement-reason-change').click();
  await expect(movement.getByTestId('movement-reason')).toHaveValue('Change');
  await expect(movement.getByTestId('movement-reason-change')).toHaveAttribute('aria-pressed', 'true');
  await movement.getByTestId('movement-confirm').click();
  await expect(movement).toHaveCount(0);
  await expect(sheet.getByTestId('cashier-shift-drawer')).toHaveText('€114.52');
  await expect(sheet.getByTestId('cashier-shift-sales-today')).toHaveText('€9.52');

  await sheet.getByTestId('cashier-shift-close-register').click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByTestId('register-count')).toBeVisible();
});

test('a paid-out larger than the drawer asks twice; the first press and leaving record nothing', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await page.getByTestId('register-bar-cashier').click();
  const sheet = page.getByTestId('cashier-sheet');
  const drawer = sheet.getByTestId('cashier-shift-drawer');
  await expect(drawer).toHaveText('€100.00');
  const payOut = sheet.getByTestId('cashier-shift-pay-out');
  await payOut.click();
  const movement = page.getByTestId('movement-sheet');
  const amount = movement.getByTestId('movement-amount');
  const supplier = movement.getByTestId('movement-reason-supplier');
  const armed = movement.getByTestId('movement-overdraw-armed');
  const confirm = movement.getByTestId('movement-confirm');
  await amount.fill('150.00');
  await supplier.click();
  await expect(movement.getByTestId('movement-drawer-line')).toContainText('€100.00 in the drawer');
  await expect(movement.getByTestId('movement-after')).toContainText('€50.00 after');
  await expect(movement.getByTestId('movement-overdraw')).toContainText('More than the drawer holds');
  await expect(armed).toHaveCount(0);
  await confirm.click();
  await expect(armed).toHaveText('Press again to take it out.');
  await expect(movement).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(movement).toHaveCount(0);
  await expect(drawer).toHaveText('€100.00');

  await payOut.click();
  await amount.fill('150.00');
  await supplier.click();
  await expect(armed).toHaveCount(0);
  await confirm.click();
  await expect(armed).toBeVisible();
  await confirm.click();
  await expect(movement).toHaveCount(0);
  await expect(drawer).toHaveText(/^[-−]€50\.00$/);
});

test('the open-register card shows the last closure and its counted chip after a close', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await openRegisterPanel(page);
  await page.getByTestId('register-panel-close').click();
  const count = page.getByTestId('register-count');
  await count.getByTestId('count-amount').fill('100.00');
  await count.getByTestId('count-close').click();
  await page.getByTestId('closure-sheet').getByTestId('closure-done').click();

  const card = page.getByTestId('open-register-card');
  await expect(card).toBeVisible();
  const lastClosure = card.getByTestId('open-register-last-closure');
  await expect(lastClosure).toContainText('Last closure');
  await expect(lastClosure).toContainText('Closure 1 · €100.00');
  const chip = card.getByTestId('open-register-chip-last');
  await expect(chip).toHaveText('€100.00 last count');
  const amount = card.getByTestId('open-register-amount');
  await amount.fill('90.00');
  await chip.click();
  await expect(amount).toHaveValue('100.00');
  await expect(chip).toHaveAttribute('aria-pressed', 'true');
});

test('Hand over in the cashier sheet signs this account out and leaves the register open for the next', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await page.getByTestId('register-bar-cashier').click();
  const sheet = page.getByTestId('cashier-sheet');
  await sheet.getByTestId('hand-over').click();
  const confirm = page.getByTestId('switch-confirm');
  await expect(confirm.getByTestId('switch-confirm-title')).toHaveText('Hand the till to another account?');
  await expect(confirm.getByTestId('switch-confirm-description')).toHaveText('The drawer stays open on Register.');
  await expect(confirm.getByTestId('switch-confirm-warnings')).toHaveCount(0);
  await expect(confirm.getByTestId('switch-confirm-handover')).toBeVisible();

  await confirm.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByTestId('demo-enter')).toBeVisible();
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await expect(page.getByTestId('open-register-card')).toHaveCount(0);
  await expect(page.getByTestId('register-open-panel')).toBeVisible();
});

test('Hand the till to another account parks the open sale for this cashier', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');

  await page.getByTestId('register-bar-cashier').click();
  const handOver = page.getByTestId('hand-over');
  await expect(handOver).toHaveText('Another account…');
  await handOver.click();
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByTestId('demo-enter')).toBeVisible();
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  await expect(page.locator(CART_LINES)).toHaveCount(0);
});

test('Sign out parks the open sale instead of leaving it in the next cart', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  // The cart writes its live draft asynchronously. Without this wait the test could pass with the sale dropped or not yet saved.
  await page.waitForTimeout(1500);

  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('cashier-sheet').getByTestId('sign-out').click();
  await expect(page.getByTestId('demo-enter')).toBeVisible();
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  await expect(page.locator(CART_LINES)).toHaveCount(0);
});

test('Sign out on the receipt signs out, and leaves no sale behind', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await sellMug(page);
  await expect(page.getByTestId('receipt')).toBeVisible();

  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('cashier-sheet').getByTestId('sign-out').click();
  await expect(page.getByTestId('demo-enter')).toBeVisible();
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  // The restore at mount is asynchronous.
  await page.waitForTimeout(1500);
  await expect(page.locator(CART_LINES)).toHaveCount(0);
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
});

test('A cashier saved on this device is offered to hand the till to, and the sign-in form is prefilled for them', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const email = 'ann@demo.vendurepos.com';
  await page.evaluate((email) => {
    const places = JSON.parse(localStorage.getItem('vendurepos.cashiers')!);
    const [place] = Object.keys(places);
    places[place].push({ email, name: 'Ann Lee', lastSignedInAt: new Date().toISOString() });
    localStorage.setItem('vendurepos.cashiers', JSON.stringify(places));
  }, email);

  await page.getByTestId('register-bar-cashier').click();
  const ann = page.getByTestId('hand-to-0');
  await expect(ann).toContainText('Ann Lee');
  await expect(ann).toContainText(email);
  await expect(page.getByTestId('hand-to-1')).toHaveCount(0);
  await ann.click();
  await expect(page.getByTestId('switch-confirm-title')).toHaveText('Hand the till to Ann Lee?');
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(page.getByTestId('demo-enter')).toBeVisible();

  const prefill = await page.evaluate(() => JSON.parse(localStorage.getItem('vendurepos.hand-over')!));
  expect(prefill).toMatchObject({ email, url: expect.any(String) });
  expect(prefill).not.toHaveProperty('password');
  expect(prefill).not.toHaveProperty('token');
  await page.goto('/sign-in');
  await expect(page.getByTestId('sign-in-email')).toHaveValue(email);
  await expect(page.getByTestId('sign-in-url')).toHaveValue(prefill.url);
  await expect(page.getByTestId('sign-in-password')).toHaveValue('');
});

test('Forget removes a saved cashier from Hand the till to, and it stays gone', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const ann = 'ann@demo.vendurepos.com', bo = 'bo@demo.vendurepos.com';
  const place = await page.evaluate(({ ann, bo }) => {
    const places = JSON.parse(localStorage.getItem('vendurepos.cashiers')!);
    const [key] = Object.keys(places);
    const now = Date.now();
    places[key].push({ email: ann, name: 'Ann Lee', lastSignedInAt: new Date(now).toISOString() },
      { email: bo, name: 'Bo Park', lastSignedInAt: new Date(now - 3_600_000).toISOString() });
    localStorage.setItem('vendurepos.cashiers', JSON.stringify(places));
    return key;
  }, { ann, bo });

  await page.getByTestId('register-bar-cashier').click();
  await expect(page.getByTestId('hand-to-0')).toContainText('Ann Lee');
  await expect(page.getByTestId('hand-to-1')).toContainText('Bo Park');
  const forget = page.getByTestId('hand-to-0-forget');
  await expect(forget).toHaveAccessibleName('Forget Ann Lee (ann@demo.vendurepos.com) on this device');
  await forget.click();
  await expect(page.getByTestId('hand-to-0')).toContainText('Bo Park');
  await expect(page.getByTestId('hand-to-1')).toHaveCount(0);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('hand-to')).toHaveCount(0);
  await page.getByTestId('register-bar-cashier').click();
  await expect(page.getByTestId('hand-to-0')).toContainText('Bo Park');
  await expect(page.getByTestId('hand-to-1')).toHaveCount(0);
  const emails = await page.evaluate(key => JSON.parse(localStorage.getItem('vendurepos.cashiers')!)[key].map((row: { email: string }) => row.email), place);
  expect(emails).not.toContain(ann);
  expect(emails).toContain(bo);
});

test("Settings › Register lists this store's saved cashiers and Forget removes one with the register closed (#1072)", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await expect(page.getByTestId('open-register-card')).toBeVisible();
  await page.getByTestId('register-bar-cashier').click();
  await expect(page.getByTestId('cashier-sheet')).toBeVisible();
  await expect(page.getByTestId('hand-to')).toHaveCount(0);
  await page.keyboard.press('Escape');

  const ann = 'ann@demo.vendurepos.com', bo = 'bo@demo.vendurepos.com';
  const { place, demoEmails } = await page.evaluate(({ ann, bo }) => {
    const places = JSON.parse(localStorage.getItem('vendurepos.cashiers')!);
    const [key] = Object.keys(places);
    const demoEmails: string[] = places[key].map((row: { email: string }) => row.email);
    const now = Date.now();
    places[key].push({ email: ann, name: 'Ann Lee', lastSignedInAt: new Date(now).toISOString() },
      { email: bo, name: 'Bo Park', lastSignedInAt: new Date(now - 3_600_000).toISOString() });
    localStorage.setItem('vendurepos.cashiers', JSON.stringify(places));
    return { place: key, demoEmails };
  }, { ann, bo });

  await openSettings(page, 'register');
  const list = page.getByTestId('saved-cashiers');
  const annRow = list.getByTestId('saved-cashier-0');
  const rows = list.getByTestId(/^saved-cashier-\d+$/);
  const boRow = rows.filter({ hasText: 'Bo Park' });
  await expect(annRow).toContainText('Ann Lee');
  await expect(annRow).toContainText(ann);
  await expect(boRow).toBeVisible();
  for (const email of demoEmails) await expect(rows.filter({ hasText: email })).toBeVisible();
  await list.scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('12-settings-saved-cashiers-vendurepos.png') });
  const forget = annRow.getByTestId('saved-cashier-0-forget');
  await expect(forget).toHaveAccessibleName('Forget Ann Lee (ann@demo.vendurepos.com) on this device');
  await forget.click();
  await expect(rows.filter({ hasText: 'Ann Lee' })).toHaveCount(0);
  await expect(boRow).toBeVisible();
  await page.reload();
  await openSettings(page, 'register');
  await expect(boRow).toBeVisible();
  await expect(rows.filter({ hasText: 'Ann Lee' })).toHaveCount(0);
  const emails = await page.evaluate(key => JSON.parse(localStorage.getItem('vendurepos.cashiers')!)[key].map((row: { email: string }) => row.email), place);
  expect(emails).not.toContain(ann);
  expect(emails).toContain(bo);
});

test('No switching offline: the cashier sheet says the switch needs the store', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.context().setOffline(true);
  await page.getByTestId('register-bar-cashier').click();
  await expect(page.getByTestId('hand-to-offline')).toHaveText('Needs the store to switch');
  await expect(page.getByTestId('hand-over')).toBeDisabled();
  await expect(page.getByTestId('sign-out')).toBeEnabled();
  await page.context().setOffline(false);
});

test('A sale in payment is not parked by a hand-over: the switch says why and keeps the cashier signed in', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expect(tender).toBeVisible();
  await page.getByTestId('register-bar-cashier').click();
  const sheet = page.getByTestId('cashier-sheet');
  await sheet.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm-confirm').click();
  await expect(sheet).toBeVisible();
  await expect(sheet.getByTestId('hand-to-error')).toHaveText('Finish or cancel the payment before parking the sale');
  await expect(page.getByTestId('demo-enter')).toHaveCount(0);
  await expect(tender).toBeVisible();
});

test('Sign out and Hand over wait while the sale holds a payment (#504)', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const sheet = page.getByTestId('cashier-sheet');
  const tender = page.getByTestId('tender-pane');
  const cart = page.getByTestId('cart');
  const expectSignOut = async (locked: boolean) => {
    await page.getByTestId('register-bar-cashier').click();
    await expect(sheet).toBeVisible();
    if (locked) {
      await expect(sheet.getByTestId('sign-out-locked')).toHaveText('Take the rest of the payment or cancel it before signing out.');
      await expect(sheet.getByTestId('sign-out')).toBeDisabled();
      await expect(sheet.getByTestId('hand-over')).toBeDisabled();
    } else {
      await expect(sheet.getByTestId('sign-out-locked')).toHaveCount(0);
      await expect(sheet.getByTestId('sign-out')).toBeEnabled();
      await expect(sheet.getByTestId('hand-over')).toBeEnabled();
    }
  };
  const closeSheet = async () => {
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
  };

  // 1. A cart with lines and no payment: open.
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await expectSignOut(false);
  await closeSheet();

  // 2. €5.00 cash taken: locked, and a forced press of either button signs nobody out.
  await checkout(page);
  await tender.getByTestId('tender-method-cash').click();
  await typeAmount(page, '5.00');
  await takePayment(page);
  await expect(cart.getByTestId('cart-paid')).toHaveText('€5.00');
  await expectSignOut(true);
  await sheet.getByTestId('sign-out').click({ force: true });
  await sheet.getByTestId('hand-over').click({ force: true });
  await expect(page.getByTestId('switch-confirm')).toHaveCount(0);
  await expect(page.getByTestId('demo-enter')).toHaveCount(0);
  await expect(page.getByTestId('register-bar-cashier')).toBeVisible();
  await closeSheet();
  await expect(cart.getByTestId('cart-paid')).toHaveText('€5.00');

  // 3. Paid in full: the receipt is a completed sale, so the sheet is open again.
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expectSignOut(false);
  await closeSheet();
  await page.getByTestId('receipt').getByTestId('new-sale').click();

  // 4. A cash payment cancelled (its leg voided): open again.
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await tender.getByTestId('tender-method-cash').click();
  await typeAmount(page, '5.00');
  await takePayment(page);
  await expect(cart.getByTestId('cart-paid')).toHaveText('€5.00');
  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByTestId('tender-cancel-view').getByTestId('tender-cancel-confirm').click();
  await expect(tender).toHaveCount(0);
  await expectSignOut(false);

  // 5. Hand over works from there.
  await sheet.getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm').getByTestId('switch-confirm-confirm').click();
  await expect(page.getByTestId('demo-enter')).toBeVisible();
});

test('Sign out and Hand over wait while a sale switch is in flight (#510)', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const mugTab = page.getByRole('tab', { includeHidden: true }).filter({ hasText: 'Tally Fixture Mug' });
  await expect(mugTab).toHaveAttribute('aria-selected', 'true');
  await page.getByTestId('new-sale-tab').click();
  await expect(mugTab).toHaveAttribute('aria-selected', 'false');
  await page.getByTestId('product-tile-Filter Coffee').click();
  await expect(page.getByRole('tab', { name: /Filter Coffee/ })).toHaveAttribute('aria-selected', 'true');

  type LockWindow = Window & {
    lockStates: { signOut: boolean; handOver: boolean; reason: string | null }[];
    lockObserver: MutationObserver;
  };
  await page.evaluate(() => {
    const target = window as Window as LockWindow;
    target.lockStates = [];
    const disabled = (el: Element | null) => el?.getAttribute('aria-disabled') === 'true' || el?.hasAttribute('disabled') === true;
    const record = () => {
      const signOut = document.querySelector('[data-testid="sign-out"]');
      const handOver = document.querySelector('[data-testid="hand-over"]');
      if (signOut || handOver) target.lockStates.push({
        signOut: disabled(signOut),
        handOver: disabled(handOver),
        reason: document.querySelector('[data-testid="sign-out-locked"]')?.textContent ?? null,
      });
    };
    target.lockObserver = new MutationObserver(record);
    target.lockObserver.observe(document.body, { subtree: true, childList: true, attributes: true });
    record();
    Array.from(document.querySelectorAll<HTMLElement>('[role="tab"]')).find((tab) => tab.textContent?.includes('Tally Fixture Mug'))!.click();
    document.querySelector<HTMLElement>('[data-testid="register-bar-cashier"]')!.click();
  });

  const sheet = page.getByTestId('cashier-sheet');
  await expect(mugTab).toHaveAttribute('aria-selected', 'true');
  await expect(sheet.getByTestId('sign-out')).toBeEnabled();
  const states = await page.evaluate(() => (window as Window as LockWindow).lockStates);
  expect(states.length).toBeGreaterThan(0);
  expect(states[0]).toEqual({ signOut: true, handOver: true, reason: 'Sign out waits until the sale is saved.' });
  expect(states.at(-1)).toMatchObject({ signOut: false, handOver: false });
  await page.evaluate(() => (window as Window as LockWindow).lockObserver.disconnect());
});

type HeldFetch = { holdInfo: boolean; heldInfo: (() => void)[]; heldLogout: (() => void)[] };

// Holds the server's logout until released, so the sign-out window stays open (#508); with `info`, also holds the
// till's own /info reads once signed in, as the #503 test does, until `holdInfo` is cleared.
async function holdFetch(page: Page, info: boolean) {
  await page.evaluate(({ sessionKey, info }) => {
    const held = window as unknown as HeldFetch;
    Object.assign(held, { holdInfo: info, heldInfo: [], heldLogout: [] });
    const inner = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      const hold = (queue: (() => void)[]) => new Promise<Response>((resolve) => { queue.push(() => resolve(inner(input, init))); });
      if (init?.method === 'POST' && url.endsWith('/admin-api') && String(init.body).includes('logout')) return hold(held.heldLogout);
      if (held.holdInfo && url.endsWith('/tally/v1/info') && !init?.method && localStorage.getItem(sessionKey)) return hold(held.heldInfo);
      return inner(input, init);
    };
  }, { sessionKey: 'vendurepos.session', info });
}

// The logout follows the catalogue's removal, so it is waited for.
const heldLogouts = (page: Page) => page.evaluate(() => (window as unknown as HeldFetch).heldLogout.length);

async function releaseHeld(page: Page, queue: 'heldInfo' | 'heldLogout') {
  await page.evaluate((queue) => {
    const held = window as unknown as HeldFetch;
    held.holdInfo = false;
    for (const release of held[queue].splice(0)) release();
  }, queue);
}

test('Sign out replaces the till at once, so nothing is taken while it is pending (#508)', async ({ page }) => {
  await page.goto('/demo');
  await holdFetch(page, false);
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('cashier-sheet').getByTestId('sign-out').click();

  const signingOut = page.getByTestId('signing-out');
  const expectOnlySigningOut = async () => {
    await expect(signingOut).toHaveText('Signing out…');
    for (const id of ['cashier-sheet', 'register-bar-cashier', 'checkout', 'parked-open', 'product-tile-Tally Fixture Mug']) {
      await expect(page.getByTestId(id)).toHaveCount(0);
    }
  };
  await expectOnlySigningOut();
  // The window is really open: the logout is held and the session is still stored.
  await expect.poll(() => heldLogouts(page)).toBe(1);
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.session'))).not.toBeNull();
  await page.keyboard.press('Escape');
  await wedgeScan(page, 'TALLY-MUG');
  await expectOnlySigningOut();

  await releaseHeld(page, 'heldLogout');
  await expect(page.getByTestId('demo-enter')).toBeVisible();
  await expect(signingOut).toHaveCount(0);
});

test('A parked payment is safe through a pending hand-over (#508)', async ({ page }) => {
  await page.goto('/demo');
  await holdFetch(page, true);
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const tender = page.getByTestId('tender-pane');
  const panel = page.getByTestId('register-panel');
  const otherTenders = async () => {
    await openRegisterPanel(page);
    const text = await panel.getByTestId('register-panel-other-tenders').textContent();
    await panel.getByTestId('register-panel-dismiss').click();
    await expect(panel).toHaveCount(0);
    return text;
  };

  // 1. €5.00 kept on the sale as the #503 test keeps it (External, taken before the store's list is in), then parked.
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await tender.getByTestId('tender-method-external').click();
  await typeAmount(page, '5.00');
  await takePayment(page);
  await expect(page.getByTestId('cart').getByTestId('cart-paid')).toHaveText('€5.00');
  await releaseHeld(page, 'heldInfo');
  await expect(tender.getByTestId('tender-method-external')).toHaveCount(0);
  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByTestId('tender-cancel-view').getByTestId('tender-cancel-back').click();
  await page.getByTestId('parked-open').click();
  await parkSale(page);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  const figure = await otherTenders();
  expect(figure).toContain('€5.00');

  // 2. Hand over with the logout held: the till goes at the confirm.
  await page.getByTestId('register-bar-cashier').click();
  await page.getByTestId('cashier-sheet').getByTestId('hand-over').click();
  await page.getByTestId('switch-confirm').getByTestId('switch-confirm-confirm').click();
  await expect(page.getByTestId('signing-out')).toHaveText('Signing out…');
  for (const id of ['switch-confirm', 'cashier-sheet', 'parked-open', 'register-bar-cashier']) {
    await expect(page.getByTestId(id)).toHaveCount(0);
  }

  // 3. Back in, the sale is still parked and the register still counts its payment.
  await expect.poll(() => heldLogouts(page)).toBe(1);
  await releaseHeld(page, 'heldLogout');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  expect(await otherTenders()).toBe(figure);
});

test('the cashier sheet and the hand-over name the register the till is at', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'general');
  await page.getByTestId('register-choice-demo-front-counter').click();
  await page.getByTestId('settings-back').click();
  await openRegister(page);

  await page.getByTestId('register-bar-cashier').click();
  const sheet = page.getByTestId('cashier-sheet');
  await expect(sheet.getByTestId('cashier-shift-since')).toHaveText(/^Front counter · open since \d{2}:\d{2}$/);
  await sheet.getByTestId('hand-over').click();
  const confirm = page.getByTestId('switch-confirm');
  await expect(confirm.getByTestId('switch-confirm-description')).toHaveText('The drawer stays open on Front counter.');

  await confirm.getByTestId('switch-confirm-handover').click();
  const printed = await page.frameLocator('#vendurepos-print').locator('p').allTextContents();
  expect(printed[0]).toBe('Hand-over slip');
  expect(printed[2]).toMatch(/^Front counter · open since \d{2}:\d{2}/);
});

test('the cashier sheet switches the register the till is at, and holds it while the register is open', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const bound = () => page.evaluate(() => localStorage.getItem('vendurepos.bound_register_id'));
  await page.getByTestId('register-bar-cashier').click();
  const sheet = page.getByTestId('cashier-sheet');
  await expect(sheet.getByTestId('cashier-store-name')).toBeVisible();
  await expect(sheet.getByTestId('cashier-store-label')).toHaveText('Store');
  await expect(sheet.getByTestId('cashier-register-label')).toHaveText('Register');
  await expect(sheet.getByTestId('cashier-register-switch')).toHaveText('Switch');
  await expect(sheet.getByTestId('cashier-register-name')).toHaveText('This device');
  await expect(sheet.getByTestId('cashier-register-switch')).toBeEnabled();
  await expect(sheet.getByTestId('cashier-register-held')).toHaveCount(0);
  await sheet.getByTestId('cashier-register-switch').click();
  const picker = page.getByTestId('cashier-register-picker');
  await expect(picker.getByTestId('cashier-register-picker-title')).toHaveText('Switch register');
  await expect(picker.getByTestId('cashier-register-picker-done')).toHaveText('Done');
  await picker.getByTestId('register-choice-demo-front-counter').click();
  await expect(picker.getByTestId('register-choice-demo-front-counter')).toHaveAttribute('aria-checked', 'true');
  await picker.getByTestId('cashier-register-picker-done').click();
  await expect(picker).toHaveCount(0);
  await expect(sheet.getByTestId('cashier-register-name')).toHaveText('Front counter');
  await expect.poll(bound).toBe('demo-front-counter');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await openRegister(page);
  await page.getByTestId('register-bar-cashier').click();
  // The till opened the register it was switched to, not the one it was at.
  await expect(sheet.getByTestId('cashier-shift-since')).toHaveText(/^Front counter · open since \d{2}:\d{2}$/);
  await expect(sheet.getByTestId('cashier-register-name')).toHaveText('Front counter');
  await expect(sheet.getByTestId('cashier-register-switch')).toBeDisabled();
  await expect(sheet.getByTestId('cashier-register-held')).toHaveText('Close the register first');
  await page.screenshot({ path: test.info().outputPath('09h-register-switch-vendurepos.png') });
});

test('a closed till lists its closures and reprints a Z as a copy', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const card = page.getByTestId('open-register-card');
  await card.getByTestId('open-register-amount').fill('100.00');
  await card.getByTestId('open-register-button').click();
  await openRegisterPanel(page);
  await page.getByTestId('register-panel-close').click();
  await page.getByTestId('count-amount').fill('100.00');
  await page.getByTestId('count-close').click();
  await page.getByTestId('closure-sheet').getByTestId('closure-done').click();
  await page.getByTestId('register-bar-cashier').click();
  await expect(page.getByTestId('closure-history-open')).toHaveText('Closures');
  await page.getByTestId('closure-history-open').click();
  const history = page.getByTestId('closure-history');
  await expect(history.getByTestId('closure-history-row-1')).toContainText('This device · Closure #1');
  await expect(history.getByTestId('closure-history-row-1')).toContainText('Sales €0.00 · Cash at open €100.00 · Cash at close €100.00 · Exact');
  // The demo's Front counter closed yesterday (lib/demo/store.ts seededClosure); the server read carries the session's float.
  const front = history.getByTestId('closure-history-row-demo-front-counter-1');
  await expect(front).toContainText('Front counter · Closure #1');
  await expect(front).toContainText('Sales €245.50 · Cash at open €120.00 · Cash at close €150.00 · Exact');
  await expect(history.getByTestId('closure-history-remote-error')).toHaveCount(0);
  // The demo-pairs size, as 13f; the PNG is made docs/v2-parity/demo-pairs/10c-closures-all-registers-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('10c-closures-all-registers-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  await expect(history.getByTestId('closure-history-print-1')).toHaveAttribute('aria-label', 'Print Z report #1 again');
  await history.getByTestId('closure-history-print-1').click();
  const printed = await page.frameLocator('#vendurepos-print').locator('p').allTextContents();
  await expect(page.locator('#vendurepos-print')).toHaveAttribute('title', 'Z report #1 (copy)');
  expect(printed[0]).toBe('Z report · Closure #1');
  expect(printed[1]).toMatch(/^Copy · printed /);
  expect(printed).toEqual(expect.arrayContaining(['Opening float €100.00', 'Cash expected €100.00', 'Cash counted €100.00']));
  await expect(history.getByTestId('closure-history-print-error')).toHaveCount(0);
  // The Front counter's Z copy, from a server read that carries the opening float and still has no sales count.
  await history.getByTestId('closure-history-print-demo-front-counter-1').click();
  const frontPrint = page.frameLocator('#vendurepos-print').locator('p');
  await expect(frontPrint.filter({ hasText: 'Sales total €245.50' })).toHaveCount(1);
  const frontPrinted = await frontPrint.allTextContents();
  expect(frontPrinted[0]).toBe('Z report · Closure #1');
  expect(frontPrinted).toEqual(expect.arrayContaining(['Sales total €245.50', 'Cash counted €150.00', 'Opening float €120.00']));
  expect(frontPrinted.filter((line) => line.includes('undefined'))).toEqual([]);
  const [download] = await Promise.all([page.waitForEvent('download'), history.getByTestId('closure-history-export').click()]);
  // Yesterday's Front counter closure to today's own one.
  const fileName = /^closures-(\d{4}-\d{2}-\d{2})-to-(\d{4}-\d{2}-\d{2})\.csv$/;
  expect(download.suggestedFilename()).toMatch(fileName);
  const [, from, to] = fileName.exec(download.suggestedFilename())!;
  expect(from < to).toBe(true);
  const csv = fs.readFileSync(await download.path(), 'utf8');
  expect(csv.startsWith('"Business day","Closure","Register","Store","Opened","Closed","Closed by",')).toBe(true);
  expect(csv).toContain('"100.00","100.00","0.00 Exact"');
  expect(csv).toContain('"Front counter"');
  await expect(history.getByTestId('closure-history-close')).toHaveText('Close');
  await expect(history.getByTestId('closure-history-print-1')).toHaveText('Print again');
  await history.getByTestId('closure-history-close').click();
  await expect(page.getByTestId('closure-history')).toHaveCount(0);
});

test("Reports › Closures lists every register's closures and opens one to its Z report", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const card = page.getByTestId('open-register-card');
  await card.getByTestId('open-register-amount').fill('100.00');
  await card.getByTestId('open-register-button').click();
  await openRegisterPanel(page);
  await page.getByTestId('register-panel-close').click();
  await page.getByTestId('count-amount').fill('100.00');
  await page.getByTestId('count-close').click();
  await page.getByTestId('closure-sheet').getByTestId('closure-done').click();
  // Open the register again, so the Closures view has an open session beside the two closures.
  await card.getByTestId('open-register-amount').fill('50.00');
  await card.getByTestId('open-register-button').click();
  await page.getByTestId('reports-open').click();
  const panel = page.getByTestId('reports-panel');
  await expect(panel.getByTestId('reports-tab-closures')).toHaveText('Closures');
  await panel.getByTestId('reports-tab-closures').click();
  await expect(panel.getByTestId('closure-history-row-1')).toContainText('This device · Closure #1');
  // The period starts at Today (v2 10b): Front counter's closure of yesterday is not listed.
  await expect(panel.getByTestId('closure-history-row-demo-front-counter-1')).toHaveCount(0);
  // v2's tiles over today: this device's open session and closure #1 (€100.00 counted).
  await expect(panel.getByTestId('closures-tile-sessions')).toContainText('2');
  await expect(panel.getByTestId('closures-tile-sessions')).toContainText('1 open · 1 closed');
  await expect(panel.getByTestId('closures-tile-cash-at-close')).toContainText('€100.00');
  await expect(panel.getByTestId('closures-tile-discrepancy')).toContainText('€0.00');
  // Floats: the open session's €50 and closure #1's €100; activity 100 − 100.
  await expect(panel.getByTestId('closures-tile-cash-at-open')).toContainText('€150.00');
  await expect(panel.getByTestId('closures-tile-cash-activity')).toContainText('+€0.00');
  await expect(panel.getByTestId('closures-tile-discrepancy')).toContainText('Discrepancy');
  await expect(panel.getByTestId('closures-tile-discrepancy')).toContainText('counted − expected');
  await expect(panel.getByTestId('closures-tile-cash-activity')).toContainText('sales − refunds ± movements');
  await expect(panel.getByTestId('closures-filter-cashier')).toHaveText('All cashiers');
  await expect(panel.getByTestId('closures-filter-register')).toHaveText('All registers');
  await expect(panel.getByTestId('closure-history-export')).toHaveText('Export CSV');
  await expect(panel.getByTestId('closures-filter-all')).toHaveText('All');
  // Export CSV, at the top as v2's, exports what the filters show: today's closure of this device, not Front counter's of yesterday.
  const [download] = await Promise.all([page.waitForEvent('download'), panel.getByTestId('closure-history-export').click()]);
  const csv = fs.readFileSync(await download.path(), 'utf8');
  expect(csv).toContain('"This device"');
  expect(csv).not.toContain('"Front counter"');
  const openRow = panel.locator('[data-testid^="closures-open-"]').first();
  await expect(openRow).toContainText('This device · Open since');
  await expect(panel.locator('[data-testid^="closures-open-print-x-"]')).toHaveCount(0);
  const days = panel.locator('[data-testid^="closures-day-"]');
  await expect(days.first()).toContainText('Today');
  await expect(days.first().getByTestId('closure-history-row-1')).toBeVisible();
  await expect(days.first().getByTestId('closure-history-print-1')).toHaveAttribute('aria-label', 'Print Z report #1 again');
  await expect(days).toHaveCount(1);
  await panel.getByTestId('closures-filter-open').click();
  await expect(openRow).toBeVisible();
  await expect(panel.getByTestId('closure-history-row-1')).toHaveCount(0);
  await panel.getByTestId('closures-filter-closed').click();
  await expect(panel.locator('[data-testid^="closures-open-"]')).toHaveCount(0);
  await expect(panel.getByTestId('closure-history-row-1')).toBeVisible();
  await panel.getByTestId('closures-filter-all').click();
  await expect(openRow).toBeVisible();
  // The demo-pairs size, as 10c; the PNG is made docs/v2-parity/demo-pairs/10d-reports-closures-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('10d-reports-closures-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  // Yesterday: Front counter's closure is listed and this device's of today is not; the open session is listed whatever the period.
  await panel.getByTestId('closures-filter-period').click();
  await page.getByTestId('closures-filter-period-yesterday').click();
  await expect(days.first()).toContainText('Yesterday');
  await expect(panel.getByTestId('closure-history-row-1')).toHaveCount(0);
  await expect(openRow).toBeVisible();
  await expect(panel.getByTestId('closures-tile-cash-at-close')).toContainText('€150.00');
  // The register filter: Front counter keeps its closure and drops this device's open session.
  await panel.getByTestId('closures-filter-register').click();
  await panel.getByTestId(`closures-filter-register-option-${DEMO_FRONT_COUNTER.id}`).click();
  await expect(panel.getByTestId('closure-history-row-demo-front-counter-1')).toBeVisible();
  await expect(panel.locator('[data-testid^="closures-open-"]')).toHaveCount(0);
  await panel.getByTestId('closures-filter-register').click();
  await panel.getByTestId('closures-filter-register-option-all').click();
  await panel.getByTestId('closure-history-open-demo-front-counter-1').click();
  await expect(panel.getByTestId('closure-detail-title')).toHaveText('Front counter · Closure #1');
  await expect(panel.getByTestId('closure-detail')).toContainText('Sales total €245.50');
  await expect(panel.getByTestId('closure-detail')).toContainText('Cash counted €150.00');
  await expect(panel.getByTestId('closure-detail-back')).toHaveText('Back');
  await panel.getByTestId('closure-detail-back').click();
  await expect(panel.getByTestId('closure-history-row-demo-front-counter-1')).toBeVisible();
  await expect(panel.getByTestId('reports-tab-sales')).toHaveText('Sales');
  await panel.getByTestId('reports-tab-sales').click();
  await expect(panel.getByTestId('sales-room')).toBeVisible();
});

test("Reports › Closures prints another register's X report from its open row", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.evaluate((key) => {
    const state = JSON.parse(localStorage.getItem(key)!);
    const sessionId = 'demo-front-counter-live';
    const now = Date.now();
    state.sessions[sessionId] = { sessionId, registerId: 'demo-front-counter', status: 'open', openedAt: new Date(now - 60 * 60_000).toISOString(),
      openedBy: 'till-2@demo.vendurepos.com', countedFloatMinor: 5000, deviceName: 'Front counter' };
    state.movements.push({ movementId: 'demo-front-counter-move-1', sessionId, type: 'paid_in', amountMinor: 1000, reason: 'Float top-up',
      createdAt: new Date(now - 30 * 60_000).toISOString(), createdBy: 'till-2@demo.vendurepos.com' });
    localStorage.setItem(key, JSON.stringify(state));
  }, DEMO_STORAGE_KEY);
  await page.reload();
  await expectSignedIn(page);
  await recordPrints(page);
  await page.getByTestId('reports-open').click();
  const panel = page.getByTestId('reports-panel');
  await panel.getByTestId('reports-tab-closures').click();
  const row = panel.getByTestId('closures-open-demo-front-counter');
  // The open row identifies the remote register.
  await expect(row).toContainText('Front counter');
  const print = row.getByTestId('closures-open-print-x-demo-front-counter');
  // The remote register offers printing in its own row.
  await expect(print).toBeVisible();
  // The accessible name tells the cashier which register will print.
  await expect(print).toHaveAccessibleName('Print X-report for Front counter');
  await print.click();
  // The print frame is titled as an X report, not a closed register's Z report.
  await expect(page.locator('#vendurepos-print')).toHaveAttribute('title', 'X report');
  const lines = await page.frameLocator('#vendurepos-print').locator('p').allTextContents();
  // The printed heading identifies a still-open register.
  expect(lines).toContain('X report · Register open');
  // The opening float belongs to Front counter rather than this device.
  expect(lines).toContain('Opening float €50.00');
  // The remote session's paid-in amount and reason reach the printed report.
  expect(lines).toContain('Paid in €10.00 Float top-up');
  // A successful remote print leaves no notice in Closures.
  await expect(panel.getByTestId('closures-open-notice')).toHaveCount(0);
});

test('a demo visitor attaches a customer and sees it on the receipt', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('customer-chip').click();
  await page.getByLabel('Search customers').fill('ada');
  await page.getByTestId('customer-picker').getByText('Ada Lovelace', { exact: true }).click();
  await expect(page.getByTestId('sale-customer')).toContainText('Ada Lovelace');
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt-customer')).toHaveText('Customer: Ada Lovelace');
  expect(consoleErrors).toEqual([]);
});

test('a default customer starts each new sale and can be removed from one', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'general');
  await expect(page.getByTestId('default-customer')).toHaveText('Default customer: none (guest sales)');
  await page.getByTestId('default-customer-choose').click();
  const picker = page.getByTestId('default-customer-picker');
  await picker.getByLabel('Search customers').fill('ada');
  await picker.getByText('Ada Lovelace', { exact: true }).click();
  await expect(page.getByTestId('default-customer')).toContainText('Ada Lovelace');
  await page.reload();
  await openSettings(page, 'general');
  await expect(page.getByTestId('default-customer')).toContainText('Ada Lovelace');
  await page.getByTestId('settings-back').click();
  await openRegister(page);
  await expect(page.getByTestId('sale-customer')).toHaveText('Ada Lovelace');
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expectSaleStored(page);
  await expect(page.getByTestId('receipt-customer')).toHaveText('Customer: Ada Lovelace');
  await page.getByTestId('new-sale').click();
  await expect(page.getByTestId('sale-customer')).toHaveText('Ada Lovelace');
  await page.getByTestId('customer-remove').click();
  await expect(page.getByTestId('sale-customer')).toHaveCount(0);
  await expect(page.getByTestId('customer-chip')).toContainText('Guest');
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await expect(page.getByTestId('sale-customer')).toHaveCount(0);
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expectSaleStored(page);
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect(page.getByTestId('receipt-customer')).toHaveCount(0);
  await openSettings(page, 'general');
  await page.getByTestId('default-customer-clear').click();
  await expect(page.getByTestId('default-customer')).toHaveText('Default customer: none (guest sales)');
  await page.getByTestId('settings-back').click();
});

test("the receipt's buttons stay put when the sale reaches the store", async ({ page }) => {
  // The demo store answers in the page, so going offline holds nothing. Instead, hold the sale's order.create until
  // the receipt is measured. The command transport keeps the fetch it finds when the outbox opens, so wrap whichever
  // fetch the demo installs, at the moment it installs it.
  await page.addInitScript(() => {
    window.heldSales = 0;
    window.releaseSales = () => {};
    const hold = (pass: typeof fetch): typeof fetch => async (input, init) => {
      if (typeof init?.body === 'string' && init.body.includes('order.create')) {
        window.heldSales++;
        await new Promise<void>((resolve) => { window.releaseSales = resolve; });
      }
      return pass(input, init);
    };
    let current = window.fetch;
    Object.defineProperty(window, 'fetch', { configurable: true, get: () => current, set: (next: typeof fetch) => { current = hold(next); } });
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect.poll(() => page.evaluate(() => window.heldSales)).toBe(1);
  await expect(page.getByTestId('receipt-email-pending')).toBeVisible();
  await expect(page.getByTestId('sync-status')).toBeVisible();
  const before = { print: await page.getByTestId('receipt-print').boundingBox(), newSale: await page.getByTestId('new-sale').boundingBox() };
  await page.evaluate(() => window.releaseSales());
  await expectSaleStored(page);
  await expect(page.getByTestId('receipt-email-pending')).toHaveCount(0);
  await expect(page.getByTestId('sync-status-space')).toHaveCount(1);
  expect({ print: await page.getByTestId('receipt-print').boundingBox(), newSale: await page.getByTestId('new-sale').boundingBox() }).toEqual(before);
});

test("a demo cashier sees Guest in the cart's customer chip and a toast when an item is added", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await expect(page.getByTestId('customer-row')).toContainText('Customer');
  await expect(page.getByTestId('customer-chip')).toContainText('Guest');

  // The mug's cart line is named as the product.
  const toast = page.getByTestId('add-toast');
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
  await expect(page.getByTestId('cart').getByTestId('cart-paid')).toHaveCount(0);
  await expect(toast).toBeVisible();
  await expect(toast).toHaveText('Tally Fixture Mug added to cart');
  await expect(toast).toBeHidden({ timeout: 5000 });

  // One more on the same line toasts too.
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await expect(toast).toBeVisible();
});

test('the ⋮ beside Checkout opens Order details, and Void drops the sale', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await page.getByTestId('order-details-open').click();
  await expect(page.getByTestId('order-details')).toBeVisible();
  await expect(page.getByTestId('order-details')).toContainText('Order details');
  await page.getByTestId('order-details-close').click();
  await expect(page.getByTestId('order-details')).toHaveCount(0);
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await page.getByTestId('order-details-open').click();
  await page.getByTestId('order-details-void').click();
  await expect(page.getByTestId('order-details')).toHaveCount(0);
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toHaveCount(0);
  await expect(page.getByTestId('cart-total')).toHaveText('€0.00');
  await expect(page.getByTestId('order-details-error')).toHaveCount(0);
});

test("Order details › Print prints the open sale as a bill, not paid: no payment, no change, no order number, and the sale is unchanged, as v2's 04i", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await recordPrints(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await expect(page.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  const total = await page.getByTestId('cart-total').textContent();
  await page.getByTestId('order-details-open').click();
  await page.getByTestId('order-details-print').click();
  await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(1);
  const html = await page.evaluate(() => window.printedHtml[0]);
  expect(await page.evaluate(() => window.pagePrints)).toBe(0);
  expect(html).toContain('Bill — not paid');
  expect(html).toContain('Tally Fixture Mug');
  expect(html).toContain(total!);
  for (const line of ['12 Market Street', 'Dublin 2', '020 915 0100']) expect(html).toContain(line);
  expect(html).not.toMatch(/>Order<|>Cash<|>Change<|>Receipt</);
  await page.getByTestId('order-details-close').click();
  await expect(page.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expect(page.getByTestId('cart-total')).toHaveText(total!);
  expect(await page.evaluate(() => window.printCalls)).toBe(1);
});

test('Order details › Print shows a line discount on the bill as v2 does: the label reads 10% off, with its amount (#907)', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await recordPrints(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await lineAction(page, 'TALLY-MUG', 'discount');
  const group = page.getByTestId('cart').getByRole('group', { name: 'Discount on Tally Fixture Mug' });
  await group.getByRole('button', { name: 'Percent' }).click();
  await group.getByLabel('Discount value').fill('10');
  await group.getByRole('button', { name: 'Apply' }).click();
  await expect(group).toHaveCount(0);
  await expect(page.getByTestId('cart').getByTestId('line-discounts-TALLY-MUG').getByRole('button')).toHaveAccessibleName('Remove discount 10% −€0.80');
  await page.getByTestId('order-details-open').click();
  await page.getByTestId('order-details-print').click();
  await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(1);
  const html = await page.evaluate(() => window.printedHtml[0]);
  expect(await page.evaluate(() => window.pagePrints)).toBe(0);
  expect(html).toContain('10% off');
  expect(html).toContain('−€0.80');
  for (const text of ['discount_off', '{discount}', 'percentage discount']) expect(html).not.toContain(text);
  await page.getByTestId('order-details-close').click();
});

test('Order details keeps a customer note on the sale and sends it to the store with the order', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await page.getByTestId('order-details-open').click();
  await expect(page.getByTestId('order-details')).toContainText('Customer note');
  await page.getByTestId('order-details-note').fill('Gift wrap, please');
  await page.getByTestId('order-details-close').click();
  await expect(page.getByTestId('order-details')).toHaveCount(0);
  await page.getByTestId('order-details-open').click();
  await expect(page.getByTestId('order-details-note')).toHaveValue('Gift wrap, please');
  await page.getByTestId('order-details-close').click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect.poll(async () => ((await demoState(page))?.orders.at(-1) as { note?: string } | undefined)?.note).toBe('Gift wrap, please');
  await page.getByTestId('receipt').getByTestId('new-sale').click();
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByTestId('order-details-open').click();
  await expect(page.getByTestId('order-details-note')).toHaveValue('');
});

test('the till follows the device\'s dark scheme and prints its receipt in light', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const shell = page.getByTestId('app-shell');
  const html = page.locator('html');
  await expect(shell).toHaveCSS('background-color', 'rgb(13, 17, 23)');
  await expect(html).toHaveClass(/\bdark\b/);
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(shell).toHaveCSS('background-color', 'rgb(248, 249, 250)');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(shell).toHaveCSS('background-color', 'rgb(13, 17, 23)');

  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();

  await page.evaluate(() => window.dispatchEvent(new Event('beforeprint')));
  await expect(html).toHaveClass(/\blight\b/);
  await expect(shell).toHaveCSS('background-color', 'rgb(248, 249, 250)');
  await page.evaluate(() => window.dispatchEvent(new Event('afterprint')));
  await expect(html).toHaveClass(/\bdark\b/);
  await expect(shell).toHaveCSS('background-color', 'rgb(13, 17, 23)');
});

test('Settings › Theme chooses Light or Dark over the device\'s scheme, and keeps it after a reload', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  const html = page.locator('html');
  await openSettings(page, 'theme');
  await expect(page.getByTestId('theme-system')).toHaveAttribute('aria-pressed', 'true');
  await expect(html).not.toHaveClass(/\bdark\b/);
  await page.getByTestId('theme-dark').click();
  await expect(page.getByTestId('theme-dark')).toHaveAttribute('aria-pressed', 'true');
  await expect(html).toHaveClass(/\bdark\b/);
  await page.reload();
  await expect(html).toHaveClass(/\bdark\b/);
  await openSettings(page, 'theme');
  await expect(page.getByTestId('theme-dark')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('theme-light').click();
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(html).not.toHaveClass(/\bdark\b/);
  await page.getByTestId('theme-system').click();
  await expect(html).toHaveClass(/\bdark\b/);
});

test('Settings › Theme sets the scale, and keeps it after a reload', async ({ page }) => {
  const textBase = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--text-base').trim());
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'theme');
  await expect(page.getByTestId('scale-auto')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(textBase).toBe('14px');
  await page.getByTestId('scale-compact').click();
  await expect.poll(textBase).toBe('13px');
  await page.getByTestId('scale-spacious').click();
  await expect(page.getByTestId('scale-spacious')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(textBase).toBe('16px');
  await page.reload();
  await openSettings(page, 'theme');
  await expect(page.getByTestId('scale-spacious')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(textBase).toBe('16px');
  await page.getByTestId('scale-auto').click();
  await expect.poll(textBase).toBe('14px');
});

test('Settings › Theme sets the fonts from the bundled faces, and keeps the choice after a reload', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'theme');
  await expect(page.getByTestId('font-auto')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('font-auto')).toHaveText('Match theme');
  await expect(page.getByTestId('font-system')).toHaveText('System');
  await expect(page.getByTestId('font-instrument')).toHaveText('DM Sans · Instrument Serif');
  const expectedFaces = Object.entries(FONT_FACES).flatMap(([family, faces]) =>
    faces.map(({ weight, style }) => `${family}|${weight}|${style ?? 'normal'}`)).sort();
  await expect.poll(() => page.evaluate(() => {
    const faces: string[] = [];
    document.fonts.forEach((f) => { if (f.status === 'loaded') faces.push(`${f.family.replace(/"/g, '')}|${f.weight}|${f.style}`); });
    return faces.sort();
  })).toEqual(expectedFaces);
  const fontOf = () => page.evaluate(() => getComputedStyle(document.querySelector('[data-testid="font-help"]')!).fontFamily);
  expect(await fontOf()).not.toContain('Manrope');
  await page.getByTestId('font-manrope').click();
  await expect(page.getByTestId('font-manrope')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(fontOf).toContain('Manrope');
  await page.reload();
  await openSettings(page, 'theme');
  await expect(page.getByTestId('font-manrope')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(fontOf).toContain('Manrope');
  await page.getByTestId('font-auto').click();
  await expect.poll(fontOf).not.toContain('Manrope');
});

test('Settings › Theme sets the icons, and keeps the choice after a reload', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'theme');
  await expect(page.getByTestId('icons-auto')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('icons-auto')).toHaveText('Match theme');
  await expect(page.getByTestId('icons-hugeicons')).toHaveText('Hugeicons');
  const svgOf = (id: string) => page.getByTestId(id).locator('svg').first().evaluate(svg => svg.outerHTML);
  const shellSvg = () => svgOf('settings-open');
  const before = await shellSvg();
  expect(await svgOf('icons-auto-samples')).toBe(await svgOf('icons-tabler-samples'));
  await page.getByTestId('icons-tabler').click();
  await expect(page.getByTestId('icons-tabler')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(shellSvg).toBe(before);
  await page.getByTestId('icons-phosphor').click();
  await expect(page.getByTestId('icons-phosphor')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(shellSvg).not.toBe(before);
  const phosphor = await shellSvg();
  await page.reload();
  await openSettings(page, 'theme');
  await expect(page.getByTestId('icons-phosphor')).toHaveAttribute('aria-pressed', 'true');
  await expect.poll(shellSvg).toBe(phosphor);
  await page.getByTestId('icons-auto').click();
  await expect.poll(shellSvg).toBe(before);
  // The demo-pairs size, as 10e; the PNG is made docs/v2-parity/demo-pairs/11-settings-theme-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.getByTestId('icons').scrollIntoViewIfNeeded();
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('11-settings-theme-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
});

test("Settings › Tax shows the channel's tax, read-only: prices without tax and the zone's rates", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'tax');
  await expect(page.getByTestId('settings-section-tax')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('tax-prices-include')).toHaveText('Prices include tax: No');
  await expect(page.getByTestId('tax-based-on')).toHaveText("Tax based on: the channel's default tax zone");
  await expect(page.getByTestId('tax-rate-1')).toHaveText('Standard DE · 19 %');
  await expect(page.getByTestId('tax-rate-2')).toHaveText('Reduced DE · 7 %');
});

test('with printing after each sale on, the receipt prints once by itself', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await recordPrints(page);
  await openSettings(page, 'printing');
  await expect(page.getByTestId('auto-print-toggle')).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('auto-print-toggle').click();
  await expect(page.getByTestId('auto-print-toggle')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('settings-back').click();
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(1);
  expect(await page.evaluate(() => window.printJobs)).toBe(1);
  // The auto print opens no sheet.
  await expect(page.getByTestId('receipt-dialog')).toHaveCount(0);
  await page.getByTestId('receipt-print').click();
  await expect(page.getByTestId('receipt-dialog')).toBeVisible();
  await page.getByTestId('receipt-print-button').click();
  await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(2);
  expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
  await page.getByTestId('new-sale').click();
  await openSettings(page, 'printing');
  await page.getByTestId('auto-print-toggle').click();
  await expect(page.getByTestId('auto-print-toggle')).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('settings-back').click();
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await page.getByTestId('receipt-print').click();
  await expect(page.getByTestId('receipt-dialog')).toBeVisible();
  await page.getByTestId('receipt-print-button').click();
  await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(3);
  expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
});

test('Settings › Printing adds, edits and removes a printer kept on this device', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'printing');
  await expect(page.getByTestId('printers-empty')).toBeVisible();
  await page.getByTestId('printer-add').click();
  await page.getByTestId('printer-name').fill('Front counter');
  await page.getByTestId('printer-address').fill('192.168.1.50');
  await expect(page.getByTestId('printer-code-page-cp437')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('printer-code-page-cp858').click();
  await page.screenshot({ path: test.info().outputPath('11-settings-printing-form-vendurepos.png') });
  await page.getByTestId('printer-save').click();
  await expect(page.getByTestId('printer-row')).toHaveCount(1);
  await expect(page.getByTestId('printer-name-text')).toHaveText('Front counter');
  await expect(page.getByTestId('printer-summary')).toHaveText('Network · Epson · 192.168.1.50:9100 · 80 mm');
  await expect(page.getByTestId('printers-empty')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('11-settings-printing-vendurepos.png') });
  await page.getByTestId('printer-edit').click();
  await expect(page.getByTestId('printer-code-page-cp858')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('printer-name').fill('Back office');
  await page.getByTestId('printer-connection-usb').click();
  await expect(page.getByTestId('printer-address')).toHaveCount(0);
  await expect(page.getByTestId('printer-usb-find')).toBeVisible();
  await expect(page.getByTestId('printer-usb-status')).toBeVisible();
  await expect(page.getByTestId('printer-usb-status')).toHaveText('Without a chosen printer, receipts print through the print dialog.');
  await expect(page.getByTestId('printer-code-page')).toHaveCount(0);
  await expect(page.getByTestId('printer-vendor')).toHaveCount(0);
  await page.getByTestId('printer-paper-58mm').click();
  await expect(page.getByTestId('printer-port')).toHaveCount(0);
  await page.getByTestId('printer-save').click();
  await expect(page.getByTestId('printer-row')).toHaveCount(1);
  await expect(page.getByTestId('printer-name-text')).toHaveText('Back office');
  await expect(page.getByTestId('printer-summary')).toHaveText('USB · 58 mm');
  await page.reload();
  await expectSignedIn(page);
  await openSettings(page, 'printing');
  await expect(page.getByTestId('printer-name-text')).toHaveText('Back office');
  await expect(page.getByTestId('printer-summary')).toHaveText('USB · 58 mm');
  await page.getByTestId('printer-remove').click();
  await expect(page.getByTestId('printer-row')).toHaveCount(0);
  await expect(page.getByTestId('printers-empty')).toBeVisible();
});

// TEST-NET-1, never a real printer: page.route answers it as an Epson ePOS-Print printer.
const PRINTER_HOST = '192.0.2.10';
const PRINTER_FAILED = "Can't print on Front counter. Check that it is on and on this network, then try again, or print with the dialog.";
const PRINTER_FAILED_AFTER_CLOSE = "Can't print on Front counter. Check that it is on and on this network, then reprint it from Orders.";

/**
 * The Epson printer at PRINTER_HOST: answers ePOS-Print's success while reachable, aborts every request when not.
 * A `hold` keeps each print request waiting until it settles, then answers as `reachable` says by then.
 */
async function epsonPrinter(page: Page) {
  const printer: { posts: number; bodies: string[]; reachable: boolean; hold?: Promise<void> } = { posts: 0, bodies: [], reachable: true };
  const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'POST' };
  await page.route((url) => url.hostname === PRINTER_HOST, async (route) => {
    if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
    printer.posts++;
    printer.bodies.push(route.request().postData() ?? '');
    await printer.hold;
    if (!printer.reachable) return route.abort('connectionrefused');
    // What the ePOS sink checks: a <response> element with success="true".
    await route.fulfill({ status: 200, headers: { ...cors, 'Content-Type': 'text/xml' }, body: '<response success="true" code="" status="251658262" />' });
  });
  return printer;
}

async function addEpsonPrinter(page: Page) {
  await openSettings(page, 'printing');
  await page.getByTestId('printer-add').click();
  await page.getByTestId('printer-name').fill('Front counter');
  // Epson is a new network printer's make.
  await page.getByTestId('printer-address').fill(PRINTER_HOST);
  await page.getByTestId('printer-save').click();
  await expect(page.getByTestId('printer-summary')).toHaveText(`Network · Epson · ${PRINTER_HOST}:9100 · 80 mm`);
}

/**
 * Two clicks in one task, before React re-renders: the case `busy` can't stop (a real double click lets React disable
 * the button in between, so it would pass without the print's own guard).
 */
async function doubleTap(button: Locator) {
  await button.evaluate((element: HTMLElement) => { element.click(); element.click(); });
}

/** The sale reached the store: the sync line is gone and Email receipt has taken its place, so the receipt's buttons stop moving. */
async function expectSaleStored(page: Page) {
  await expect(page.getByTestId('receipt-email')).toBeVisible();
  await expect(page.getByTestId('sync-status')).toHaveCount(0);
}

/** One mug, paid exactly in cash. */
async function sellMug(page: Page, receiptShown = true /* receiptShown is false when Auto-show receipt is off, so there is no receipt to settle. */) {
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  if (receiptShown) await expectSaleStored(page);
}

test('Settings › Printing finds a USB printer, and receipts go straight to it', async ({ page }) => {
  await page.addInitScript(() => {
    window.usbWrites = '';
    const printerInterface = {
      interfaceNumber: 0, claimed: false,
      alternate: { interfaceClass: 7, endpoints: [{ endpointNumber: 1, direction: 'out', type: 'bulk' }] },
    };
    const device = {
      vendorId: 0x04b8, productId: 0x0e15, serialNumber: 'X1', productName: 'TM-T20II',
      opened: false,
      configuration: null as { interfaces: typeof printerInterface[] } | null,
      async open() { this.opened = true; },
      async close() { this.opened = false; printerInterface.claimed = false; },
      async selectConfiguration() { this.configuration = { interfaces: [printerInterface] }; },
      async claimInterface(number: number) { printerInterface.claimed = number === printerInterface.interfaceNumber; },
      async clearHalt() {},
      async transferOut(_endpoint: number, data: Uint8Array) {
        if (!this.opened || !printerInterface.claimed) throw new DOMException('Printer not ready', 'InvalidStateError');
        window.usbWrites += String.fromCharCode(...data);
        return { status: 'ok', bytesWritten: data.byteLength };
      },
    };
    const value = {
      async requestDevice() {
        if (!navigator.userActivation.isActive) throw new DOMException('User gesture required', 'SecurityError');
        if (localStorage.getItem('e2e.usb.cancel') === '1') throw new DOMException('Cancelled', 'NotFoundError');
        localStorage.setItem('e2e.usb.granted', '1');
        return device;
      },
      async getDevices() {
        return localStorage.getItem('e2e.usb.granted') === '1' && localStorage.getItem('e2e.usb.unplugged') !== '1' ? [device] : [];
      },
    };
    Object.defineProperty(navigator, 'usb', { configurable: true, value });
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await recordPrints(page);
  await openSettings(page, 'printing');
  await page.getByTestId('printer-add').click();
  await page.getByTestId('printer-vendor-generic').click();
  await expect(page.getByTestId('printer-vendor-generic')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('printer-connection-usb').click();
  await page.evaluate(() => localStorage.setItem('e2e.usb.cancel', '1'));
  await page.getByTestId('printer-usb-find').click();
  await expect(page.getByTestId('printer-usb-status')).toHaveText('Without a chosen printer, receipts print through the print dialog.');
  await page.evaluate(() => localStorage.removeItem('e2e.usb.cancel'));
  await page.getByTestId('printer-usb-find').click();
  await expect(page.getByTestId('printer-usb-status')).toHaveText('Chosen: TM-T20II');
  await expect(page.getByTestId('printer-name')).toHaveValue('TM-T20II');
  await expect(page.getByTestId('printer-vendor-epson')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('printer-connection-network').click();
  await expect(page.getByTestId('printer-vendor-generic')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('printer-connection-usb').click();
  await expect(page.getByTestId('printer-vendor-epson')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('printer-code-page-cp858').click();
  await page.screenshot({ path: test.info().outputPath('11-settings-printing-usb-vendurepos.png') });
  await page.getByTestId('printer-save').click();
  await expect(page.getByTestId('printer-summary')).toHaveText('USB · Epson · 80 mm');
  await page.reload();
  await expectSignedIn(page);
  await recordPrints(page);
  await openSettings(page, 'printing');
  await page.getByTestId('printer-test').click();
  await expect(page.getByTestId('printer-test-status')).toHaveText('Sent to TM-T20II.');
  const firstPrint = await page.evaluate(() => window.usbWrites);
  expect(firstPrint).toContain('VendurePOS test print');
  expect(firstPrint).toContain('\x1bt\x13');
  expect(await page.evaluate(() => window.printJobs)).toBe(0);
  await page.getByTestId('printer-edit').click();
  await expect(page.getByTestId('printer-usb-status')).toHaveText('A printer is chosen.');
  await page.getByTestId('printer-vendor-star').click();
  await page.getByTestId('printer-usb-find').click();
  await expect(page.getByTestId('printer-usb-status')).toHaveText('Chosen: TM-T20II');
  await expect(page.getByTestId('printer-vendor-star')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('printer-vendor-epson').click();
  await expect(page.getByTestId('printer-code-page-cp858')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('printer-save').click();
  await expect(page.getByTestId('printer-summary')).toHaveText('USB · Epson · 80 mm');
  await page.getByTestId('printer-test').click();
  await expect(page.getByTestId('printer-test-status')).toHaveText('Sent to TM-T20II.');
  const testPrints = await page.evaluate(() => window.usbWrites);
  expect(testPrints.slice(firstPrint.length)).toContain('VendurePOS test print');
  await page.getByTestId('settings-back').click();
  await openRegister(page);
  await sellMug(page);
  const receipt = page.getByTestId('receipt');
  await receipt.getByTestId('receipt-print').click();
  await expect(page.getByTestId('receipt-dialog')).toBeVisible();
  await page.getByTestId('receipt-print-button').click();
  await expect(page.getByTestId('receipt-print-status')).toHaveText('Sent to TM-T20II.');
  expect(await page.evaluate(() => window.usbWrites.length)).toBeGreaterThan(testPrints.length);
  expect(await page.evaluate(() => window.printJobs)).toBe(0);
  await page.evaluate(() => localStorage.setItem('e2e.usb.unplugged', '1'));
  await receipt.getByTestId('receipt-print').click();
  await expect(page.getByTestId('receipt-dialog')).toBeVisible();
  await page.getByTestId('receipt-print-button').click();
  await expect(page.getByTestId('receipt-print-status')).toHaveText(
    "Can't print on TM-T20II. Check that it is on and plugged in, then try again, or print with the dialog. If that doesn't help, choose the printer again in Settings.");
});

test('a printer saved with a typed USB path keeps it when edited', async ({ page }) => {
  await page.addInitScript(() => {
    const key = 'vendurepos.printer.profiles';
    if (localStorage.getItem(key) === null) {
      localStorage.setItem(key, JSON.stringify([
        { id: 'old-usb', name: 'Old USB', connectionType: 'usb', address: '/dev/usb/lp0', columns: 48 },
      ]));
    }
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'printing');
  await expect(page.getByTestId('printer-summary')).toHaveText('USB · /dev/usb/lp0 · 80 mm');
  await expect(page.getByTestId('printer-test')).toHaveCount(0);

  await page.getByTestId('printer-edit').click();
  await page.getByTestId('printer-name').fill('Old USB 2');
  await page.getByTestId('printer-save').click();
  await expect(page.getByTestId('printer-name-text')).toHaveText('Old USB 2');
  await expect(page.getByTestId('printer-summary')).toHaveText('USB · /dev/usb/lp0 · 80 mm');

  await page.getByTestId('printer-edit').click();
  await page.getByTestId('printer-connection-network').click();
  await expect(page.getByTestId('printer-address')).toHaveValue('');
});

test('a browser without WebUSB says so, and receipts use the print dialog', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'usb', { configurable: true, value: undefined });
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await recordPrints(page);
  await openSettings(page, 'printing');
  await page.getByTestId('printer-add').click();
  await page.getByTestId('printer-connection-usb').click();
  await expect(page.getByTestId('printer-usb-unsupported')).toBeVisible();
  await expect(page.getByTestId('printer-usb-unsupported')).toHaveText(
    "This browser can't print to a USB printer directly. Use Chrome or Edge on a computer or an Android device; here, receipts print through the print dialog.");
  await expect(page.getByTestId('printer-usb-find')).toHaveCount(0);
  await page.getByTestId('printer-name').fill('Back office');
  await page.getByTestId('printer-save').click();
  await page.getByTestId('settings-back').click();
  await openRegister(page);
  await sellMug(page);
  await page.getByTestId('receipt').getByTestId('receipt-print').click();
  await page.getByTestId('receipt-print-button').click();
  await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(1);
});

test("the browser's USBDevice has the members the till uses", async ({ page }) => {
  await page.goto('/demo');
  const missing = await page.evaluate(() => {
    const members = ['open', 'close', 'selectConfiguration', 'claimInterface', 'transferOut', 'clearHalt',
      'vendorId', 'productId', 'serialNumber', 'productName', 'opened', 'configuration'];
    const usb = (navigator as Navigator & { usb: object }).usb;
    return [...members.filter(key => !(key in window.USBDevice.prototype)),
      ...['getDevices', 'requestDevice'].filter(key => !(key in usb))];
  });
  expect(missing).toEqual([]);
});

test('Settings › Printing finds a Bluetooth printer, and receipts go straight to it', async ({ page }) => {
  await page.addInitScript(() => {
    window.bluetoothWrites = '';
    window.bluetoothChoices = 0;
    const value = {
      async requestDevice() {
        if (!navigator.userActivation.isActive) throw new DOMException('User gesture required', 'SecurityError');
        if (localStorage.getItem('e2e.bt.cancel') === '1') throw new DOMException('Cancelled', 'NotFoundError');
        window.bluetoothChoices++;
        async function write(chunk: Uint8Array) {
          if (!gatt.connected) throw new DOMException('Disconnected', 'NetworkError');
          window.bluetoothWrites += String.fromCharCode(...chunk);
        }
        const characteristic = {
          properties: { write: true, writeWithoutResponse: true },
          writeValueWithResponse: write, writeValueWithoutResponse: write,
        };
        const gatt = {
          connected: false,
          async connect() { this.connected = true; },
          disconnect() { this.connected = false; },
          async getPrimaryService() { return { getCharacteristic: async () => characteristic }; },
        };
        return { name: 'MTP-II', gatt };
      },
    };
    Object.defineProperty(navigator, 'bluetooth', { configurable: true, value });
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'printing');
  await page.getByTestId('printer-add').click();
  await page.getByTestId('printer-connection-bluetooth').click();
  await expect(page.getByTestId('printer-address')).toHaveCount(0);
  await expect(page.getByTestId('printer-bluetooth-help')).toHaveText('After this page reloads, the first print asks you to choose this printer again.');
  await page.evaluate(() => localStorage.setItem('e2e.bt.cancel', '1'));
  await page.getByTestId('printer-bluetooth-find').click();
  await expect(page.getByTestId('printer-bluetooth-status')).toHaveText('Without a chosen printer, receipts print through the print dialog.');
  await page.evaluate(() => localStorage.removeItem('e2e.bt.cancel'));
  await page.getByTestId('printer-bluetooth-find').click();
  await expect(page.getByTestId('printer-bluetooth-status')).toHaveText('Chosen: MTP-II');
  await expect(page.getByTestId('printer-name')).toHaveValue('MTP-II');
  await expect(page.getByTestId('printer-vendor-generic')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('printer-code-page')).toBeVisible();
  await page.screenshot({ path: test.info().outputPath('11-settings-printing-bluetooth-vendurepos.png') });
  await page.getByTestId('printer-save').click();
  await expect(page.getByTestId('printer-summary')).toHaveText('Bluetooth · Other · 80 mm');
  await page.getByTestId('printer-test').click();
  await expect(page.getByTestId('printer-test-status')).toHaveText('Sent to MTP-II.');
  expect(await page.evaluate(() => window.bluetoothChoices)).toBe(1);
  expect(await page.evaluate(() => window.bluetoothWrites)).toContain('VendurePOS test print');

  await page.reload();
  await expectSignedIn(page);
  await recordPrints(page);
  await openRegister(page);
  await sellMug(page);
  await page.getByTestId('receipt').getByTestId('receipt-print').click();
  await expect(page.getByTestId('receipt-dialog')).toBeVisible();
  expect(await page.evaluate(() => window.bluetoothChoices)).toBe(0);
  await page.getByTestId('receipt-print-button').click();
  await expect(page.getByTestId('receipt-print-status')).toHaveText('Sent to MTP-II.');
  expect(await page.evaluate(() => window.bluetoothChoices)).toBe(1);
  const receiptLength = await page.evaluate(() => window.bluetoothWrites.length);
  expect(receiptLength).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.printJobs)).toBe(0);

  await openSettings(page, 'printing');
  await page.getByTestId('printer-test').click();
  await expect(page.getByTestId('printer-test-status')).toHaveText('Sent to MTP-II.');
  expect(await page.evaluate(start => window.bluetoothWrites.slice(start), receiptLength)).toContain('VendurePOS test print');
  expect(await page.evaluate(() => window.bluetoothChoices)).toBe(1);

  await page.reload();
  await expectSignedIn(page);
  await page.evaluate(() => localStorage.setItem('e2e.bt.cancel', '1'));
  await openSettings(page, 'printing');
  await page.getByTestId('printer-test').click();
  await expect(page.getByTestId('printer-test-status')).toHaveText(
    "Can't print on MTP-II. Check that it is on and nearby, then try again and choose it if the browser asks, or print with the dialog. If that doesn't help, choose the printer again in Settings.");
});

test('a printer saved with a typed Bluetooth address keeps it when edited', async ({ page }) => {
  await page.addInitScript(() => {
    const key = 'vendurepos.printer.profiles';
    if (localStorage.getItem(key) === null) {
      localStorage.setItem(key, JSON.stringify([
        { id: 'old-bt', name: 'Old Bluetooth', connectionType: 'bluetooth', address: '00:11:22:33:44:55', columns: 48 },
      ]));
    }
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'printing');
  await expect(page.getByTestId('printer-summary')).toHaveText('Bluetooth · 00:11:22:33:44:55 · 80 mm');
  await expect(page.getByTestId('printer-test')).toHaveCount(0);

  await page.getByTestId('printer-edit').click();
  await page.getByTestId('printer-name').fill('Old Bluetooth 2');
  await page.getByTestId('printer-save').click();
  await expect(page.getByTestId('printer-name-text')).toHaveText('Old Bluetooth 2');
  await expect(page.getByTestId('printer-summary')).toHaveText('Bluetooth · 00:11:22:33:44:55 · 80 mm');

  await page.getByTestId('printer-edit').click();
  await page.getByTestId('printer-connection-network').click();
  await expect(page.getByTestId('printer-address')).toHaveValue('');
});

test('a browser without Web Bluetooth says so', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'bluetooth', { configurable: true, value: undefined });
  });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'printing');
  await page.getByTestId('printer-add').click();
  await page.getByTestId('printer-connection-bluetooth').click();
  await expect(page.getByTestId('printer-bluetooth-unsupported')).toHaveText(
    "This browser can't print to a Bluetooth printer directly. Use Chrome or Edge on a computer or an Android device; here, receipts print through the print dialog.");
  await expect(page.getByTestId('printer-bluetooth-find')).toHaveCount(0);
});

test.describe('with experimental web platform features', () => {
  const bluetoothTest = test.extend({ launchOptions: { args: ['--enable-experimental-web-platform-features'] } });

  bluetoothTest("the browser's Bluetooth classes have the members the till uses", async ({ page }) => {
    await page.goto('/demo');
    const missing = await page.evaluate(() => {
      const bluetooth = (navigator as Navigator & { bluetooth: object }).bluetooth;
      return [
        ...['requestDevice'].filter(key => !(key in bluetooth)),
        ...['name', 'gatt'].filter(key => !(key in window.BluetoothDevice.prototype)),
        ...['connected', 'connect', 'disconnect', 'getPrimaryService'].filter(key => !(key in window.BluetoothRemoteGATTServer.prototype)),
      ];
    });
    expect(missing).toEqual([]);
  });
});

test.describe('with a network printer', () => {
  // The demo's CSP lets the page reach https: and loopback only; a till that prints to a LAN printer over plain http is
  // the VENDUREPOS_WEB_ALLOW_LAN_HTTP build (connect-src http:). These tests lift the CSP in place of that build.
  test.use({ bypassCSP: true });

  test("Settings › Printing sends a test page to an Epson network printer, and says so when it can't reach it", async ({ page }) => {
    const printer = await epsonPrinter(page);
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await addEpsonPrinter(page);
    await page.getByTestId('printer-edit').click();
    await page.getByTestId('printer-code-page-cp858').click();
    await page.getByTestId('printer-save').click();
    const post = page.waitForRequest((request) => request.method() === 'POST' && new URL(request.url()).hostname === PRINTER_HOST);
    // A double tap prints one page: the posts below count every request.
    await doubleTap(page.getByTestId('printer-test'));
    await expect(page.getByTestId('printer-test-status')).toHaveText('Sent to Front counter.');
    expect(printer.posts).toBe(1);
    const body = (await post).postData();
    expect(body).toContain('1b7413');
    expect(body).not.toContain('1b7400');
    printer.reachable = false;
    await page.getByTestId('printer-test').click();
    await expect(page.getByTestId('printer-test-status')).toHaveText(PRINTER_FAILED);
    expect(printer.posts).toBe(2);
    // Other: through the print dialog, so no Test print.
    await page.getByTestId('printer-edit').click();
    await page.getByTestId('printer-vendor-generic').click();
    await expect(page.getByTestId('printer-vendor-help')).toHaveText(
      'Receipts go to Epson and Star network printers directly. Other network printers print through the print dialog.');
    await page.getByTestId('printer-save').click();
    await expect(page.getByTestId('printer-summary')).toHaveText(`Network · Other · ${PRINTER_HOST}:9100 · 80 mm`);
    await expect(page.getByTestId('printer-test')).toHaveCount(0);
    await expect(page.getByTestId('printer-test-status')).toHaveCount(0);
  });

  test("with an Epson network printer, Print receipt sends the sale's receipt to it, not the dialog", async ({ page }) => {
    const printer = await epsonPrinter(page);
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await recordPrints(page);
    await addEpsonPrinter(page);
    await page.getByTestId('settings-back').click();
    await openRegister(page);
    await sellMug(page);
    const receipt = page.getByTestId('receipt');
    await expect(receipt).toBeVisible();
    // A double tap prints one receipt: the posts below count every request.
    await receipt.getByTestId('receipt-print').click();
    await expect(page.getByTestId('receipt-dialog')).toBeVisible();
    await doubleTap(page.getByTestId('receipt-print-button'));
    await expect(page.getByTestId('receipt-print-status')).toHaveText('Sent to Front counter.');
    expect(printer.posts).toBe(1);
    expect(await page.evaluate(() => window.printJobs)).toBe(0);
    expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
    await expect(page.getByTestId('receipt-print-dialog')).toHaveCount(0);
    printer.reachable = false;
    await receipt.getByTestId('receipt-print').click();
    await expect(page.getByTestId('receipt-dialog')).toBeVisible();
    await page.getByTestId('receipt-print-button').click();
    await expect(page.getByTestId('receipt-print-status')).toHaveText(PRINTER_FAILED);
    expect(printer.posts).toBe(2);
    // The receipt still shows, so its own line says it: no till notice too. Counted now, not waited for: the notice
    // would come in the status line's render, and an awaited toHaveCount(0) would sit out its 10 s and pass.
    expect(await page.getByTestId('print-failed-toast').count()).toBe(0);
    await page.getByTestId('receipt-print-dialog').click();
    await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(1);
    expect(await page.evaluate(() => window.printJobs)).toBe(1);
    expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
  });

  test('with Print receipts as an image on, an Epson network printer gets the receipt as a picture, and as text once it is off', async ({ page }) => {
    const printer = await epsonPrinter(page);
    const mugText = Buffer.from('Tally Fixture Mug', 'latin1').toString('hex');
    const imageSwitch = page.getByTestId('printer-receipt-image');
    async function printReceipt() {
      await page.getByTestId('receipt').getByTestId('receipt-print').click();
      await page.getByTestId('receipt-print-button').click();
      await expect(page.getByTestId('receipt-print-status')).toHaveText('Sent to Front counter.');
      return printer.bodies.at(-1)!;
    }
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await addEpsonPrinter(page);
    await page.getByTestId('printer-edit').click();
    await expect(imageSwitch).toHaveAttribute('aria-checked', 'false');
    await imageSwitch.click();
    await page.getByTestId('printer-save').click();
    await page.getByTestId('printer-edit').click();
    await expect(imageSwitch).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('printer-receipt-image-help')).toBeVisible();
    await imageSwitch.scrollIntoViewIfNeeded();
    await page.screenshot({ path: test.info().outputPath('23-settings-printing-image-vendurepos.png') });
    await page.getByTestId('printer-cancel').click();
    await page.getByTestId('settings-back').click();
    await openRegister(page);
    await sellMug(page);
    const picture = await printReceipt();
    expect(printer.posts).toBe(1);
    expect(picture).not.toContain(mugText);
    // GS v 0, 72 bytes a row, then the row count (low byte first) and the rows; one command per 255 rows.
    const start = '1d7630004800';
    expect(picture).toContain(start);
    let blackRows = 0;
    for (let at = picture.indexOf(start); picture.startsWith(start, at);) {
      const rows = parseInt(picture.slice(at + 12, at + 14), 16) + 256 * parseInt(picture.slice(at + 14, at + 16), 16);
      at += 16;
      for (const end = at + rows * 144; at < end; at += 144) if (/[1-9a-f]/.test(picture.slice(at, at + 144))) blackRows++;
    }
    expect(blackRows).toBeGreaterThan(100);

    await page.getByTestId('new-sale').click();
    await openSettings(page, 'printing');
    await page.getByTestId('printer-edit').click();
    await imageSwitch.click();
    await expect(imageSwitch).toHaveAttribute('aria-checked', 'false');
    await page.getByTestId('printer-save').click();
    await page.getByTestId('settings-back').click();
    await sellMug(page);
    const text = await printReceipt();
    expect(printer.posts).toBe(2);
    expect(text).toContain(mugText);
    expect(text).not.toContain('1d7630');

    // Other prints through the dialog, which has no picture to send.
    await page.getByTestId('new-sale').click();
    await openSettings(page, 'printing');
    await page.getByTestId('printer-edit').click();
    await expect(imageSwitch).toBeVisible();
    await page.getByTestId('printer-vendor-generic').click();
    await expect(page.getByTestId('printer-vendor-help')).toBeVisible();
    await expect(imageSwitch).toHaveCount(0);
  });

  test('with an Epson network printer and Print after each sale on, the receipt goes to the printer by itself, once', async ({ page }) => {
    const printer = await epsonPrinter(page);
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await recordPrints(page);
    await addEpsonPrinter(page);
    await page.getByTestId('auto-print-toggle').click();
    await expect(page.getByTestId('auto-print-toggle')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('settings-back').click();
    await openRegister(page);
    await sellMug(page);
    await expect(page.getByTestId('receipt-print-status')).toHaveText('Sent to Front counter.');
    // A second job would POST only once the first resolved, so it could land just after this line: wait it out.
    await page.waitForTimeout(1000);
    expect(printer.posts).toBe(1);
    expect(await page.evaluate(() => window.printJobs)).toBe(0);
    expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
    // The auto print opens no sheet.
    await expect(page.getByTestId('receipt-dialog')).toHaveCount(0);
  });

  test("with Auto-show receipt off and the Epson printer unreachable, the till says the receipt didn't print", async ({ page }) => {
    const printer = await epsonPrinter(page);
    printer.reachable = false;
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await recordPrints(page);
    await addEpsonPrinter(page);
    await page.getByTestId('auto-print-toggle').click();
    await expect(page.getByTestId('auto-print-toggle')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('auto-show-receipt-toggle').click();
    await expect(page.getByTestId('auto-show-receipt-toggle')).toHaveAttribute('aria-checked', 'false');
    await page.getByTestId('settings-back').click();
    await openRegister(page);
    await sellMug(page, false);
    await expect(page.getByTestId('print-failed-toast')).toHaveText(PRINTER_FAILED_AFTER_CLOSE);
    // It stands for Sale complete, never on top of it. Counted now: an awaited toHaveCount(0) would pass once Sale
    // complete timed out by itself.
    expect(await page.getByTestId('sale-complete-toast').count()).toBe(0);
    await expect(page.getByTestId('receipt')).toHaveCount(0);
    await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toHaveCount(0);
    expect(printer.posts).toBe(1);
    expect(await page.evaluate(() => window.printJobs)).toBe(0);
    // The next add takes it away, well before its own 10 s timer would.
    await (await productTile(page, 'Tally Fixture Mug')).click();
    await expect(page.getByTestId('print-failed-toast')).toHaveCount(0, { timeout: 2000 });
  });

  test('a receipt that fails to print after New sale still says so on the till', async ({ page }) => {
    const printer = await epsonPrinter(page);
    let release = () => {};
    printer.hold = new Promise((resolve) => { release = resolve; });
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await recordPrints(page);
    await addEpsonPrinter(page);
    await page.getByTestId('auto-print-toggle').click();
    await expect(page.getByTestId('auto-print-toggle')).toHaveAttribute('aria-checked', 'true');
    await expect(page.getByTestId('auto-show-receipt-toggle')).toHaveAttribute('aria-checked', 'true');
    await page.getByTestId('settings-back').click();
    await openRegister(page);
    await sellMug(page);
    // The auto-print is at the printer, unanswered, when the cashier moves on.
    await expect.poll(() => printer.posts).toBe(1);
    await page.getByTestId('new-sale').click();
    await expect(page.getByTestId('receipt')).toHaveCount(0);
    printer.reachable = false;
    release();
    await expect(page.getByTestId('print-failed-toast')).toHaveText(PRINTER_FAILED_AFTER_CLOSE);
    expect(printer.posts).toBe(1);
    expect(await page.evaluate(() => window.printJobs)).toBe(0);
  });

  test("with an Epson network printer, a reprint from the order sheet goes to it, and the dialog when it can't", async ({ page }) => {
    const printer = await epsonPrinter(page);
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await recordPrints(page);
    await addEpsonPrinter(page);
    await page.getByTestId('settings-back').click();
    await openRegister(page);
    await sellMug(page);
    await page.getByTestId('new-sale').click();
    await page.getByTestId('orders-open').click();
    await chooseTillOrders(page);
    await page.getByTestId('orders-panel').getByTestId(/^order-open-/).click();
    await page.getByTestId('order-sheet-receipt').click();
    const reprint = page.getByTestId('order-receipt');
    await reprint.getByTestId('order-receipt-print').click();
    await expect(page.getByTestId('receipt-dialog')).toBeVisible();
    await page.getByTestId('receipt-print-button').click();
    await expect(page.getByTestId('order-receipt-print-status')).toHaveText('Sent to Front counter.');
    expect(printer.posts).toBe(1);
    await expect(page.getByTestId('order-receipt-print-dialog')).toHaveCount(0);
    printer.reachable = false;
    await reprint.getByTestId('order-receipt-print').click();
    await expect(page.getByTestId('receipt-dialog')).toBeVisible();
    await page.getByTestId('receipt-print-button').click();
    await expect(page.getByTestId('order-receipt-print-status')).toHaveText(PRINTER_FAILED);
    expect(printer.posts).toBe(2);
    expect(await page.evaluate(() => window.printJobs)).toBe(0);
    await page.getByTestId('order-receipt-print-dialog').click();
    await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(1);
    expect(await page.evaluate(() => window.printJobs)).toBe(1);
    expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
  });

  test('Settings › Printing routes each receipt template to a printer, kept on this device, and Print receipt follows it', async ({ page }) => {
    const printer = await epsonPrinter(page);
    const printCalls = () => page.evaluate(() => window.printCalls);
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await recordPrints(page);
    await addEpsonPrinter(page);
    await expect(page.getByTestId('template-row-standard-type')).toHaveText('HTML');
    await expect(page.getByTestId('template-row-standard-printer')).toHaveText('Print dialog');
    await expect(page.getByTestId('template-printer-standard-auto')).toHaveCount(0);
    await expect(page.getByTestId('template-row-thermal-80mm-type')).toHaveText('Thermal 80 mm');
    await expect(page.getByTestId('template-row-thermal-80mm-printer')).toHaveText('Auto — Front counter');
    await expect(page.getByTestId('template-row-thermal-58mm-printer')).toHaveText('Auto — Print dialog');
    await page.getByTestId('receipt-templates').scrollIntoViewIfNeeded();
    // The demo-pairs size; the PNG is made docs/v2-parity/demo-pairs/11c-settings-receipt-templates-vendurepos.webp (cwebp -q 80).
    await page.setViewportSize({ width: 960, height: 600 });
    await page.mouse.move(480, 0);
    await page.screenshot({ path: test.info().outputPath('11c-settings-receipt-templates-vendurepos.png') });
    await page.setViewportSize(devices['Desktop Chrome'].viewport);
    await page.getByTestId('template-printer-thermal-80mm-system').click();
    await expect(page.getByTestId('template-row-thermal-80mm-printer')).toHaveText('Print dialog');
    // Kept on this device: a reload reads it back.
    await page.reload();
    await expectSignedIn(page);
    await recordPrints(page);
    await openSettings(page, 'printing');
    await expect(page.getByTestId('template-row-thermal-80mm-printer')).toHaveText('Print dialog');
    await page.getByTestId('settings-back').click();
    await openRegister(page);
    await sellMug(page);
    await page.getByTestId('receipt').getByTestId('receipt-print').click();
    await expect(page.getByTestId('receipt-dialog')).toBeVisible();
    await page.getByTestId('receipt-print-button').click();
    await expect.poll(printCalls).toBe(1);
    expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
    expect(printer.posts).toBe(0);
    await expect(page.getByTestId('receipt-print-status')).toHaveCount(0);
    // Back to Auto: the next receipt goes to the printer again.
    await page.getByTestId('new-sale').click();
    await openSettings(page, 'printing');
    await page.getByTestId('template-printer-thermal-80mm-auto').click();
    await expect(page.getByTestId('template-row-thermal-80mm-printer')).toHaveText('Auto — Front counter');
    await page.getByTestId('settings-back').click();
    await sellMug(page);
    await page.getByTestId('receipt').getByTestId('receipt-print').click();
    await expect(page.getByTestId('receipt-dialog')).toBeVisible();
    await page.getByTestId('receipt-print-button').click();
    await expect(page.getByTestId('receipt-print-status')).toHaveText('Sent to Front counter.');
    expect(printer.posts).toBe(1);
    expect(await page.evaluate(() => window.printJobs)).toBe(1);
    expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
  });

  test('Print receipt opens the receipt sheet: template, printer for this print and preview, and the pick is not kept', async ({ page }) => {
    const printer = await epsonPrinter(page);
    const printCalls = () => page.evaluate(() => window.printCalls);
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await recordPrints(page);
    await addEpsonPrinter(page);
    await page.getByTestId('settings-back').click();
    await openRegister(page);
    await sellMug(page);
    const receipt = page.getByTestId('receipt');
    const sheet = page.getByTestId('receipt-dialog');
    const printerSelect = page.getByTestId('receipt-printer-select');
    // Opening prints nothing: the sheet opens on the template and printer today's Print receipt follows.
    await receipt.getByTestId('receipt-print').click();
    await expect(sheet).toBeVisible();
    await expect(page.getByRole('dialog', { name: 'Print receipt' })).toBeVisible();
    await expect(page.locator('iframe[data-testid="receipt-preview"]')).toHaveAttribute('title', 'Receipt preview');
    await expect(page.getByTestId('receipt-template-select')).toHaveText('Thermal receipt (80 mm)');
    await expect(printerSelect).toHaveText('Auto — Front counter');
    const preview = page.frameLocator('iframe[data-testid="receipt-preview"]');
    await expect(preview.locator('div:has(> span:text-is("Total")) > span')).toHaveText(['Total', '€9.52']);
    await expect(page.getByTestId('receipt-email-button')).toHaveCount(0);
    await expect(page.getByTestId('receipt-download-pdf-button')).toHaveCount(0);
    expect(printer.posts).toBe(0);
    expect(await page.evaluate(() => window.printJobs)).toBe(0);
    // The demo-pairs size; the PNG is made docs/v2-parity/demo-pairs/12c-receipt-print-sheet-vendurepos.webp (cwebp -q 80).
    await page.setViewportSize({ width: 960, height: 600 });
    await page.mouse.move(480, 0);
    await page.screenshot({ path: test.info().outputPath('12c-receipt-print-sheet-vendurepos.png') });
    await page.setViewportSize(devices['Desktop Chrome'].viewport);
    // The print dialog for this print only.
    await printerSelect.click();
    await page.getByTestId('receipt-printer-system').click();
    await expect(printerSelect).toHaveText('Print dialog');
    const previewHtml = await preview.locator('body').innerHTML();
    await page.getByTestId('receipt-print-button').click();
    await expect.poll(printCalls).toBe(1);
    const printed = await page.evaluate(() => window.printedHtml[0]);
    expect(printed).toBe(previewHtml);
    expect(printed).toContain('SKU:');
    expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
    await expect(sheet).toHaveCount(0);
    expect(printer.posts).toBe(0);
    // The pick is not kept: the sheet opens on Auto again, and Close prints nothing.
    await receipt.getByTestId('receipt-print').click();
    await expect(printerSelect).toHaveText('Auto — Front counter');
    await page.getByTestId('receipt-close-button').click();
    await expect(sheet).toHaveCount(0);
    expect(printer.posts).toBe(0);
    expect(await page.evaluate(() => window.printJobs)).toBe(1);
    // A template change puts the pick back to Auto, as v2.
    await receipt.getByTestId('receipt-print').click();
    await printerSelect.click();
    await page.getByTestId('receipt-printer-system').click();
    await page.getByTestId('receipt-template-select').click();
    await page.getByTestId('receipt-template-standard').click();
    await expect(printerSelect).toHaveCount(0);
    await expect(page.getByTestId('print-sheet-printer')).toContainText('Print dialog');
    await expect(preview.locator('tr').filter({ has: preview.getByRole('cell', { name: 'Total', exact: true }) })).toContainText('€9.52');
    await page.getByTestId('receipt-template-select').click();
    await page.getByTestId('receipt-template-thermal-80mm').click();
    await expect(printerSelect).toHaveText('Auto — Front counter');
    await page.getByTestId('receipt-print-button').click();
    await expect(page.getByTestId('receipt-print-status')).toHaveText('Sent to Front counter.');
    expect(printer.posts).toBe(1);
    expect(await page.evaluate(() => window.printJobs)).toBe(1);
    // Nothing was saved to Settings › Printing.
    await openSettings(page, 'printing');
    await expect(page.getByTestId('template-row-thermal-80mm-printer')).toHaveText('Auto — Front counter');
  });

  test('Print receipt on a thermal template prints the thermal receipt through the dialog, 80 and 58 mm', async ({ page }) => {
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await openRegister(page);
    await recordPrints(page);
    await (await productTile(page, 'Tally Fixture Mug')).click();
    await checkout(page);
    await typeAmount(page, '10.00');
    await takePayment(page);
    await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
    await expectSaleStored(page);

    const open = page.getByTestId('receipt').getByTestId('receipt-print');
    const template = page.getByTestId('receipt-template-select');
    const preview = page.frameLocator('iframe[data-testid="receipt-preview"]');
    await open.click();
    await expect(template).toHaveText('Standard receipt');
    for (const [id, width, prints] of [['thermal-80mm', 416, 1], ['thermal-58mm', 292, 2]] as const) {
      await template.click();
      await page.getByTestId(`receipt-template-${id}`).click();
      await expect(preview.owner()).toHaveJSProperty('offsetWidth', width);
      for (const [label, amount] of [['Total', '€9.52'], ['Cash', '€9.52'], ['Tendered', '€10.00'], ['Change', '€0.48']]) {
        await expect(preview.locator(`div:has(> span:text-is("${label}")) > span`)).toHaveText([label, amount]);
      }
      expect(await preview.locator('html').evaluate((root) => root.scrollWidth <= root.clientWidth)).toBe(true);
      const previewHtml = await preview.locator('body').innerHTML();
      if (id === 'thermal-80mm') {
        await page.setViewportSize({ width: 960, height: 600 });
        await page.mouse.move(480, 0);
        await page.screenshot({ path: test.info().outputPath('11e-receipt-thermal-80mm-vendurepos.png') });
        await page.setViewportSize(devices['Desktop Chrome'].viewport);
      }
      await page.getByTestId('receipt-print-button').click();
      await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(prints);
      expect(await page.evaluate(() => window.printJobs)).toBe(prints);
      expect(await page.evaluate(() => window.printedHtml.at(-1))).toBe(previewHtml);
      expect(await page.evaluate(() => window.printedModes.at(-1))).toBe('CSS1Compat');
      const printPage = await page.context().newPage();
      const printWidth = id === 'thermal-80mm' ? 272 : 181;
      await printPage.emulateMedia({ media: 'print' });
      await printPage.setViewportSize({ width: printWidth, height: 1000 });
      await printPage.setContent('<!DOCTYPE html>' + await page.evaluate(() => window.printedPages.at(-1) ?? ''));
      expect(await printPage.locator('*').evaluateAll((elements) => elements.every((el) => el.getBoundingClientRect().right <= window.innerWidth))).toBe(true);
      expect(await printPage.locator('body > [data-receipt-chars]').evaluate((el) => el.getBoundingClientRect().width)).toBeGreaterThanOrEqual(printWidth * 0.95);
      await printPage.close();
      expect(await page.evaluate(() => window.printsWithSheet)).toBe(0);
      expect(await page.evaluate(() => window.pagePrints)).toBe(0);
      await open.click();
      await expect(template).toHaveText('Standard receipt');
    }
  });

  test('a pasted control character in the customer note is removed from the thermal preview and print', async ({ page, context }) => {
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await openRegister(page);
    await recordPrints(page);
    await (await productTile(page, 'Tally Fixture Mug')).click();
    await page.getByTestId('order-details-open').click();
    const note = page.getByTestId('order-details-note');
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.evaluate(() => navigator.clipboard.writeText('Gift\u000bwrap'));
    await note.focus();
    await page.keyboard.press('ControlOrMeta+V');
    await expect(note).toHaveValue('Gift\u000bwrap');
    await page.getByTestId('order-details-close').click();
    await checkout(page);
    await typeAmount(page, '9.52');
    await takePayment(page);
    await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
    await expectSaleStored(page);

    await page.getByTestId('receipt').getByTestId('receipt-print').click();
    await page.getByTestId('receipt-template-select').click();
    await page.getByTestId('receipt-template-thermal-80mm').click();
    const preview = page.frameLocator('iframe[data-testid="receipt-preview"]');
    await expect(preview.locator('body')).toContainText('Giftwrap');
    await expect(preview.locator('div:has(> span:text-is("Total")) > span')).toHaveText(['Total', '€9.52']);
    await page.getByTestId('receipt-print-button').click();
    await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(1);
    expect(await page.evaluate(() => window.printedHtml[0])).toContain('Giftwrap');
  });

  test("the order's receipt reprints on a thermal template", async ({ page }) => {
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await openRegister(page);
    await sellMug(page);
    await page.getByTestId('receipt').getByTestId('new-sale').click();
    await page.getByTestId('orders-open').click();
    await chooseTillOrders(page);
    await page.getByTestId('orders-panel').getByTestId(/^order-open-/).click();
    await page.getByTestId('order-sheet-receipt').click();
    await recordPrints(page);
    await page.getByTestId('order-receipt').getByTestId('order-receipt-print').click();
    const preview = page.frameLocator('iframe[data-testid="order-receipt-preview"]');
    await expect(page.getByTestId('receipt-template-select')).toHaveText('Standard receipt');
    await expect(preview.locator('article')).toContainText('Tally Fixture Mug');
    const copy = (await preview.locator('body').innerText()).includes('Copy');
    await page.getByTestId('receipt-template-select').click();
    await page.getByTestId('receipt-template-thermal-80mm').click();
    await expect(preview.locator('div:has(> span:text-is("Total")) > span')).toHaveText(['Total', '€9.52']);
    const previewHtml = await preview.locator('body').innerHTML();
    await page.getByTestId('receipt-print-button').click();
    await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(1);
    const printed = await page.evaluate(() => window.printedHtml[0]);
    expect(printed).toBe(previewHtml);
    expect(printed.includes('Copy')).toBe(copy);
  });
});

/** A sale's receipt sheet, open, with no printer: Print goes to the print dialog once the sheet has slid out. */
async function openPrintSheet(page: Page) {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await recordPrints(page);
  await openRegister(page);
  await sellMug(page);
  await page.getByTestId('receipt').getByTestId('receipt-print').click();
  await expect(page.getByTestId('receipt-dialog')).toBeVisible();
}

/** The sheet's Print, then `second`, in one task (as `doubleTap`): the second click always lands in the slide-out. */
async function printThen(page: Page, second: string) {
  await page.evaluate((id) => {
    for (const each of ['receipt-print-button', id]) document.querySelector<HTMLElement>(`[data-testid="${each}"]`)!.click();
  }, second);
}

test('New sale while the receipt sheet slides out drops its print dialog, so the next till is not printed', async ({ page }) => {
  await openPrintSheet(page);
  await printThen(page, 'new-sale');
  await expect(page.getByTestId('receipt')).toHaveCount(0);
  await expect(page.getByTestId('receipt-dialog')).toHaveCount(0);
  await expect(page.getByTestId('product-tile-Tally Fixture Mug')).toBeVisible();
  // The dropped print would come with the sheet's unmount, already passed, and TallyUI's frame prints 500 ms after its
  // job: a moment more than that, then count.
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => window.printJobs)).toBe(0);
});

test('Orders opened while the receipt sheet slides out drops its print dialog, so the panel is not printed', async ({ page }) => {
  await openPrintSheet(page);
  await printThen(page, 'orders-open');
  await expect(page.getByTestId('orders-panel')).toBeVisible();
  await expect(page.getByTestId('receipt-dialog')).toHaveCount(0);
  // The till, and its receipt, is hidden behind the panel, not unmounted.
  await expect(page.getByTestId('receipt')).toBeHidden();
  await expect(page.getByTestId('receipt')).toHaveCount(1);
  await page.waitForTimeout(1000);
  expect(await page.evaluate(() => window.printJobs)).toBe(0);
});

for (const [name, opener, overlay] of [
  ['Support', 'support-open', 'support-sheet'],
  ['Notifications', 'notifications-open', 'notifications-sheet'],
  ['Register panel', 'register-open-panel', 'register-panel'],
  ['Cashier sheet (Hand over)', 'register-bar-cashier', 'cashier-sheet'],
] as const) {
  test(`${name} opened while the receipt sheet slides out drops its print dialog, so the overlay is not printed`, async ({ page }) => {
    await openPrintSheet(page);
    await printThen(page, opener);
    await expect(page.getByTestId(overlay)).toBeVisible();
    await expect(page.getByTestId('receipt-dialog')).toHaveCount(0);
    await expect(page.getByTestId('receipt')).toHaveCount(1);
    await page.waitForTimeout(1000);
    expect(await page.evaluate(() => window.printJobs)).toBe(0);
  });
}

test('with the receipt after each sale off, a cash sale ends on an empty cart, and on again shows the receipt', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'printing');
  await expect(page.getByTestId('auto-show-receipt-toggle')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('auto-show-receipt-toggle').click();
  await expect(page.getByTestId('auto-show-receipt-toggle')).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('settings-back').click();
  await openRegister(page);

  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('sale-complete-toast')).toBeVisible();
  await expect(page.getByTestId('sale-complete-toast')).toHaveText('Sale complete');
  await expect(page.getByTestId('receipt')).toHaveCount(0);
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toHaveCount(0);

  await openSettings(page, 'printing');
  await page.getByTestId('auto-show-receipt-toggle').click();
  await expect(page.getByTestId('auto-show-receipt-toggle')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('settings-back').click();
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await typeAmount(page, '9.52');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await page.getByTestId('new-sale').click();
});

test('a second tab is told the till is open in another tab, and opens after the first closes and it reloads', async ({ page, context }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openAllProducts(page);
  const second = await context.newPage();
  await second.goto('/');
  await expect(second.getByTestId('storage-failure')).toHaveText('VendurePOS is open in another tab. Close it, then reload this page.', { timeout: 30_000 });
  await expect(second.getByTestId('storage-failure-reload')).toBeVisible();
  await expect(second.getByTestId('storage-failure-detail')).toContainText('another tab holds the database');
  await expect(second.getByTestId('signed-in-store')).toHaveCount(0);
  // The first tab is untouched.
  await expect(page.getByTestId('product-tile-Tally Fixture Mug')).toBeVisible();
  // The remedy the notice gives: close the other tab, then reload.
  await page.close();
  await second.getByTestId('storage-failure-reload').click();
  await expect(second.getByTestId('signed-in-store')).toBeVisible({ timeout: 30_000 });
  await expect(second.getByTestId('storage-failure')).toHaveCount(0);
});

test('a demo cashier changes a line\'s price and sells at it', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  await cart.getByTestId('cart-line-TALLY-MUG').getByTestId('price-popover-trigger').click();
  await page.getByTestId('price-popover-keypad-key-5').click();
  await expect(page.getByTestId('price-popover-value')).toHaveText('5');
  await page.getByTestId('price-popover-apply').click();
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toContainText('€5.00');
  await expect(cart.getByTestId('cart-total')).toHaveText('€5.95');
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await typeAmount(page, '5.95');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  const receiptLine = page.getByTestId('receipt').getByText('1 × Tally Fixture Mug', { exact: true });
  await expect(receiptLine).toBeVisible();
  await expect(receiptLine.locator('..').getByText('€5.00', { exact: true })).toBeVisible();
});

test('a demo cashier takes 10 % off a line on its price keypad, and lines keep their actions in the quantity keypad', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const line = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  await expect(line.getByRole('button', { name: 'Discount', exact: true })).toHaveCount(0);
  await expect(line.getByTestId('line-remove-TALLY-MUG')).toHaveCount(0);
  await line.getByTestId('price-popover-trigger').click();
  await page.getByTestId('price-discount-10').click();
  await page.getByTestId('price-popover-apply').click();
  await expect(line).toContainText('€7.20');
  await expect(page.getByTestId('cart').getByTestId('cart-total')).toHaveText('€8.57');
  await openQuantityPopover(page, line);
  await expect(page.getByTestId('quantity-popover-action-discount')).toBeVisible();
  await expect(page.getByTestId('quantity-popover-action-remove')).toBeVisible();
  await expect(page.getByTestId('quantity-popover-action-price')).toHaveCount(0);
  await page.getByTestId('quantity-popover-action-remove').click();
  await expect(line).toHaveCount(0);
});

test('The quantity keypad steps the line up and down, writes on close, discards on Escape and removes at 1', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const line = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  await expect(line).toBeVisible();
  const inCart = page.getByTestId(`in-cart-${MUG_PRODUCT_ID}`);
  const popover = page.getByTestId('quantity-popover');
  await openQuantityPopover(page, line);
  await page.getByTestId('quantity-popover-step-up').click();
  await page.getByTestId('quantity-popover-step-up').click();
  await expectInCart(inCart, 3);
  await expect(page.getByTestId('quantity-popover-qty-value')).toHaveText('3');
  await page.getByTestId('quantity-popover-step-down').click();
  await expectInCart(inCart, 2);
  await page.getByTestId('quantity-popover-done').click();
  await openQuantityPopover(page, line);
  await page.getByTestId('quantity-popover-keypad-key-5').click();
  await page.keyboard.press('Escape');
  await expect(popover).toHaveCount(0);
  await expectInCart(inCart, 2);
  await openQuantityPopover(page, line);
  await page.getByTestId('quantity-popover-keypad-key-4').click();
  await page.getByTestId('quantity-popover-overlay').click();
  await expect(popover).toHaveCount(0);
  await expectInCart(inCart, 4);
  await openQuantityPopover(page, line);
  for (let step = 0; step < 3; step += 1) await page.getByTestId('quantity-popover-step-down').click();
  await expect(page.getByTestId('quantity-popover-step-down')).toHaveCount(0);
  await expect(page.getByTestId('quantity-popover-remove')).toBeVisible();
  await page.getByTestId('quantity-popover-remove').click();
  await expect(line).toHaveCount(0);
});

test('A number the quantity keypad refuses on a press outside changes nothing and the cart says so until the next quantity', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  const line = cart.getByTestId('cart-line-TALLY-MUG');
  const inCart = page.getByTestId(`in-cart-${MUG_PRODUCT_ID}`);
  const refusal = cart.getByText('That number is too large. Nothing was changed.', { exact: true });
  await openQuantityPopover(page, line);
  // One digit over TallyUI's MAX_QUANTITY (999,999), on the keypad's own keys so that no scan rule is involved.
  for (let digit = 0; digit < 7; digit += 1) await page.getByTestId('quantity-popover-keypad-key-9').click();
  await expect(page.getByTestId('quantity-popover-qty-value')).toHaveText('9999999');
  await page.getByTestId('quantity-popover-overlay').click();
  await expect(page.getByTestId('quantity-popover')).toHaveCount(0);
  await expect(refusal).toHaveCount(1);
  await expect(refusal).toBeVisible();
  await expectInCart(inCart, 1);
  await openQuantityPopover(page, line);
  await page.getByTestId('quantity-popover-keypad-key-2').click();
  await page.getByTestId('quantity-popover-overlay').click();
  await expectInCart(inCart, 2);
  await expect(refusal).toHaveCount(0);
});

test('Settings › General sets the quick discounts the price keypad offers', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await page.getByTestId('settings-open').click();
  await expect(page.getByTestId('quick-discounts')).toHaveValue('5, 10, 15');
  await page.getByTestId('quick-discounts').fill('0, 10');
  await page.getByTestId('quick-discounts-save').click();
  await expect(page.getByTestId('quick-discounts-error')).toBeVisible();
  await page.getByTestId('quick-discounts').fill('50 20');
  await page.getByTestId('quick-discounts-save').click();
  await expect(page.getByTestId('quick-discounts-saved')).toBeVisible();
  await expect(page.getByTestId('quick-discounts')).toHaveValue('50, 20');
  await page.getByTestId('settings-back').click();
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const line = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  await line.getByTestId('price-popover-trigger').click();
  await expect(page.getByTestId('price-discount-50')).toBeVisible();
  await expect(page.getByTestId('price-discount-20')).toBeVisible();
  await expect(page.getByTestId('price-discount-10')).toHaveCount(0);
  await page.getByTestId('price-discount-50').click();
  await page.getByTestId('price-popover-apply').click();
  await expect(line).toContainText('€4.00');
});

test('at phone width the price keypad folds into the line\'s quantity keypad', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await page.getByTestId('tab-cart').click();
  await openRegister(page);
  await page.getByTestId('tab-products').click();
  await page.getByRole('searchbox').fill('Mug');
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByTestId('tab-cart').click();
  await expect(page.getByTestId('cart').getByTestId('price-popover-trigger')).toHaveCount(0);
  await lineAction(page, 'TALLY-MUG', 'price');
  await expect(page.getByTestId('price-form')).toBeVisible();
});

test('a demo cashier parks a sale, sells another, then resumes the parked one', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByTestId('parked-open').click();
  await parkSale(page);
  await expect(page.getByTestId('cart-line-TALLY-MUG')).toHaveCount(0);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');

  await page.getByTestId('product-tile-Filter Coffee').click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await typeAmount(page, '20.00');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expectSaleStored(page);
  await expect(page.getByTestId('receipt').getByText('1 × Filter Coffee', { exact: true })).toBeVisible();
  await page.getByTestId('new-sale').click();

  await page.getByTestId('parked-open').click();
  const resume = page.locator('[data-testid^="parked-resume-"]');
  await expect(resume).toHaveCount(1);
  await resume.click();
  await expect(page.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expect(page.getByTestId('cart-line-FIL-500')).toHaveCount(0);
  await expect(page.getByTestId('parked-open')).toHaveText('Park');

  // Park the resumed mug again, then recover it from the local collection after a reload.
  await page.getByTestId('parked-open').click();
  await page.getByTestId('parked-sales-park').click();
  await expect(page.getByTestId('cart-line-TALLY-MUG')).toHaveCount(0);
  await expect(resume).toHaveCount(1);
  await page.reload();
  await expectSignedIn(page);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  await page.getByTestId('parked-open').click();
  await expect(resume).toHaveCount(1);
  await resume.click();
  await expect(page.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
});

// The parked-sale discard is refused for want of a store approval: the demo has no store to record a manager's approval.
const PARKED_STORE_APPROVAL_OFF = APP_EN['vendurepos.parked_discard.store_approval_off'];

type HeldInfo = { holdInfo: boolean; heldInfo: (() => void)[] };

test('a parked sale holding a payment is counted by the register and cannot be discarded (#503)', async ({ page }) => {
  await page.goto('/demo');
  // Hold the till's own /info reads (the tender methods' and the tax zone's, which pass no `method`) once signed in;
  // the sign-in read (no session stored yet) and the capabilities read (`method: 'GET'`) go through, so the sale mounts.
  await page.evaluate((sessionKey) => {
    const held = window as unknown as HeldInfo;
    held.holdInfo = true;
    held.heldInfo = [];
    const inner = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (held.holdInfo && url.endsWith('/tally/v1/info') && !init?.method && localStorage.getItem(sessionKey)) {
        return new Promise((resolve) => { held.heldInfo.push(() => resolve(inner(input, init))); });
      }
      return inner(input, init);
    };
  }, 'vendurepos.session');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const tender = page.getByTestId('tender-pane');
  const cart = page.getByTestId('cart');
  // Out of the tender, a kept leg shows on the sale's tab.
  const saleTab = page.getByTestId('open-sale-tabs').getByRole('tab', { selected: true });

  // 1. €5.00 on the default External tile, taken before the store's list is in; then the list arrives.
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await expect(tender.getByTestId('tender-methods').getByRole('button')).toHaveCount(2);
  await tender.getByTestId('tender-method-external').click();
  await typeAmount(page, '5.00');
  await takePayment(page);
  await expect(cart.getByTestId('cart-paid')).toHaveText('€5.00');
  expect(await page.evaluate(() => (window as unknown as HeldInfo).heldInfo.length)).toBeGreaterThan(0);
  await page.evaluate(() => {
    const held = window as unknown as HeldInfo;
    held.holdInfo = false;
    for (const release of held.heldInfo.splice(0)) release();
  });
  await expect(tender.getByTestId('tender-method-card-terminal')).toHaveText('Card terminal');
  await expect(tender.getByTestId('tender-method-external')).toHaveCount(0);

  // 2. Cancel: the leg has no listed method, so it can't be voided here; Back returns to the cart with the leg on it.
  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  const cancelView = page.getByTestId('tender-cancel-view');
  await expect(cancelView.locator('[data-testid^="tender-cancel-leg-"]')).toHaveText(['Refund €5.00 on external from the order']);
  await expect(cancelView.getByTestId('tender-cancel-confirm')).toHaveCount(0);
  await cancelView.getByTestId('tender-cancel-back').click();
  await expect(tender).toHaveCount(0);
  await expect(saleTab).toContainText('Partly paid · €4.52 due');
  // The kept leg locks Sign out and Hand over: signing out would unmount it (#504).
  const sheet = page.getByTestId('cashier-sheet');
  const expectSignOut = async (locked: boolean) => {
    await page.getByTestId('register-bar-cashier').click();
    await expect(sheet).toBeVisible();
    if (locked) await expect(sheet.getByTestId('sign-out-locked')).toHaveText('Take the rest of the payment or cancel it before signing out.');
    else await expect(sheet.getByTestId('sign-out-locked')).toHaveCount(0);
    for (const button of ['sign-out', 'hand-over']) {
      if (locked) await expect(sheet.getByTestId(button)).toBeDisabled();
      else await expect(sheet.getByTestId(button)).toBeEnabled();
    }
    await page.keyboard.press('Escape');
    await expect(sheet).toHaveCount(0);
  };
  await expectSignOut(true);

  // 3. Parked, the live sale is empty: the register counts the parked €5.00 through the draft.
  await page.getByTestId('parked-open').click();
  await parkSale(page);
  await expect(page.getByTestId('cart-line-TALLY-MUG')).toHaveCount(0);
  await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');
  // The draft survives sign-out and counts on the Z, so a parked payment doesn't lock it.
  await expectSignOut(false);
  const panel = page.getByTestId('register-panel');
  const otherTenders = async (amount: string) => {
    await openRegisterPanel(page);
    await expect(panel.getByTestId('register-panel-other-tenders')).toContainText(amount);
    await expect(panel.getByTestId('register-panel-other-tenders')).not.toContainText('€10.00');
    await panel.getByTestId('register-panel-dismiss').click();
    await expect(panel).toHaveCount(0);
  };
  await otherTenders('€5.00');

  // 4. Its discard is refused because the demo has no store to record a manager's approval: the row stays on its question, and the register still counts the €5.00.
  await page.getByTestId('parked-open').click();
  const row = page.locator('[data-testid^="parked-row-"]');
  await expect(row).toHaveCount(1);
  const id = (await row.getAttribute('data-testid'))!.slice('parked-row-'.length);
  await page.getByTestId(`parked-discard-${id}`).click();
  await page.getByTestId(`parked-discard-confirm-${id}`).click();
  await expect(page.getByTestId('parked-sales-error')).toHaveText(PARKED_STORE_APPROVAL_OFF);
  await expect(row).toHaveCount(1);
  await expect(page.getByTestId(`parked-discard-cancel-${id}`)).toBeVisible();
  await page.getByTestId(`parked-discard-cancel-${id}`).click();
  await dismissParkedSales(page);
  await otherTenders('€5.00');
  await page.getByTestId('parked-open').click();

  // 5. Resumed and finished in cash: paid once, and counted once.
  await page.getByTestId(`parked-resume-${id}`).click();
  await expect(saleTab).toContainText('Partly paid · €4.52 due');
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await checkout(page);
  await tender.getByTestId('tender-method-cash').click();
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await page.getByTestId('new-sale').click();
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
  await otherTenders('€5.00');

  // 6. A parked sale with no payment is discarded.
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByTestId('parked-open').click();
  await page.getByTestId('parked-sales-park').click();
  await expect(row).toHaveCount(1);
  const second = (await row.getAttribute('data-testid'))!.slice('parked-row-'.length);
  await page.getByTestId(`parked-discard-${second}`).click();
  await page.getByTestId(`parked-discard-confirm-${second}`).click();
  await expect(row).toHaveCount(0);
  await expect(page.getByTestId('parked-sales-error')).toHaveCount(0);
  await dismissParkedSales(page);
  await expect(page.getByTestId('parked-open')).toHaveText('Park');
});

test('the demo page says what to try and links to the site and the quick start', async ({ page }) => {
  const cspConsole: string[] = [];
  page.on('console', (message) => {
    if (/Content Security Policy/i.test(message.text())) cspConsole.push(message.text());
  });
  await page.goto('/demo');
  const demoTry = page.getByTestId('demo-try');
  for (const text of ['What to try', 'Orders', 'price', 'Park', 'Split', 'customer', 'Register']) {
    await expect(demoTry).toContainText(text);
  }
  await expect(page.getByTestId('demo-try-device-key')).toContainText('device key');
  await expect(page.getByTestId('demo-link-site')).toHaveAttribute('href', /^https:\/\/vendurepos\.com\/?$/);
  await expect(page.getByTestId('demo-link-quickstart')).toHaveAttribute('href', 'https://vendurepos.com/docs/quick-start');
  await expect(page.getByTestId('demo-links')).toHaveCount(0);
  expect(cspConsole).toEqual([]);
});

test('the demo page keeps its title bar in a banner and its content in one main', async ({ page }) => {
  await page.goto('/demo');
  await expect(page.getByRole('main')).toHaveCount(1);
  // lib/demo/fetch.ts's DEMO_STORE_NAME (see DEMO_STORE_ORIGIN above for why it is not imported).
  const main = page.getByRole('main', { name: 'VendurePOS demo store', exact: true });
  for (const id of ['demo-try', 'demo-enter', 'demo-credentials', 'demo-link-site']) {
    await expect(main.getByTestId(id)).toBeVisible();
  }
  const banner = page.getByRole('banner');
  await expect(banner).toHaveCount(1);
  await expect(banner.getByRole('heading', { level: 1 })).toHaveCount(1);
  await expect(main.getByRole('banner')).toHaveCount(0);
});

test('a demo cashier splits a sale between cash and card', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-paid')).toHaveText('€0.00');
  await expect(cart.getByTestId('cart-remaining')).toHaveText('€9.52');
  await page.getByTestId('tender-method-cash').click();
  // The keypad has no decimal key: digits shift in from the right, so 5, 0, 0 is €5.00.
  for (const key of ['5', '0', '0']) await page.getByTestId(`tender-keypad-key-${key}`).click();
  await page.getByTestId('tender-take').click();
  await expect(page.getByTestId('tender-complete')).toBeDisabled();
  await expect(cart.getByTestId('cart-paid')).toHaveText('€5.00');
  await expect(cart.getByTestId('cart-remaining')).toHaveText('€4.52');
  await page.getByTestId('tender-method-card-terminal').click();
  // The pane pre-types the remaining balance after the cash payment is taken.
  await page.getByTestId('tender-take').click();
  await expect(page.locator('[data-testid^="tender-leg-"]:not([data-testid$="-status"]):not([data-testid$="-void"]):not([data-testid$="-time"])')).toHaveCount(2);
  await expect(page.locator('[data-testid^="tender-leg-"][data-testid$="-time"]').first()).toBeVisible();
  await expect(page.getByTestId('tender-complete')).toBeEnabled();
  await page.getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt.getByTestId('receipt-payment-cash')).toHaveText('€5.00');
  await expect(receipt.getByTestId('receipt-payment-external')).toBeVisible();
  await expect(receipt.getByTestId('receipt-change')).toHaveText('€0.00');
  // A row's testID sits on its amount, so read its label through the parent (#857).
  const subtotal = await receipt.getByTestId('receipt-subtotal').textContent();
  await expect(receipt.getByTestId('receipt-subtotal').locator('..')).toHaveText('Subtotal' + subtotal);
  await expect(receipt.getByTestId('receipt-total').locator('..')).toHaveText('Total€9.52');
  await expect(receipt.getByTestId('receipt-payment-cash').locator('..')).toHaveText('Cash tendered€5.00');
  await expect(receipt.getByTestId('receipt-payment-external').locator('..')).toHaveText('Card€4.52');
  await expect(receipt.getByTestId('receipt-change').locator('..')).toHaveText('Change€0.00');
});

test("the register's drawer counts a payment while its sale is still open, once", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const panel = page.getByTestId('register-panel');
  const hero = panel.getByTestId('register-panel-hero');
  const drawer = async (amount: string) => {
    await openRegisterPanel(page);
    await expect(hero).toContainText(amount);
    await panel.getByTestId('register-panel-dismiss').click();
    await expect(panel).toHaveCount(0);
  };
  const takeCash = async () => {
    await page.getByTestId('tender-method-cash').click();
    await typeAmount(page, '5.00');
    await takePayment(page);
    await expect(page.getByTestId('cart').getByTestId('cart-paid')).toHaveText('€5.00');
  };
  // One mug, €9.52: €5.00 cash taken, the sale still at its tender, is in the drawer already (TallyUI's liveSale).
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await takeCash();
  await drawer('€105.00');
  // The pane's own Cancel payment on the cash leg: the drawer is back to its float.
  await page.locator('[data-testid^="tender-leg-"][data-testid$="-void"]').click();
  await expect(page.getByTestId('cart').getByTestId('cart-paid')).toHaveText('€0.00');
  await drawer('€100.00');
  // €5.00 cash again, the rest by card terminal, completed: the stored sale counts the cash, the live sale no longer does.
  await takeCash();
  await page.getByTestId('tender-method-card-terminal').click();
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await page.getByTestId('new-sale').click();
  await openRegisterPanel(page);
  await expect(hero).toContainText('€105.00');
  await expect(panel.getByTestId('register-panel-other-tenders')).toContainText('€4.52');
});

/** A cart line's TallyUI PickStepper part (`cart-line-<line id>-pick-*`), found inside the app's `cart-line-<sku>` wrapper. */
const pick = (line: Locator, part: 'plus' | 'minus' | 'units' | 'amount') => line.locator(`[data-testid$="-pick-${part}"]`);

test('a demo cashier splits a sale evenly two ways and pays one part in cash', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const cart = page.getByTestId('cart');
  const tender = page.getByTestId('tender-pane');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€9.52');
  // One Split control on the tender: TallyUI's TenderPane chip.
  await expect(page.getByTestId('tender-split-ways')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Split', exact: true })).toHaveCount(1);
  await expect(page.getByTestId('tender-split-chip')).toHaveCount(1);
  await tender.getByTestId('tender-split-chip').click();
  await expect(tender.getByTestId('tender-split-ways')).toBeVisible();
  await tender.getByTestId('tender-split-even-2').click();
  await expect(page.getByTestId('tender-split-ways')).toHaveCount(0);
  await expect(cart.locator('[data-testid$="-pick-plus"]')).toHaveCount(0);
  await expect(tender.getByTestId('tender-plan')).toHaveText('1 of 2');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€4.76');
  await takePayment(page);
  await expect(cart.getByTestId('cart-paid')).toHaveText('€4.76');
  await expect(cart.getByTestId('cart-remaining')).toHaveText('€4.76');
  await expectBalanceAsEntry(page, '€4.76');
  await expect(tender.getByTestId('tender-plan')).toHaveText('2 of 2');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€4.76');
  await expect(tender.getByTestId('tender-complete')).toBeDisabled();
});

/** The Payment methods the simulated store records on its newest order (lib/demo/store.ts order(), the plugin's R2). */
async function newestOrderPaymentMethods(page: Page) {
  const keys = [DEMO_STORAGE_KEY, DEMO_INFO_NO_METHODS_KEY];
  const values = await page.evaluate((names) => names.map((name) => localStorage.getItem(name)), keys);
  const store = new DemoStore({ getItem: (key) => values[keys.indexOf(key)] ?? null, setItem: () => {}, removeItem: () => {} });
  const count = (await demoState(page))?.orders.length ?? 0;
  return (store.order(String(count))?.payments as { method: string }[] | undefined)?.map((payment) => payment.method);
}

async function newestOrderPaymentAmounts(page: Page) {
  const keys = [DEMO_STORAGE_KEY, DEMO_INFO_NO_METHODS_KEY];
  const values = await page.evaluate((names) => names.map((name) => localStorage.getItem(name)), keys);
  const store = new DemoStore({ getItem: (key) => values[keys.indexOf(key)] ?? null, setItem: () => {}, removeItem: () => {} });
  const count = (await demoState(page))?.orders.length ?? 0;
  return (store.order(String(count))?.payments as { amount: number }[] | undefined)?.map((payment) => payment.amount);
}

test('a demo cashier pays a percent of the sale, then a percent of the rest', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const cart = page.getByTestId('cart');
  const tender = page.getByTestId('tender-pane');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€9.52');

  await tender.getByTestId('tender-method-cash').click();
  await tender.getByTestId('tender-split-chip').click();
  await tender.getByTestId('tender-percent').click();
  await expect(tender.getByTestId('tender-percent-heading')).toBeVisible();
  await tender.getByTestId('tender-percent-25').click();
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€2.38');
  await page.screenshot({ path: 'test-results/05c-checkout-split-percent-vendurepos.png' });
  await takePayment(page);
  await expect(cart.getByTestId('cart-paid')).toHaveText('€2.38');
  await expect(cart.getByTestId('cart-remaining')).toHaveText('€7.14');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€7.14');
  await expect(tender.getByTestId('tender-percent-heading')).toHaveCount(0);

  await tender.getByTestId('tender-method-voucher').click();
  await tender.getByTestId('tender-split-chip').click();
  await tender.getByTestId('tender-percent').click();
  await tender.getByTestId('tender-percent-type').click();
  await typeAmount(page, '33');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€2.36');
  await takePayment(page);
  await expect(cart.getByTestId('cart-remaining')).toHaveText('€4.78');

  await tender.getByTestId('tender-method-card-terminal').click();
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€4.78');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect.poll(() => newestOrderPaymentAmounts(page)).toEqual([238, 236, 478]);
  expect(await newestOrderPaymentMethods(page)).toEqual(['cash', 'voucher', 'card-terminal']);
});

test("a demo cashier pays with the channel's Gift voucher tender tile, and the store records it under voucher", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  // One tile per Tally POS method the channel lists (DEMO_INFO.paymentMethods), none of the defaults' Card.
  for (const [id, title] of [['cash', 'Cash'], ['card-terminal', 'Card terminal'], ['voucher', 'Gift voucher']]) {
    await expect(tender.getByTestId(`tender-method-${id}`)).toHaveText(title);
  }
  await expect(tender.getByTestId('tender-method-external')).toHaveCount(0);
  await tender.getByTestId('tender-method-voucher').click();
  await typeAmount(page, '5.00');
  // The store's /info read has completed and stored its list; the typed entry is still there.
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some((key) => key.startsWith('vendurepos.tender_methods:')))).toBe(true);
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€5.00');
  await takePayment(page);
  await expect(page.getByTestId('cart').getByTestId('cart-remaining')).toHaveText('€4.52');
  await tender.getByTestId('tender-method-cash').click();
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  // The voucher leg names its method (v10 methodId); the cash leg sends none and lands on the listed `cash`.
  await expect.poll(() => newestOrderPaymentMethods(page)).toEqual(['voucher', 'cash']);
});

test('a store that lists no payment methods shows the two default tender tiles, recorded under tally-pos', async ({ page }) => {
  await page.addInitScript((key) => localStorage.setItem(key, '1'), DEMO_INFO_NO_METHODS_KEY);
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expect(tender.getByTestId('tender-method-cash')).toHaveText('Cash');
  await expect(tender.getByTestId('tender-method-external')).toHaveText('Card terminal');
  await expect(tender.getByTestId('tender-methods').getByRole('button')).toHaveCount(2);
  await tender.getByTestId('tender-method-external').click();
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt')).toBeVisible();
  await expect.poll(() => newestOrderPaymentMethods(page)).toEqual(['tally-pos']);
});

test('a demo cashier pays part of a sale by typing an amount, and the rest is left to pay', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const cart = page.getByTestId('cart');
  const tender = page.getByTestId('tender-pane');
  await typeAmount(page, '5.00');
  await takePayment(page);
  await expect(cart.getByTestId('cart-paid')).toHaveText('€5.00');
  await expect(cart.getByTestId('cart-remaining')).toHaveText('€4.52');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€4.52');
  await expect(tender.getByTestId('tender-complete')).toBeDisabled();
});

test('a demo cashier pays for one item first and the rest after', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByTestId('product-tile-Canvas Apron').click();
  await checkout(page);
  const cart = page.getByTestId('cart');
  const tender = page.getByTestId('tender-pane');
  const mug = cart.getByTestId('cart-line-TALLY-MUG');
  const apron = cart.getByTestId('cart-line-APP-APRON');
  await tender.getByTestId('tender-split-chip').click();
  await expect(pick(mug, 'units')).toHaveText('0 of 1');
  await expect(pick(apron, 'units')).toHaveText('0 of 1');
  await pick(mug, 'plus').click();
  await expect(pick(mug, 'amount')).toHaveText('€9.52');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€9.52');
  await expect(tender.getByTestId('tender-entry-hint')).toContainText('€9.52');
  await takePayment(page);
  await expect(cart.getByTestId('cart-paid')).toHaveText('€9.52');
  await expect(cart.getByTestId('cart-remaining')).toHaveText('€41.64');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€41.64');
  await expect(tender.getByTestId('tender-complete')).toBeDisabled();
  await tender.getByTestId('tender-split-chip').click();
  await expect(pick(apron, 'plus')).toHaveCount(1);
  await expect(pick(mug, 'plus')).toHaveCount(0);
});

test('a demo cashier pays for one item first under an order discount', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByTestId('product-tile-Canvas Apron').click();
  const cart = page.getByTestId('cart');
  const tender = page.getByTestId('tender-pane');
  await addOrderDiscount(page, 'Amount', '1.00');
  await checkout(page);
  await expect(cart.getByTestId('cart-total')).toHaveText('€49.97');
  const mug = cart.getByTestId('cart-line-TALLY-MUG');
  const apron = cart.getByTestId('cart-line-APP-APRON');
  await tender.getByTestId('tender-split-chip').click();
  // TallyUI's per-unit figure: each line's net after its share of the €1.00 (781 / 3418) plus the order's tax rounded
  // cumulatively in line order (splitUnitLines): the mug's tax rounds to 148, and the apron takes 798 − 148 = 650 of the
  // order's 797.81 → 798, so €9.29 + €40.68 = €49.97 (the old split showed the apron at €40.67).
  await pick(mug, 'plus').click();
  await expect(pick(mug, 'amount')).toHaveText('€9.29');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€9.29');
  await takePayment(page);
  await expect(cart.getByTestId('cart-paid')).toHaveText('€9.29');
  await expect(cart.getByTestId('cart-remaining')).toHaveText('€40.68');
  await tender.getByTestId('tender-split-chip').click();
  await expect(pick(mug, 'plus')).toHaveCount(0);
  await pick(apron, 'plus').click();
  await expect(pick(apron, 'amount')).toHaveText('€40.68');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€40.68');
});

test('a demo cashier adds a coupon code, changes the cart and pays', async ({ page }) => {
  await page.goto('/demo');
  await page.evaluate(() => {
    const inner = globalThis.fetch;
    window.orderRequestBodies = [];
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'POST' && url.endsWith('/tally/v1/commands')) window.orderRequestBodies.push(String(init.body));
      return inner(input, init);
    };
  });
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const mug = await productTile(page, 'Tally Fixture Mug');
  const cart = page.getByTestId('cart');
  const coupon = cart.getByTestId('cart-coupon-welcome10');
  const total = cart.getByTestId('cart-total');
  await mug.click();
  await expect(cart.getByTestId('order-discount')).toHaveText('Add discount');
  await addCoupon(page, 'WELCOME10');
  await expect(coupon).toHaveText('−€0.80');
  await expect(cart.getByTestId('cart-discount')).toHaveCount(0);
  await expect(total).toHaveText('€8.57');
  await page.screenshot({ path: test.info().outputPath('04k-cart-coupon-vendurepos.png'), animations: 'disabled' });

  await mug.click();
  await expect(coupon).toHaveText('−€1.60');
  await expect(total).toHaveText('€17.14');
  await cart.getByTestId('cart-coupon-welcome10-remove').click();
  await expect(total).toHaveText('€19.04');
  await expect(coupon).toHaveCount(0);
  await addCoupon(page, 'WELCOME10');
  await expect(total).toHaveText('€17.14');
  await checkout(page);
  await typeAmount(page, '17.14');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt.getByTestId('receipt-coupon-welcome10')).toHaveText('−€1.60');
  await expect(receipt.getByTestId('receipt-total')).toHaveText('€17.14');
  await expect(receipt.getByTestId('receipt-discount')).toHaveCount(0);
  await expect(receipt.getByTestId('receipt-coupon-welcome10-remove')).toHaveCount(0);
  await expectSaleStored(page);
  const bodies = await page.evaluate(() => window.orderRequestBodies);
  const orders = bodies.flatMap(body => JSON.parse(body).commands).filter(command => command.type === 'order.create');
  expect(orders).toHaveLength(1);
  expect(orders[0].version).toBeGreaterThanOrEqual(6);
  expect(orders[0].payload.coupons).toHaveLength(1);
  expect(orders[0].payload.coupons[0].code).toBe('welcome10');
});

test('a sale whose coupon amount is wrong is refused and shows in Store health (#1219)', async ({ page }) => {
  await page.goto('/demo');
  await page.evaluate(() => {
    const inner = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'POST' && url.endsWith('/tally/v1/commands')) {
        const body = JSON.parse(String(init.body));
        for (const command of body.commands) {
          if (command.type !== 'order.create') continue;
          const coupon = command.payload.coupons[0];
          coupon.discountMinor += 1;
          coupon.lines[0].discountMinor += 1;
          return inner(input, { ...init, body: JSON.stringify(body) });
        }
      }
      return inner(input, init);
    };
  });
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await addCoupon(page, 'WELCOME10');
  await expect(page.getByTestId('cart').getByTestId('cart-coupon-welcome10')).toHaveText('−€0.80');
  await checkout(page);
  await typeAmount(page, '8.57');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('orders-rejected')).toHaveText('1 order needs attention');
  await page.getByTestId('store-health-open').click();
  await expect(page.getByTestId('store-health-stuck-orders')).toHaveText('1 stuck');
  expect(await mugStock(page)).toBe(MUG_SEED_STOCK);
});

test('an order discount and a coupon show apart, on a phone', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await page.getByTestId('tab-cart').click();
  await openRegister(page);
  await page.getByTestId('tab-products').click();
  await page.getByRole('searchbox').fill('Mug');
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByTestId('tab-cart').click();
  const cart = page.getByTestId('cart');
  await addOrderDiscount(page, 'Amount', '1.00');
  await cart.getByTestId('order-discount').click();
  const sheet = page.getByTestId('add-discount-sheet');
  await sheet.getByTestId('add-discount-kind-coupon').click();
  await expect(sheet.getByTestId('add-coupon-combobox')).toBeVisible();
  expect((await sheet.boundingBox())?.width).toBe(390);
  await page.screenshot({ path: test.info().outputPath('04k-cart-coupon-sheet-phone-vendurepos.png'), animations: 'disabled' });
  await addCoupon(page, 'WELCOME10');
  await expect(cart.getByTestId('cart-coupon-welcome10')).toHaveText('−€0.80');
  await expect(cart.getByTestId('cart-discount')).toHaveText('−€1.00');
  await expect(cart.getByTestId('cart-total')).toHaveText('€7.38');
});

test('an unknown code is refused in the sheet and changes nothing', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await enterCoupon(page, 'NOPE');
  const sheet = page.getByTestId('add-discount-sheet');
  await expect(sheet.getByRole('alert')).toHaveText("Coupon nope isn't valid");
  await expect(sheet).toBeVisible();
  await addCoupon(page, 'WELCOME10');
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-coupon-welcome10')).toHaveText('−€0.80');
  await expect(cart.getByTestId('cart-total')).toHaveText('€8.57');
});

test("a sale waits for its coupon's new price", async ({ page }) => {
  await page.goto('/demo');
  await page.evaluate(() => {
    const inner = globalThis.fetch;
    window.couponPricing = 'ok';
    globalThis.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (init?.method === 'POST' && url.endsWith('/tally/v1/coupons/price')) {
        if (window.couponPricing === 'down') throw new TypeError('Failed to fetch');
        if (window.couponPricing === 'hold') await new Promise<void>((resolve) => { window.releaseCouponPricing = resolve; });
      }
      return inner(input, init);
    };
  });
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const mug = await productTile(page, 'Tally Fixture Mug');
  const cart = page.getByTestId('cart');
  const coupon = cart.getByTestId('cart-coupon-welcome10');
  const total = cart.getByTestId('cart-total');
  const alert = cart.getByRole('alert');
  const retry = cart.getByTestId('coupons-retry');
  const tender = page.getByTestId('tender-pane');
  const checking = 'Coupon prices are being checked; try again in a moment';
  await mug.click();
  await addCoupon(page, 'WELCOME10');
  await expect(total).toHaveText('€8.57');

  await page.evaluate(() => { window.couponPricing = 'hold'; });
  await mug.click();
  await expect.poll(() => page.evaluate(() => typeof window.releaseCouponPricing)).toBe('function');
  await checkout(page);
  await expect(alert).toHaveText(checking);
  await expect(tender).toHaveCount(0);
  await expect(retry).toHaveCount(0);
  await page.evaluate(() => { window.couponPricing = 'ok'; window.releaseCouponPricing(); });
  await expect(coupon).toHaveText('−€1.60');
  await expect(total).toHaveText('€17.14');
  await expect(alert).toHaveCount(0);

  await page.evaluate(() => { window.couponPricing = 'down'; });
  await mug.click();
  await expect(retry).toBeVisible();
  await expect(alert).toHaveText(COUPONS_NEED_CONNECTION);
  await checkout(page);
  await expect(alert).toHaveText(checking);
  await expect(tender).toHaveCount(0);

  await page.evaluate(() => { window.couponPricing = 'ok'; });
  await retry.click();
  await expect(coupon).toHaveText('−€2.40');
  await expect(total).toHaveText('€25.70');
  await expect(retry).toHaveCount(0);
  await expect(alert).toHaveCount(0);
  await checkout(page);
  await expect(tender).toBeVisible();
  await expectBalanceAsEntry(page, '€25.70');
});

test('a coupon and a fee refuse each other, and shipping goes with a coupon', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  const form = cart.getByRole('group', { name: 'Add charge' });
  const coupon = cart.getByTestId('cart-coupon-welcome10');
  const total = cart.getByTestId('cart-total');
  async function addCharge(kind: 'Fee' | 'Shipping') {
    await cart.getByTestId('add-charge').click();
    await form.getByRole('button', { name: kind, exact: true }).click();
    await form.getByLabel(CHARGE_NAME_LABEL[kind], { exact: true }).fill(kind === 'Fee' ? 'Gift wrap' : 'Courier');
    await form.getByLabel('Amount', { exact: true }).fill('5.00');
    await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  }

  await addCharge('Fee');
  await expect(form).toHaveCount(0);
  await enterCoupon(page, 'WELCOME10');
  const sheet = page.getByTestId('add-discount-sheet');
  await expect(sheet.getByRole('alert')).toHaveText('Remove the fee from this sale to use a coupon');
  await expect(sheet).toBeVisible();
  await expect(coupon).toHaveCount(0);
  await expect(total).toHaveText('€15.47');
  await sheet.getByRole('button', { name: 'Cancel' }).click();
  await expect(sheet).toHaveCount(0);

  await cart.getByTestId('cart-fee-0').getByTestId('cart-line-total').click();
  await cart.getByRole('button', { name: 'Remove Gift wrap', exact: true }).click();
  await expect(cart.getByTestId('cart-fee-0')).toHaveCount(0);
  await addCoupon(page, 'WELCOME10');
  await expect(coupon).toHaveText('−€0.80');
  await expect(total).toHaveText('€8.57');

  await addCharge('Fee');
  await expect(form.getByRole('alert')).toHaveText('Remove the coupon from this sale to add a fee.');
  await expect(form).toBeVisible();
  await expect(total).toHaveText('€8.57');
  await page.screenshot({ path: test.info().outputPath('04k-cart-coupon-fee-refused-vendurepos.png'), animations: 'disabled' });
  await form.getByTestId('charge-form-cancel').click();
  await expect(form).toHaveCount(0);

  await addCharge('Shipping');
  await expect(form).toHaveCount(0);
  await expect(cart.getByTestId('cart-shipping-0')).toContainText('Courier');
  await expect(coupon).toHaveText('−€0.80');
  await expect(total).toHaveText('€14.52');
  await checkout(page);
  await typeAmount(page, '14.52');
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  await expect(page.getByTestId('receipt').getByTestId('receipt-total')).toHaveText('€14.52');
  await expectSaleStored(page);
});

test('a fee and a coupon in one sale block payment on the till screen', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await addCoupon(page, 'WELCOME10');
  const cart = page.getByTestId('cart');
  const checkoutButton = cart.getByTestId('checkout');
  const block = cart.getByTestId('fee-coupon-block');
  const message = 'Remove the fee or the coupon from this sale to take payment.';
  await expect(checkoutButton).toBeVisible();

  // The form refuses a fee beside a coupon, so no click can reach this state. Call SaleCart's live React props.
  function callCart(action: 'addFee' | 'onCheckout') {
    return page.evaluate((action) => {
      const id = action === 'addFee' ? 'cart-coupon-welcome10' : 'fee-coupon-block';
      const element = document.querySelector(`[data-testid="cart"] [data-testid="${id}"]`);
      const key = element && Object.keys(element).find((name) => name.startsWith('__reactFiber$'));
      for (let fiber = key ? (element as any)[key] : null; fiber; fiber = fiber.return) {
        const props = fiber.memoizedProps;
        if (typeof props?.sale?.addFee !== 'function' || typeof props.onCheckout !== 'function') continue;
        if (action === 'onCheckout') return props.onCheckout();
        const fee = props.sale.addFee({ name: 'Gift wrap', amountMinor: 500 });
        return typeof fee === 'object' && fee !== null && 'id' in fee;
      }
      throw new Error(`Could not find SaleCart props for ${action}`);
    }, action);
  }
  expect(await callCart('addFee')).toBe(true);
  await expect(cart.getByTestId('cart-fee-0')).toBeVisible();
  await expect(cart.getByTestId('cart-coupon-welcome10')).toHaveText('−€0.80');
  await expect(block).toHaveText(message);
  await expect(checkoutButton).toHaveCount(0);

  await callCart('onCheckout');
  await expect(cart.getByRole('alert')).toHaveText(message);
  await expect(page.getByTestId('tender-pane')).toHaveCount(0);

  await cart.getByTestId('cart-coupon-welcome10-remove').click();
  await expect(block).toHaveCount(0);
  await expect(checkoutButton).toBeVisible();
  await expect(cart.getByTestId('cart-total')).toHaveText('€15.47');
});

test('a store that prices no coupons keeps the inline order discount', async ({ page }) => {
  await page.addInitScript(key => localStorage.setItem(key, '1'), DEMO_INFO_NO_COUPONS_KEY);
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  const form = cart.getByRole('group', { name: 'Order discount' });
  const sheet = page.getByTestId('add-discount-sheet');
  await expect(cart.getByTestId('order-discount')).toHaveText('Order discount');
  await cart.getByTestId('order-discount').click();
  await expect(form).toBeVisible();
  await expect(sheet).toHaveCount(0);
  await form.getByRole('button', { name: 'Amount' }).click();
  await form.getByLabel('Discount value').fill('1.00');
  await form.getByRole('button', { name: 'Apply' }).click();
  await expect(cart.getByTestId('cart-total')).toHaveText('€8.33');
  await expect(cart.getByTestId('cart-discount')).toHaveText('−€1.00');
  await expect(form).toHaveCount(0);
  await page.keyboard.press('Alt+KeyD');
  await expect(form).toBeVisible();
  await expect(sheet).toHaveCount(0);
});

test('a demo cashier on a phone picks items to pay from the cart above the tender', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await page.getByTestId('tab-cart').click();
  await openRegister(page);
  await page.getByTestId('tab-products').click();
  await page.getByRole('searchbox').fill('Mug');
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByRole('searchbox').fill('Apron');
  await page.getByTestId('product-tile-Canvas Apron').click();
  await page.getByTestId('tab-cart').click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  const cart = page.getByTestId('cart');
  // The narrow tender is the pane alone until the cashier splits.
  await expect(tender).toBeVisible();
  await expect(page.locator(CART_LINES)).toHaveCount(0);
  await tender.getByTestId('tender-split-chip').click();
  const mug = cart.getByTestId('cart-line-TALLY-MUG');
  await expect(mug).toBeVisible();
  await expect(cart.getByTestId('cart-line-APP-APRON')).toBeVisible();
  // The cart sits above the pane, in one column.
  const cartBox = (await cart.boundingBox())!;
  const tenderBox = (await page.getByTestId('tender-pane').boundingBox())!;
  expect(cartBox.y + cartBox.height).toBeLessThanOrEqual(tenderBox.y + 1);
  await pick(mug, 'plus').click();
  await expect(pick(mug, 'amount')).toHaveText('€9.52');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€9.52');
  await takePayment(page);
  await expect(tender.getByTestId('tender-paid')).toContainText('€9.52');
  await expect(tender.getByTestId('tender-entry-amount')).toHaveText('€41.64');
  await expect(tender.getByTestId('tender-complete')).toBeDisabled();
});

test('a demo cashier pays cash with a quick amount: the cart is locked beside the checkout', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  await expect(page.getByTestId('product-tile-Tally Fixture Mug')).toBeHidden();
  const cart = page.getByTestId('cart');
  await expect(cart.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expect(cart.getByTestId('quantity-popover-trigger')).toHaveCount(0);
  await expect(cart.getByTestId('price-popover-trigger')).toHaveCount(0);
  await expect(cart.getByTestId('checkout')).toHaveCount(0);
  await expect(cart.getByTestId('cart-remaining')).toBeVisible();
  await expect(cart.getByTestId('add-charge')).toHaveCount(0);
  await page.getByTestId('tender-quick-5000').click();
  await takePayment(page);
  const tender = page.getByTestId('tender-pane');
  await expect(tender.getByTestId('tender-change')).toContainText('€40.48');
  await expect(tender.getByTestId('tender-complete')).toBeEnabled();
  await tender.getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt.getByTestId('receipt-change')).toHaveText('€40.48');
  await receipt.getByTestId('new-sale').click();
  await expect(page.getByTestId('product-tile-Tally Fixture Mug')).toBeVisible();
});

// Row 6.4: a refusal during a tender reaches the cashier as its message alone (TallyUI errorText), never the class name.
test('a demo cashier who closes the register during a checkout is told to finish the sale, in plain words', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expect(tender).toBeVisible();

  await openRegisterPanel(page);
  const panel = page.getByTestId('register-panel');
  await panel.getByTestId('register-panel-close').click();
  await expect(panel.getByText('Finish or cancel the sale in progress first.', { exact: true })).toBeVisible();
  await expect(panel).not.toContainText('RegisterTenderInProgressError');
  await expect(panel).not.toContainText('Error:');
  await expect(page.getByTestId('register-count')).toHaveCount(0);

  await panel.getByTestId('register-panel-dismiss').click();
  await expect(panel).toHaveCount(0);
  await expect(tender).toBeVisible();
});

for (const screen of ['wide', 'phone']) {
  test(`a demo cashier removes the mug from its Total at ${screen} width`, async ({ page }) => {
    const phone = screen === 'phone';
    await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 800 });
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    if (phone) await page.getByTestId('tab-cart').click();
    await openRegister(page);
    if (phone) {
      await page.getByTestId('tab-products').click();
      await page.getByRole('searchbox').fill('Apron');
    }
    await (await productTile(page, 'Canvas Apron')).click();
    if (phone) await page.getByRole('searchbox').fill('Mug');
    await (await productTile(page, 'Tally Fixture Mug')).click();
    if (phone) await page.getByTestId('tab-cart').click();

    const cart = page.getByTestId('cart').filter({ visible: true });
    const mug = cart.getByTestId('cart-line-TALLY-MUG');
    const apron = cart.getByTestId('cart-line-APP-APRON');
    const mugTotal = mug.getByTestId('cart-line-total');
    const remove = mug.getByRole('button', { name: 'Remove Tally Fixture Mug', exact: true });
    await expect(mug).toBeVisible();
    await expect(apron).toBeVisible();
    await expect(cart.getByRole('button', { name: /^Remove / })).toHaveCount(0);
    await mugTotal.click();
    if (!phone) {
      await expect(mugTotal).toHaveAttribute('aria-expanded', 'true');
      const apronTotal = apron.getByTestId('cart-line-total');
      await apronTotal.click();
      await expect(mugTotal).toHaveAttribute('aria-expanded', 'false');
      await expect(apronTotal).toHaveAttribute('aria-expanded', 'true');
      await page.keyboard.press('Escape');
      await expect(mugTotal).toHaveAttribute('aria-expanded', 'false');
      await expect(apronTotal).toHaveAttribute('aria-expanded', 'false');
      await mugTotal.focus();
      await page.keyboard.press('Enter');
      await expect(mugTotal).toHaveAttribute('aria-expanded', 'true');
      await apronTotal.focus();
      await page.keyboard.press('Enter');
      await expect(mugTotal).toHaveAttribute('aria-expanded', 'false');
      await expect(apronTotal).toHaveAttribute('aria-expanded', 'true');
      await mugTotal.click();
    }
    await expect(remove).toBeVisible();
    await expect(remove).toBeInViewport();
    await remove.click();
    await expect(mug).toHaveCount(0);
    await expect(apron).toBeVisible();
    await expect(cart.getByTestId('cart-total')).toHaveText('€41.64');

    if (!phone) {
      await checkout(page);
      await expect(page.getByTestId('tender-pane')).toBeVisible();
      await expect(apron).toBeVisible();
      await expect(cart.getByTestId('cart-line-total')).toHaveCount(0);
      await expect(cart.getByTestId('cart-line-strip')).toHaveCount(0);
    }
  });
}

test('a mug added while its removed line slides away is a new line', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Canvas Apron')).click();
  const mugTile = await productTile(page, 'Tally Fixture Mug');
  await mugTile.click();
  await mugTile.click();

  const cart = page.getByTestId('cart').filter({ visible: true });
  const mug = cart.getByTestId('cart-line-TALLY-MUG');
  const mugTotal = mug.getByTestId('cart-line-total');
  const remove = mug.getByTestId('cart-line-remove');
  const quantity = mug.getByTestId('quantity-popover-trigger');
  await expect(quantity).toHaveText('2');
  await expect(cart.getByTestId('cart-total')).toHaveText('€60.68');
  await mugTotal.click();
  await expect(remove).toBeInViewport();
  await page.evaluate(() => {
    document.querySelector<HTMLElement>('[data-testid="cart-line-TALLY-MUG"] [data-testid="cart-line-remove"]')!.click();
    document.querySelector<HTMLElement>('[data-testid="product-tile-Tally Fixture Mug"]')!.click();
  });
  await expect(mug).toHaveCount(1);
  await expect(quantity).toHaveText('1');
  await expect(mugTotal).toHaveAttribute('aria-expanded', 'false');
  await expect(cart.getByTestId('cart-total')).toHaveText('€51.16');
  await page.waitForTimeout(600);
  await expect(mug).toHaveCount(1);
  await expect(quantity).toHaveText('1');
  await expect(cart.getByTestId('cart-total')).toHaveText('€51.16');
});

for (const screen of ['wide', 'phone']) {
  test(`Checkout pressed while a removed line slides away charges without it at ${screen} width`, async ({ page }) => {
    const phone = screen === 'phone';
    await page.setViewportSize(phone ? { width: 390, height: 844 } : { width: 1280, height: 800 });
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    if (phone) await page.getByTestId('tab-cart').click();
    await openRegister(page);
    if (phone) {
      await page.getByTestId('tab-products').click();
      await page.getByRole('searchbox').fill('Apron');
    }
    await (await productTile(page, 'Canvas Apron')).click();
    if (phone) await page.getByRole('searchbox').fill('Mug');
    await (await productTile(page, 'Tally Fixture Mug')).click();
    if (phone) await page.getByTestId('tab-cart').click();

    const cart = page.getByTestId('cart').filter({ visible: true });
    const mug = cart.getByTestId('cart-line-TALLY-MUG');
    await expect(cart.getByTestId('cart-total')).toHaveText('€51.16');
    await mug.getByTestId('cart-line-total').click();
    await expect(mug.getByTestId('cart-line-remove')).toBeInViewport();
    await page.evaluate(() => {
      const cart = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="cart"]')).find(el => el.checkVisibility())!;
      cart.querySelector<HTMLElement>('[data-testid="cart-line-TALLY-MUG"] [data-testid="cart-line-remove"]')!.click();
      cart.querySelector<HTMLElement>('[data-testid="checkout"]')!.click();
    });
    const tender = page.getByTestId('tender-pane');
    await expect(tender).toBeVisible();
    await expectBalanceAsEntry(page, '€41.64');
    await tender.getByTestId('tender-method-cash').click();
    await takePayment(page);
    await tender.getByTestId('tender-complete').click();
    const receipt = page.getByTestId('receipt');
    await expect(receipt.getByText('1 × Canvas Apron', { exact: true })).toBeVisible();
    await expect(receipt).not.toContainText('Tally Fixture Mug');
    await expect(receipt.getByTestId('receipt-total')).toHaveText('€41.64');
  });
}

test('Checkout pressed right after a fee is removed charges without the fee', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Canvas Apron')).click();
  const cart = page.getByTestId('cart').filter({ visible: true });
  const form = cart.getByRole('group', { name: 'Add charge' });
  await cart.getByTestId('add-charge').click();
  await form.getByRole('button', { name: 'Fee', exact: true }).click();
  await form.getByLabel(CHARGE_NAME_LABEL.Fee, { exact: true }).fill('Bag');
  await form.getByLabel('Amount', { exact: true }).fill('5.00');
  await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  const fee = cart.getByTestId('cart-fee-0');
  await expect(fee.getByTestId('cart-fee-0-amount')).toHaveText('€5.00');
  await fee.getByTestId('cart-line-total').click();
  await expect(fee.getByTestId('cart-line-remove')).toBeInViewport();
  await page.evaluate(() => {
    const cart = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="cart"]')).find(el => el.checkVisibility())!;
    cart.querySelector<HTMLElement>('[data-testid="cart-fee-0"] [data-testid="cart-line-remove"]')!.click();
    cart.querySelector<HTMLElement>('[data-testid="checkout"]')!.click();
  });
  const tender = page.getByTestId('tender-pane');
  await expect(tender).toBeVisible();
  await expectBalanceAsEntry(page, '€41.64');
  await tender.getByTestId('tender-method-cash').click();
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt.getByText('1 × Canvas Apron', { exact: true })).toBeVisible();
  await expect(receipt).not.toContainText('Bag');
  await expect(receipt.getByTestId('receipt-total')).toHaveText('€41.64');
});

test('a Split refused while another line slides away keeps its message', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const apronTile = await productTile(page, 'Canvas Apron');
  await apronTile.click();
  const mugTile = await productTile(page, 'Tally Fixture Mug');
  await mugTile.click();
  await mugTile.click();
  await openSettings(page, 'general');
  await page.getByTestId('cart-column-quantity-split').click();
  await expect(page.getByTestId('cart-column-quantity-split')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('settings-back').click();

  const cart = page.getByTestId('cart').filter({ visible: true });
  const mug = cart.getByTestId('cart-line-TALLY-MUG');
  const apron = cart.getByTestId('cart-line-APP-APRON');
  const apronTotal = apron.getByTestId('cart-line-total');
  const remove = apron.getByTestId('cart-line-remove');
  await lineAction(page, 'TALLY-MUG', 'discount');
  const group = cart.getByRole('group', { name: 'Discount on Tally Fixture Mug' });
  await group.getByRole('button', { name: 'Amount' }).click();
  await group.getByLabel('Discount value').fill('1');
  await group.getByRole('button', { name: 'Apply' }).click();
  await expect(group).toHaveCount(0);

  const message = cart.getByRole('alert').and(cart.getByText('Remove the line’s fixed discount before splitting it', { exact: true }));
  await mug.getByTestId('cart-line-split').click();
  await expect(message).toBeVisible();
  await expect(mug).toHaveCount(1);
  await apronTotal.click();
  await remove.click();
  await expect(apron).toHaveCount(0);
  await expect(message).toHaveCount(0);

  // Twice: adding the line back clears the refusal, and the next slide must show it again.
  for (let i = 0; i < 2; i++) {
    await apronTile.click();
    await apronTotal.click();
    await expect(remove).toBeInViewport();
    await page.evaluate(() => {
      document.querySelector<HTMLElement>('[data-testid="cart-line-APP-APRON"] [data-testid="cart-line-remove"]')!.click();
      document.querySelector<HTMLElement>('[data-testid="cart-line-TALLY-MUG"] [data-testid="cart-line-split"]')!.click();
    });
    await expect(apron).toHaveCount(0);
    await page.waitForTimeout(600);
    await expect(message).toBeVisible();
  }
  await expect(mug).toHaveCount(1);
  await expect(mug.getByTestId('quantity-popover-trigger')).toHaveText('2');
});

test('a refused Split leaves the cart with the next product, another sale and Checkout', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const mugTile = await productTile(page, 'Tally Fixture Mug');
  await mugTile.click();
  await mugTile.click();
  await openSettings(page, 'general');
  await page.getByTestId('cart-column-quantity-split').click();
  await expect(page.getByTestId('cart-column-quantity-split')).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('settings-back').click();

  const cart = page.getByTestId('cart').filter({ visible: true });
  const mug = cart.getByTestId('cart-line-TALLY-MUG');
  await lineAction(page, 'TALLY-MUG', 'discount');
  const group = cart.getByRole('group', { name: 'Discount on Tally Fixture Mug' });
  await group.getByRole('button', { name: 'Amount' }).click();
  await group.getByLabel('Discount value').fill('1');
  await group.getByRole('button', { name: 'Apply' }).click();
  await expect(group).toHaveCount(0);

  const message = cart.getByRole('alert').and(cart.getByText('Remove the line’s fixed discount before splitting it', { exact: true }));
  await mug.getByTestId('cart-line-split').click();
  await expect(message).toBeVisible();
  await (await productTile(page, 'Canvas Apron')).click();
  await expect(cart.getByTestId('cart-line-APP-APRON')).toBeVisible();
  await expect(message).toHaveCount(0);

  await mug.getByTestId('cart-line-split').click();
  await expect(message).toBeVisible();
  const firstTab = (await page.getByTestId('open-sale-tabs').getByRole('tab', { selected: true }).getAttribute('data-testid'))!;
  await page.getByTestId('new-sale-tab').click();
  await expect(cart).toBeVisible();
  await expect(mug).toHaveCount(0);
  await expect(message).toHaveCount(0);
  await page.getByTestId(firstTab).click();
  await expect(mug).toBeVisible();
  await expect(message).toHaveCount(0);

  await mug.getByTestId('cart-line-split').click();
  await expect(message).toBeVisible();
  await checkout(page);
  await page.getByTestId('tender-pane').getByRole('button', { name: 'Back', exact: true }).click();
  await expect(cart.getByTestId('checkout')).toBeVisible();
  await expect(message).toHaveCount(0);
});

test('a demo cashier adds a fee, removes one and sells with a Reduced-class fee', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  const form = cart.getByRole('group', { name: 'Add charge' });
  await cart.getByTestId('add-charge').click();
  await form.getByRole('button', { name: 'Fee', exact: true }).click();
  await form.getByLabel(CHARGE_NAME_LABEL.Fee, { exact: true }).fill('Bag');
  await form.getByLabel('Amount', { exact: true }).fill('0.10');
  await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  await expect(cart.getByTestId('cart-fee-0')).toContainText('Bag');
  await cart.getByTestId('cart-fee-0').getByTestId('cart-line-total').click();
  await cart.getByRole('button', { name: 'Remove Bag', exact: true }).click();
  await expect(cart.getByTestId('cart-fee-0')).toHaveCount(0);
  await expect(cart.getByTestId('cart-total')).toHaveText('€9.52');
  await cart.getByTestId('add-charge').click();
  await form.getByRole('button', { name: 'Fee', exact: true }).click();
  await form.getByLabel(CHARGE_NAME_LABEL.Fee, { exact: true }).fill('Gift wrap');
  await form.getByLabel('Amount', { exact: true }).fill('2.00');
  await form.getByRole('group', { name: 'Tax class' }).getByRole('button', { name: 'Reduced DE', exact: true }).click();
  await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  await expect(cart.getByTestId('cart-fee-0-amount')).toHaveText('€2.00');
  await expect(cart.getByTestId('cart-tax-Reduced DE 7%')).toHaveText('€0.14');
  await expect(cart.getByTestId('cart-total')).toHaveText('€11.66');
  await checkout(page);
  await page.getByTestId('tender-method-card-terminal').click();
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt.getByTestId('receipt-fee-0')).toHaveText('€2.00');
  await expect(receipt.getByTestId('receipt-tax-Reduced DE 7%')).toHaveText('€0.14');
  await expect(receipt.getByTestId('receipt-total')).toHaveText('€11.66');
});

test("Add charge offers the store's shipping methods, and the chosen one goes on the order", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const cart = page.getByTestId('cart');
  const form = cart.getByRole('group', { name: 'Add charge' });
  const method = form.getByTestId('charge-form-method');
  const receipt = page.getByTestId('receipt');
  for (const chooseMethod of [true, false]) {
    const before = (await demoState(page))!.orders.length;
    await (await productTile(page, 'Tally Fixture Mug')).click();
    await cart.getByTestId('add-charge').click();
    if (chooseMethod) {
      for (const name of ['Fee', 'Custom item']) {
        await form.getByRole('button', { name, exact: true }).click();
        await expect(method).toHaveCount(0);
      }
    }
    await form.getByRole('button', { name: 'Shipping', exact: true }).click();
    await expect(method).toBeVisible();
    if (chooseMethod) {
      await method.click();
      await page.getByTestId('charge-form-method-express-shipping').click();
    }
    await form.getByLabel(CHARGE_NAME_LABEL.Shipping, { exact: true }).fill('Courier');
    await form.getByLabel('Amount', { exact: true }).fill('5.00');
    if (chooseMethod) {
      await expect(method).toContainText('Express shipping');
      await page.screenshot({ path: test.info().outputPath('03s-charge-shipping-method-vendurepos.png') });
    }
    await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
    await expect(cart.getByTestId('cart-shipping-0')).toContainText('Courier');
    const label = cart.getByTestId('cart-shipping-0-method');
    if (chooseMethod) await expect(label).toHaveText('Express shipping');
    else await expect(label).toHaveCount(0);
    await checkout(page);
    await page.getByTestId('tender-method-card-terminal').click();
    await takePayment(page);
    await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
    await expect(receipt).toBeVisible();
    await expect.poll(async () => (await demoState(page))?.orders.length).toBe(before + 1);
    const payload = (await demoState(page))!.orders.at(-1) as { shipping: unknown[] };
    expect(payload.shipping[0]).toMatchObject({ name: 'Courier', amountMinor: 500 });
    if (chooseMethod) {
      expect(payload.shipping[0]).toHaveProperty('methodId', 'express-shipping');
      await receipt.getByTestId('new-sale').click();
    } else {
      expect(payload.shipping[0]).not.toHaveProperty('methodId');
    }
  }
});

test('An Add charge form filled for one sale closes when the cashier switches to another', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  const form = cart.getByRole('group', { name: 'Add charge' });
  const method = form.getByTestId('charge-form-method');
  const name = form.getByLabel(CHARGE_NAME_LABEL.Shipping, { exact: true });
  const amount = form.getByLabel('Amount', { exact: true });
  await cart.getByTestId('add-charge').click();
  await form.getByRole('button', { name: 'Shipping', exact: true }).click();
  await method.click();
  await page.getByTestId('charge-form-method-express-shipping').click();
  await name.fill('Courier');
  await amount.fill('5.00');
  await expect(method).toContainText('Express shipping');

  await page.getByTestId('new-sale-tab').click();
  const mugTab = page.getByRole('tab', { includeHidden: true }).filter({ hasText: 'Tally Fixture Mug' });
  await expect(mugTab).toHaveAttribute('aria-selected', 'false');
  await page.getByTestId('product-tile-Filter Coffee').click();
  await expect(page.getByTestId('cart-line-FIL-500')).toBeVisible();
  await expect(form).toHaveCount(0);
  await expect(cart.getByTestId('add-charge')).toBeVisible();

  await cart.getByTestId('add-charge').click();
  await form.getByRole('button', { name: 'Shipping', exact: true }).click();
  await expect(name).toHaveValue('');
  await expect(amount).toHaveValue('');
  await expect(method).toBeVisible();
  await expect(method).not.toContainText('Express shipping');

  await page.getByRole('tab', { name: /Tally Fixture Mug/ }).click();
  await expect(page.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expect(form).toHaveCount(0);
  await expect(cart.getByTestId('cart-shipping-0')).toHaveCount(0);
});

test('A demo cashier adds a 10% fee, and a tax-exclusive store offers no Amount Includes Tax switch', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  const cart = page.getByTestId('cart');
  const form = cart.getByRole('group', { name: 'Add charge' });
  await cart.getByTestId('add-charge').click();
  await form.getByLabel(CHARGE_NAME_LABEL.Fee, { exact: true }).fill('Service');
  await form.getByTestId('charge-form-unit-percent').click();
  await form.getByLabel('Amount', { exact: true }).fill('10');
  await form.getByRole('group', { name: 'Tax class' }).getByRole('button', { name: 'Standard DE', exact: true }).click();
  await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  await cart.getByTestId('add-charge').click();
  // lib/sale-cart.tsx: the demo's /info has no chargeTaxMode, so a tax-exclusive store shows no switch, on a fee or on shipping.
  await expect(form.getByRole('switch', { name: 'Amount Includes Tax' })).toHaveCount(0);
  await form.getByRole('button', { name: 'Shipping', exact: true }).click();
  await expect(form.getByRole('switch', { name: 'Amount Includes Tax' })).toHaveCount(0);
  await form.getByRole('button', { name: 'Fee', exact: true }).click();
  await form.getByLabel(CHARGE_NAME_LABEL.Fee, { exact: true }).fill('Gift wrap');
  await form.getByLabel('Amount', { exact: true }).fill('2.00');
  await form.getByRole('group', { name: 'Tax class' }).getByRole('button', { name: 'Reduced DE', exact: true }).click();
  await form.getByRole('button', { name: 'Add to Cart', exact: true }).click();
  // The demo store excludes tax (per_rate_group_items / half_up). Mug 8.00 at Standard 19%. Service: 10% of the lines in the
  // store's mode, 8.00 → 0.80 net, at 19%. Gift wrap: 2.00 net at Reduced 7%, tax 0.14 exactly.
  // Standard tax (8.00 + 0.80) × 19% = 1.672 → 1.67; Reduced 0.14; tax 1.81. Total 8.00 + 0.80 + 2.00 + 1.81 = 12.61.
  const figures = { 'tax-Standard DE 19%': '€1.67', 'tax-Reduced DE 7%': '€0.14', tax: '€1.81', total: '€12.61' };
  for (const [id, text] of Object.entries({ ...figures, 'fee-0-amount': '€0.80', 'fee-1-amount': '€2.00' })) {
    await expect(cart.getByTestId(`cart-${id}`)).toHaveText(text);
  }
  await checkout(page);
  await page.getByTestId('tender-method-card-terminal').click();
  await takePayment(page);
  await page.getByTestId('tender-pane').getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  for (const [id, text] of Object.entries({ ...figures, 'fee-0': '€0.80', 'fee-1': '€2.00' })) {
    await expect(receipt.getByTestId(`receipt-${id}`)).toHaveText(text);
  }
});

test('a demo cashier picks a category, still scans a product from another, and switches the products to a table', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);

  // The till opens on the category tiles (1.5a): All products, then one per category.
  const categories = page.getByTestId('category-browse');
  const allProducts = page.getByTestId('category-tile-all');
  const coffee = categories.getByRole('button', { name: 'Coffee', exact: true });
  const crumb = page.getByTestId('category-crumb');
  await expect(categories.getByRole('button').first()).toHaveAttribute('data-testid', 'category-tile-all');
  await expect(categories.getByRole('button')).toHaveCount(new Set(CATALOGUE.map(p => p.category)).size + 1);

  await coffee.click();
  await expect(crumb).toContainText('Coffee');
  await expect(categories).toHaveCount(0);
  // The drill's TileStack on a product with variants adds product-tile-<name>-stack ids; a tile count leaves them out.
  const tiles = page.locator('[data-testid^="product-tile-"]:not([data-testid*="-stack"])');
  const mugTile = page.getByTestId('product-tile-Tally Fixture Mug');
  await expect(tiles).toHaveCount(CATALOGUE.filter(p => p.category === 'Coffee').length);
  await expect(page.getByTestId('product-tile-Espresso Beans')).toBeVisible();
  await expect(mugTile).toHaveCount(0);

  const search = page.getByPlaceholder('Search products');
  await search.fill('TALLY-MUG');
  await search.press('Enter');
  await expect(page.getByTestId('cart')).toContainText('Tally Fixture Mug');
  await expect(search).toHaveValue('');
  // A search typed inside a category leaves it (v2 use-browse-path.ts), so the cleared search is back on the tiles.
  await expect(categories).toBeVisible();

  await coffee.click();
  await expect(crumb).toContainText('Coffee');
  await wedgeScan(page, 'TALLY-MUG');
  await expect(page.getByTestId('cart-line-TALLY-MUG').getByTestId('quantity-popover-trigger')).toHaveText('2');
  await expect(crumb).toContainText('Coffee');
  await expect(tiles).toHaveCount(CATALOGUE.filter(p => p.category === 'Coffee').length);
  await expect(mugTile).toHaveCount(0);
  await expect(crumb).toContainText('Coffee');
  await page.getByTestId('category-crumb-root').click();
  await expect(crumb).toHaveCount(0);
  await allProducts.click();
  await expect(crumb).toContainText('All products');
  await expect(mugTile).toBeVisible();

  // TallyUI 4.0.0's catalogue toggle is one icon button offering the other view: on the table it offers the grid.
  const tableToggle = page.getByTestId('view-toggle-table');
  const gridToggle = page.getByTestId('view-toggle-grid');
  await tableToggle.click();
  await expect(gridToggle).toHaveAccessibleName('Switch to grid view');
  await expect(tableToggle).toHaveCount(0);
  await expect(tiles).toHaveCount(0);
  // The table renders its rows lazily, so check the first row by name rather than one further down.
  await expect(page.locator('[data-testid^="product-row-"]').filter({ hasText: 'Canvas Apron' })).toBeVisible();
  await gridToggle.click();
  await expect(mugTile).toBeVisible();
  expect(consoleErrors).toEqual([]);
});

test("the category tiles show each Vendure collection's featured image, and stay when the store refuses the read", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  // 1.5b: each demo collection features its category's picture (lib/demo/store.ts DEMO_COLLECTION_IMAGES).
  const categoryCount = new Set(CATALOGUE.map(p => p.category)).size;
  const browse = page.getByTestId('category-browse');
  const images = browse.locator('[data-testid^="category-tile-"][data-testid$="-image"]');
  await expect(images).toHaveCount(categoryCount);
  await expect(page.getByTestId('category-tile-cat1-image')).toBeVisible();
  await expect(page.getByTestId('category-tile-cat1-fallback')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('1.5b-category-tile-images-vendurepos.png') });

  // A refused re-read on Sync now keeps the images the first read gave.
  await page.evaluate(() => localStorage.setItem('vendurepos.demo.collections_refused', '1'));
  await page.getByTestId('sync-now').click();
  await expect.poll(() => page.evaluate(() => window.__demoCollectionsRefused ?? 0)).toBeGreaterThanOrEqual(1);
  await expect(page.getByTestId('category-tile-cat1-image')).toBeVisible();
  await expect(images).toHaveCount(categoryCount);

  await page.reload();
  await expectSignedIn(page);
  await expect.poll(() => page.evaluate(() => window.__demoCollectionsRefused ?? 0)).toBeGreaterThanOrEqual(1);
  await expect(browse.getByRole('button')).toHaveCount(categoryCount + 1);
  // 1.5e: the read refused, each tile keeps its collection's image from the connector's own sync.
  await expect(page.getByTestId('category-tile-cat1-image')).toBeVisible();
  await expect(images).toHaveCount(categoryCount);
  await expect(page.getByTestId('category-tile-cat1-fallback')).toHaveCount(0);
});

test('a category without a collection image takes a tint, and All products is filled (1.5d)', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.goto('/demo');
  await page.evaluate(() => localStorage.setItem('vendurepos.demo.collection_images_off', '1'));
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  // A tile with no picture shows its tint and no initial, as v2 (TallyUI 6.45.0 CategoryTile).
  await expect(page.getByTestId('category-tile-cat1-face')).toHaveClass(/(^|\s)bg-tile-tint-/);
  await expect(page.getByTestId('category-tile-cat1-image')).toHaveCount(0);
  await expect(page.getByTestId('category-tile-cat1-fallback')).toHaveCount(0);

  const browse = page.getByTestId('category-browse');
  const categoryCount = new Set(CATALOGUE.map(product => product.category)).size;
  await expect(browse.getByRole('button')).toHaveCount(categoryCount + 1);
  await expect(browse.locator('[data-testid^="category-tile-"][data-testid$="-image"]')).toHaveCount(0);
  const allFace = browse.getByTestId('category-tile-all-face');
  await expect(allFace).toHaveClass(/(^|\s)bg-primary(\s|$)/);
  await expect(allFace).not.toHaveClass(/bg-tile-tint-/);

  const tintClass = /\bbg-tile-tint-[0-5]\b/;
  const tints = new Set<string>();
  for (const id of ['cat1', 'cat2', 'cat3', 'cat4', 'cat5']) {
    const face = browse.getByTestId(`category-tile-${id}-face`);
    await expect(face).toHaveClass(tintClass);
    tints.add((await face.getAttribute('class'))!.match(tintClass)![0]);
  }
  expect(tints.size).toBe(5);

  const [allColor, ...categoryColors] = await Promise.all([
    allFace,
    ...['cat1', 'cat2', 'cat3', 'cat4', 'cat5'].map(id => browse.getByTestId(`category-tile-${id}-face`)),
  ].map(face => face.evaluate(element => getComputedStyle(element).backgroundColor)));
  for (const color of [allColor, ...categoryColors]) {
    expect(color).not.toBe('rgba(0, 0, 0, 0)');
  }
  expect(new Set(categoryColors).size).toBe(5);
  expect(categoryColors).not.toContain(allColor);

  // The demo-pairs size; the PNG is made docs/v2-parity/demo-pairs/01-category-tiles-vendurepos.webp (cwebp -q 80), beside 02-sell-empty-wcpos.webp.
  await page.setViewportSize({ width: 960, height: 600 });
  await page.screenshot({ path: test.info().outputPath('01-category-tiles-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  expect(consoleErrors).toEqual([]);
});

test("a collection whose picture the merchant removed shows its tint, not the connector's older picture (#757)", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.goto('/demo');
  await page.evaluate(() => localStorage.setItem('vendurepos.demo.collection_image_removed', '1'));
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  // A tile with no picture shows its tint and no initial, as v2 (TallyUI 6.45.0 CategoryTile).
  await expect(page.getByTestId('category-tile-cat1-face')).toHaveClass(/(^|\s)bg-tile-tint-/);
  await expect(page.getByTestId('category-tile-cat1-image')).toHaveCount(0);
  await expect(page.getByTestId('category-tile-cat1-fallback')).toHaveCount(0);
  await expect(page.getByTestId('category-tile-cat2-image')).toBeVisible();

  // The worker turns this into docs/v2-parity/demo-pairs/01b-category-tile-image-removed-vendurepos.webp, beside 02-sell-empty-wcpos.webp.
  await page.setViewportSize({ width: 960, height: 600 });
  await page.screenshot({ path: test.info().outputPath('01b-category-tile-image-removed-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
  expect(consoleErrors).toEqual([]);
});

test('a private Vendure collection is never a category the cashier browses, and its product still sells', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.goto('/demo');
  await page.evaluate(() => localStorage.setItem('vendurepos.demo.private_collection', '1'));
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await expect(page.getByTestId('category-tile-cat1-image')).toBeVisible();
  await expect(page.getByTestId('category-tile-cat5')).toHaveCount(0);
  await expect(page.getByTestId('category-tile-cat2')).toBeVisible();
  const images = page.getByTestId('category-browse').locator('[data-testid^="category-tile-"][data-testid$="-image"]');
  await expect(images).toHaveCount(new Set(CATALOGUE.map(product => product.category)).size - 1);

  await wedgeScan(page, 'TOTE');
  await expect(page.getByTestId('cart-line-TOTE')).toBeVisible();

  await openSettings(page, 'general');
  await page.getByTestId('category-browse-setting-chips').click();
  await page.getByTestId('settings-back').click();
  await expect(page.getByTestId('category-nav-cat1')).toBeVisible();
  await expect(page.getByTestId('category-nav-cat5')).toHaveCount(0);
  await page.getByTestId('products-open').click();
  await page.getByTestId('products-search').fill('TOTE');
  const toteVariantId = String(CATALOGUE.flatMap(product => product.variants).findIndex(variant => variant.sku === 'TOTE') + 1);
  const panel = page.getByTestId('products-panel');
  await expect(panel.getByTestId(`product-categories-${toteVariantId}`)).toHaveText('—');
  await panel.getByTestId('filter-chip-category').click();
  const picker = panel.getByTestId('products-category-picker');
  await expect(picker).not.toContainText('Gifts');
  await expect(picker).toContainText('Coffee');
  expect(consoleErrors).toEqual([]);
});

test("a private collection stays out of the category tiles when the next start's collections read fails (#668)", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.goto('/demo');
  await page.evaluate(() => localStorage.setItem('vendurepos.demo.private_collection', '1'));
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await expect(page.getByTestId('category-tile-cat1-image')).toBeVisible();
  await expect(page.getByTestId('category-tile-cat5')).toHaveCount(0);

  await page.evaluate(() => localStorage.setItem('vendurepos.demo.collections_refused', '1'));
  await page.reload();
  await expectSignedIn(page);
  await expect.poll(() => page.evaluate(() => window.__demoCollectionsRefused ?? 0)).toBeGreaterThanOrEqual(1);
  await expect(page.getByTestId('category-tile-cat1-image')).toBeVisible();
  const categoryCount = new Set(CATALOGUE.map(product => product.category)).size;
  await expect(page.getByTestId('category-browse').getByRole('button')).toHaveCount(categoryCount);
  await expect(page.getByTestId('category-tile-cat5')).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath('02h-categories-private-kept-vendurepos.png') });
  expect(consoleErrors).toEqual([]);
});

test("the catalogue's table view leaves a private collection out of the categories under the name (#667)", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.goto('/demo');
  await page.evaluate(() => localStorage.setItem('vendurepos.demo.private_collection', '1'));
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await expect(page.getByTestId('category-tile-cat1-image')).toBeVisible();
  await expect(page.getByTestId('category-tile-cat5')).toHaveCount(0);

  await page.getByTestId('view-toggle-table').click();
  const search = page.getByPlaceholder('Search products');
  const rows = page.locator('[data-testid^="product-row-"]');
  const tote = CATALOGUE.find(product => product.slug === 'tote-bag')!;
  await search.fill(tote.variants[0].sku);
  const toteRow = rows.filter({ hasText: tote.name });
  await expect(toteRow).toBeVisible();
  await expect(toteRow.getByTestId('pos-product-under-categories')).toHaveCount(0);
  await expect(toteRow).not.toContainText(tote.category);

  const biscuits = CATALOGUE.find(product => product.slug === 'chocolate-biscuits')!;
  await search.fill(biscuits.variants[0].sku);
  await expect(rows.filter({ hasText: biscuits.name }).getByTestId('pos-product-under-categories')).toContainText(biscuits.category);
  expect(consoleErrors).toEqual([]);
});

test("the till's table view shows v2's POS columns and sorts by price (1.9b)", async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('view-toggle-table').click();

  const catalogue = page.getByTestId('till-catalogue');
  await expect(catalogue.getByTestId('product-table-sort-name')).toContainText('Product Name');
  await expect(catalogue.getByTestId('product-table-sort-price')).toContainText('Price');
  for (const id of ['sku', 'barcode', 'type', 'stock', 'category']) await expect(catalogue.getByTestId(`product-table-sort-${id}`)).toHaveCount(0);

  const mug = CATALOGUE.find(product => product.variants[0].sku === 'TALLY-MUG')!;
  const search = catalogue.getByPlaceholder('Search products');
  const rows = catalogue.locator('[data-testid^="product-row-"]');
  await search.fill('TALLY-MUG');
  const mugRow = rows.filter({ hasText: mug.name });
  await expect(mugRow.getByTestId('pos-product-under-stock')).toContainText('In Stock (');
  await expect(mugRow.getByTestId('pos-product-under-categories')).toContainText(mug.category);

  await search.fill('');
  await catalogue.getByTestId('category-tile-all').click();
  await expect(rows.nth(1)).toBeVisible();
  const priceSort = catalogue.getByTestId('product-table-sort-price');
  await priceSort.click();
  await expect(catalogue.getByTestId('product-table-sort-price-asc')).toBeVisible();
  const price = async (row: Locator) => Number((await row.innerText()).match(/€(\d+\.\d{2})/)![1]);
  const firstFive = async () => Promise.all([0, 1, 2, 3, 4].map(n => price(rows.nth(n))));
  await expect(async () => { const prices = await firstFive(); expect(prices).toEqual([...prices].sort((a, b) => a - b)); }).toPass();
  await page.screenshot({ path: test.info().outputPath('02f-table-columns-vendurepos.png') });
  await priceSort.click();
  await expect(catalogue.getByTestId('product-table-sort-price-desc')).toBeVisible();
  await expect(async () => { const prices = await firstFive(); expect(prices).toEqual([...prices].sort((a, b) => b - a)); }).toPass();
  expect(consoleErrors).toEqual([]);
});

test('a scanned space does not press the focused table row (#798)', async ({ page }) => {
  const consoleErrors: string[] = [];
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()); });
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await page.getByTestId('view-toggle-table').click();

  const catalogue = page.getByTestId('till-catalogue');
  // The table renders its rows lazily, so find the mug by its SKU first.
  await catalogue.getByPlaceholder('Search products').fill('TALLY-MUG');
  const mugRow = catalogue.locator('[data-testid^="product-row-"]').filter({ hasText: 'Tally Fixture Mug' });
  await mugRow.click();
  const cart = page.getByTestId('cart');
  const mugLine = cart.getByTestId('cart-line-TALLY-MUG');
  await expect(mugLine.getByTestId('quantity-popover-trigger')).toHaveText('1');
  // The row itself keeps the focus, so a key that got past the scanner would press it (TallyUI's row Space handler
  // needs target === currentTarget): without this the test proves nothing.
  await expect.poll(() => mugRow.evaluate(row => row === document.activeElement)).toBe(true);

  await wedgeScan(page, 'NO SUCH CODE');
  await expect(page.getByTestId('scan-not-found')).toHaveText('No products match "NO SUCH CODE".');
  await expect(mugLine.getByTestId('quantity-popover-trigger')).toHaveText('1');
  await expect(cart.getByTestId('quantity-popover-trigger')).toHaveCount(1);
  expect(consoleErrors).toEqual([]);
});

test('Settings › General › Products turns the till table\'s SKU and Categories columns back on, kept for this till (1.9b)', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await openSettings(page, 'general');
  const skuColumn = page.getByTestId('catalogue-settings-column-sku');
  await expect(skuColumn).toHaveAttribute('aria-checked', 'false');
  await expect(page.getByTestId('catalogue-settings-under-name-stock')).toHaveAttribute('aria-checked', 'true');
  await skuColumn.click();
  await expect(skuColumn).toHaveAttribute('aria-checked', 'true');
  const categoryColumn = page.getByTestId('catalogue-settings-column-category');
  await expect(categoryColumn).toHaveAttribute('aria-checked', 'false');
  await categoryColumn.click();
  await expect(categoryColumn).toHaveAttribute('aria-checked', 'true');
  const underCategories = page.getByTestId('catalogue-settings-under-name-categories');
  await underCategories.click();
  await expect(underCategories).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('catalogue-settings-columns').scrollIntoViewIfNeeded();
  await page.screenshot({ path: test.info().outputPath('02f-table-columns-settings-vendurepos.png') });
  await page.getByTestId('settings-back').click();

  const catalogue = page.getByTestId('till-catalogue');
  const tableToggle = page.getByTestId('view-toggle-table');
  await tableToggle.click();
  const skuHeader = catalogue.getByTestId('product-table-sort-sku');
  await expect(skuHeader).toBeVisible();
  const categoryHeader = catalogue.getByTestId('product-table-sort-category');
  await expect(categoryHeader).toBeVisible();
  await expect(categoryHeader).toContainText('Categories');
  await catalogue.getByPlaceholder('Search products').fill('TALLY-MUG');
  const mugRow = catalogue.locator('[data-testid^="product-row-"]').filter({ hasText: 'Tally Fixture Mug' });
  await expect(mugRow).toContainText('TALLY-MUG');
  await expect(mugRow.getByTestId('pos-product-under-stock')).toBeVisible();
  await expect(mugRow.getByTestId('pos-product-under-categories')).toHaveCount(0);

  const rows = catalogue.locator('[data-testid^="product-row-"]');
  await catalogue.getByPlaceholder('Search products').fill('');
  await catalogue.getByTestId('category-tile-all').click();
  await categoryHeader.click();
  await expect(catalogue.getByTestId('product-table-sort-category-asc')).toBeVisible();
  await expect(async () => { await expect(rows.nth(0)).toContainText('Apparel'); }).toPass();
  await categoryHeader.click();
  await expect(catalogue.getByTestId('product-table-sort-category-desc')).toBeVisible();
  await expect(async () => { await expect(rows.nth(0)).toContainText('Stationery'); }).toPass();
  await catalogue.getByPlaceholder('Search products').fill('TALLY-MUG');

  await page.reload();
  await expectSignedIn(page);
  await expect(tableToggle.or(page.getByTestId('view-toggle-grid'))).toBeVisible();
  if (await tableToggle.isVisible()) await tableToggle.click();
  await catalogue.getByPlaceholder('Search products').fill('TALLY-MUG');
  await expect(skuHeader).toBeVisible();
  await expect(categoryHeader).toBeVisible();
  await expect(mugRow).toContainText('TALLY-MUG');
  await expect(mugRow.getByTestId('pos-product-under-stock')).toBeVisible();
  await expect(mugRow.getByTestId('pos-product-under-categories')).toHaveCount(0);
});

test('The till opens on v2\'s category tiles, with All products first and a search from the root', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  // openRegister leaves the tiles for All products, which is the catalogue's own state: a reload opens on the tiles.
  await page.reload();
  await expect(page.getByTestId('register-open-panel')).toBeVisible();
  const browse = page.getByTestId('category-browse');
  await expect(browse).toBeVisible();
  await expect(browse.getByRole('button').first()).toHaveAttribute('data-testid', 'category-tile-all');

  const search = page.getByPlaceholder('Search products');
  await search.fill('mug');
  await expect(page.getByTestId('product-tile-Tally Fixture Mug')).toBeVisible();
  await expect(browse).toHaveCount(0);
  await search.fill('');
  await expect(browse).toBeVisible();
  await expect(page.locator('[data-testid^="product-tile-"]:not([data-testid*="-stack"])')).toHaveCount(0);
});

test('the grid foot shows "Showing n of N" once, as v2: n follows the search and filters, N is the whole catalogue', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  // Reduced motion stills TallyUI's category deal, so the shot shows the tiles, not the deal in flight.
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  const count = page.getByTestId('category-browse-footer');
  await expect(count).toHaveText(new RegExp(`^Showing \\d+ of ${CATALOGUE.length}$`));
  // TallyUI's Catalogue draws v2's footer tally; the app draws no second count under it (#1204).
  await expect(page.getByText(/^Showing \d+ of \d+$/)).toHaveCount(1);
  await page.screenshot({ path: test.info().outputPath('02b-sell-showing-count-vendurepos.png') });

  await page.getByTestId('filter-chip-inStock').click();
  await expect(count).toHaveText(`Showing ${CATALOGUE.length} of ${CATALOGUE.length}`);
  const search = page.getByPlaceholder('Search products');
  await search.fill('Tally Fixture Mug');
  await expect(count).toHaveText(`Showing 1 of ${CATALOGUE.length}`);
  await search.fill('');
  // A search typed inside All products leaves it, as v2, so the cleared search lands on the category root's tally.
  await expect(count).toHaveText(/^\d+ categories · \d+ products$/);
});

test('the product search waits for a pause in typing before it filters, as v2 (1.10)', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  const count = page.getByTestId('category-browse-footer');
  const fullCount = `Showing ${CATALOGUE.length} of ${CATALOGUE.length}`;
  const search = page.getByPlaceholder('Search products');
  await page.getByTestId('filter-chip-inStock').click();
  await expect(count).toHaveText(fullCount);

  const countAfter100Ms = await page.evaluate(async () => {
    const input = document.querySelector<HTMLInputElement>('input[placeholder="Search products"]')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'Tally Fixture Mug');
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(resolve => window.setTimeout(resolve, 100));
    return document.querySelector('[data-testid="category-browse-footer"]')!.textContent;
  });
  // Typing leaves All products at once; until the search lands, the tally is the category root's, never the filtered count.
  expect(countAfter100Ms).toMatch(/^\d+ categories · \d+ products$/);
  await expect(count).toHaveText(`Showing 1 of ${CATALOGUE.length}`);
  await search.fill('');
  await expect(count).toHaveText(/^\d+ categories · \d+ products$/);
});

test('A product with variants opens its variant tiles in place, with option chips and the product as Back', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  // At 960x600 All products doesn't mount the T-shirt's tile, so the search finds it; its stack is v2's variants cue.
  const search = page.getByPlaceholder('Search products');
  const tee = page.getByTestId('product-tile-Tally T-Shirt');
  await search.fill('T-Shirt');
  await expect(page.getByTestId('product-tile-Tally T-Shirt-stack')).toBeVisible();
  await tee.click();
  const crumb = page.getByTestId('products-breadcrumb');
  await expect(crumb).toContainText('Tally T-Shirt');
  await expect(page.getByTestId('variations-parent-tile')).toBeVisible();
  const chips = page.locator('[data-testid^="variation-tile-"][data-testid$="-chips"]');
  await expect(chips).toHaveCount(6);
  // The M White tile, found by its chips.
  const mWhiteChips = chips.filter({ has: page.getByText('M', { exact: true }) })
    .filter({ has: page.getByText('White', { exact: true }) });
  await expect(mWhiteChips).toHaveCount(1);
  const mWhite = page.getByTestId((await mWhiteChips.getAttribute('data-testid'))!.replace(/-chips$/, ''));
  await expect(mWhite).toBeVisible();
  await mWhite.click();
  const line = page.getByTestId('cart').getByTestId('cart-line-TEE-M-WHT');
  await expect(line).toBeVisible();
  // CHECKLIST 2.5: the variant's attributes show under the line's name, as in v2 ("Size: M · Colour: White", U+00B7).
  await expect(line).toContainText('Size: M · Colour: White');
  // CHECKLIST 2.5c: TallyUI 6.16.0+ drops the product name the variant title repeats ("Tally T-Shirt · M White").
  await expect(line).toContainText('Tally T-Shirt · M White');
  await expect(line).not.toContainText('Tally T-Shirt · Tally T-Shirt');
  await page.screenshot({ path: test.info().outputPath('04m-cart-variant-attributes-vendurepos.png') });
  // Picking a variant leaves the drill open, so the same tile adds again.
  await expect(crumb).toBeVisible();
  await mWhite.click();
  await expect(line.getByTestId('quantity-popover-trigger')).toHaveText('2');

  await page.getByTestId('variations-parent-tile').click();
  await expect(crumb).toHaveCount(0);
  await expect(tee).toBeVisible();
  await search.fill('');
  await search.fill('T-Shirt');
  await expect(tee).toBeVisible();
});

test('a demo cashier keeps two sales open as tabs under the cart and switches between them', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  await expect(page.getByTestId('open-sale-tabs')).toBeVisible();
  await expect(page.getByTestId('new-sale-tab-label')).toHaveText('New');

  await (await productTile(page, 'Tally Fixture Mug')).click();
  const mugTab = page.getByRole('tab', { name: /Tally Fixture Mug/ });
  await expect(mugTab).toBeVisible();
  await expect(mugTab).toHaveAttribute('aria-selected', 'true');

  await page.getByTestId('new-sale-tab').click();
  await expect(page.getByTestId('cart-line-TALLY-MUG')).toHaveCount(0);
  await expect(mugTab).toHaveAttribute('aria-selected', 'false');

  await page.getByTestId('product-tile-Filter Coffee').click();
  await expect(page.getByTestId('cart-line-FIL-500')).toBeVisible();
  const coffeeTab = page.getByRole('tab', { name: /Filter Coffee/ });
  await expect(coffeeTab).toHaveAttribute('aria-selected', 'true');

  await mugTab.click();
  await expect(page.getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expect(page.getByTestId('cart-line-FIL-500')).toHaveCount(0);
  await expect(coffeeTab).toHaveAttribute('aria-selected', 'false');
});

test('Settings › General puts the open orders at the top or the foot of the cart', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  const tabsOnTop = async () => {
    const tabs = await page.getByTestId('open-sale-tabs').boundingBox();
    const customer = await page.getByTestId('customer-row').boundingBox();
    return tabs && customer ? tabs.y < customer.y : null;
  };
  await expect.poll(tabsOnTop).toBe(false);
  await openSettings(page, 'general');
  await expect(page.getByTestId('open-orders-bottom')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('open-orders-top').click();
  await expect(page.getByTestId('open-orders-top')).toHaveAttribute('aria-pressed', 'true');
  await page.getByTestId('settings-back').click();
  await expect.poll(tabsOnTop).toBe(true);
  await openSettings(page, 'general');
  await page.getByTestId('open-orders-bottom').click();
  await page.getByTestId('settings-back').click();
  await expect.poll(tabsOnTop).toBe(false);
});

test("the In Stock pill is on by default, hides the shelf's sold-out products and shows them when tapped off", async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openAllProducts(page);
  const pill = page.getByTestId('filter-chip-inStock');
  const carafe = page.getByTestId('product-tile-Glass Carafe');
  await expect(pill).toHaveAttribute('aria-pressed', 'true');
  // The demo seed gives the carafe 0 on the shop floor.
  await expect(carafe).toHaveCount(0);
  await expect(page.getByTestId('product-tile-Tally Fixture Mug')).toBeVisible();

  await pill.click();
  await expect(pill).toHaveAttribute('aria-pressed', 'false');
  await expect(carafe).toBeVisible();
  await expect(carafe).toContainText('Out of Stock');

  await pill.click();
  await expect(carafe).toHaveCount(0);
});

test('Settings › Products shows out-of-stock products: the In Stock pill starts off and follows the setting', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openAllProducts(page);
  const toggle = page.getByTestId('show-out-of-stock-toggle');
  const pill = page.getByTestId('filter-chip-inStock');
  const carafe = page.getByTestId('product-tile-Glass Carafe');
  await page.getByTestId('settings-open').click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'true');
  await page.getByTestId('settings-back').click();
  await expect(pill).toHaveAttribute('aria-pressed', 'false');
  await expect(carafe).toBeVisible();
  await page.getByTestId('settings-open').click();
  await toggle.click();
  await expect(toggle).toHaveAttribute('aria-checked', 'false');
  await page.getByTestId('settings-back').click();
  await expect(pill).toHaveAttribute('aria-pressed', 'true');
  await expect(carafe).toHaveCount(0);
});

test('the demo build has no customer display: /display lands on /', async ({ page }) => {
  // app/display.tsx redirects to /, which sends a signed-out demo visitor on to /demo (Front desk ruling 3, 2026-11-18).
  await page.goto('/display?store=https://store.example.com');
  await expect(page).toHaveURL(/\/demo$/);
  await expect(page.getByTestId('demo-enter')).toBeVisible();
  await expect(page.getByTestId('display-store-url')).toHaveCount(0);
});

test('the header bar names the till\'s register once the store lists more than one, as v2\'s "Store · Register"', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await expect(page.getByTestId('register-bar-name')).toHaveText('VendurePOS');
  await openRegister(page);
  const drawer = await page.evaluate(() => localStorage.getItem('vendurepos.bound_register_id')!);
  await expect(page.getByTestId('register-bar-name')).toHaveText(`VendurePOS · Register ${drawer.slice(0, 8)}`);
});

test("the cart header's settings button opens Settings › General at the Cart card, as v2's cart settings (04h)", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await expect(page.getByTestId('cart-settings-open')).toHaveAttribute('aria-label', 'Cart settings');
  await page.getByTestId('cart-settings-open').click();
  await expect(page.getByTestId('settings-section-general')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('settings-cart-card')).toBeInViewport();
  await expect(page.getByTestId('cart-side')).toBeVisible();
  // The rail's Settings still opens at the top of General: the Cart card is below the fold at this size.
  await page.getByTestId('settings-open').click();
  await expect(page.getByTestId('settings-cart-card')).toHaveCount(0);
  await page.getByTestId('settings-open').click();
  await expect(page.getByTestId('settings-section-general')).toHaveAttribute('aria-selected', 'true');
  // The jump runs from the card's onLayout, which react-native-web delivers a frame after paint: let two frames pass first.
  await expect(page.getByTestId('settings-cart-card')).toBeVisible();
  await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByTestId('language-en')).toBeInViewport();
  await expect(page.getByTestId('settings-cart-card')).not.toBeInViewport();
});

test("the product pane's settings button opens Settings › General at the Products card, as v2's product settings (02f)", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  await expect(page.getByTestId('product-settings-open')).toHaveAttribute('aria-label', 'Product settings');
  // v2's search-row placement (CHECKLIST 1.xs): the button's centre sits within the search field's height.
  const settingsBox = (await page.getByTestId('product-settings-open').boundingBox())!;
  const searchBox = (await page.getByTestId('catalogue-search').boundingBox())!;
  expect(settingsBox.y + settingsBox.height / 2).toBeGreaterThanOrEqual(searchBox.y);
  expect(settingsBox.y + settingsBox.height / 2).toBeLessThanOrEqual(searchBox.y + searchBox.height);
  await page.screenshot({ path: test.info().outputPath('02f-product-settings-entry-vendurepos.png') });
  await page.getByTestId('product-settings-open').click();
  await expect(page.getByTestId('settings-section-general')).toHaveAttribute('aria-selected', 'true');
  await expect(page.getByTestId('catalogue-settings')).toBeInViewport();
  // Scrolled to Products: the Language card above it has left the top of the panel.
  await expect(page.getByTestId('language-en')).not.toBeInViewport();
});

test("v2's sale shortcuts act on the demo till: Alt+F search, Alt+D discount, Alt+P checkout, Alt+N new cart, Alt+V void", async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);

  const search = page.getByPlaceholder('Search products');
  await expect(search).not.toBeFocused();
  await page.keyboard.press('Alt+KeyF');
  await expect(search).toBeFocused();
  await page.screenshot({ path: test.info().outputPath('21a-shortcut-search-focus-vendurepos.png') });

  const cart = page.getByTestId('cart');
  const mug = cart.getByTestId('cart-line-TALLY-MUG');
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await expect(mug).toBeVisible();
  // The tile click took focus; put it back in the search field so Alt+D acts from inside it (app#589).
  await search.focus();
  await expect(search).toBeFocused();
  await page.keyboard.press('Alt+KeyD');
  const discount = page.getByTestId('add-discount-sheet');
  await expect(discount).toBeVisible();
  await expect(discount.getByTestId('discount-amount-input')).toBeFocused();
  await discount.getByRole('button', { name: 'Cancel' }).click();
  await expect(discount).toHaveCount(0);
  await expect(cart.getByTestId('order-discount')).toBeVisible();

  const tender = page.getByTestId('tender-pane');
  await page.keyboard.press('Alt+KeyP');
  await expect(tender).toBeVisible();
  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(tender).toHaveCount(0);

  const mugTab = page.getByRole('tab', { name: /Tally Fixture Mug/ });
  await page.keyboard.press('Alt+KeyN');
  await expect(mug).toHaveCount(0);
  await expect(mugTab).toHaveAttribute('aria-selected', 'false');
  await mugTab.click();
  await expect(mug).toBeVisible();
  // TallyUI 6.44.0: closeSale() refuses with "This sale is being saved" while the switch's draft move is in flight,
  // and the line renders before the move ends; press again, as a cashier would after that message.
  await expect(async () => {
    await page.keyboard.press('Alt+KeyV');
    await expect(mug).toHaveCount(0, { timeout: 1_000 });
  }).toPass({ timeout: 10_000 });
  await expect(mugTab).toHaveCount(0);
});

test('no shortcut acts during a tender: TenderPane blocks them, so Alt+P, Alt+F, Alt+N and Alt+V change nothing', async ({ page }) => {
  await page.setViewportSize({ width: 960, height: 600 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  // Before the register opens, the open-register card stands where Checkout is, so Alt+P starts no tender.
  await openAllProducts(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await expect(page.getByTestId('open-register-amount')).toBeVisible();
  await page.keyboard.press('Alt+KeyP');
  await expect(page.getByTestId('tender-pane')).toHaveCount(0);
  await openRegister(page);
  // The refusal a wrongly enabled Alt+P would show is async and stays until the next checkout: check it once the register is open.
  await expect(page.getByTestId('cart').getByText(OPEN_REGISTER_TEXT)).toHaveCount(0);
  await page.keyboard.press('Alt+KeyP');
  const tender = page.getByTestId('tender-pane');
  await expect(tender).toBeVisible();

  await page.keyboard.press('Alt+KeyF');
  await expect(page.getByPlaceholder('Search products')).not.toBeFocused();
  await page.keyboard.press('Alt+KeyV');
  await page.keyboard.press('Alt+KeyN');
  await expect(tender).toBeVisible();
  const mug = page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG');
  await expect(mug).toBeVisible();
  await page.keyboard.press('Alt+KeyP');
  await expect(tender).toHaveCount(1);
  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(tender).toHaveCount(0);
  await expect(mug).toBeVisible();
});

test('narrow, the hidden cart takes no shortcut: Alt+P, Alt+D and Alt+V act only once its tab is open', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByTestId('tab-cart').click();
  await openRegister(page);
  await page.getByTestId('tab-products').click();
  await page.getByRole('searchbox').fill('Mug');
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await page.getByRole('searchbox').blur();
  await page.keyboard.press('Alt+KeyP');
  await page.keyboard.press('Alt+KeyD');
  await page.keyboard.press('Alt+KeyV');
  await page.getByTestId('tab-cart').click();
  const cart = page.getByTestId('cart');
  const mug = cart.getByTestId('cart-line-TALLY-MUG');
  const discount = page.getByTestId('add-discount-sheet');
  await expect(mug).toBeVisible();
  await expect(discount).toHaveCount(0);
  await expect(page.getByTestId('tender-pane')).toHaveCount(0);
  // On the Cart tab the same chords act: Alt+D opens the form, and by then a hidden Alt+P or Alt+V would have shown.
  await page.keyboard.press('Alt+KeyD');
  await expect(discount).toBeVisible();
  await expect(page.getByTestId('tender-pane')).toHaveCount(0);
  await expect(mug).toBeVisible();
});

test("Alt+/ opens v2's keyboard-shortcut sheet: every chord listed, the ones that cannot act greyed, a row runs its chord", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  // The search field takes focus on sign-in, and a chord acts from it (app#589: TallyUI 6.5.0 listens in the capture phase).
  const search = page.getByPlaceholder('Search products');

  const sheet = page.getByTestId('shortcut-help-sheet');
  const row = (id: string) => page.getByTestId(`shortcut-help-sheet-${id}`);
  await expect(search).toBeFocused();
  await page.keyboard.press('Alt+Slash');
  await expect(sheet).toBeVisible();
  await expect(sheet).toContainText('Keyboard shortcuts');
  const labels: [string, string][] = [
    ['sale.search', 'Search products'], ['sale.checkout', 'Checkout'], ['cart.new', 'New cart'],
    ['cart.prev', 'Previous cart'], ['cart.next', 'Next cart'], ['cart.discount', 'Add discount'],
    ['cart.void', 'Void order'], ['shortcuts.help', 'Keyboard shortcuts'],
  ];
  for (const [id, label] of labels) await expect(row(id)).toContainText(label);
  // An empty cart before the register opens: search acts, checkout, discount and void cannot (v2 greys them too), and the sheet's own row is inert.
  await expect(row('sale.search')).not.toHaveAttribute('aria-disabled', 'true');
  await expect(row('sale.checkout')).toHaveAttribute('aria-disabled', 'true');
  await expect(row('cart.discount')).toHaveAttribute('aria-disabled', 'true');
  await expect(row('cart.void')).toHaveAttribute('aria-disabled', 'true');
  await expect(row('shortcuts.help')).toHaveAttribute('aria-disabled', 'true');
  await page.screenshot({ path: test.info().outputPath('21b-shortcut-help-vendurepos.png') });

  await row('sale.search').click();
  await expect(sheet).toHaveCount(0);
  await expect(search).toBeFocused();
  await search.blur();

  // With the register open and a line in the cart, Checkout is live in the sheet, and its row starts the tender.
  await openRegister(page);
  await openAllProducts(page);
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await expect(page.getByTestId('cart').getByTestId('cart-line-TALLY-MUG')).toBeVisible();
  await page.keyboard.press('Alt+Slash');
  await expect(row('sale.checkout')).not.toHaveAttribute('aria-disabled', 'true');
  await expect(row('cart.void')).not.toHaveAttribute('aria-disabled', 'true');
  await row('sale.checkout').click();
  const tender = page.getByTestId('tender-pane');
  await expect(tender).toBeVisible();
  await expect(sheet).toHaveCount(0);

  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expect(page.locator('input:focus, textarea:focus')).toHaveCount(0);
  // The tender blocks every chord, Alt+/ too: after Back, which takes far longer than the sheet takes to open, still no sheet.
  await page.keyboard.press('Alt+Slash');
  await tender.getByRole('button', { name: 'Back', exact: true }).click();
  await expect(tender).toHaveCount(0);
  await expect(sheet).toHaveCount(0);
});

test('Settings › General Language keeps the choice across a reload', async ({ page }) => {
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openSettings(page, 'general');
  const english = page.getByTestId('language-en');
  await expect(english).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.ui.language'))).toBeNull();

  await english.click();
  expect(await page.evaluate(() => localStorage.getItem('vendurepos.ui.language'))).toBeNull();
  await expect(english).toHaveAttribute('aria-pressed', 'true');

  await page.evaluate(() => localStorage.setItem('vendurepos.ui.language', 'en'));
  await page.reload();
  await openSettings(page, 'general');
  await expect(english).toHaveAttribute('aria-pressed', 'true');

  await page.evaluate(() => localStorage.setItem('vendurepos.ui.language', 'xx'));
  await page.reload();
  await openSettings(page, 'general');
  await expect(english).toHaveAttribute('aria-pressed', 'true');
  await expect(page.getByTestId('language-help')).toBeVisible();
  await page.getByTestId('language').scrollIntoViewIfNeeded();
  // The demo-pairs size; the PNG is made docs/v2-parity/demo-pairs/11-settings-language-vendurepos.webp (cwebp -q 80).
  await page.setViewportSize({ width: 960, height: 600 });
  await page.mouse.move(480, 0);
  await page.screenshot({ path: test.info().outputPath('11-settings-language-vendurepos.png') });
  await page.setViewportSize(devices['Desktop Chrome'].viewport);
});

test.describe('on an en-GB device', () => {
  test.use({ locale: 'en-GB' });

  test("TallyUI's own times follow the till's date locale, not bare en (#897, TallyUI 6.45.0 useIntlLocale)", async ({ page }) => {
    await page.goto('/demo');
    await page.getByTestId('demo-enter').click();
    await expectSignedIn(page);
    await openRegister(page);

    await (await productTile(page, 'Tally Fixture Mug')).click();
    await page.getByTestId('parked-open').click();
    await parkSale(page);
    await expect(page.getByTestId('parked-open')).toHaveText('Parked (1)');

    await page.getByTestId('parked-open').click();
    await expect(page.getByTestId('parked-sales')).toBeVisible();
    const row = page.getByTestId('parked-sales').getByTestId(/^parked-row-/);
    await expect(row).toHaveCount(1);
    // ParkedSales formats the time with the I18nProvider's locale: en-GB reads "18:02" (or "9:05", no leading zero); bare en would be "6:02 PM".
    await expect(row).toContainText(/\d{1,2}:\d{2}/);
    await expect(row).not.toContainText(/\b[AP]M/);
  });
});

/** The later chunk (components/later-screens.ts): the till, Settings and the display page, fetched after the first screen. */
const LATER_CHUNK = /\/_expo\/static\/js\/web\/later-screens-[^/]*\.js$/;

test("the first screen does not wait for the till's code", async ({ page }) => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  await page.route(LATER_CHUNK, async (route) => { await gate; await route.continue(); });
  const asked = page.waitForRequest(LATER_CHUNK);
  await page.goto('/demo');
  await expect(page.getByTestId('demo-enter')).toBeVisible();
  await asked;
  await page.getByTestId('demo-enter').click();
  await expect(page.getByTestId('later-screen-loading')).toHaveText(APP_EN['vendurepos.later_screen.loading']);
  await expect(page.getByTestId('register-bar-cashier')).toHaveCount(0);
  release();
  await expectSignedIn(page);
  await expect(page.getByTestId('later-screen-loading')).toHaveCount(0);
});

test('once the first screen has loaded, the till sells, prints, refunds, reports and opens Settings with every script request cut', async ({ page }) => {
  const loaded = page.waitForResponse(LATER_CHUNK);
  await page.goto('/demo');
  expect(await (await loaded).finished()).toBeNull();
  const cut: string[] = [];
  await page.route('**/_expo/static/js/**', (route) => { cut.push(route.request().url()); return route.abort(); });

  await page.getByTestId('demo-enter').click();
  await expectSignedIn(page);
  await openRegister(page);
  // One mug, €8.00 + 19 % = €9.52, paid in cash.
  await (await productTile(page, 'Tally Fixture Mug')).click();
  await checkout(page);
  const tender = page.getByTestId('tender-pane');
  await expectBalanceAsEntry(page, '€9.52');
  await typeAmount(page, '9.52');
  await takePayment(page);
  await tender.getByTestId('tender-complete').click();
  const receipt = page.getByTestId('receipt');
  await expect(receipt.getByTestId('receipt-total')).toHaveText('€9.52');
  await recordPrints(page);
  await receipt.getByTestId('receipt-print').click();
  await page.getByTestId('receipt-print-button').click();
  await expect.poll(() => page.evaluate(() => window.printCalls)).toBe(1);
  expect(await page.evaluate(() => window.printedHtml.at(-1))).toContain('Tally Fixture Mug');
  await receipt.getByTestId('new-sale').click();

  await page.getByTestId('orders-open').click();
  await chooseTillOrders(page);
  const panel = page.getByTestId('orders-panel');
  await expect(panel.getByText(/· Synced$/)).toHaveCount(1);
  await panel.getByTestId(/^order-open-/).first().click();
  const sheet = page.getByTestId('refund-sheet');
  await sheet.getByTestId('refund-start').click();
  await sheet.getByTestId(/^refund-qty-/).first().fill('1');
  await sheet.getByTestId('refund-reason').fill('Damaged');
  await expect(sheet.getByTestId('refund-total')).toHaveText('Refund €9.52');
  await sheet.getByTestId('refund-submit').click();
  await expect(sheet.getByTestId('refund-message')).toHaveText('Refunded €9.52 to the original payment.');

  await page.getByTestId('reports-open').click();
  await expect(page.getByTestId('reports-panel')).toBeVisible();
  await expect(page.getByTestId('hero-total')).toContainText('€');
  await openSettings(page, 'printing');
  await expect(page.getByTestId('settings-section-printing')).toHaveAttribute('aria-selected', 'true');
  expect(cut).toEqual([]);
});

test('a till whose code could not load says so and loads it when the connection is back', async ({ page }) => {
  await page.route(LATER_CHUNK, (route) => route.abort());
  await page.goto('/demo');
  await page.getByTestId('demo-enter').click();
  await expect(page.getByTestId('later-screen-failed')).toHaveText(APP_EN['vendurepos.later_screen.failed']);
  await expect(page.getByTestId('later-screen-reload')).toBeVisible();
  // Lost if the page reloads: the till must open in this same page.
  await page.evaluate(() => { document.documentElement.dataset.samePage = 'yes'; });
  await page.unroute(LATER_CHUNK);
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  await expectSignedIn(page);
  await expect(page.locator('html')).toHaveAttribute('data-same-page', 'yes');
});
