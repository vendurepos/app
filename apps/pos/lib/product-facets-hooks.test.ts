// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cachedPublicFacets, loadStoredFacets, storedFacetsKey, useBrandFacetIds, usePublicFacetIds } from './product-facets';
import { defaultStore, type Session } from './session';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const storedList = JSON.stringify([
  { id: '1', code: 'category' }, { id: '2', code: 'brand' }, { id: '4', code: 'colour' },
]);
const makeSession = (url: string) => ({
  url, email: 'till@example.com', token: 't', settings: {}, stock: { trackInventory: true, outOfStockThreshold: 0 },
} as Session);

let root: { render(node: unknown): void; unmount(): void } | undefined;
let result: ReadonlySet<string> | null | undefined;

function BrandProbe({ session }: { session: Session }) {
  result = useBrandFacetIds(session);
  return null;
}
function ShownProbe({ session }: { session: Session }) {
  result = usePublicFacetIds(session);
  return null;
}
async function render(Probe: typeof BrandProbe, session: Session) {
  result = undefined;
  root = createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(Probe, { session })));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}
function unmount() {
  act(() => root?.unmount());
  root = undefined;
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
});
afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

it("useBrandFacetIds answers the stored list's brand ids when the first read fails", async () => {
  const session = makeSession('https://facet-hooks-brand.example');
  defaultStore().setItem(storedFacetsKey(session), storedList);
  await render(BrandProbe, session);
  expect(result).toEqual(new Set(['2']));
});

it('a later good read under another sign-in of the same store wins over an older one in memory (#664)', async () => {
  const sessionA = makeSession('https://facet-hooks-stale.example');
  const sessionB = { ...sessionA, barcodeField: 'sku' };
  const brand = { id: '2', code: 'brand' };
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200,
    json: async () => ({ data: { facets: { items: [brand, { id: '5', code: 'colour' }] } } }),
  }));
  await render(ShownProbe, sessionA);
  expect(result).toEqual(new Set(['2', '5']));
  unmount();

  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200,
    json: async () => ({ data: { facets: { items: [brand] } } }),
  }));
  await render(ShownProbe, sessionB);
  expect(result).toEqual(new Set(['2']));
  unmount();

  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')));
  await render(ShownProbe, sessionA);
  expect(result).toEqual(new Set(['2']));
});

it("usePublicFacetIds answers the stored list's shown ids when the first read fails", async () => {
  const session = makeSession('https://facet-hooks-shown.example');
  defaultStore().setItem(storedFacetsKey(session), storedList);
  await render(ShownProbe, session);
  expect(result).toEqual(new Set(['2', '4']));
});

it('with nothing stored, a failed first read leaves both hooks empty', async () => {
  const session = makeSession('https://facet-hooks-none.example');
  await render(BrandProbe, session);
  expect(result).toBeNull();
  unmount();
  await render(ShownProbe, session);
  expect(result).toBeNull();
});

// app#1476: the hook rendered for real, against a store that answers only when told to.
type Call = { url: string; signal?: AbortSignal | null; answered?: true; answer(body: unknown): Promise<void> };
let calls: Call[];
const step = (run: () => void, ms = 0) => act(async () => { run(); await vi.advanceTimersByTimeAsync(ms); });
const leave = () => step(() => root!.unmount());
/** The requests to that store that are neither answered nor ended. */
const stillOpen = (store: { url: string }) => calls.filter(call => call.url.startsWith(store.url) && !call.answered && !call.signal?.aborted);
/** `deaf`: requests ignore their signal, so an answer can still arrive after the abort. */
function startSilentStore(deaf = false) {
  calls = [];
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubGlobal('fetch', (url: string, { signal }: RequestInit) => new Promise((resolve, reject) => {
    const stop = () => reject(signal?.reason);
    if (!deaf && signal?.aborted) stop();
    else if (!deaf) signal?.addEventListener('abort', stop);
    const call: Call = { url, signal, answer: data => step(() => { call.answered = true; resolve({ ok: true, status: 200, json: async () => data }); }) };
    calls.push(call);
  }));
}
afterEach(() => { vi.useRealTimers(); });
const show = (Probe: typeof BrandProbe, session: Session) => {
  root ??= createRoot(document.createElement('div'));
  return step(() => root!.render(createElement(Probe, { session })));
};
const facets = (id: string) => ({ data: { facets: { items: [{ id, code: 'brand' }] } } });
const probes = [['useBrandFacetIds', BrandProbe], ['usePublicFacetIds', ShownProbe]] as const;

it.each(probes)('%s ends its read with its session and on unmount', async (name, Probe) => {
  startSilentStore();
  const storeA = makeSession(`https://a-${name}.example`), storeB = makeSession(`https://b-${name}.example`);
  await show(Probe, storeA);
  expect(stillOpen(storeA)).toHaveLength(1);
  await show(Probe, storeB);
  expect(stillOpen(storeA)).toHaveLength(0);
  expect(stillOpen(storeB)).toHaveLength(1);
  await leave();
  expect(stillOpen(storeB)).toHaveLength(0);
});

it.each(probes)('%s: an ended read that still answers does not replace the newer list, in memory or on the device', async (name, Probe) => {
  startSilentStore(true);
  const store = makeSession(`https://late-${name}.example`), key = storedFacetsKey(store);
  await show(Probe, store);
  await show(Probe, { ...store });
  await calls[1].answer(facets('9'));
  await calls[0].answer(facets('2'));
  expect(result).toEqual(new Set(['9']));
  expect(cachedPublicFacets(key)).toEqual([{ id: '9', code: 'brand' }]);
  expect(loadStoredFacets(key)).toEqual([{ id: '9', code: 'brand' }]);
});

it.each(probes)('%s: an ended read does not put the stored list in memory', async (name, Probe) => {
  startSilentStore();
  const store = makeSession(`https://ended-${name}.example`), key = storedFacetsKey(store);
  defaultStore().setItem(key, storedList);
  await show(Probe, store);
  await leave();
  expect(stillOpen(store)).toHaveLength(0);
  expect(cachedPublicFacets(key)).toBeNull();
});
