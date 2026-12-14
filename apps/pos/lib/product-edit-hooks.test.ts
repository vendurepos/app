// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useProductEditAdvertised, useProductEditSelection } from './product-edit';
import type { Session } from './session';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: { render(node: unknown): void; unmount(): void };
beforeEach(() => { root = createRoot(document.createElement('div')); });
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

let selection: ReturnType<typeof useProductEditSelection<string>>;
function Selection({ available }: { available: boolean }) {
  selection = useProductEditSelection<string>(available);
  return null;
}

it('#883: the edit selection clears when the sheet gate shuts and does not come back when it opens again', () => {
  const render = (available: boolean) => act(() => root.render(createElement(Selection, { available })));
  render(true);
  act(() => selection[1]('mug'));
  expect(selection[0]).toBe('mug');
  render(true);
  expect(selection[0]).toBe('mug');
  render(false);
  expect(selection[0]).toBeNull();
  render(true);
  expect(selection[0]).toBeNull();
});

const sessionA = { url: 'https://a.test', token: 'a' } as Session;
const sessionB = { url: 'https://b.test', token: 'b' } as Session;
let advertised: boolean;
function Advertised({ session }: { session: Session }) {
  advertised = useProductEditAdvertised(session);
  return null;
}

it('useProductEditAdvertised resets to false when the session changes', async () => {
  vi.stubGlobal('fetch', (url: string) => url.startsWith(sessionA.url)
    ? Promise.resolve(Response.json({ productEdit: { v: 1 } })) : new Promise(() => {}));
  act(() => root.render(createElement(Advertised, { session: sessionA })));
  await act(async () => {});
  expect(advertised).toBe(true);
  act(() => root.render(createElement(Advertised, { session: sessionB })));
  await act(async () => {});
  expect(advertised).toBe(false);
});

it('useProductEditAdvertised ignores a late answer for the session it left', async () => {
  let answer!: (response: Response) => void;
  vi.stubGlobal('fetch', (url: string) => new Promise<Response>(resolve => {
    if (url.startsWith(sessionA.url)) answer = resolve;
  }));
  act(() => root.render(createElement(Advertised, { session: sessionA })));
  act(() => root.render(createElement(Advertised, { session: sessionB })));
  await act(async () => { answer(Response.json({ productEdit: { v: 1 } })); });
  expect(advertised).toBe(false);
});
