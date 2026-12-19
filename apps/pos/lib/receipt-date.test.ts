import { afterAll, expect, it, vi } from 'vitest';
import type { PrinterProfile, ReceiptData } from '@tallyui/pos';
import { receiptDate } from './receipt-date';
import { thermalReceiptBytes } from './receipt-printer';
import { standardReceiptHtml } from './standard-receipt';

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

const locales = ['en-GB', 'en-US', 'de-DE'];
const iso = '2025-12-28T10:00:00.000Z';
const receipt = {
  schemaVersion: '1.4.0',
  software: { name: 'VendurePOS', plugin_version: '', app_version: '', app_build: '', platform: 'web' },
  register: { id: 'r1', name: 'Front till' },
  fiscal: { document_type: 'sale', is_reprint: false, reprint_count: 0, qr_payload: '' },
  header: { storeName: 'Demo store', orderNumber: 'DEMO-1', date: iso },
  lineItems: [{ name: 'Mug', sku: 'MUG', quantity: 1, unitPriceMinor: 952, lineTotalMinor: 952, displayAmountMinor: 952, displayDiscounts: [] }],
  fees: [], shipping: [], discounts: [], orderDiscountMinor: 0,
  totals: { taxInclusive: true, subtotalMinor: 952, discountMinor: 0, taxLines: [], taxMinor: 0, totalMinor: 952 },
  payments: [{ method: 'cash', amountMinor: 952 }], changeDueMinor: 0, footer: {}, currency: 'EUR',
} satisfies ReceiptData;

it.each(locales)('formats the receipt date in %s without seconds or no-break spaces', (locale) => {
  const date = receiptDate(iso, locale);
  expect(date).toBe(new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(iso)).replace(/[\u00a0\u202f]/g, ' '));
  expect(date).not.toMatch(/[\u00a0\u202f]/);
  expect(date).not.toMatch(/\d:\d\d:\d\d/);
});

it("replaces ICU's no-break and narrow no-break spaces with plain spaces", () => {
  const proto = Intl.DateTimeFormat.prototype as unknown as Record<'format', unknown>;
  const spy = vi.spyOn(proto, 'format', 'get').mockReturnValue(() => 'Dec 28, 2025,\u00a010:00\u202fAM');
  try {
    expect(receiptDate(iso, 'en-US')).toBe('Dec 28, 2025, 10:00 AM');
  } finally {
    spy.mockRestore();
  }
});

it('preserves unparseable dates and distinguishes British and US dates', () => {
  expect(receiptDate('not a date', 'en-GB')).toBe('not a date');
  expect(receiptDate(iso, 'en-GB')).not.toBe(receiptDate(iso, 'en-US'));
});

it.each(locales)('prints the screen date in %s on Standard and both thermal widths', (locale) => {
  const date = receiptDate(receipt.header.date, locale);
  const html = standardReceiptHtml(receipt, locale);
  expect(html).toContain(`>${date}<`);
  for (const other of locales) {
    const otherDate = receiptDate(receipt.header.date, other);
    if (date !== otherDate) expect(html).not.toContain(`>${otherDate}<`);
  }
  for (const [columns, codePage] of [[42, 'cp437'], [32, 'cp858']] as const) {
    const profile: PrinterProfile = { id: 'p', name: 'P', connectionType: 'network', vendor: 'epson', address: '192.0.2.10', columns, codePage };
    const lines = Buffer.from(thermalReceiptBytes(profile, receipt, locale)).toString('latin1').split('\n');
    expect(lines.some((line) => line.startsWith('Date') && line.endsWith(date))).toBe(true);
  }
});
