import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildReceiptData, createOrderBuilder, DEFAULT_RECEIPT_TEMPLATES, encodeThermalTemplate, PAPER_COLUMNS, printerCommands, receiptTemplateData, type DrawReceipt, type PrinterProfile, type ReceiptData } from '@tallyui/pos';
import { receiptDate } from './receipt-date';
import type { AppT } from './app-strings';
import { directPrinter, printedOn, printFailed, printFailedAfterClose, printReceiptTo, printTestTo, thermalReceiptBytes } from './receipt-printer';
import { englishT } from './__fixtures__/app-t-en';

// Node cannot draw: a solid black picture stands for the browser's drawing. The rest of the package is real.
const drawer = vi.hoisted(() => vi.fn<DrawReceipt>());
vi.mock('@tallyui/pos', async (original) => ({ ...await original<typeof import('@tallyui/pos')>(), createBrowserReceiptDrawer: () => drawer }));

const LOCALE = 'en-GB';

// TEST-NET-1: never a real printer. The sinks read globalThis.fetch per request, so a stubbed fetch catches every job.
const epson: PrinterProfile = { id: 'front', name: 'Front counter', connectionType: 'network', vendor: 'epson', address: '192.0.2.10', port: 9100, columns: 42 };
const star: PrinterProfile = { ...epson, id: 'back', name: 'Back office', vendor: 'star' };
const receipt = {
  schemaVersion: '1.4.0',
  software: { name: 'VendurePOS', plugin_version: '', app_version: '', app_build: '', platform: 'web' },
  register: { id: '', name: '' },
  fiscal: { document_type: 'sale', is_reprint: false, reprint_count: 0, qr_payload: '' },
  header: { storeName: 'Demo store', orderNumber: 'DEMO-1', date: '2026-11-22T10:00:00.000Z' },
  lineItems: [{ name: 'Tally Fixture Mug', sku: 'TALLY-MUG', quantity: 1, unitPriceMinor: 952, lineTotalMinor: 952, displayAmountMinor: 952, displayDiscounts: [] }],
  fees: [], shipping: [], discounts: [], orderDiscountMinor: 0,
  totals: { taxInclusive: true, subtotalMinor: 952, discountMinor: 0, taxLines: [], taxMinor: 0, totalMinor: 952 },
  payments: [{ method: 'cash', amountMinor: 1000 }], changeDueMinor: 48, footer: {}, currency: 'EUR',
} satisfies ReceiptData;

const EPOS_OK = '<response success="true" code="" status="251658262" battery="0" />';
let fetchMock: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchMock = vi.fn(async () => new Response(EPOS_OK, { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  drawer.mockReset().mockImplementation(async (_html, { widthDots }) => (
    { width: widthDots, height: 8, data: new Uint8Array(widthDots * 8 * 4).map((_, i) => i % 4 === 3 ? 255 : 0) }));
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

// ePOS-Print carries the ESC/POS bytes as hex in <command>.
const hex = (text: string) => Buffer.from(text, 'latin1').toString('hex');

function onlyRequest(): { url: URL; init: RequestInit } {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url: new URL(url), init };
}

it('finds no direct printer for unsupported connections or missing network addresses', () => {
  expect(directPrinter([])).toBeNull();
  expect(directPrinter([
    { id: 'usb', name: 'USB', connectionType: 'usb', address: '/dev/usb/lp0' },
    { id: 'bt', name: 'BT', connectionType: 'bluetooth', vendor: 'epson', address: '00:11:22:33:44:55' },
    { ...epson, id: 'generic', vendor: 'generic' },
    { ...epson, id: 'no-address', address: undefined },
  ])).toBeNull();
});

it('takes the Epson network printer, and a default Star printer ahead of it', () => {
  expect(directPrinter([epson])).toBe(epson);
  const defaultStar = { ...star, isDefault: true };
  expect(directPrinter([epson, defaultStar])).toBe(defaultStar);
});

it('prints through the dialog when the thermal templates are routed there', () => {
  expect(directPrinter([epson], { 'thermal-80mm': 'system' })).toBeNull();
});

it('posts a receipt to the Epson printer over ePOS-Print', async () => {
  expect(await printReceiptTo(epson, receipt, englishT, LOCALE)).toBeNull();
  const { url, init } = onlyRequest();
  expect(url.hostname).toBe('192.0.2.10');
  expect(url.pathname).toBe('/cgi-bin/epos/service.cgi');
  expect(init.method).toBe('POST');
});

it('posts a receipt to the Star printer over WebPRNT', async () => {
  fetchMock.mockImplementation(async () => new Response('<Status>Normal</Status>', { status: 200 }));
  expect(await printReceiptTo(star, receipt, englishT, LOCALE)).toBeNull();
  const { url, init } = onlyRequest();
  expect(url.hostname).toBe('192.0.2.10');
  expect(url.pathname).toBe('/StarWebPRNT/SendMessage');
  expect(init.method).toBe('POST');
});

it("prints TallyUI's 80 mm thermal body on an 80 mm printer", async () => {
  expect(await printReceiptTo(epson, receipt, englishT, LOCALE)).toBeNull();
  const expected = encodeThermalTemplate(DEFAULT_RECEIPT_TEMPLATES['80mm'], receiptTemplateData(receipt, { escposCodePage: 'cp437', formatDate: (iso: string) => receiptDate(iso, LOCALE) }), { columns: 42 });
  expect(String(onlyRequest().init.body)).toContain(Buffer.from(expected).toString('hex'));
});

it("prints TallyUI's 58 mm thermal body on a 58 mm printer", async () => {
  expect(await printReceiptTo({ ...epson, columns: 32 }, receipt, englishT, LOCALE)).toBeNull();
  const expected = encodeThermalTemplate(DEFAULT_RECEIPT_TEMPLATES['58mm'], receiptTemplateData(receipt, { escposCodePage: 'cp437', formatDate: (iso: string) => receiptDate(iso, LOCALE) }), { columns: 32 });
  expect(String(onlyRequest().init.body)).toContain(Buffer.from(expected).toString('hex'));
});

for (const [paper, columns] of [['80mm', 42], ['58mm', 32]] as const) {
  const profile = { ...epson, columns };

  it(paper + ' produces the clean receipt bytes for forbidden characters and lone surrogates', () => {
    const data = (bad: string) => ({
      ...receipt, header: { ...receipt.header, storeName: 'Demo' + bad + ' store' },
      lineItems: [{ ...receipt.lineItems[0], name: 'Mu' + bad + 'g', sku: 'A' + bad + '1',
        attributes: { ['Si' + bad + 'ze']: 'La' + bad + 'rge' },
        displayDiscounts: [{ label: 'Pro' + bad + 'mo', amountMinor: 10 }] }],
      fees: [{ name: 'Ba' + bad + 'g', amountMinor: 10 }],
      payments: [{ ...receipt.payments[0], reference: 'pi_' + bad + '123' }],
      footer: { note: 'Gift' + bad + 'wrap' },
    });
    const clean = thermalReceiptBytes(profile, data(''), LOCALE);
    expect(thermalReceiptBytes(profile, data('\u000b'), LOCALE)).toEqual(clean);
    expect(thermalReceiptBytes(profile, data('\ud800'), LOCALE)).toEqual(clean);
  });

  it(paper + ' keeps the original bytes for valid Unicode and whitespace', () => {
    const data = { ...receipt, footer: { note: 'Gift\té\n漢😀wrap' } };
    const expected = encodeThermalTemplate(DEFAULT_RECEIPT_TEMPLATES[paper], receiptTemplateData(data, {
      escposCodePage: 'cp437', formatDate: (iso) => receiptDate(iso, LOCALE),
    }), { columns });
    expect(thermalReceiptBytes(profile, data, LOCALE)).toEqual(expected);
  });
}

it('defaults to Star Line receipt bytes for Star and ESC/POS for Epson', () => {
  const bytes = thermalReceiptBytes(star, receipt, LOCALE);
  expect(bytes).toEqual(thermalReceiptBytes({ ...star, language: 'star-line' }, receipt, LOCALE));
  expect(bytes).not.toEqual(thermalReceiptBytes({ ...star, language: 'esc-pos' }, receipt, LOCALE));
  expect(thermalReceiptBytes(epson, receipt, LOCALE)).toEqual(thermalReceiptBytes({ ...epson, language: 'esc-pos' }, receipt, LOCALE));
});

it('encodes the thermal receipt in the profile printer language (#891)', () => {
  const bytes = thermalReceiptBytes({ ...star, language: 'star-prnt' }, receipt, LOCALE);
  const template = DEFAULT_RECEIPT_TEMPLATES['80mm'];
  const data = receiptTemplateData(receipt, { escposCodePage: 'cp437', formatDate: (iso) => receiptDate(iso, LOCALE) });
  const options = { columns: 42, codePage: undefined, cut: true, openDrawer: false, drawerConnector: 'pin2' } as const;
  expect(bytes).toEqual(encodeThermalTemplate(template, data, { ...options, language: 'star-prnt' }));
  expect(bytes).not.toEqual(encodeThermalTemplate(template, data, options));
});

const hasCommand = (bytes: Uint8Array, command: number[]) => Buffer.from(bytes).includes(Buffer.from(command));

it("cuts unless the printer's auto-cut is off", () => {
  const cut = [0x1d, 0x56];
  expect(hasCommand(thermalReceiptBytes(epson, receipt, LOCALE), cut)).toBe(true);
  expect(hasCommand(thermalReceiptBytes({ ...epson, autoCut: false }, receipt, LOCALE), cut)).toBe(false);
});

it('pulses the drawer only when the printer opens it after a receipt', () => {
  const pulse = [0x1b, 0x70];
  expect(hasCommand(thermalReceiptBytes({ ...epson, autoOpenDrawer: true }, receipt, LOCALE), pulse)).toBe(true);
  expect(hasCommand(thermalReceiptBytes(epson, receipt, LOCALE), pulse)).toBe(false);
});

it("prints the receipt's Order row on thermal paper: the store code the dialog's receipt carries, not the full local order id", () => {
  // The same ReceiptData the dialog prints (buildReceiptData with ReceiptConfig.orderNumber, as the live sale passes it).
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { getTaxRatePpm: () => 190_000, pricesIncludeTax: false } });
  builder.addLine({ productId: 'mug', name: 'Tally Fixture Mug', sku: 'TALLY-MUG', unitPrice: { amount: 800, currency: 'EUR', taxInclusive: false }, quantity: 1 });
  builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
  const order = builder.getSnapshot();
  const bytes = Buffer.from(thermalReceiptBytes(epson, buildReceiptData(order, { storeName: 'S', orderNumber: 'DEMO-12' }, { payments: [] }), LOCALE));
  expect(bytes.includes(Buffer.from('DEMO-12', 'latin1'))).toBe(true);
  expect(bytes.includes(Buffer.from(order.id, 'latin1'))).toBe(false);
});

it('G5: labels the cashier row "Till" on thermal paper for a till session, and "Cashier" for staff', () => {
  const latin1 = (text: string) => Buffer.from(text, 'latin1');
  const till = Buffer.from(thermalReceiptBytes(epson, { ...receipt, header: { ...receipt.header, cashier: 'Front till', cashierKind: 'till' } }, LOCALE));
  expect(till.includes(latin1('Till'))).toBe(true);
  expect(till.includes(latin1('Front till'))).toBe(true);
  expect(till.includes(latin1('Cashier'))).toBe(false);
  const staff = Buffer.from(thermalReceiptBytes(epson, { ...receipt, header: { ...receipt.header, cashier: 'sam@shop.test' } }, LOCALE));
  expect(staff.includes(latin1('Cashier'))).toBe(true);
});

/** A USB printer the browser has already allowed; the chunks written to it. */
function stubUsbPrinter(vendorId: number): Uint8Array[] {
  const writes: Uint8Array[] = [];
  const device = {
    vendorId, productId: 42, serialNumber: 'A', opened: true,
    configuration: { interfaces: [{
      interfaceNumber: 1, claimed: true,
      alternate: { interfaceClass: 7, endpoints: [{ endpointNumber: 2, direction: 'out', type: 'bulk' }] },
    }] },
    async transferOut(_endpoint: number, data: Uint8Array) {
      writes.push(data);
      return { status: 'ok', bytesWritten: data.length };
    },
  };
  vi.stubGlobal('navigator', { usb: { getDevices: async () => [device] } });
  return writes;
}

it.each([
  [epson, 0x04b8, 'esc-pos', '1b7400'],
  [star, 0x0519, 'star-line', '1b1d7401'],
] as const)('sends USB test pages and receipts in the $0.vendor printer language', async (base, vendorId, language, codePage) => {
  const profile: PrinterProfile = { ...base, connectionType: 'usb', address: `webusb:${vendorId}:42:A` };
  const writes = stubUsbPrinter(vendorId);
  expect(await printTestTo(profile, englishT)).toBeNull();
  const testPage = Buffer.concat(writes).toString('hex');
  expect(testPage).toContain(codePage);
  expect(testPage).toContain(hex('VendurePOS test print'));
  writes.length = 0;
  expect(await printReceiptTo(profile, receipt, englishT, LOCALE)).toBeNull();
  expect(Buffer.concat(writes)).toEqual(Buffer.from(thermalReceiptBytes({ ...profile, language }, receipt, LOCALE)));
  expect(fetchMock).not.toHaveBeenCalled();
});

const command = (call: number) => String((fetchMock.mock.calls[call] as [string, RequestInit])[1].body).match(/<command>([0-9a-f]+)<\/command>/)![1];
const drawnHtml = () => drawer.mock.calls[0][0];

it.each([
  ['U1', 42, '1d7630004800', 576],
  ['U2', 32, '1d7630003000', 384],
] as const)('%s: at %i columns, a receipt set to print as an image is one drawn picture', async (_id, columns, picture, widthDots) => {
  expect(await printReceiptTo({ ...epson, columns, receiptAsImage: true }, receipt, englishT, LOCALE)).toBeNull();
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(command(0)).toContain(picture);
  expect(command(0)).not.toContain(hex('DEMO-1'));
  expect(drawer).toHaveBeenCalledTimes(1);
  expect(drawer.mock.calls[0][1].widthDots).toBe(widthDots);
  expect(drawnHtml()).toContain('DEMO-1');
});

it('U3: sends the text receipt, undrawn, with the switch off or never set', async () => {
  for (const profile of [{ ...epson, receiptAsImage: false }, epson]) {
    fetchMock.mockClear();
    expect(await printReceiptTo(profile, receipt, englishT, LOCALE)).toBeNull();
    expect(command(0)).toBe(Buffer.from(thermalReceiptBytes(profile, receipt, LOCALE)).toString('hex'));
  }
  expect(drawer).not.toHaveBeenCalled();
});

it('U4: sends a Star printer with no saved language a Star Line picture', async () => {
  const writes = stubUsbPrinter(0x0519);
  const profile: PrinterProfile = { ...star, connectionType: 'usb', address: 'webusb:1305:42:A', receiptAsImage: true };
  expect(await printReceiptTo(profile, receipt, englishT, LOCALE)).toBeNull();
  const sent = Buffer.concat(writes).toString('hex');
  expect(drawer).toHaveBeenCalledTimes(1);
  expect(sent).not.toContain('1d7630');
  expect(sent.startsWith(Buffer.from(printerCommands('star-line').init().bytes()).toString('hex'))).toBe(true);
});

it('U5: says it cannot print, and sends nothing, when the receipt cannot be drawn', async () => {
  drawer.mockRejectedValue(new Error('no canvas'));
  const profile = { ...epson, receiptAsImage: true };
  expect(await printReceiptTo(profile, receipt, englishT, LOCALE)).toBe(printFailed(profile, englishT));
  expect(drawer).toHaveBeenCalledTimes(1);
  expect(fetchMock).not.toHaveBeenCalled();
});

it("U6: draws the receipt's date in its locale", async () => {
  const date = receiptDate(receipt.header.date, 'sv-SE');
  expect(date).not.toBe(receiptDate(receipt.header.date, LOCALE));
  expect(await printReceiptTo({ ...epson, receiptAsImage: true }, receipt, englishT, 'sv-SE')).toBeNull();
  expect(drawnHtml()).toContain(date);
});

it("U7: a queued image receipt keeps its locale when a test print is queued after it, and the test print is text", async () => {
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  fetchMock.mockImplementationOnce(async () => { await held; return new Response(EPOS_OK, { status: 200 }); });
  const profile = { ...epson, receiptAsImage: true };
  const jobs = [printTestTo(profile, englishT), printReceiptTo(profile, receipt, englishT, 'sv-SE'), printTestTo(profile, englishT)];
  await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
  expect(drawer).not.toHaveBeenCalled();
  release();
  expect(await Promise.all(jobs)).toEqual([null, null, null]);
  expect(drawnHtml()).toContain(receiptDate(receipt.header.date, 'sv-SE'));
  expect(command(1)).toContain('1d7630004800');
  expect(command(2)).toContain(hex('VendurePOS test print'));
  expect(command(2)).not.toContain('1d7630');
});

it.each(['\u000b', '\ud800'])('U8: draws a receipt without the forbidden character %j', async (bad) => {
  const data = { ...receipt, header: { ...receipt.header, storeName: 'Demo' + bad + ' store' } };
  expect(await printReceiptTo({ ...epson, receiptAsImage: true }, data, englishT, LOCALE)).toBeNull();
  expect(drawnHtml()).toContain('Demo store');
  expect(drawnHtml()).not.toContain(bad);
});

it('names the unavailable USB printer and gives USB instructions before and after close', async () => {
  const usb: PrinterProfile = { ...epson, connectionType: 'usb', address: 'webusb:1208:42:A' };
  vi.stubGlobal('navigator', { usb: { getDevices: async () => [] } });
  const failure = englishT('vendurepos.receipt_printer.failed_usb', { name: 'Front counter' });
  expect(await printTestTo(usb, englishT)).toBe(failure);
  expect(await printReceiptTo(usb, receipt, englishT, LOCALE)).toBe(failure);
  expect(printFailedAfterClose(usb, englishT)).toBe(englishT('vendurepos.receipt_printer.failed_after_close_usb', { name: 'Front counter' }));
});

it.each([
  ['esc-pos', epson, '1b7400'],
  ['star-line', star, '1b1d7401'],
] as const)('sends Bluetooth test pages and receipts in the %s printer language', async (language, base, codePage) => {
  vi.useFakeTimers();
  const profile: PrinterProfile = { ...base, id: 'bt-' + base.id, connectionType: 'bluetooth', address: 'webbluetooth:MTP-II' };
  const writes: Uint8Array[] = [];
  async function write(chunk: Uint8Array) {
    if (!gatt.connected) throw new DOMException('Disconnected', 'NetworkError');
    writes.push(chunk);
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
  vi.stubGlobal('navigator', { bluetooth: { requestDevice: async () => ({ name: 'MTP-II', gatt }) } });
  const testJob = printTestTo(profile, englishT);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await testJob).toBeNull();
  const testPage = Buffer.concat(writes).toString('hex');
  expect(testPage).toContain(codePage);
  expect(testPage).toContain(hex('VendurePOS test print'));
  writes.length = 0;
  const receiptJob = printReceiptTo(profile, receipt, englishT, LOCALE);
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await receiptJob).toBeNull();
  expect(Buffer.concat(writes)).toEqual(Buffer.from(thermalReceiptBytes({ ...profile, language }, receipt, LOCALE)));
  expect(fetchMock).not.toHaveBeenCalled();
});

it('gives Bluetooth instructions before and after close when the chooser is cancelled', async () => {
  const profile: PrinterProfile = { ...epson, id: 'bt-cancel', connectionType: 'bluetooth', address: 'webbluetooth:MTP-II' };
  vi.stubGlobal('navigator', { bluetooth: { requestDevice: async () => { throw new DOMException('Cancelled', 'NotFoundError'); } } });
  const failure = englishT('vendurepos.receipt_printer.failed_bluetooth', { name: 'Front counter' });
  expect(await printTestTo(profile, englishT)).toBe(failure);
  expect(await printReceiptTo(profile, receipt, englishT, LOCALE)).toBe(failure);
  expect(printFailedAfterClose(profile, englishT)).toBe(englishT('vendurepos.receipt_printer.failed_after_close_bluetooth', { name: 'Front counter' }));
});

it('says it cannot print, once, when the printer does not answer', async () => {
  fetchMock.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
  expect(await printReceiptTo(epson, receipt, englishT, LOCALE)).toBe(printFailed(epson, englishT));
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('says it cannot print on an error answer', async () => {
  fetchMock.mockImplementation(async () => new Response('', { status: 500 }));
  expect(await printReceiptTo(epson, receipt, englishT, LOCALE)).toBe(printFailed(epson, englishT));
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('says it cannot print when the receipt cannot be laid out for the printer', async () => {
  expect(await printReceiptTo({ ...epson, codePage: 'constructor' }, receipt, englishT, LOCALE)).toBe(printFailed(epson, englishT));
  expect(fetchMock).not.toHaveBeenCalled();
});

it('prints euro amounts the printer can show, not "?"', async () => {
  // The transport's default folds € to the default code page (cp437 has no €) and falls back to the currency code.
  expect(await printReceiptTo(epson, receipt, englishT, LOCALE)).toBeNull();
  const body = String(onlyRequest().init.body);
  expect(body).toContain(hex('9.52'));
  expect(body).not.toContain(hex('?9.52'));
});

it('posts a test page to the Epson printer', async () => {
  expect(await printTestTo(epson, englishT)).toBeNull();
  const { url, init } = onlyRequest();
  expect(url.hostname).toBe('192.0.2.10');
  expect(init.method).toBe('POST');
  for (const line of ['VendurePOS test print', 'Front counter', '80 mm paper']) expect(String(init.body)).toContain(hex(line));
});

it('prints the test page on the profile code page (#891)', async () => {
  expect(await printTestTo({ ...epson, name: 'Caisse €', codePage: 'cp858' }, englishT)).toBeNull();
  const body = String(onlyRequest().init.body);
  expect(body).toContain('1b7413');
  expect(body).not.toContain('1b7400');
  expect(body).toContain(hex('Caisse ') + 'd5');
});

it.each([
  ['Cyrillic', 'cp866', 'Тест', 'Касса', ['1b7411', '92a5e1e2', '8aa0e1e1a0']],
  ['Greek', 'cp737', 'Τεστ', 'Ταμείο', ['1b740e', '929ca9ab', '9298a39ce5a6']],
] as const)('prints a %s test page in its code page, not folded (#891)', async (_script, codePage, title, name, expected) => {
  const t = ((...args) => args[0] === 'vendurepos.receipt_printer.test_title' ? title : englishT(...args as Parameters<AppT>)) as AppT;
  expect(await printTestTo({ ...epson, name, codePage }, t)).toBeNull();
  const body = String(onlyRequest().init.body);
  for (const bytes of expected) expect(body).toContain(bytes);
  expect(body).not.toContain('1b7400');
  expect(body).not.toContain(hex('?') + hex('?'));
});

it('prints the test page on cp437 when the profile names no code page or an unknown one', async () => {
  for (const profile of [epson, { ...epson, codePage: 'constructor' }]) {
    expect(await printTestTo(profile, englishT)).toBeNull();
    expect(String(onlyRequest().init.body)).toContain('1b7400');
    fetchMock.mockClear();
  }
});

it('defaults to Star Line test page bytes for Star and ESC/POS for Epson', async () => {
  const testPage = async (profile: PrinterProfile) => {
    fetchMock.mockClear();
    expect(await printTestTo(profile, englishT)).toBeNull();
    return String(onlyRequest().init.body);
  };
  expect(await testPage(epson)).toEqual(await testPage({ ...epson, language: 'esc-pos' }));
  fetchMock.mockImplementation(async () => new Response('<Status>Normal</Status>', { status: 200 }));
  const body = await testPage(star);
  expect(body).toEqual(await testPage({ ...star, language: 'star-line' }));
  expect(body).not.toEqual(await testPage({ ...star, language: 'esc-pos' }));
});

it('prints the test page in the profile printer language (#891)', async () => {
  fetchMock.mockImplementation(async () => new Response('<Status>Normal</Status>', { status: 200 }));
  expect(await printTestTo({ ...star, language: 'star-prnt' }, englishT)).toBeNull();
  const { url, init } = onlyRequest();
  expect(url.pathname).toBe('/StarWebPRNT/SendMessage');
  const rawData = String(init.body).match(/<rawData>([^<]+)<\/rawData>/);
  expect(rawData).not.toBeNull();
  const bytes = Buffer.from(rawData![1], 'base64');
  expect(bytes.toString('hex')).toContain('1b1d7401');
  expect(bytes.toString('hex')).not.toContain('1b7400');
  expect(bytes.includes(Buffer.from('VendurePOS test print'))).toBe(true);
});

it('words the test page through t', async () => {
  const keyT = ((key: string) => 't:' + key) as AppT;
  await printTestTo(epson, keyT);
  const body = String(onlyRequest().init.body);
  expect(body).toContain(hex('t:vendurepos.receipt_printer.test_title'));
  expect(body).toContain(hex('t:vendurepos.receipt_printer.test_paper_wide'));
  expect(body).not.toContain(hex('VendurePOS test print'));
});

it('words the 58 mm test page through t', async () => {
  const keyT = ((key: string) => 't:' + key) as AppT;
  await printTestTo({ ...epson, columns: PAPER_COLUMNS['58mm'] }, keyT);
  expect(String(onlyRequest().init.body)).toContain(hex('t:vendurepos.receipt_printer.test_paper_narrow'));
});

it('words the cashier lines', () => {
  expect(printedOn('Front counter', englishT)).toBe('Sent to Front counter.');
  expect(printFailed(epson, englishT)).toBe("Can't print on Front counter. Check that it is on and on this network, then try again, or print with the dialog.");
  expect(printFailedAfterClose(epson, englishT)).toBe("Can't print on Front counter. Check that it is on and on this network, then reprint it from Orders.");
});
