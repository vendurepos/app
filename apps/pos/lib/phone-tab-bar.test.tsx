// @vitest-environment happy-dom
// @vitest-environment-options {"settings":{"disableIframePageLoading":true}}
import { createRequire, registerHooks } from 'node:module';
import { pathToFileURL } from 'node:url';
import { act } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
import { englishT } from './__fixtures__/app-t-en';

vi.mock('react-native', () => createRequire(import.meta.url)('react-native-web'));
const web = pathToFileURL(createRequire(import.meta.url).resolve('react-native-web')).href;
const svg = 'data:text/javascript,const n=()=>null;export default n;export const Circle=n,Defs=n,G=n,Line=n,Mask=n,Path=n,Polyline=n,Rect=n;';
const uniwind = 'data:text/javascript,export const useCSSVariable=()=>undefined,useResolveClassNames=()=>({});';
const hooks = registerHooks({
  resolve: (specifier, context, next) => specifier === 'react-native' ? { url: web, shortCircuit: true }
    : specifier === 'react-native-svg' ? { url: svg, shortCircuit: true }
    : specifier === 'uniwind' ? { url: uniwind, shortCircuit: true } : next(specifier, context),
});
afterAll(() => hooks.deregister());

const { PhoneTabBar } = await import('./phone-tab-bar');
let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const onTab = vi.fn();
const cartName = 'Cart (4) · €38.38';
const element = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
function render(tab: 'products' | 'cart', count = 4, lit = false) {
  return act(async () => root.render(
    <PhoneTabBar tab={tab} onTab={onTab} count={count} cartName={cartName} lit={lit} t={englishT} />
  ));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  onTab.mockClear();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

it('selects only the open tab and requests each switch by name', async () => {
  await render('products');
  expect(element('tab-products')?.getAttribute('aria-selected')).toBe('true');
  expect(element('tab-cart')?.getAttribute('aria-selected')).toBe('false');
  await act(async () => element('tab-cart')!.click());
  expect(onTab.mock.calls).toEqual([['cart']]);
  await render('cart');
  expect(element('tab-products')?.getAttribute('aria-selected')).toBe('false');
  expect(element('tab-cart')?.getAttribute('aria-selected')).toBe('true');
  await act(async () => element('tab-products')!.click());
  expect(onTab.mock.calls).toEqual([['cart'], ['products']]);
});

it('names the cart with its count and total and shows a badge only above zero', async () => {
  await render('products', 0);
  expect(element('tab-cart-count')).toBeNull();
  await render('products', 4);
  expect(element('tab-cart-count')?.textContent).toBe('4');
  expect(element('tab-cart')?.getAttribute('aria-label')).toBe(cartName);
});

it('highlights the cart only while lit', async () => {
  await render('products', 4, true);
  expect(element('tab-cart')?.contains(element('tab-cart-highlight'))).toBe(true);
  await render('products', 4, false);
  expect(element('tab-cart-highlight')).toBeNull();
});
