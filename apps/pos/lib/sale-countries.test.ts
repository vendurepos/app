// @vitest-environment happy-dom
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readCountries } from './customer-edit';
import { useSaleCountries } from './sale-address';
import type { Session } from './session';

vi.mock('./customer-edit', async (importOriginal) => ({ ...(await importOriginal<typeof import('./customer-edit')>()), readCountries: vi.fn() }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const read = vi.mocked(readCountries);
const germany = [{ value: 'DE', label: 'Germany' }];
// A fresh object per test: the countries cache is a WeakMap keyed by the session object.
const makeSession = () => ({
  url: 'https://sale-countries.example', email: 'till@example.com', token: 't', settings: {}, stock: { trackInventory: true, outOfStockThreshold: 0 },
} as Session);

let root: { render(node: unknown): void; unmount(): void } | undefined;
let result: ReturnType<typeof useSaleCountries>;

function Probe({ session, wanted, retryKey }: { session: Session; wanted: boolean; retryKey: string }) {
  result = useSaleCountries(session, wanted, retryKey);
  return null;
}
async function render(session: Session, wanted: boolean, retryKey: string) {
  root ??= createRoot(document.createElement('div'));
  await act(async () => root!.render(createElement(Probe, { session, wanted, retryKey })));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
}

beforeEach(() => {
  read.mockReset();
  result = undefined;
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
});

it('a failed read is asked again when the sale or customer changes', async () => {
  read.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(germany);
  const session = makeSession();
  await render(session, true, 'o1|guest');
  expect(result).toBeUndefined();
  await render(session, true, 'o1|guest');
  expect(result).toBeUndefined();
  expect(read).toHaveBeenCalledTimes(1);
  await render(session, true, 'o1|c1');
  expect(result).toEqual(germany);
  expect(read).toHaveBeenCalledTimes(2);
});

it('a good read is made once per session, whatever the key', async () => {
  read.mockResolvedValue(germany);
  const session = makeSession();
  for (const key of ['o1|guest', 'o1|c1', 'o2|guest']) {
    await render(session, true, key);
    expect(result).toEqual(germany);
  }
  expect(read).toHaveBeenCalledTimes(1);
});

it('nothing is read while the pin is not editable', async () => {
  read.mockResolvedValue(germany);
  const session = makeSession();
  await render(session, false, 'o1|guest');
  await render(session, false, 'o1|c1');
  expect(read).not.toHaveBeenCalled();
  expect(result).toBeUndefined();
});
