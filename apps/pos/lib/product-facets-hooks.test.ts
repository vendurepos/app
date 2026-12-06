// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { storedFacetsKey, useBrandFacetIds, usePublicFacetIds } from './product-facets';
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
