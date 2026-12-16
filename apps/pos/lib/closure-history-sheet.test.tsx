// @vitest-environment happy-dom
import type { VendureMoneyUnits } from '@tallyui/connector-vendure';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { ClosureList } from './closure-history-sheet';
import type { Session } from './session';

vi.mock('react-native', () => ({ Platform: { OS: 'web' }, ScrollView: 'div' }));
vi.mock('@tallyui/components', () => ({ Text: () => null, useT: () => (key: string) => key }));

it('waits for units and refetches closures only when a unit field changes', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const fetch = vi.fn(async () => new Response(null, { status: 403 }));
  vi.stubGlobal('fetch', fetch);
  const session = { url: 'https://store.test', token: 't' } as Session;
  const props = { active: true, session, closures: null, registerId: 'reg', storeKey: 'key', store: 'Store',
    currency: 'JPY', timezone: 'UTC', blind: false, ownSession: null };
  const root = createRoot(document.createElement('div'));
  const render = (units: VendureMoneyUnits | null) => act(async () => root.render(createElement(ClosureList, { ...props, units })));
  const units = { precision: 2, currency: 'JPY', capabilities: { moneyUnits: 'store' as const } };
  try {
    await render(null);
    expect(fetch).not.toHaveBeenCalled();
    await render(units);
    expect(fetch).toHaveBeenCalledTimes(1);
    await render({ ...units, capabilities: { ...units.capabilities } });
    expect(fetch).toHaveBeenCalledTimes(1);
    await render({ ...units, precision: 3 });
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { act(() => root.unmount()); vi.unstubAllGlobals(); }
});
