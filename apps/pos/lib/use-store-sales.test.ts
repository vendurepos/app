// @vitest-environment happy-dom
import type { VendureMoneyUnits } from '@tallyui/connector-vendure';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { Session } from './session';
import { initialSalesFilters } from './till-reports';
import { useStoreSales } from './use-store-sales';

it('fetches both ranges again only when a money unit field changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetch = vi.fn(async () => new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const session = { url: 'https://store.test', token: 't' } as Session;
  const filters = initialSalesFilters(new Date('2026-10-01'), 'UTC');
  const root = createRoot(document.createElement('div'));
  function Probe({ units }: { units: VendureMoneyUnits }) {
    useStoreSales({ session, units, filters, timezone: 'UTC', refreshKey: '' });
    return null;
  }
  const render = (precision: number) => act(async () => root.render(createElement(Probe, {
    units: { precision, currency: 'JPY', capabilities: { moneyUnits: 'store' } },
  })));
  try {
    await render(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    await render(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    await render(3);
    expect(fetch).toHaveBeenCalledTimes(4);
  } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
});
