import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSwitchLock, SWITCH_LOCK_MAX_MS } from './switch-lock';

describe('createSwitchLock', () => {
  let calls: boolean[];
  let lock: ReturnType<typeof createSwitchLock>;

  beforeEach(() => {
    vi.useFakeTimers();
    calls = [];
    lock = createSwitchLock(expired => calls.push(expired));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not report expiry when a switch ends before the bound', () => {
    lock.update(true);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(9_999);
    lock.update(false);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(20_000);
    expect(calls).toEqual([]);
  });

  it('reports expiry at the bound only once for a hung switch', () => {
    lock.update(true);
    vi.advanceTimersByTime(9_999);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(calls).toEqual([true]);
    lock.update(true);
    expect(calls).toEqual([true]);
    vi.advanceTimersByTime(20_000);
    expect(calls).toEqual([true]);
  });

  it('gives a new switch a fresh bound after a hung switch ends', () => {
    lock.update(true);
    vi.advanceTimersByTime(10_000);
    expect(calls).toEqual([true]);
    lock.update(false);
    expect(calls).toEqual([true, false]);
    lock.update(true);
    expect(calls).toEqual([true, false]);
    vi.advanceTimersByTime(10_000);
    expect(calls).toEqual([true, false, true]);
  });

  it('does not restart the bound on repeated switching updates', () => {
    lock.update(true);
    vi.advanceTimersByTime(6_000);
    lock.update(true);
    expect(calls).toEqual([]);
    vi.advanceTimersByTime(4_000);
    expect(calls).toEqual([true]);
  });

  it('does not notify while idle and cancels the timer on dispose', () => {
    expect(calls).toEqual([]);
    lock.update(false);
    expect(calls).toEqual([]);
    lock.update(true);
    lock.dispose();
    vi.advanceTimersByTime(20_000);
    expect(calls).toEqual([]);
  });

  it('defaults to a ten-second bound', () => {
    expect(SWITCH_LOCK_MAX_MS).toBe(10_000);
  });
});
