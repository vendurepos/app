// de-DE has its own file: TallyUI's formatMoney caches its formatter per currency (the locale argument is undefined
// here), so the first EUR format in a file fixes the locale for the whole file. Each file gets a fresh cache.
import { expect, it, vi } from 'vitest';
import { encodeEscPos, type ReceiptData } from '@tallyui/pos';
import { thermalReceiptBytes } from './receipt-printer';

const LOCALE = 'en-GB';

const base = {
  schemaVersion: '1.4.0',
  software: { name: 'VendurePOS', plugin_version: '', app_version: '', app_build: '', platform: 'web' },
  register: { id: 'r1', name: 'Front till' },
  fiscal: { document_type: 'sale', is_reprint: false, reprint_count: 0, qr_payload: '' },
  header: { storeName: 'Demo store', orderNumber: 'DEMO-1', date: '2026-11-22T10:00:00.000Z', cashier: 'Sam' },
  fees: [], shipping: [], discounts: [], orderDiscountMinor: 0, footer: {}, currency: 'EUR',
};
const sale = (amountMinor: number, reference: string): ReceiptData => ({
  ...base,
  lineItems: [{
    name: 'Watch', sku: 'W', quantity: 1, unitPriceMinor: amountMinor, lineTotalMinor: amountMinor,
    displayAmountMinor: amountMinor, displayDiscounts: [],
  }],
  totals: {
    taxInclusive: true, subtotalMinor: amountMinor, discountMinor: 0,
    taxLines: [{ label: 'VAT 20%', rate: 20, amountMinor: Math.round(amountMinor / 6) }],
    taxMinor: Math.round(amountMinor / 6), totalMinor: amountMinor,
  },
  payments: [{ method: 'external', amountMinor, reference }], changeDueMinor: 0,
} as unknown as ReceiptData);

function text(bytes: Uint8Array): string {
  let s = Buffer.from(bytes).toString('latin1');
  s = s.replace(/\x1d\(k[\s\S]{2}[\s\S]*?(?=\x1d\(k|$)/g, '[QR]');
  s = s.replace(/\x1b@/g, '').replace(/\x1b[taE!\-dM{GJ]./g, '').replace(/\x1dV[\s\S]./g, '[CUT]').replace(/\x1dV\x00/g, '[CUT]')
    .replace(/\x1bp[\s\S]{3}/g, '[DRAWER]').replace(/\x1d![\s\S]/g, '');
  return s.replace(/[\x00-\x09\x0b-\x1f]/g, '');
}
const lines = (bytes: Uint8Array) => text(bytes).split('\n').map((line) => line.trimEnd()).filter(Boolean);

/** As in thermal-receipt-compare.test.ts: only allow-listed layout lines differ, money lines match in order, both cut. */
function expectSameBody(today: string[], next: string[], columns: number) {
  today = today.filter((line) => !line.startsWith('Date'));
  next = next.filter((line) => !line.startsWith('Date'));
  const layout = ['Demo store', 'Receipt', 'Refund', 'Copy 1', 'Thank you', '='.repeat(columns)];
  for (const line of [...today.filter(line => !next.includes(line)), ...next.filter(line => !today.includes(line))]) {
    expect(layout).toContain(line.trim());
  }
  expect(today).toContain('[CUT]');
  expect(next).toContain('[CUT]');
  const moneyLines = (body: string[]) => body.filter((line) => /\d[.,]\d\d/.test(line)).map((line) => line.replace(/ +/g, ' ').trim());
  expect(moneyLines(next)).toEqual(moneyLines(today));
}

// Formats money as the till would in `locale`: a NumberFormat built with no locale gets it.
const withLocale = <T>(locale: string, fn: () => T): T => {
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

it('EUR 12,345.67 in de-DE, 58 mm', () => {
  const receipt = sale(1234567, 'pi_1');
  const { today, next } = withLocale('de-DE', () => ({
    today: lines(encodeEscPos(receipt, { columns: 32, codePage: 'cp437', cut: true, openDrawer: false, drawerConnector: 'pin2' })),
    next: lines(thermalReceiptBytes({
      id: 'p', name: 'P', connectionType: 'network', vendor: 'epson', address: '192.0.2.10', columns: 32, codePage: 'cp437',
    }, receipt, LOCALE)),
  }));
  expectSameBody(today, next, 32);
  expect(next.some((line) => /^Total\s+12\.345,67 EUR$/.test(line))).toBe(true);
  expect(today.some((line) => /^Total\s+12\.345,67 EUR$/.test(line))).toBe(true);
});
