import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createLaterScreens, type LaterScreens } from './later-screens';

const screens = {} as LaterScreens;
/** window's own listeners: how many `online` ones are left, and the event itself. */
let online: Set<() => void>;
const goOnline = () => { for (const listener of [...online]) listener(); };

beforeEach(() => {
  online = new Set();
  vi.stubGlobal('window', {
    addEventListener: (type: string, listener: () => void) => { if (type === 'online') online.add(listener); },
    removeEventListener: (type: string, listener: () => void) => { if (type === 'online') online.delete(listener); },
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

/** A load the test settles itself; `load` counts the calls. */
function setup() {
  const pending: { resolve(value: LaterScreens): void; reject(error: Error): void }[] = [];
  const load = vi.fn(() => new Promise<LaterScreens>((resolve, reject) => pending.push({ resolve, reject })));
  const later = createLaterScreens(load);
  const seen: string[] = [];
  later.subscribe(() => seen.push(later.current().status));
  const settle = async (how: 'resolve' | 'reject') => {
    if (how === 'resolve') pending.shift()!.resolve(screens);
    else pending.shift()!.reject(new Error('Loading script failed'));
    await new Promise((done) => setTimeout(done));
  };
  return { later, load, seen, settle };
}

it('starts one load for two calls, and none once it is ready', async () => {
  const { later, load, seen, settle } = setup();
  later.start();
  later.start();
  expect(load).toHaveBeenCalledTimes(1);
  expect(later.current()).toEqual({ status: 'loading' });
  await settle('resolve');
  expect(later.current()).toEqual({ status: 'ready', screens });
  expect(seen).toEqual(['ready']);
  later.start();
  expect(load).toHaveBeenCalledTimes(1);
  expect(online.size).toBe(0);
  expect(console.warn).not.toHaveBeenCalled();
});

it('says a rejected load failed, once, and start() tries again', async () => {
  const { later, load, seen, settle } = setup();
  later.start();
  await settle('reject');
  expect(later.current()).toEqual({ status: 'failed' });
  expect(console.warn).toHaveBeenCalledTimes(1);
  expect(online.size).toBe(1);
  later.start();
  expect(load).toHaveBeenCalledTimes(2);
  await settle('resolve');
  expect(seen).toEqual(['failed', 'loading', 'ready']);
  expect(online.size).toBe(0);
});

it('starts again when the browser is back online, once per event, and leaves no listener after a success', async () => {
  const { later, load, settle } = setup();
  later.start();
  await settle('reject');
  goOnline();
  goOnline();
  expect(load).toHaveBeenCalledTimes(2);
  await settle('reject');
  expect(online.size).toBe(1);
  goOnline();
  expect(load).toHaveBeenCalledTimes(3);
  await settle('resolve');
  expect(later.current()).toEqual({ status: 'ready', screens });
  expect(online.size).toBe(0);
  goOnline();
  expect(load).toHaveBeenCalledTimes(3);
});

it('works where there is no window', async () => {
  vi.stubGlobal('window', undefined);
  const { later, settle } = setup();
  later.start();
  await settle('reject');
  later.start();
  await settle('resolve');
  expect(later.current().status).toBe('ready');
});
