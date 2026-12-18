// @vitest-environment happy-dom
import type { ServerCapabilities } from '@tallyui/core';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { defaultStore, sessionContext, sessionKey, type Session } from './session';
import { terminalFindAdvertised, useTerminalFind } from './terminal-find';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const session: Session = { url: 'https://store.test', channelToken: 'pos', email: 'cashier@example.com', token: 'test-token',
  settings: { currency: 'EUR', pricesIncludeTax: false, taxRatesPpm: { default: 0 } },
  stock: { trackInventory: true, outOfStockThreshold: 2 } };
const key = `tally.terminalFind:${sessionKey(session)}`;
afterEach(() => { defaultStore().removeItem(key); vi.unstubAllGlobals(); });

it.each([
  [{ terminalFind: { v: 1 } }, true], [{ terminalFind: { v: 2 } }, true],
  [{ terminalFind: { v: 0 } }, false], [{ terminalFind: { v: 1.5 } }, false],
  [{ terminalFind: { v: '1' } }, false], [{}, false], [null, false],
])('a1: parses terminalFind in %j as %s', (info, advertised) => {
  expect(terminalFindAdvertised(info)).toBe(advertised);
});

it('a2: remembers the advertisement offline, isolates sessions and refreshes on capabilities changes', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json({ terminalFind: { v: 1 } }))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({}, { status: 503 }))
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(Response.json({}));
  vi.stubGlobal('fetch', fetch);
  const values: boolean[] = [];
  function Probe(props: { session: Session; capabilities?: ServerCapabilities }) {
    values.push(useTerminalFind(props.session, props.capabilities));
    return null;
  }
  const first = createRoot(document.createElement('div'));
  await act(async () => first.render(createElement(Probe, { session })));
  expect(values[0]).toBe(false);
  expect(values.at(-1)).toBe(true);
  expect(defaultStore().getItem(key)).toBe('1');
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe(`${session.url}/tally/v1/info`);
  expect(init?.headers).toEqual(sessionContext(session).headers);
  act(() => first.unmount());
  expect(init?.signal?.aborted).toBe(true);

  const second = createRoot(document.createElement('div'));
  await act(async () => second.render(createElement(Probe, { session })));
  expect(values.at(-1)).toBe(true);
  const capabilities = { orderCreate: 1, register: 1 };
  await act(async () => second.render(createElement(Probe, { session, capabilities })));
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(values.at(-1)).toBe(true);
  const other = { ...session, channelToken: 'other' };
  await act(async () => second.render(createElement(Probe, { session: other, capabilities })));
  expect(values.at(-1)).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(4);
  await act(async () => second.render(createElement(Probe, { session, capabilities })));
  expect(values.at(-1)).toBe(false);
  expect(defaultStore().getItem(key)).toBe('0');
  act(() => second.unmount());
});
