// @vitest-environment happy-dom
import { act, createElement, useEffect } from 'react';
// @ts-expect-error The app has react-dom but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BLIND_CLOSE_KEY_PREFIX, type CloserBlind, registerWasRead, useCloserBlind } from './register-blind';
import type { KeyValueStore } from './session';

const key = BLIND_CLOSE_KEY_PREFIX + 'store-a.reg-a';
const records = new Map<string, string>();
let store: KeyValueStore;
let root: ReturnType<typeof createRoot>;
let closer: CloserBlind;
const renders: boolean[] = [];

type Props = { liveBlind: boolean; status: string | undefined; closureShown: boolean; loaded: boolean; registerId: string; storeKey: string };
function Till({ liveBlind, status, closureShown, loaded, registerId, storeKey }: Props) {
  const current = useCloserBlind(storeKey, registerId, liveBlind, store);
  closer = current;
  renders.push(current.blind);
  useEffect(() => { current.follow(status, closureShown, loaded); }, [status, liveBlind, closureShown, current.pressed, loaded]);
  return null;
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  records.clear();
  store = {
    getItem: k => records.get(k) ?? null,
    setItem: (k, value) => { records.set(k, value); },
    removeItem: k => { records.delete(k); },
  };
  renders.length = 0;
  root = createRoot(document.createElement('div'));
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
});

function render(liveBlind: boolean, status: string | undefined, closureShown = false, loaded = true, registerId = 'reg-a', storeKey = 'store-a') {
  act(() => root.render(createElement(Till, { liveBlind, status, closureShown, loaded, registerId, storeKey })));
}

function unmountTill() {
  act(() => root.render(null));
  renders.length = 0;
}

function pressPending() {
  let resolve!: () => void;
  const pending = new Promise<void>(finish => { resolve = finish; });
  let closing!: Promise<void>;
  act(() => { closing = closer.close('counting', () => pending); });
  expect(closer.pressed).toBe(true);
  return async () => {
    await act(async () => { resolve(); await closing; });
  };
}

function expectBlindUntilDone() {
  expect(renders.length).toBeGreaterThan(0);
  expect(renders).not.toContain(false);
  act(() => closer.done());
  render(false, undefined);
  expect(closer.pressed).toBe(false);
  expect(closer.blind).toBe(false);
}

it('stays blind when the cashier is ended after the press and before the closed session is seen', async () => {
  render(true, 'counting');
  const finish = pressPending();
  render(false, 'counting');
  render(false, 'closed');
  await finish();
  render(false, undefined, true);
  expectBlindUntilDone();
});

it('stays blind when the till never sees the closed session', async () => {
  render(true, 'counting');
  const finish = pressPending();
  render(false, 'counting');
  await finish();
  expect(closer.pressed).toBe(true);
  render(false, undefined, true);
  expectBlindUntilDone();
});

it('is blind from the first render after a reload mid-close', async () => {
  render(true, 'counting');
  const finish = pressPending();
  unmountTill();
  render(false, undefined, false, false);
  expect(renders[0]).toBe(true);
  render(false, 'closed');
  await finish();
  render(false, undefined, true);
  expectBlindUntilDone();
});

it('a stored record is not believed once the session is not closing', () => {
  store.setItem(key, '1');
  render(false, 'open');
  expect(closer.blind).toBe(false);
  unmountTill();
  render(false, undefined);
  expect(closer.blind).toBe(false);
});

it("an approver's close replaces a blind closer's record", async () => {
  store.setItem(key, '1');
  render(false, 'open');
  render(false, 'counting');
  await act(async () => { await closer.close('counting', async () => {}); });
  expect(store.getItem(key)).toBeNull();
  unmountTill();
  render(false, 'closed');
  expect(closer.blind).toBe(false);
});

it("an approver who finishes a blind closer's close does not unblind it", async () => {
  store.setItem(key, '1');
  render(false, 'closed');
  await act(async () => { await closer.close('closed', async () => {}); });
  expect(store.getItem(key)).toBe('1');
  render(false, undefined, true);
  expectBlindUntilDone();
  expect(store.getItem(key)).toBe('1');
});

it("a blind cashier who retries an approver's failed close is kept blind", async () => {
  render(false, 'counting');
  const error = new Error();
  await act(async () => {
    await expect(closer.close('counting', async () => { throw error; })).rejects.toBe(error);
  });
  render(true, 'counting');
  renders.length = 0;
  await act(async () => { await closer.close('counting', async () => {}); });
  expect(store.getItem(key)).toBe('1');
  render(false, 'counting');
  render(false, undefined, true);
  expectBlindUntilDone();
});

it("a blind cashier who finishes an approver's interrupted close is kept blind", async () => {
  render(false, 'closed');
  render(true, 'closed');
  renders.length = 0;
  await act(async () => { await closer.close('closed', async () => {}); });
  expect(store.getItem(key)).toBe('1');
  render(false, 'closed');
  render(false, undefined, true);
  expectBlindUntilDone();
});

it("a second press during a close keeps the first closer's record", async () => {
  render(true, 'counting');
  const finish = pressPending();
  render(false, 'counting');
  const error = new Error();
  error.name = 'RegisterTenderInProgressError';
  await act(async () => {
    await expect(closer.close('counting', async () => { throw error; })).rejects.toBe(error);
  });
  expect(closer.pressed).toBe(true);
  await act(async () => {
    expect(await closer.close('counting', async () => 'joined')).toBe('joined');
  });
  expect(store.getItem(key)).toBe('1');
  expect(renders).not.toContain(false);
  await finish();
});

it('the record is written before the close starts', async () => {
  render(true, 'counting');
  await act(async () => {
    expect(await closer.close('counting', async () => store.getItem(key))).toBe('1');
  });
});

it('a close that fails after the session was closed stays blind until Done', async () => {
  render(true, 'counting');
  const error = new Error();
  await act(async () => {
    await expect(closer.close('counting', async () => { throw error; })).rejects.toBe(error);
  });
  render(false, 'counting');
  render(false, 'closed');
  await act(async () => { await closer.close('closed', async () => {}); });
  render(false, undefined, true);
  expectBlindUntilDone();
  expect(store.getItem(key)).toBe('1');
});

it('a failed close is released when the session is open again', async () => {
  render(true, 'counting');
  const error = new Error();
  await act(async () => {
    await expect(closer.close('counting', async () => { throw error; })).rejects.toBe(error);
  });
  render(false, 'open');
  expect(closer.blind).toBe(false);
  expect(closer.pressed).toBe(false);
});

it.each([
  'RegisterApprovalRequiredError',
  'RegisterTenderInProgressError',
  'RegisterSaleSavingError',
  'RegisterSessionRequiredError',
])('a refused close gives the count back to the live identity (%s)', async name => {
  render(true, 'counting');
  const error = new Error('refused');
  error.name = name;
  await act(async () => {
    await expect(closer.close('counting', async () => { throw error; })).rejects.toBe(error);
  });
  expect(closer.pressed).toBe(false);
  render(false, 'counting');
  expect(closer.blind).toBe(false);
});

it('an approver who retries a failed close stays blind, and so does the record', async () => {
  render(true, 'counting');
  const error = new Error();
  await act(async () => {
    await expect(closer.close('counting', async () => { throw error; })).rejects.toBe(error);
  });
  render(false, 'counting');
  await act(async () => { await closer.close('counting', async () => {}); });
  expect(store.getItem(key)).toBe('1');
  expect(closer.blind).toBe(true);
});

it('a storage that throws does not stop a close', async () => {
  const fail = (): never => { throw new Error('storage unavailable'); };
  store = { getItem: fail, setItem: fail, removeItem: fail };
  render(true, 'counting');
  await act(async () => {
    expect(await closer.close('counting', async () => 'closed')).toBe('closed');
  });
  render(false, 'closed');
  render(false, undefined, true);
  expectBlindUntilDone();
});

it("another register's record is not read", () => {
  store.setItem(key, '1');
  render(false, 'closed', false, true, 'reg-b');
  expect(closer.blind).toBe(false);
});

it('the record is read again when the till comes back to a register', () => {
  store.setItem(key, '1');
  render(false, undefined, false, false, 'reg-a');
  render(false, undefined, false, true, 'reg-b');
  expect(closer.blind).toBe(false);
  renders.length = 0;
  render(false, undefined, false, false, 'reg-a');
  render(false, 'closed', false, true, 'reg-a');
  expect(renders).not.toContain(false);
});

it("a close in another store with the same register id keeps this store's record", async () => {
  store.setItem(key, '1');
  render(false, 'counting', false, true, 'reg-a', 'store-b');
  expect(closer.blind).toBe(false);
  await act(async () => { await closer.close('counting', async () => {}); });
  expect(store.getItem(key)).toBe('1');
  renders.length = 0;
  render(false, undefined, false, false, 'reg-a', 'store-a');
  expect(renders[0]).toBe(true);
  expect(renders).not.toContain(false);
});

it('stays blind when the first register read fails after a reload mid-close', async () => {
  render(true, 'counting');
  const finish = pressPending();
  unmountTill();
  render(false, undefined, false, false);
  render(false, undefined, false, registerWasRead({ enabled: true, loading: false, session: null, lastClosed: null }));
  expect(closer.blind).toBe(true);
  expect(renders).not.toContain(false);
  render(false, undefined, false, registerWasRead({ enabled: true, loading: false, session: null, lastClosed: {} }));
  expect(closer.blind).toBe(false);
  await finish();
});
