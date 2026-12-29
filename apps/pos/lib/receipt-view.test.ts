// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { ReceiptData } from '@tallyui/pos';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { APP_CATALOGUES } from './app-strings';

vi.mock('react-native', () => createRequire(import.meta.url)('react-native-web'));
vi.mock('react-native-svg', () => ({ Line: () => null, Path: () => null, Rect: () => null }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const web = pathToFileURL(createRequire(import.meta.url).resolve('react-native-web')).href;
const svg = 'data:text/javascript,const n=()=>null;export default n;export const Circle=n,Defs=n,G=n,Line=n,Mask=n,Path=n,Polyline=n,Rect=n;';
const uniwind = 'data:text/javascript,export const useCSSVariable=()=>undefined,useResolveClassNames=()=>({});';
const hooks = registerHooks({
  resolve: (specifier, context, next) => specifier === 'react-native' ? { url: web, shortCircuit: true }
    : specifier === 'react-native-svg' ? { url: svg, shortCircuit: true }
    : specifier === 'uniwind' ? { url: uniwind, shortCircuit: true } : next(specifier, context),
});
afterAll(() => hooks.deregister());

let host: HTMLElement, root: ReturnType<typeof createRoot>;
beforeEach(() => {
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); });

async function renderReceipt(receipt: ReceiptData) {
  const pos = await import('@tallyui/pos');
  const { I18nProvider } = await import('@tallyui/components');
  const { ReceiptView } = await import('./receipt-view');
  await act(async () => root.render(createElement(I18nProvider, { locale: 'en', resources: APP_CATALOGUES } as Parameters<typeof I18nProvider>[0],
    createElement(pos.CurrencyProvider, { currencyCode: 'EUR', locale: 'en-IE' } as Parameters<typeof pos.CurrencyProvider>[0],
      createElement(ReceiptView, { receipt, testID: 'receipt', lineDiscountLabel: () => '' })))));
}

function rowText(testId: string) {
  const cell = host.querySelector(`[data-testid="${testId}"]`);
  expect(cell, testId).not.toBeNull();
  return cell?.parentElement?.textContent;
}

const receipt: ReceiptData = {
  schemaVersion: '1.4.0', currency: 'EUR',
  software: { name: 'POS', plugin_version: '', app_version: '', app_build: '', platform: 'web' },
  register: { id: '1', name: 'Till' },
  fiscal: { document_type: 'sale', is_reprint: false, reprint_count: 0, qr_payload: '' },
  header: { storeName: 'Shop', orderNumber: '1', date: '2026-12-01' }, footer: {},
  lineItems: [], fees: [], shipping: [], discounts: [], orderDiscountMinor: 0,
  totals: { taxInclusive: false, subtotalMinor: 800, discountMinor: 0, taxLines: [], taxMinor: 152, totalMinor: 952 },
  payments: [], changeDueMinor: 0,
};

it('R0 shows the address lines under the store name, in order', async () => {
  await renderReceipt({ ...receipt, header: { ...receipt.header, storeAddress: '1 High Street\nLondon\n020 7946 0000' } });
  const address = host.querySelector('[data-testid="receipt-store-address"]')!;
  expect(Array.from(address.children, (line) => line.textContent)).toEqual(['1 High Street', 'London', '020 7946 0000']);
  expect(address.previousElementSibling?.textContent).toBe('Shop');
});

it('R0 has no address element on a receipt without an address', async () => {
  await renderReceipt(receipt);
  expect(host.textContent).toContain('Shop');
  expect(host.querySelector('[data-testid="receipt-store-address"]')).toBeNull();
});

it('R1 labels discounts, exclusive tax and split cash and card payments beside their amounts', async () => {
  await renderReceipt({ ...receipt, orderDiscountMinor: 100,
    totals: { ...receipt.totals, subtotalMinor: 1100, discountMinor: 300 },
    payments: [{ method: 'cash', amountMinor: 600 }, { method: 'external', amountMinor: 452 }], changeDueMinor: 100 });
  expect(rowText('receipt-order-discount')).toBe('Order discount−€1.00');
  expect(rowText('receipt-subtotal')).toBe('Subtotal€11.00');
  expect(rowText('receipt-discount')).toBe('Discount−€3.00');
  expect(rowText('receipt-tax')).toBe('Tax€1.52');
  expect(rowText('receipt-total')).toBe('Total€9.52');
  expect(rowText('receipt-payment-cash')).toBe('Cash tendered€6.00');
  expect(rowText('receipt-payment-external')).toBe('Card€4.52');
  expect(rowText('receipt-change')).toBe('Change€1.00');
});

it('R2 labels included tax beside its amount', async () => {
  await renderReceipt({ ...receipt, totals: { ...receipt.totals, taxInclusive: true, subtotalMinor: 952 } });
  expect(rowText('receipt-tax')).toBe('incl. Tax€1.52');
});

it('R3 labels exempt tax and a refund owed to an unnamed payment method beside their amounts', async () => {
  await renderReceipt({ ...receipt, totals: { ...receipt.totals, taxExempt: true, taxMinor: 0, totalMinor: 800 },
    paidBack: [{ kind: 'terminal_refund_owed', method: 'external', amountMinor: 250 }] });
  expect(rowText('receipt-tax')).toBe('Tax exempt€0.00');
  expect(rowText('receipt-paid-back-0')).toBe('Refund owed to this payment method€2.50');
});
