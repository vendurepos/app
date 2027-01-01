// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useCatalogueEditable, useProductEditAdvertised, useProductEditSelection } from './product-edit';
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

// app#1476: the hook rendered for real, against a store that answers only when told to.
type Call = { url: string; signal?: AbortSignal | null; answered?: true; answer(body: unknown): Promise<void> };
let calls: Call[];
const step = (run: () => void, ms = 0) => act(async () => { run(); await vi.advanceTimersByTimeAsync(ms); });
const wait = (ms: number) => step(() => {}, ms);
const leave = () => step(() => root.unmount());
/** The requests to that store that are neither answered nor ended. */
const stillOpen = (store: { url: string }) => calls.filter(call => call.url.startsWith(store.url) && !call.answered && !call.signal?.aborted);
function startSilentStore() {
  calls = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('fetch', (url: string, { signal }: RequestInit) => new Promise((resolve, reject) => {
    const stop = () => reject(signal?.reason);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop);
    const call: Call = { url, signal, answer: data => step(() => { call.answered = true; resolve({ ok: true, status: 200, json: async () => data }); }) };
    calls.push(call);
  }));
}
afterEach(() => { vi.useRealTimers(); });
const settings = { pricesIncludeTax: true } as Session['settings'];
const storeA = { ...sessionA, settings }, storeB = { ...sessionB, settings };
let access: ReturnType<typeof useCatalogueEditable>;
function Editable({ session }: { session: Session }) { access = useCatalogueEditable(session, 'EUR'); return null; }
const show = (Probe: typeof Editable, session: Session) => step(() => root.render(createElement(Probe, { session })));

it('both catalogue edit reads end with their session and on unmount', async () => {
  startSilentStore();
  await show(Editable, storeA);
  expect(stillOpen(storeA)).toHaveLength(1);
  await calls[0].answer({ permissions: ['UpdateCatalog'] });
  expect(stillOpen(storeA)).toHaveLength(1);
  await show(Editable, storeB);
  expect(stillOpen(storeA)).toHaveLength(0);
  expect(stillOpen(storeB)).toHaveLength(1);
  await leave();
  expect(stillOpen(storeB)).toHaveLength(0);
});

it('a slow store keeps its product edit: answers after 11 seconds each still count', async () => {
  startSilentStore();
  await show(Editable, storeA);
  await wait(11_000);
  await calls[0].answer({ permissions: ['UpdateCatalog'] });
  await wait(11_000);
  expect(access).toEqual({ editable: false, priceEditable: false });
  await calls[1].answer({ data: { activeChannel: { id: '1', defaultCurrencyCode: 'EUR', pricesIncludeTax: true } } });
  expect(access).toEqual({ editable: true, priceEditable: true });
});

it('the product edit capability read ends with its session and on unmount', async () => {
  startSilentStore();
  await show(Advertised, storeA);
  expect(stillOpen(storeA)).toHaveLength(1);
  await show(Advertised, storeB);
  expect(stillOpen(storeA)).toHaveLength(0);
  expect(stillOpen(storeB)).toHaveLength(1);
  await leave();
  expect(stillOpen(storeB)).toHaveLength(0);
});
