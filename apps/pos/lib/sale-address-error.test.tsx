// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import type { useSale } from '@tallyui/pos';
import { act } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterAll, expect, it, vi } from 'vitest';
import { APP_CATALOGUES } from './app-strings';
import type { Session } from './session';

vi.mock('./sale-address', async (importOriginal) => ({
  ...await importOriginal<typeof import('./sale-address')>(),
  useSaleCountries: () => [{ value: 'DE', label: 'Deutschland' }],
}));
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

const GERMAN = { ...APP_CATALOGUES, de: {
  'pos_sale.address_change_refused': 'Die Adresse kann jetzt nicht geändert werden.',
} };

it('the billing address has no email field (#461)', async () => {
  const { SaleAddress } = await import('./sale-customer');
  const pin = { editable: true, editing: { value: { billing: { address1: 'Hauptstraße 1', country: 'DE' } } } } as unknown as Parameters<typeof SaleAddress>[0]['pin'];
  const host = document.createElement('div');
  const root = createRoot(host);
  const byId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="sale-address-editor-billing-${id}"]`);
  await act(async () => root.render(<SaleAddress pin={pin} />));
  await act(async () => byId('edit')!.click());
  expect(byId('address1')).not.toBeNull();
  expect(byId('email')).toBeNull();
  await act(async () => root.unmount());
});

async function refusedSave(locale: 'de' | 'en') {
  const { ADDRESS_CHANGE_REFUSED } = await import('@tallyui/pos');
  const { I18nProvider, saleErrorText, useT } = await import('@tallyui/components');
  const { SaleAddress, useSaleAddressPin } = await import('./sale-customer');
  const setAddresses = vi.fn(() => false);
  const fakeSale = {
    order: { id: 'order-1', customer: { id: 'customer-1' }, addresses: { shipping: { address1: 'Hauptstraße 1', country: 'DE' } } },
    stage: { kind: 'cart' }, saving: false, setAddresses,
  } as unknown as ReturnType<typeof useSale>;
  const session = {} as Session;
  let expected = '';
  function Probe() {
    const pin = useSaleAddressPin(fakeSale, session, true, true);
    expected = saleErrorText(useT(), ADDRESS_CHANGE_REFUSED);
    return <SaleAddress pin={pin} />;
  }

  const host = document.createElement('div');
  const root = createRoot(host);
  const byId = (id: string) => host.querySelector<HTMLElement>(`[data-testid="${id}"]`)!;
  await act(async () => root.render(
    <I18nProvider locale={locale} resources={locale === 'de' ? GERMAN : APP_CATALOGUES}><Probe /></I18nProvider>
  ));
  await act(async () => byId('sale-address-edit').click());
  await act(async () => byId('sale-address-save').click());
  expect(setAddresses).toHaveBeenCalled();
  const text = byId('sale-address-error').textContent;
  await act(async () => root.unmount());
  return { text, expected, ADDRESS_CHANGE_REFUSED };
}

it('A1de shows the refused address save in German', async () => {
  const { text, ADDRESS_CHANGE_REFUSED } = await refusedSave('de');
  expect(text).toBe(GERMAN.de['pos_sale.address_change_refused']);
  expect(text).not.toBe(ADDRESS_CHANGE_REFUSED);
});

it('A1en shows the refused address save in English', async () => {
  const { text, expected } = await refusedSave('en');
  expect(text).toBe(expected);
  expect(text).toMatch(/\S/);
});
