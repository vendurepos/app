// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { act } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterAll, expect, it, vi } from 'vitest';
import { APP_CATALOGUES } from './app-strings';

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
  'pos_sale.sale_partly_paid': 'Dieser Verkauf ist teilweise bezahlt.',
  'vendurepos.reopen.open_sale_parked': '{refusal} Der Verkauf wartet in Geparkt.',
  'vendurepos.till_screen.parked_by_another': 'Ein anderer Kassierer hat diesen Verkauf geparkt.',
} };

const { SALE_PARTLY_PAID } = await import('@tallyui/pos');
const { I18nProvider, saleErrorText, useT } = await import('@tallyui/components');
const { OPEN_SALE_PARKED_BY_ANOTHER, useSaleRefusalLine, useOpenSaleRefusalLine } = await import('./refusal-line');
type Hook = typeof useSaleRefusalLine;
let set: (refusal: string | null) => void;
let expected: string;
function Probe({ hook }: { hook: Hook }) {
  const [text, setter] = hook();
  set = setter;
  expected = saleErrorText(useT(), SALE_PARTLY_PAID);
  return <div data-testid="line">{text}</div>;
}

async function line(hook: Hook, locale: 'de' | 'en', refusal: string, next?: 'en' | null) {
  const host = document.createElement('div');
  const root = createRoot(host);
  const render = (lang: 'de' | 'en') => act(async () => root.render(
    <I18nProvider locale={lang} resources={lang === 'de' ? GERMAN : APP_CATALOGUES}><Probe hook={hook} /></I18nProvider>
  ));
  await render(locale);
  await act(async () => set(refusal));
  if (next === 'en') await render(next);
  if (next === null) await act(async () => set(null));
  const text = host.querySelector('[data-testid="line"]')!.textContent;
  await act(async () => root.unmount());
  return text;
}

it("L1de a sale refusal line shows TallyUI's refusal in German (#1057)", async () => {
  const text = await line(useSaleRefusalLine, 'de', SALE_PARTLY_PAID);
  expect(text).toBe('Dieser Verkauf ist teilweise bezahlt.');
  expect(text).not.toBe(SALE_PARTLY_PAID);
});
it('L1en a sale refusal line shows the English refusal', async () => {
  const text = await line(useSaleRefusalLine, 'en', SALE_PARTLY_PAID);
  expect(text).toBe(expected);
  expect(text).toMatch(/\S/);
});
it('L2 a refusal line already on screen follows a language switch (#1057)', async () => {
  const text = await line(useSaleRefusalLine, 'de', SALE_PARTLY_PAID, 'en');
  expect(text).toBe(expected);
  expect(text).not.toBe('Dieser Verkauf ist teilweise bezahlt.');
});
it('L3 a cleared refusal line is empty', async () => {
  expect(await line(useSaleRefusalLine, 'de', SALE_PARTLY_PAID, null)).toBe('');
});
it('O1de the open-sale line words a TallyUI refusal in German (#1057)', async () => {
  expect(await line(useOpenSaleRefusalLine, 'de', SALE_PARTLY_PAID)).toBe('Dieser Verkauf ist teilweise bezahlt. Der Verkauf wartet in Geparkt.');
});
it('O2de the open-sale line for a sale another cashier parked is in German', async () => {
  expect(await line(useOpenSaleRefusalLine, 'de', OPEN_SALE_PARKED_BY_ANOTHER)).toBe('Ein anderer Kassierer hat diesen Verkauf geparkt.');
});
