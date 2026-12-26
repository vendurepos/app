import { afterAll, expect, it, vi } from 'vitest';
import { orderReference } from '@tallyui/components';
import type { PaymentMethodDescriptor } from '@tallyui/core';
import {
  buildReceiptData, createOrderBuilder, DEFAULT_RECEIPT_HTML_TEMPLATE, PrintError, receiptTemplateData, renderLogiclessTemplate, renderReceiptHtml,
  type PrintJob, type PrintTransport, type ReceiptData,
} from '@tallyui/pos';
import { receiptDate } from './receipt-date';
import { dialogReceiptHtml, liveReceiptCashierKind, liveReceiptOrderNumber, printDialogReceipt, printStandardBill, printStandardReceipt, standardBillHtml, standardReceiptHtml } from './standard-receipt';

const LOCALE = 'en-GB';

// liveReceiptOrderNumber uses @tallyui/components' orderReference, which loads react-native: resolve it to react-native-web
// (and stub svg and uniwind) before the static imports above (vi.hoisted runs first), as unknown-variant-payback.test.ts does.
const hooks = await vi.hoisted(async () => {
  const { createRequire, registerHooks } = await import('node:module');
  const { pathToFileURL } = await import('node:url');
  const web = pathToFileURL(createRequire(import.meta.url).resolve('react-native-web')).href;
  const stubs: Record<string, string> = {
    'react-native': web,
    'react-native-svg': 'data:text/javascript,const n=()=>null;export default n;export const Circle=n,Defs=n,G=n,Line=n,Mask=n,Path=n,Polyline=n,Rect=n;',
    uniwind: 'data:text/javascript,export const useCSSVariable=()=>undefined,useResolveClassNames=()=>({});',
  };
  return registerHooks({ resolve: (specifier, context, next) => stubs[specifier] ? { url: stubs[specifier], shortCircuit: true } : next(specifier, context) });
});
afterAll(() => hooks.deregister());

// The shape of receipt-printer.test.ts's fixture: one cash line, tendered 10.00 for 9.52, so 0.48 change.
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

function recordingTransport(): PrintTransport & { jobs: PrintJob[] } {
  const jobs: PrintJob[] = [];
  return { name: 'recording', jobs, print: async (job) => { jobs.push(job); } };
}

const full = {
  ...receipt, header: { ...receipt.header, cashier: 'Sam' },
  lineItems: [
    { ...receipt.lineItems[0], quantity: 2, displayAmountMinor: 1904, lineTotalMinor: 1704, displayDiscounts: [{ label: 'Promo', amountMinor: 200 }] },
    { name: 'Coffee beans', sku: 'BEANS', quantity: 1, unitPriceMinor: 2450, displayAmountMinor: 2450, lineTotalMinor: 2450, displayDiscounts: [] },
  ],
  fees: [{ name: 'Bag', amountMinor: 10 }], shipping: [{ name: 'Delivery', amountMinor: 500 }],
  discounts: [{ label: 'SAVE5', amountMinor: 500 }], orderDiscountMinor: 500,
  totals: { taxInclusive: true, subtotalMinor: 4354, discountMinor: 700, taxMinor: 215, totalMinor: 4164,
    taxLines: [{ label: 'Standard DE', ratePpm: 190_000, amountMinor: 152 }, { label: 'Reduced DE', ratePpm: 70_000, amountMinor: 63 }] },
  payments: [
    { method: 'cash', amountMinor: 3000, tender: { paidMinor: 2500, tenderedMinor: 3000, changeMinor: 500 } },
    { method: 'external', amountMinor: 1664, reference: 'pi_123' },
  ],
  changeDueMinor: 500,
} satisfies ReceiptData;

const thermalRows = (html: string) => [...html.matchAll(/<div style="display: flex"><span[^>]*>([^<]*)<\/span><span[^>]*>([^<]*)<\/span><\/div>/g)].map((m) => [m[1], m[2]]);
const moneyRows = [
  ['  2 × €9.52', '€19.04'], ['  Promo', '−€2.00'], ['  1 × €24.50', '€24.50'],
  ['Subtotal', '€43.54'], ['Line discounts', '−€2.00'], ['Order discount', '−€5.00'],
  ['Bag', '€0.10'], ['Delivery', '€5.00'], ['incl. Standard DE', '€1.52'], ['incl. Reduced DE', '€0.63'],
  ['Total', '€41.64'], ['Cash', '€25.00'], ['  Tendered', '€30.00'], ['  Change', '€5.00'], ['Card terminal pi_123', '€16.64'],
];

for (const paper of ['80mm', '58mm'] as const) {
  it(paper + ' prefixes the unchanged thermal HTML with print CSS and keeps valid Unicode and whitespace', () => {
    const data = { ...full, footer: { note: 'Gift\té\n漢😀wrap' } };
    const style = paper === '80mm'
      ? '<style>@page{margin:4mm}@media print{body{margin:0}body>div{font-size:2.45mm!important;padding:0!important}}</style>'
      : '<style>@page{margin:5mm}@media print{body{margin:0}body>div{font-size:2.45mm!important;padding:0!important}}</style>';
    expect(dialogReceiptHtml(data, LOCALE, paper)).toBe(style + renderReceiptHtml(data, { paper, formatDate: (iso) => receiptDate(iso, LOCALE) }));
  });

  it(paper + ' strips forbidden characters and lone surrogates from thermal receipt strings', () => {
    const data = (bad: string) => ({
      ...receipt, header: { ...receipt.header, storeName: 'Demo' + bad + ' store' },
      lineItems: [{ ...receipt.lineItems[0], name: 'Mu' + bad + 'g', sku: 'A' + bad + '1',
        attributes: { ['Si' + bad + 'ze']: 'La' + bad + 'rge' },
        displayDiscounts: [{ label: 'Pro' + bad + 'mo', amountMinor: 10 }] }],
      fees: [{ name: 'Ba' + bad + 'g', amountMinor: 10 }],
      payments: [{ ...receipt.payments[0], reference: 'pi_' + bad + '123' }],
      footer: { note: 'Gift' + bad + 'wrap' },
    });
    const clean = dialogReceiptHtml(data(''), LOCALE, paper);
    expect(clean).toContain('Size: Large');
    expect(dialogReceiptHtml(data('\u000b'), LOCALE, paper)).toBe(clean);
    expect(dialogReceiptHtml(data('\ud800'), LOCALE, paper)).toBe(clean);
  });

  it(`${paper} prints discounts, charges, both taxes and split tender with change in order`, () => {
    const printed = thermalRows(dialogReceiptHtml(full, LOCALE, paper));
    expect(printed.slice(0, 3).map(([label]) => label)).toEqual(['Order', 'Date', 'Cashier']);
    expect(printed.slice(3)).toEqual(moneyRows);
  });

  it(`${paper} prints cash and change without a tender`, () => {
    expect(thermalRows(dialogReceiptHtml(receipt, LOCALE, paper)).slice(-3)).toEqual([
      ['Total', '€9.52'], ['Cash', '€10.00'], ['Change', '€0.48'],
    ]);
  });

  it(`${paper} keeps all money rows on a refund copy`, () => {
    const html = dialogReceiptHtml({ ...full, fiscal: { ...full.fiscal, document_type: 'refund', is_reprint: true, reprint_count: 2 } }, LOCALE, paper);
    expect(html).toContain('Refund');
    expect(html).toContain('Copy 2');
    expect(thermalRows(html).slice(3)).toEqual(moneyRows);
  });

  it(`${paper} ends with the refund due`, () => {
    expect(thermalRows(dialogReceiptHtml({ ...full, refundDueMinor: 350 }, LOCALE, paper)).at(-1)).toEqual(['Refund due', '€3.50']);
  });

  it(`${paper} shows cash returned in place of refund due`, () => {
    const printed = thermalRows(dialogReceiptHtml({ ...full, refundDueMinor: 350,
      paidBack: [{ kind: 'cash_returned', method: 'cash', amountMinor: 100 }] }, LOCALE, paper));
    expect(printed.at(-1)).toEqual(['Cash returned', '€1.00']);
    expect(printed.map(([label]) => label)).not.toContain('Refund due');
  });

  it(`${paper} lists the refund owed before the unconfirmed refund`, () => {
    const printed = thermalRows(dialogReceiptHtml({ ...full, refundsOwed: [{ method: 'external', amountMinor: 250 }],
      refundsUnconfirmedMinor: 120 }, LOCALE, paper));
    expect(printed.at(-2)?.[1]).toBe('€2.50');
    expect(printed.at(-1)).toEqual(['Refund not confirmed', '€1.20']);
  });

  it(`${paper} uses the supplied date locale`, () => {
    const date = (locale: string) => thermalRows(dialogReceiptHtml(full, locale, paper)).find(([label]) => label === 'Date')?.[1];
    expect(date('en-GB')).toBe(receiptDate(full.header.date, 'en-GB'));
    expect(date('en-US')).toBe(receiptDate(full.header.date, 'en-US'));
    expect(date('en-GB')).not.toBe(date('en-US'));
  });
}

it('keeps the Standard dialog body unchanged', () => {
  expect(dialogReceiptHtml(full, LOCALE, null)).toBe(standardReceiptHtml(full, LOCALE));
  expect(standardReceiptHtml(full, LOCALE)).toBe(renderLogiclessTemplate(DEFAULT_RECEIPT_HTML_TEMPLATE, receiptTemplateData(full, { formatDate: (iso) => receiptDate(iso, LOCALE) })));
});

it('keeps forbidden XML characters in the Standard dialog body', () => {
  const data = { ...full, footer: { note: 'Gift\u000bwrap' } };
  expect(dialogReceiptHtml(data, LOCALE, null)).toBe(standardReceiptHtml(data, LOCALE));
});

it('uses the thermal body width for the selected paper', () => {
  expect(dialogReceiptHtml(full, LOCALE, '80mm')).toMatch(/^<style>[^<]*<\/style><div data-receipt-chars="48" style="width: 48ch/);
  expect(dialogReceiptHtml(full, LOCALE, '58mm')).toMatch(/^<style>[^<]*<\/style><div data-receipt-chars="32" style="width: 32ch/);
});

it('sends one thermal receipt job and resolves on either kind of transport failure', async () => {
  const transport = recordingTransport();
  await printDialogReceipt(full, LOCALE, '58mm', transport);
  expect(transport.jobs).toHaveLength(1);
  expect(transport.jobs[0]).toMatchObject({ kind: 'receipt', html: dialogReceiptHtml(full, LOCALE, '58mm') });
  const refusing: PrintTransport = { name: 'refusing', print: () => Promise.reject(new PrintError('unavailable', 'No document to print from')) };
  const throwing: PrintTransport = { name: 'throwing', print: () => { throw new Error('no frame'); } };
  await expect(printDialogReceipt(full, LOCALE, '58mm', refusing)).resolves.toBeUndefined();
  await expect(printDialogReceipt(full, LOCALE, '58mm', throwing)).resolves.toBeUndefined();
});

it("renders TallyUI's Standard body, unchanged, over the receipt's template data", () => {
  expect(standardReceiptHtml(receipt, LOCALE)).toBe(renderLogiclessTemplate(DEFAULT_RECEIPT_HTML_TEMPLATE, receiptTemplateData(receipt, { formatDate: (iso: string) => receiptDate(iso, LOCALE) })));
});

it("carries the line, total, payment and change as the template data formats them", () => {
  const data = receiptTemplateData(receipt, { formatDate: (iso: string) => receiptDate(iso, LOCALE) });
  const html = standardReceiptHtml(receipt, LOCALE);
  expect(data.payments).toHaveLength(1);
  for (const text of [data.lines[0].name, data.total, data.payments[0].method, data.payments[0].amount, data.change]) {
    expect(text).not.toBe('');
    expect(html).toContain(text);
  }
  expect(data.lines[0].name).toBe('Tally Fixture Mug');
  expect(data.payments[0].method).toBe('Cash');
});

it('sends one receipt job whose html is the Standard body', async () => {
  const transport = recordingTransport();
  await printStandardReceipt(receipt, LOCALE, transport);
  expect(transport.jobs).toHaveLength(1);
  expect(transport.jobs[0].kind).toBe('receipt');
  expect(transport.jobs[0].html).toBe(standardReceiptHtml(receipt, LOCALE));
  expect(transport.jobs[0].id).not.toBe('');
});

it('resolves when the transport refuses the print', async () => {
  const refusing: PrintTransport = { name: 'refusing', print: () => Promise.reject(new PrintError('unavailable', 'No document to print from')) };
  await expect(printStandardReceipt(receipt, LOCALE, refusing)).resolves.toBeUndefined();
});

it('resolves when the transport throws as it is called', async () => {
  const throwing: PrintTransport = { name: 'throwing', print: () => { throw new Error('no frame'); } };
  await expect(printStandardReceipt(receipt, LOCALE, throwing)).resolves.toBeUndefined();
});

/** The Order row's value: the template prints `<tr><td>Order</td><td …>{{order.number}}</td></tr>`. */
const orderRow = (html: string) => /<tr><td>Order<\/td><td[^>]*>([^<]*)<\/td><\/tr>/.exec(html)?.[1];

/** A live sale of one EUR 8.00 mug at 19 %, paid in full by `method` (with the listed code in `methodId` for an external till leg; the cash leg sends none), as the till's builder snapshots it. */
function liveSale(method: string, methodId?: string) {
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { getTaxRatePpm: () => 190_000, pricesIncludeTax: false } });
  builder.addLine({ productId: 'mug', name: 'Tally Fixture Mug', sku: 'TALLY-MUG', unitPrice: { amount: 800, currency: 'EUR', taxInclusive: false }, quantity: 1 });
  builder.addPayment({ method, ...(methodId !== undefined ? { methodId } : {}), amountMinor: builder.getSnapshot().totalMinor });
  return builder.getSnapshot();
}

it('G1: the live Order row is the store code when known, else the screen\'s short reference, never the full local id', () => {
  const posOrder = { id: 'local-0123456789abcdef' };
  expect(liveReceiptOrderNumber('DEMO-12', posOrder)).toBe('DEMO-12');
  expect(liveReceiptOrderNumber(null, posOrder)).toBe('89abcdef');
  const numbered = { ...posOrder, serverRefs: { displayId: '42' } };
  expect(liveReceiptOrderNumber(null, numbered)).toBe(orderReference(numbered));
  expect(liveReceiptOrderNumber(null, numbered)).toBe('89abcdef · #42');
});

it('G1: a whitespace-only store code counts as unknown: the Order row is the short reference', () => {
  const posOrder = { id: 'local-0123456789abcdef' };
  expect(liveReceiptOrderNumber('  ', posOrder)).toBe('89abcdef');
  expect(liveReceiptOrderNumber('', posOrder)).toBe('89abcdef');
});

it('G1: the Standard paper prints the store code in the Order row, not the local order id', () => {
  const order = liveSale('cash');
  const posOrder = { id: order.id, payments: [] };
  const html = standardReceiptHtml(buildReceiptData(order, { storeName: 'S', orderNumber: liveReceiptOrderNumber('DEMO-12', posOrder) }, posOrder), LOCALE);
  expect(orderRow(html)).toBe('DEMO-12');
  const unnumbered = standardReceiptHtml(buildReceiptData(order, { storeName: 'S', orderNumber: liveReceiptOrderNumber(null, posOrder) }, posOrder), LOCALE);
  expect(orderRow(unnumbered)).toBe(order.id.slice(-8));
  expect(order.id.length).toBeGreaterThan(8);
});

it("G2: TallyUI's rule for a payment whose method is itself a listed code (not a till leg): the paper prints its title, not its id", () => {
  const methods = [{ id: 'card-sumup', title: 'SumUp card', kind: 'card' }] as unknown as PaymentMethodDescriptor[];
  const html = standardReceiptHtml(buildReceiptData(liveSale('card-sumup'), { storeName: 'S', paymentMethods: methods }, { payments: [] }), LOCALE);
  expect(html).toContain('>SumUp card<');
  expect(html).not.toContain('card-sumup');
  expect(html).not.toContain('Card sumup');
});

it("G2: a real till leg (cash, or external with the listed code in methodId) prints TallyUI's own label, never the listed title", () => {
  const methods = [{ id: 'voucher', title: 'Gift voucher' }, { id: 'cash', title: 'Till cash' }] as unknown as PaymentMethodDescriptor[];
  const voucherSale = liveSale('external', 'voucher');
  expect(voucherSale.payments[0].methodId).toBe('voucher');
  const voucher = standardReceiptHtml(buildReceiptData(voucherSale, { storeName: 'S', paymentMethods: methods }, { payments: [] }), LOCALE);
  expect(voucher).toContain('>Card terminal<');
  expect(voucher).not.toContain('Gift voucher');
  expect(voucher).not.toContain('>voucher<');
  expect(voucher).not.toContain('>Voucher<');
  const cash = standardReceiptHtml(buildReceiptData(liveSale('cash'), { storeName: 'S', paymentMethods: methods }, { payments: [] }), LOCALE);
  expect(cash).toContain('>Cash<');
  expect(cash).not.toContain('Till cash');
});

it('G3: two charged tax rates print a Total tax row above both rate rows; one rate equal to the tax prints none', () => {
  const twoRates = { ...receipt, totals: { taxInclusive: false, subtotalMinor: 1699, discountMinor: 0, totalMinor: 1914, taxMinor: 215,
    taxLines: [{ label: 'Standard DE', ratePpm: 190_000, amountMinor: 152 }, { label: 'Reduced DE', ratePpm: 70_000, amountMinor: 63 }] } } satisfies ReceiptData;
  const data = receiptTemplateData(twoRates);
  const html = standardReceiptHtml(twoRates, LOCALE);
  const total = html.indexOf('>Total tax<');
  expect(total).toBeGreaterThan(-1);
  expect(html).toContain(data.taxTotal!.amount);
  expect(data.taxTotal!.amount).toBe('€2.15');
  expect(html).toContain('>€2.15<');
  for (const rate of data.taxes) expect(html.indexOf(`>${rate.label}<`)).toBeGreaterThan(total);
  const oneRate = { ...receipt, totals: { taxInclusive: false, subtotalMinor: 800, discountMinor: 0, totalMinor: 952, taxMinor: 152,
    taxLines: [{ label: 'Standard DE', ratePpm: 190_000, amountMinor: 152 }] } } satisfies ReceiptData;
  expect(standardReceiptHtml(oneRate, LOCALE)).not.toContain('Total tax');
});

/** Every `<tr><td>label</td><td …>value</td></tr>` row of the Standard paper, as [label, value]. */
const rows = (html: string) => [...html.matchAll(/<tr><td>([^<]*)<\/td><td[^>]*>([^<]*)<\/td><\/tr>/g)].map((m) => [m[1], m[2]]);

it('G5: a device-key session is a till; any other session is staff', () => {
  expect(liveReceiptCashierKind(true)).toBe('till');
  expect(liveReceiptCashierKind(false)).toBe('staff');
  expect(liveReceiptCashierKind(undefined)).toBe('staff');
});

it('G5: on a till session the Standard paper labels the cashier row "Till" with the till\'s name; a staff session\'s says "Cashier"', () => {
  const order = liveSale('cash');
  const till = rows(standardReceiptHtml(buildReceiptData(order, { storeName: 'S', cashier: 'Front till', cashierKind: liveReceiptCashierKind(true) }, { payments: [] }), LOCALE));
  expect(till).toContainEqual(['Till', 'Front till']);
  expect(till.some(([label]) => label === 'Cashier')).toBe(false);
  const staff = rows(standardReceiptHtml(buildReceiptData(order, { storeName: 'S', cashier: 'sam@shop.test', cashierKind: liveReceiptCashierKind(false) }, { payments: [] }), LOCALE));
  expect(staff).toContainEqual(['Cashier', 'sam@shop.test']);
  expect(staff.some(([label]) => label === 'Till')).toBe(false);
});

const bill = { title: 'Bill — not paid', lineDiscountLabel: () => 'x' };

it('a bill prints the bill title and no Order, payment or change rows (9.5(1))', () => {
  const html = standardBillHtml(receipt, LOCALE, bill);
  expect(html).toContain('>Bill — not paid</h2>');
  for (const text of ['>Receipt</h2>', 'DEMO-1', '>Order<', '>Cash<', '>Change<']) expect(html).not.toContain(text);
  expect(html).toContain('Tally Fixture Mug');
  expect(html).toMatch(/<td>Total<\/td><td[^>]*>€9\.52<\/td>/);
});

it('a bill labels each line discount with the host label (#907)', () => {
  const discounted = { ...receipt, lineItems: [{ ...receipt.lineItems[0], displayDiscounts: [{ label: 'percentage discount', amountMinor: 80 }] }] };
  const html = standardBillHtml(discounted, LOCALE, { ...bill, lineDiscountLabel: (i, j) => `L${i}D${j}` });
  expect(html).toContain('L0D0');
  expect(html).not.toContain('percentage discount');
});

it('a bill prints no paid-back or refund-due rows', () => {
  const html = standardBillHtml({ ...receipt, paidBack: [{ kind: 'cash_returned', method: 'cash', amountMinor: 100 }], refundDueMinor: 50 }, LOCALE, bill);
  expect(html).not.toContain('Cash returned');
  expect(html).not.toContain('Refund due');
});

it('printStandardBill prints the bill html through the transport and never rejects', async () => {
  const transport = recordingTransport();
  await printStandardBill(receipt, LOCALE, bill, transport);
  expect(transport.jobs).toHaveLength(1);
  expect(transport.jobs[0].kind).toBe('receipt');
  expect(transport.jobs[0].html).toBe(standardBillHtml(receipt, LOCALE, bill));
  const refusing: PrintTransport = { name: 'refusing', print: () => Promise.reject(new PrintError('unavailable', 'No document to print from')) };
  await expect(printStandardBill(receipt, LOCALE, bill, refusing)).resolves.toBeUndefined();
});
