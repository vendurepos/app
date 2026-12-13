import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { buildReceiptData, createOrderBuilder, DEFAULT_RECEIPT_TEMPLATES, encodeThermalTemplate, PAPER_COLUMNS, receiptTemplateData, type PrinterProfile, type ReceiptData } from '@tallyui/pos';
import { receiptDate } from './receipt-date';
import type { AppT } from './app-strings';
import { directPrinter, printedOn, printFailed, printFailedAfterClose, printReceiptTo, printTestTo, thermalReceiptBytes } from './receipt-printer';
import { englishT } from './__fixtures__/app-t-en';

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
});
afterEach(() => { vi.unstubAllGlobals(); });

// ePOS-Print carries the ESC/POS bytes as hex in <command>.
const hex = (text: string) => Buffer.from(text, 'latin1').toString('hex');

function onlyRequest(): { url: URL; init: RequestInit } {
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url: new URL(url), init };
}

it('finds no direct printer without an Epson or Star network printer with an address', () => {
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

it('says it cannot print, once, when the printer does not answer', async () => {
  fetchMock.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });
  expect(await printReceiptTo(epson, receipt, englishT, LOCALE)).toBe(printFailed('Front counter', englishT));
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('says it cannot print on an error answer', async () => {
  fetchMock.mockImplementation(async () => new Response('', { status: 500 }));
  expect(await printReceiptTo(epson, receipt, englishT, LOCALE)).toBe(printFailed('Front counter', englishT));
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it('says it cannot print when the receipt cannot be laid out for the printer', async () => {
  expect(await printReceiptTo({ ...epson, codePage: 'constructor' }, receipt, englishT, LOCALE)).toBe(printFailed('Front counter', englishT));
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
  expect(printFailed('Front counter', englishT)).toBe("Can't print on Front counter. Check that it is on and on this network, then try again, or print with the dialog.");
  expect(printFailedAfterClose('Front counter', englishT)).toBe("Can't print on Front counter. Check that it is on and on this network, then reprint it from Orders.");
});
