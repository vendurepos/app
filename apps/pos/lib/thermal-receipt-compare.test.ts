// S6 byte compare: only the store name, document title, reprint copy line,
// rule before the tenders and "Thank you" may differ.
import { describe, expect, it, vi } from 'vitest';
import { encodeEscPos, type ReceiptData } from '@tallyui/pos';
import { thermalReceiptBytes } from './receipt-printer';

const base = {
  schemaVersion: '1.4.0',
  software: { name: 'VendurePOS', plugin_version: '', app_version: '', app_build: '', platform: 'web' },
  register: { id: 'r1', name: 'Front till' },
  fiscal: { document_type: 'sale', is_reprint: false, reprint_count: 0, qr_payload: '' },
  header: { storeName: 'Demo store', orderNumber: 'DEMO-1', date: '2026-11-22T10:00:00.000Z', cashierName: 'Sam' },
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

describe('thermal receipt template compared with the transport layout', () => {
  for (const [name, fixture] of Object.entries(fixtures)) {
    for (const columns of [32, 42, 48]) {
      for (const codePage of ['cp437', 'cp858']) {
        it(`${name}, ${columns} columns, ${codePage}`, () => {
          const today = lines(encodeEscPos(fixture, { columns, codePage, cut: true, openDrawer: false, drawerConnector: 'pin2' }));
          const next = lines(thermalReceiptBytes({
            id: 'p', name: 'P', connectionType: 'network', vendor: 'epson', address: '192.0.2.10', columns, codePage,
          }, fixture));
          const money = (line: string) => /\d\.\d\d/.test(line);
          const amounts = today.filter(money);
          expect(amounts.length).toBeGreaterThan(0);
          expect(next.filter(money)).toEqual(amounts);

          const layout = ['Demo store', 'Receipt', 'Refund', 'Copy 1', 'Thank you', '='.repeat(columns)];
          for (const line of [...today.filter(line => !next.includes(line)), ...next.filter(line => !today.includes(line))]) {
            expect(layout).toContain(line.trim());
          }
          expect(today).toContain('[CUT]');
          expect(next).toContain('[CUT]');
        });
      }
    }
  }
});

// These three tests pin what the 6.17.0 template prints wrongly.
// On the 6.18.0 pin, each becomes an equality check like the cases above.
describe('known gaps on TallyUI 6.17.0 (THERMAL-AMOUNT-COLUMN, fixed in 6.18.0)', () => {
  const profile = (columns: number, codePage?: string) => ({
    id: 'p', name: 'P', connectionType: 'network' as const, vendor: 'epson' as const, address: '192.0.2.10', columns, codePage,
  });
  const both = (receipt: ReceiptData, columns: number, codePage?: string) => ({
    today: lines(encodeEscPos(receipt, { columns, codePage, cut: true, openDrawer: false, drawerConnector: 'pin2' })),
    next: lines(thermalReceiptBytes(profile(columns, codePage), receipt)),
  });
  const sale = (amountMinor: number, reference: string): ReceiptData => ({
    ...base,
    lineItems: [{ name: 'Watch', sku: 'W', quantity: 1, unitPriceMinor: amountMinor, lineTotalMinor: amountMinor, displayAmountMinor: amountMinor, displayDiscounts: [] }],
    totals: {
      taxInclusive: true, subtotalMinor: amountMinor, discountMinor: 0,
      taxLines: [{ label: 'VAT 20%', rate: 20, amountMinor: Math.round(amountMinor / 6) }],
      taxMinor: Math.round(amountMinor / 6), totalMinor: amountMinor,
    },
    payments: [{ method: 'external', amountMinor, reference }], changeDueMinor: 0,
  } as unknown as ReceiptData);

  it('splits an amount wider than the 58 mm amount column', () => {
    const { today, next } = both(sale(1234567, 'pi_1234'), 32);
    expect(today).toContain('pi_1234            EUR 12,345.67');
    expect(next).toContain('Card terminal       EUR 12,345.6');
    expect(next).toContain('pi_1234                        7');
  });

  it('prints "?" for a currency symbol the code page lacks', () => {
    const RealNumberFormat = Intl.NumberFormat;
    const spy = vi.spyOn(Intl, 'NumberFormat').mockImplementation(function (locales?: Intl.LocalesArgument, options?: Intl.NumberFormatOptions) {
      return new RealNumberFormat(locales ?? 'pl-PL', options);
    } as never);
    try {
      const { today, next } = both({ ...base, currency: 'PLN' } as ReceiptData, 48, 'cp858');
      const total = (ls: string[]) => ls.find((l) => l.startsWith('Total'));
      expect(total(today)).toMatch(/^Total\s+43,54 PLN$/);
      expect(total(next)).toMatch(/^Total\s+43,54 z\?$/);
      expect(today.join('\n')).not.toContain('?');
    } finally {
      spy.mockRestore();
    }
  });

  it('wraps a tender label at a different width on 58 mm', () => {
    const { today, next } = both(sale(9900, '1234567'), 32);
    expect(today).toContain('Card terminal 1234567  EUR 99.00');
    expect(next).toContain('Card terminal');
    expect(next).toContain('1234567                EUR 99.00');
  });
});
