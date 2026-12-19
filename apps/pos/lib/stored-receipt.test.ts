import { afterAll, describe, expect, it, vi } from 'vitest';
import type { VendureOrder } from '@tallyui/connector-vendure';
import type { PaymentMethodDescriptor } from '@tallyui/core';
import { standardReceiptHtml } from './standard-receipt';
import { storedReceiptData } from './stored-receipt';

const LOCALE = 'en-GB';

// standard-receipt.ts loads @tallyui/components, which loads react-native: the same hooks as standard-receipt.test.ts.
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

type Payment = NonNullable<VendureOrder['payments']>[number];
type Line = { quantity: number; linePrice: number; linePriceWithTax: number; proratedLinePrice: number; proratedLinePriceWithTax: number };

/** A Vendure payment as the plugin stores a till tender: method 'tally-pos', the till's method in metadata.tender. */
function payment(amount: number, overrides: Partial<Payment> = {}): Payment {
  return { id: `p-${amount}`, method: 'tally-pos', amount, state: 'Settled', transactionId: 't', createdAt: '2026-10-01T10:00:00.000Z',
    metadata: { tender: { method: 'cash' } }, refunds: [], ...overrides };
}

/** Only the fields toVendureStoreOrder and storedReceiptData read: one mug line, its order totals and its payments. */
function order({ line, total, totalWithTax, discounts = [], tallyPayments = null, payments = [payment(totalWithTax)] }: {
  line: Line; total: number; totalWithTax: number; discounts?: VendureOrder['discounts'];
  tallyPayments?: string | null; payments?: Payment[];
}): VendureOrder {
  return {
    id: '7', code: 'ORD-7', state: 'PaymentSettled', orderPlacedAt: '2026-10-01T10:00:00.000Z', currencyCode: 'EUR', customer: null,
    customFields: { tallyClientOrderId: 'client-7', tallyPayments },
    lines: [{ id: 'l1', productVariant: { id: '1', name: 'Tally Fixture Mug', sku: 'TALLY-MUG' }, ...line }],
    surcharges: [], shippingLines: [], discounts, total, totalWithTax,
    taxSummary: [{ description: 'Standard DE', taxRate: 19, taxBase: total, taxTotal: totalWithTax - total }],
    payments,
  } as unknown as VendureOrder;
}

// Two mugs at EUR 8.00 net, EUR 9.52 with 19 % tax.
const EXCLUSIVE: Line = { quantity: 2, linePrice: 1600, linePriceWithTax: 1904, proratedLinePrice: 1600, proratedLinePriceWithTax: 1904 };

// Two mugs at EUR 8.00, sold tax exempt: no tax on the line.
const EXEMPT: Line = { quantity: 2, linePrice: 1600, linePriceWithTax: 1600, proratedLinePrice: 1600, proratedLinePriceWithTax: 1600 };

describe('storedReceiptData', () => {
  const config = { storeName: 'Store', pricesIncludeTax: false, moneyPrecision: 2 };

  it('#1061 JPY p2: tallyPayments tenders, change and cap are in ISO yen', () => {
    const sale = order({ line: EXEMPT, total: 1600, totalWithTax: 1600, tallyPayments: JSON.stringify([
      { method: 'cash', amountMinor: 1600, tenderedMinor: 2000, changeMinor: 400 },
    ]) });
    const receipt = storedReceiptData({ ...sale, currencyCode: 'JPY',
      customFields: { ...sale.customFields!, tallySnapshot: JSON.stringify({ totalMinor: 1600 }) },
    }, config);
    expect(receipt.payments).toEqual([{ method: 'cash', amountMinor: 20 }]);
    expect(receipt.changeDueMinor).toBe(4);
    expect(receipt.totals.totalMinor).toBe(receipt.payments[0].amountMinor - receipt.changeDueMinor);
  });

  it('#1061 JPY p2: the cap compares ISO tenders with the ISO snapshot total', () => {
    const sale = order({ line: EXEMPT, total: 1600, totalWithTax: 1600, tallyPayments: JSON.stringify([
      { method: 'cash', amountMinor: 600 }, { method: 'external', amountMinor: 800 }, { method: 'cash', amountMinor: 200 },
    ]) });
    const receipt = storedReceiptData({ ...sale, currencyCode: 'JPY',
      customFields: { ...sale.customFields!, tallySnapshot: JSON.stringify({ totalMinor: 1400 }) },
    }, config);
    expect(receipt.payments).toEqual([{ method: 'cash', amountMinor: 6 }, { method: 'external', amountMinor: 8 }]);
  });

  it('#1061 JPY p2: the fallback cap is the ISO order total', () => {
    const sale = order({ line: EXEMPT, total: 1600, totalWithTax: 1600, tallyPayments: JSON.stringify([
      { method: 'cash', amountMinor: 1000 }, { method: 'external', amountMinor: 1000 },
    ]) });
    const receipt = storedReceiptData({ ...sale, currencyCode: 'JPY' }, config);
    expect(receipt.payments).toEqual([{ method: 'cash', amountMinor: 10 }, { method: 'external', amountMinor: 6 }]);
  });

  it('#1061 JPY p2: a store payment prints in ISO yen', () => {
    const sale = order({ line: EXEMPT, total: 1600, totalWithTax: 1600, payments: [payment(1600)] });
    expect(storedReceiptData({ ...sale, currencyCode: 'JPY' }, config).payments).toEqual([{ method: 'cash', amountMinor: 16 }]);
  });

  it('#1061 USD p3: tenders round to cents like the order', () => {
    const line = { quantity: 1, linePrice: 12340, linePriceWithTax: 12340, proratedLinePrice: 12340, proratedLinePriceWithTax: 12340 };
    const sale = order({ line, total: 12340, totalWithTax: 12340, tallyPayments: JSON.stringify([{ method: 'cash', amountMinor: 12340, tenderedMinor: 12340 }]) });
    const receipt = storedReceiptData({ ...sale, currencyCode: 'USD',
      customFields: { ...sale.customFields!, tallySnapshot: JSON.stringify({ totalMinor: 12340 }) },
    }, { ...config, moneyPrecision: 3 });
    expect(receipt.payments).toEqual([{ method: 'cash', amountMinor: 1234 }]);
    expect(receipt.totals.totalMinor).toBe(1234);
  });

  it("#1061 a tender figure that isn't a safe integer makes tallyPayments unreadable", () => {
    const sale = order({ line: EXEMPT, total: 1600, totalWithTax: 1600, payments: [payment(1600)], tallyPayments: JSON.stringify([
      { method: 'external', amountMinor: 1600, tenderedMinor: Number.MAX_SAFE_INTEGER + 1 },
    ]) });
    expect(storedReceiptData({ ...sale, currencyCode: 'USD' }, config).payments).toEqual([{ method: 'cash', amountMinor: 1600 }]);
  });

  it('reads a JPY order total using the supplied store precision', () => {
    const line = { quantity: 1, linePrice: 1200, linePriceWithTax: 1200, proratedLinePrice: 1200, proratedLinePriceWithTax: 1200 };
    const sale = { ...order({ line, total: 1200, totalWithTax: 1200 }), currencyCode: 'JPY' };
    const config = { storeName: 'Store', pricesIncludeTax: false };
    expect(storedReceiptData(sale, { ...config, moneyPrecision: 0 }).totals.totalMinor).toBe(1200);
    expect(storedReceiptData(sale, { ...config, moneyPrecision: 2 }).totals.totalMinor).toBe(12);
  });

  it("never carries the order's notes, even when the order object holds its history (Front desk ruling, 2026-11-21)", () => {
    const withHistory = {
      ...order({ line: EXCLUSIVE, total: 1600, totalWithTax: 1904 }),
      history: { items: [{ id: 'h3', type: 'ORDER_NOTE', isPublic: false, data: { note: 'STAFF-ONLY-TEXT' } }] },
    } as VendureOrder;
    const receipt = storedReceiptData(withHistory, { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
    expect(JSON.stringify(receipt)).not.toContain('STAFF-ONLY-TEXT');
  });

  it('a tax-inclusive order shows gross lines, the line discount and the order total', () => {
    // 2 × EUR 11.90 gross (EUR 10.00 net) less 10 %: EUR 21.42 gross, EUR 18.00 net.
    const inclusive = order({
      line: { quantity: 2, linePrice: 2000, linePriceWithTax: 2380, proratedLinePrice: 1800, proratedLinePriceWithTax: 2142 },
      total: 1800, totalWithTax: 2142, discounts: [{ description: '10% off', amount: -200, amountWithTax: -238 }],
    });
    const receipt = storedReceiptData(inclusive, { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: true });
    expect(receipt.lineItems[0].displayAmountMinor).toBe(2380);
    expect(receipt.lineItems[0].displayDiscounts).toEqual([{ label: 'Discount', amountMinor: 238 }]);
    expect(receipt.totals.taxInclusive).toBe(true);
    expect(receipt.totals.totalMinor).toBe(inclusive.totalWithTax);
  });

  it('a tax-exclusive order shows net lines and adds the tax', () => {
    const exclusive = order({ line: EXCLUSIVE, total: 1600, totalWithTax: 1904 });
    const receipt = storedReceiptData(exclusive, { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
    expect(receipt.totals.taxInclusive).toBe(false);
    expect(receipt.lineItems[0].displayAmountMinor).toBe(EXCLUSIVE.linePrice);
    expect(receipt.totals.taxMinor).toBe(304);
    expect(receipt.totals.totalMinor).toBe(exclusive.totalWithTax);
  });

  it('payments come from tallyPayments with the tendered amount and the change', () => {
    // Three mugs (EUR 28.56): EUR 19.04 of it in cash from a EUR 20.00 note, the rest by card.
    const tenders = [
      { clientPaymentId: 'cash', method: 'cash', amountMinor: 1904, tenderedMinor: 2000, changeMinor: 96 },
      { clientPaymentId: 'card', method: 'external', amountMinor: 952, reference: 'auth-1' },
    ];
    const split = order({
      line: { quantity: 3, linePrice: 2400, linePriceWithTax: 2856, proratedLinePrice: 2400, proratedLinePriceWithTax: 2856 },
      total: 2400, totalWithTax: 2856, tallyPayments: JSON.stringify(tenders),
      payments: [payment(1904), payment(952, { metadata: { tender: { method: 'external' } } })],
    });
    const receipt = storedReceiptData(split, { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
    expect(receipt.payments).toEqual([{ method: 'cash', amountMinor: 2000 }, { method: 'external', amountMinor: 952, reference: 'auth-1' }]);
    expect(receipt.changeDueMinor).toBe(96);
    expect(receipt.payments.reduce((sum, row) => sum + row.amountMinor, 0) - receipt.changeDueMinor).toBe(receipt.totals.totalMinor);
  });

  it("an over-tendered order's receipt prints only the tenders that applied: a card after the covering cash is left off (money P2 #3)", () => {
    const overTendered = order({
      line: EXCLUSIVE, total: 1600, totalWithTax: 1904,
      tallyPayments: JSON.stringify([
        { clientPaymentId: 'cash', method: 'cash', amountMinor: 1904 },
        { clientPaymentId: 'card', method: 'external', amountMinor: 500, reference: 'auth-1' },
      ]),
      payments: [payment(1904)],
    });
    const receipt = storedReceiptData(overTendered, { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
    expect(receipt.payments).toEqual([{ method: 'cash', amountMinor: 1904 }]);
    expect(receipt.changeDueMinor).toBe(0);
    expect(receipt.payments.reduce((sum, row) => sum + row.amountMinor, 0) - receipt.changeDueMinor).toBe(receipt.totals.totalMinor);
  });

  it('a tender that only partly applies prints the part that applied', () => {
    const receipt = storedReceiptData(order({
      line: EXCLUSIVE, total: 1600, totalWithTax: 1904,
      tallyPayments: JSON.stringify([{ method: 'cash', amountMinor: 1000 }, { method: 'external', amountMinor: 1500 }]),
    }), { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
    expect(receipt.payments).toEqual([{ method: 'cash', amountMinor: 1000 }, { method: 'external', amountMinor: 904 }]);
    expect(receipt.changeDueMinor).toBe(0);
  });

  it("the cap is the total the sale was paid against, not a total changed later: both tenders print after the order's total drops", () => {
    const sale = order({
      line: EXCLUSIVE, total: 1600, totalWithTax: 1904,
      tallyPayments: JSON.stringify([{ method: 'cash', amountMinor: 1000 }, { method: 'external', amountMinor: 904 }]),
    });
    const receipt = storedReceiptData({
      ...sale, totalWithTax: 952,
      customFields: { ...sale.customFields!, tallySnapshot: JSON.stringify({ totalMinor: 1904 }) },
    }, { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
    expect(receipt.payments).toEqual([{ method: 'cash', amountMinor: 1000 }, { method: 'external', amountMinor: 904 }]);
  });

  it('a gross cash tender without tenderedMinor prints what was handed over, so paid minus change is the total', () => {
    const receipt = storedReceiptData(order({
      line: EXCLUSIVE, total: 1600, totalWithTax: 1904,
      tallyPayments: JSON.stringify([{ method: 'cash', amountMinor: 2904, changeMinor: 1000 }]),
    }), { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
    expect(receipt.payments).toEqual([{ method: 'cash', amountMinor: 2904 }]);
    expect(receipt.changeDueMinor).toBe(1000);
    expect(receipt.payments.reduce((sum, row) => sum + row.amountMinor, 0) - receipt.changeDueMinor).toBe(receipt.totals.totalMinor);
  });

  it('without tallyPayments a payment is named by its tender method', () => {
    const card = order({ line: EXCLUSIVE, total: 1600, totalWithTax: 1904, tallyPayments: null,
      payments: [payment(1904, { metadata: { tender: { method: 'card' } } }), payment(500, { state: 'Declined' })] });
    const receipt = storedReceiptData(card, { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
    expect(receipt.payments).toEqual([{ method: 'card', amountMinor: 1904 }]);
    expect(receipt.changeDueMinor).toBe(0);
  });

  it("unreadable tallyPayments falls back to the store's payments", () => {
    for (const tallyPayments of ['{not json', '[{"method":"cash"}]']) {
      const unreadable = order({ line: EXCLUSIVE, total: 1600, totalWithTax: 1904, tallyPayments, payments: [payment(1904, { metadata: {} })] });
      const receipt = storedReceiptData(unreadable, { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
      expect(receipt.payments).toEqual([{ method: 'tally-pos', amountMinor: 1904 }]);
      expect(receipt.changeDueMinor).toBe(0);
    }
  });

  it("a stored exempt order's reprint shows Tax exempt: the plugin snapshot's taxExempt marker with no tax charged (#540)", () => {
    const sale = order({
      line: EXEMPT, total: 1600, totalWithTax: 1600,
      tallyPayments: JSON.stringify([{ method: 'cash', amountMinor: 1600 }]),
    });
    const receipt = storedReceiptData({
      ...sale, customFields: { ...sale.customFields!, tallySnapshot: JSON.stringify({ totalMinor: 1600, taxExempt: true }) },
    }, { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
    expect(receipt.totals.taxExempt).toBe(true);
    expect(receipt.totals.taxMinor).toBe(0);
    expect(receipt.totals.totalMinor).toBe(1600);
    expect(receipt.payments).toEqual([{ method: 'cash', amountMinor: 1600 }]);
  });

  it('a zero-tax order without the snapshot marker is not shown as exempt', () => {
    const sale = order({ line: EXEMPT, total: 1600, totalWithTax: 1600 });
    const receipt = storedReceiptData({
      ...sale, customFields: { ...sale.customFields!, tallySnapshot: JSON.stringify({ totalMinor: 1600 }) },
    }, { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
    expect(receipt.totals).not.toHaveProperty('taxExempt');
  });

  it('the marker never hides tax the store charged: an order with tax keeps its tax rows', () => {
    const sale = order({ line: EXCLUSIVE, total: 1600, totalWithTax: 1904 });
    const receipt = storedReceiptData({
      ...sale, customFields: { ...sale.customFields!, tallySnapshot: JSON.stringify({ totalMinor: 1904, taxExempt: true }) },
    }, { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
    expect(receipt.totals).not.toHaveProperty('taxExempt');
    expect(receipt.totals.taxMinor).toBe(304);
    expect(receipt.totals.taxLines.length).toBeGreaterThan(0);
  });

  it('an unreadable snapshot or a marker that is not the boolean true is not exempt', () => {
    for (const tallySnapshot of ['{', JSON.stringify({ totalMinor: 1600, taxExempt: 'true' }), JSON.stringify([{ taxExempt: true }])]) {
      const sale = order({ line: EXEMPT, total: 1600, totalWithTax: 1600 });
      const receipt = storedReceiptData({
        ...sale, customFields: { ...sale.customFields!, tallySnapshot },
      }, { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false });
      expect(receipt.totals).not.toHaveProperty('taxExempt');
    }
  });

  // G2 (TallyUI 6.21.0): the reprint names a tender by its listed method's title, as the live receipt does; never cash or external.
  const methods = [{ id: 'online-card', title: 'Mollie card' }, { id: 'cash', title: 'Till cash' }] as unknown as PaymentMethodDescriptor[];

  it("G2: a stored non-till order's paper prints a listed method's title and an unlisted id humanised, never the raw code", () => {
    const html = standardReceiptHtml(storedReceiptData(order({ line: EXCLUSIVE, total: 1600, totalWithTax: 1904,
      payments: [payment(1404, { method: 'online-card', metadata: {} }), payment(500, { metadata: {} })] }), { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false, paymentMethods: methods }), LOCALE);
    expect(html).toContain('>Mollie card<');
    expect(html).not.toContain('Online card');
    expect(html).toContain('>Tally pos<');
    expect(html).not.toContain('online-card');
    expect(html).not.toContain('tally-pos');
  });

  it("G2: withMethodTitle titles a tallyPayments method that is itself a listed code (a shape the till never records), and cash keeps TallyUI's own label", () => {
    const tallyPayments = JSON.stringify([{ method: 'cash', amountMinor: 404 }, { method: 'online-card', amountMinor: 1500 }]);
    const receipt = storedReceiptData(order({ line: EXCLUSIVE, total: 1600, totalWithTax: 1904, tallyPayments }), { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false, paymentMethods: methods });
    expect(receipt.payments).toEqual([{ method: 'cash', amountMinor: 404 }, { method: 'online-card', amountMinor: 1500, methodTitle: 'Mollie card' }]);
    const html = standardReceiptHtml(receipt, LOCALE);
    expect(html).toContain('>Cash<');
    expect(html).not.toContain('Till cash');
  });

  it("G2: a till order's real external leg (the listed code in methodId) has no methodTitle and prints Card terminal", () => {
    const voucherMethods = [{ id: 'voucher', title: 'Gift voucher' }] as unknown as PaymentMethodDescriptor[];
    const tallyPayments = JSON.stringify([{ method: 'external', methodId: 'voucher', amountMinor: 1904 }]);
    const receipt = storedReceiptData(order({ line: EXCLUSIVE, total: 1600, totalWithTax: 1904, tallyPayments }), { storeName: 'Store', moneyPrecision: 2, pricesIncludeTax: false, paymentMethods: voucherMethods });
    expect(receipt.payments).toHaveLength(1);
    expect(receipt.payments[0]).not.toHaveProperty('methodTitle');
    const html = standardReceiptHtml(receipt, LOCALE);
    expect(html).toContain('>Card terminal<');
    expect(html).not.toContain('Gift voucher');
  });
});
