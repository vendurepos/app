// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { CustomerSummary, SaleAddresses } from '@tallyui/pos';
import { act } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterAll, expect, it, vi } from 'vitest';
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

const ada: CustomerSummary = { id: '7', name: 'Ada Park' };
const bob = { firstName: 'Bob', lastName: 'Smith' };

// The same person as the printed receipt (#1171): billing name, shipping name, the account's name, its e-mail.
it.each<[string, CustomerSummary | null, SaleAddresses | null, string | undefined]>([
  ['n1 account, no address', ada, null, 'Customer: Ada Park'],
  ['n2 account, billing name', ada, { billing: bob }, 'Customer: Bob Smith'],
  ['n3 account, billing without a name, shipping name', ada, { billing: { city: 'Berlin' }, shipping: { firstName: 'Cy', lastName: 'Young' } }, 'Customer: Cy Young'],
  ['n4 account with an e-mail and an empty name', { id: '7', name: '', email: 'ada@example.com' }, null, 'Customer: ada@example.com'],
  ['n5 guest, no address', null, null, undefined],
  ['n6 guest, billing name', null, { billing: bob }, 'Customer: Bob Smith'],
])('%s', async (_, customer, addresses, line) => {
  const { createOrderBuilder, CurrencyProvider } = await import('@tallyui/pos');
  const { I18nProvider } = await import('@tallyui/components');
  const { SaleReceipt } = await import('./sale-receipt');
  const builder = createOrderBuilder({ currency: 'EUR', taxContext: { getTaxRatePpm: () => 190_000, pricesIncludeTax: false } });
  builder.addLine({ productId: 'mug', name: 'Mug', sku: 'MUG', unitPrice: { amount: 800, currency: 'EUR', taxInclusive: false }, quantity: 1 });
  builder.setCustomer(customer);
  builder.setAddresses(addresses, 'entered');
  builder.addPayment({ method: 'cash', amountMinor: builder.getSnapshot().totalMinor });
  const order = builder.getSnapshot();
  const sale = { stage: { kind: 'receipt', order, posOrder: { id: 'stored-1', payments: order.payments } } } as unknown as Parameters<typeof SaleReceipt>[0]['sale'];
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(
    <I18nProvider locale="en" resources={APP_CATALOGUES}><CurrencyProvider currencyCode="EUR" locale="en-IE">
      <SaleReceipt sale={sale} store={{ storeName: 'Shop' }} cashier="Sam" registerId="1" />
    </CurrencyProvider></I18nProvider>
  ));
  const shown = host.querySelector('[data-testid="receipt-customer"]')?.textContent;
  const total = host.querySelector('[data-testid="receipt-total"]')?.textContent;
  await act(async () => root.unmount());
  expect(total).toBe('€9.52');
  expect(shown).toBe(line);
});
