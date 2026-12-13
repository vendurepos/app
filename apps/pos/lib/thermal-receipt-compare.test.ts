// S6 byte compare: only the store name, document title, reprint copy line,
// rule before the tenders and "Thank you" may differ.
import { describe, expect, it, vi } from 'vitest';
import { encodeEscPos, type ReceiptData } from '@tallyui/pos';
import { thermalReceiptBytes } from './receipt-printer';

const LOCALE = 'en-GB';

const base = {
  schemaVersion: '1.4.0',
  software: { name: 'VendurePOS', plugin_version: '', app_version: '', app_build: '', platform: 'web' },
  register: { id: 'r1', name: 'Front till' },
  fiscal: { document_type: 'sale', is_reprint: false, reprint_count: 0, qr_payload: '' },
  header: { storeName: 'Demo store', orderNumber: 'DEMO-1', date: '2026-11-22T10:00:00.000Z', cashier: 'Sam' },
  lineItems: [
    { name: 'Tally Fixture Mug with a rather long product name that wraps', sku: 'TALLY-MUG', quantity: 2, unitPriceMinor: 952, lineTotalMinor: 1904, displayAmountMinor: 1904, displayDiscounts: [] },
    { name: 'Coffee beans 1kg', sku: 'BEANS', quantity: 1, unitPriceMinor: 2450, lineTotalMinor: 2450, displayAmountMinor: 2450, displayDiscounts: [] },
  ],
  fees: [], shipping: [], discounts: [], orderDiscountMinor: 0,
  totals: { taxInclusive: true, subtotalMinor: 4354, discountMinor: 0, taxLines: [{ label: 'VAT 20%', rate: 20, amountMinor: 726 }], taxMinor: 726, totalMinor: 4354 },
  payments: [{ method: 'cash', amountMinor: 2000 }, { method: 'external', amountMinor: 2354, reference: 'pi_123' }], changeDueMinor: 0, footer: {}, currency: 'EUR',
} as unknown as ReceiptData;

const fixtures: Record<string, ReceiptData> = {
  base,
  change: { ...base, payments: [{ method: 'cash', amountMinor: 5000 }], changeDueMinor: 646 },
  orderDiscount: {
    ...base, discounts: [{ label: 'SAVE5', amountMinor: 500 }], orderDiscountMinor: 500,
    totals: { ...base.totals, discountMinor: 500, totalMinor: 3854 },
  },
  lineDiscount: {
    ...base, lineItems: [{ ...base.lineItems[0], displayDiscounts: [{ label: 'Promo', amountMinor: 200 }] }, base.lineItems[1]],
  },
  taxExclusive: { ...base, totals: { ...base.totals, taxInclusive: false, subtotalMinor: 3628 } },
  reprint: { ...base, fiscal: { ...base.fiscal, is_reprint: true, reprint_count: 1 } },
  refund: { ...base, fiscal: { ...base.fiscal, document_type: 'refund' } },
  feesAndShipping: {
    ...base, fees: [{ id: 'f1', name: 'Bag', amountMinor: 10, totalMinor: 10, taxMinor: 0 }],
    shipping: [{ id: 's1', name: 'Delivery', amountMinor: 500, totalMinor: 500, taxMinor: 0 }],
  } as unknown as ReceiptData,
};

function text(bytes: Uint8Array): string {
  let s = Buffer.from(bytes).toString('latin1');
  s = s.replace(/\x1d\(k[\s\S]{2}[\s\S]*?(?=\x1d\(k|$)/g, '[QR]');
  s = s.replace(/\x1b@/g, '').replace(/\x1b[taE!\-dM{GJ]./g, '').replace(/\x1dV[\s\S]./g, '[CUT]').replace(/\x1dV\x00/g, '[CUT]')
    .replace(/\x1bp[\s\S]{3}/g, '[DRAWER]').replace(/\x1d![\s\S]/g, '');
  return s.replace(/[\x00-\x09\x0b-\x1f]/g, '');
}
const lines = (bytes: Uint8Array) => text(bytes).split('\n').map((line) => line.trimEnd()).filter(Boolean);

/** Every line printed by only one of the two is a layout line from the allow-list, and both cut. */
function expectSameBody(today: string[], next: string[], columns: number) {
  today = today.filter((line) => !line.startsWith('Date'));
  next = next.filter((line) => !line.startsWith('Date'));
  const layout = ['Demo store', 'Receipt', 'Refund', 'Copy 1', 'Thank you', '='.repeat(columns)];
  for (const line of [...today.filter(line => !next.includes(line)), ...next.filter(line => !today.includes(line))]) {
    expect(layout).toContain(line.trim());
  }
  expect(today).toContain('[CUT]');
  expect(next).toContain('[CUT]');
  // Money lines in the same order and count; padding may differ where a long value wraps.
  const moneyLines = (body: string[]) => body.filter((line) => /\d[.,]\d\d/.test(line)).map((line) => line.replace(/ +/g, ' ').trim());
  expect(moneyLines(next)).toEqual(moneyLines(today));
}

describe('thermal receipt template compared with the transport layout', () => {
  for (const [name, fixture] of Object.entries(fixtures)) {
    for (const columns of [32, 42, 48]) {
      for (const codePage of ['cp437', 'cp858']) {
        it(`${name}, ${columns} columns, ${codePage}`, () => {
          const today = lines(encodeEscPos(fixture, { columns, codePage, cut: true, openDrawer: false, drawerConnector: 'pin2' }));
          const next = lines(thermalReceiptBytes({
            id: 'p', name: 'P', connectionType: 'network', vendor: 'epson', address: '192.0.2.10', columns, codePage,
          }, fixture, LOCALE));
          const money = (line: string) => /\d\.\d\d/.test(line);
          const amounts = today.filter(money);
          expect(amounts.length).toBeGreaterThan(0);
          expect(next.filter(money)).toEqual(amounts);
          expect(today.some((line) => line.startsWith('Cashier'))).toBe(true);
          expect(next.some((line) => line.startsWith('Cashier'))).toBe(true);
          expectSameBody(today, next, columns);
        });
      }
    }
  }
});

describe('wide amounts, long labels, code pages and pl-PL (TallyUI 6.18.0, THERMAL-AMOUNT-COLUMN)', () => {
  const profile = (columns: number, codePage?: string) => ({
    id: 'p', name: 'P', connectionType: 'network' as const, vendor: 'epson' as const, address: '192.0.2.10', columns, codePage,
  });
  const both = (receipt: ReceiptData, columns: number, codePage?: string) => ({
    today: lines(encodeEscPos(receipt, { columns, codePage, cut: true, openDrawer: false, drawerConnector: 'pin2' })),
    next: lines(thermalReceiptBytes(profile(columns, codePage), receipt, LOCALE)),
  });
  const sale = (amountMinor: number, reference: string, currency = 'EUR', taxLabel = 'VAT 20%', quantity = 1): ReceiptData => ({
    ...base,
    currency,
    lineItems: [{
      name: 'Watch', sku: 'W', quantity, unitPriceMinor: amountMinor / quantity, lineTotalMinor: amountMinor,
      displayAmountMinor: amountMinor, displayDiscounts: [],
    }],
    totals: {
      taxInclusive: true, subtotalMinor: amountMinor, discountMinor: 0,
      taxLines: [{ label: taxLabel, rate: 20, amountMinor: Math.round(amountMinor / 6) }],
      taxMinor: Math.round(amountMinor / 6), totalMinor: amountMinor,
    },
    payments: [{ method: 'external', amountMinor, reference }], changeDueMinor: 0,
  } as unknown as ReceiptData);
  // Formats money as the till would in `locale`: a NumberFormat built with no locale gets it.
  const withLocale = <T>(locale: string | undefined, fn: () => T): T => {
    if (!locale) return fn();
    const RealNumberFormat = Intl.NumberFormat;
    const spy = vi.spyOn(Intl, 'NumberFormat').mockImplementation(function (locales?: Intl.LocalesArgument, options?: Intl.NumberFormatOptions) {
      return new RealNumberFormat(locales ?? locale, options);
    } as never);
    try {
      return fn();
    } finally {
      spy.mockRestore();
    }
  };
  const pln = { ...base, currency: 'PLN' } as ReceiptData;
  const isoCodeNotQuestionMark = (next: string[]) => {
    expect(next.filter((line) => line.includes('?'))).toEqual([]);
    expect(next.find((line) => line.startsWith('Total'))).toMatch(/^Total\s+43,54 PLN$/);
  };

  const cases: { name: string; receipt: ReceiptData; columns: number; codePage?: string; locale?: string; contains?: string; check?: (next: string[]) => void }[] = [
    { name: 'EUR 12,345.67 card tender with a reference, 58 mm', receipt: sale(1234567, 'pi_1234'), columns: 32, codePage: 'cp437', contains: 'pi_1234            EUR 12,345.67' },
    { name: 'CZK 12,345.67, 58 mm', receipt: sale(1234567, 'pi_1', 'CZK'), columns: 32, codePage: 'cp437', contains: 'Total              CZK 12,345.67' },
    { name: 'EUR 60,000.00 with a long tax label, 58 mm', receipt: sale(6000000, 'pi_1', 'EUR', 'Standard rate 20%'), columns: 32, codePage: 'cp437', contains: 'rate 20%           EUR 10,000.00' },
    { name: '10 x EUR 1,500.00, 58 mm', receipt: sale(1500000, 'pi_1', 'EUR', 'VAT 20%', 10), columns: 32, codePage: 'cp437' },
    { name: 'EUR 1,234,567.89, 80 mm', receipt: sale(123456789, 'pi_1'), columns: 48, codePage: 'cp437', contains: 'Total                           EUR 1,234,567.89' },
    { name: 'a 7-character reference, 58 mm', receipt: sale(9900, '1234567'), columns: 32, codePage: 'cp437', contains: 'Card terminal 1234567  EUR 99.00' },
    { name: 'a 22-character reference, 80 mm', receipt: sale(9900, 'ABCDEFGHIJKLMNOPQRSTUV'), columns: 48, codePage: 'cp858' },
    { name: 'a Stripe PaymentIntent id, 58 mm', receipt: sale(9900, 'pi_3QxYz7ix28a3tqPa1b2c3d4e'), columns: 32, codePage: 'cp437' },
    { name: 'a long tax label, 80 mm', receipt: sale(9900, 'pi_1', 'EUR', 'Standard rate value added tax 20%'), columns: 48, codePage: 'cp858' },
    { name: 'PLN in pl-PL on cp858 prints the ISO code', receipt: pln, columns: 48, codePage: 'cp858', locale: 'pl-PL', check: isoCodeNotQuestionMark },
    { name: 'PLN in pl-PL with no code page set, 58 mm', receipt: pln, columns: 32, locale: 'pl-PL', check: isoCodeNotQuestionMark },
  ];

  for (const { name, receipt, columns, codePage, locale, contains, check } of cases) {
    it(name, () => {
      const { today, next } = withLocale(locale, () => both(receipt, columns, codePage));
      expectSameBody(today, next, columns);
      if (contains) expect(next).toContain(contains);
      check?.(next);
    });
  }
});
