// @vitest-environment happy-dom
import type { ConnectivityState } from '@tallyui/core';
import { createConnectivityTracker } from '@tallyui/database';
import { act, createElement } from 'react';
// @ts-expect-error The app has react-dom (for the web build) but not @types/react-dom.
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { connectivityVerdict, setConnectivityTracker, useConnectivity } from './use-connectivity';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: { render(node: unknown): void; unmount(): void };
let seen: ConnectivityState[];
let now: number;
let online: boolean;

function Probe({ held }: { held: boolean }) {
  const state = useConnectivity(held);
  seen.push(state);
  return null;
}

function render(held = false) {
  act(() => root.render(createElement(Probe, { held })));
}

function link(up: boolean) {
  online = up;
  act(() => { window.dispatchEvent(new Event(up ? 'online' : 'offline')); });
}

beforeEach(() => {
  root = createRoot(document.createElement('div'));
  seen = [];
  now = 0;
  online = true;
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online);
});
afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

it('gives the browser priority, then a hold, then the tracked state', () => {
  expect(connectivityVerdict({ linkUp: false, held: true, tracked: 'online' })).toBe('offline');
  expect(connectivityVerdict({ linkUp: true, held: true, tracked: 'offline' })).toBe('online');
  expect(connectivityVerdict({ linkUp: true, held: false, tracked: 'offline' })).toBe('offline');
  expect(connectivityVerdict({ linkUp: true, held: false, tracked: 'degraded' })).toBe('degraded');
});

it('follows the browser even before the first tracker', () => {
  render();
  link(false);
  link(true);
  expect(seen).toEqual(['online', 'offline', 'online']);
});

it('forwards link changes until unmount and stays offline through a successful demo pull', () => {
  const tracker = createConnectivityTracker({ now: () => now });
  const down = vi.spyOn(tracker, 'linkDown');
  const up = vi.spyOn(tracker, 'linkUp');
  setConnectivityTracker(tracker);
  render();
  link(false);
  expect(down).toHaveBeenCalledOnce();
  act(() => tracker.recordSuccess());
  expect(seen.at(-1)).toBe('offline');
  link(true);
  expect(up).toHaveBeenCalledOnce();
  expect(seen.at(-1)).toBe('online');
  act(() => root.render(null));
  link(false);
  link(true);
  expect(down).toHaveBeenCalledOnce();
  expect(up).toHaveBeenCalledOnce();
});

it('adds no listener where window has none to add, as on React Native', () => {
  const tracker = createConnectivityTracker({ now: () => now });
  setConnectivityTracker(tracker);
  const original = Object.getOwnPropertyDescriptor(window, 'addEventListener');
  Object.defineProperty(window, 'addEventListener', { configurable: true, value: undefined });
  try {
    expect(() => render()).not.toThrow();
    expect(seen.at(-1)).toBe('online');
    act(() => { tracker.recordFailure({ status: 503 }); });
    now = 30_000;
    act(() => { tracker.recordFailure({ status: 503 }); });
    expect(seen.at(-1)).toBe('degraded');
    expect(() => act(() => root.render(null))).not.toThrow();
  } finally {
    if (original) Object.defineProperty(window, 'addEventListener', original);
    else Reflect.deleteProperty(window, 'addEventListener');
  }
});

it('reports sustained 503s unless held and returns online on success', () => {
  const tracker = createConnectivityTracker({ now: () => now });
  setConnectivityTracker(tracker);
  render();
  act(() => { tracker.recordFailure({ status: 503 }); });
  expect(seen.at(-1)).toBe('online');
  now = 30_000;
  act(() => { tracker.recordFailure({ status: 503 }); });
  expect(seen.at(-1)).toBe('degraded');
  render(true);
  expect(seen.at(-1)).toBe('online');
  render(false);
  expect(seen.at(-1)).toBe('degraded');
  act(() => tracker.recordSuccess());
  expect(seen.at(-1)).toBe('online');
});

it('tells a new tracker once when the browser is already offline', () => {
  online = false;
  const tracker = createConnectivityTracker({ now: () => now });
  const down = vi.spyOn(tracker, 'linkDown');
  setConnectivityTracker(tracker);
  setConnectivityTracker(tracker);
  expect(down).toHaveBeenCalledOnce();
});

it('stops notifying the till for a replaced tracker', () => {
  const previous = createConnectivityTracker({ now: () => now });
  previous.linkDown();
  setConnectivityTracker(previous);
  render();
  const next = createConnectivityTracker({ now: () => now });
  act(() => setConnectivityTracker(next));
  expect(seen).toEqual(['offline', 'online']);
  const current = vi.spyOn(next, 'current');
  act(() => previous.recordSuccess());
  expect(current).not.toHaveBeenCalled();
  expect(seen).toEqual(['offline', 'online']);
});
