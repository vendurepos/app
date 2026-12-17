import { beforeEach, expect, it } from 'vitest';
import type { KeyValueStore } from './session';
import { readSessionEpochs, recordSessionEpoch, servedEpochKey, sessionEpochsKey, withSessionEpoch } from './session-epochs';

const store = { url: 'https://store.example' };
let kv: KeyValueStore;
beforeEach(() => {
  const records = new Map<string, string>();
  kv = {
    getItem: key => records.get(key) ?? null,
    setItem: (key, value) => { records.set(key, value); },
    removeItem: key => { records.delete(key); },
  };
});

it('R-1', () => {
  kv.setItem(servedEpochKey(store), 'e1');
  recordSessionEpoch(store, 's1', kv);
  expect(readSessionEpochs(store, kv)).toEqual({ s1: 'e1' });
});

it('R-2', () => {
  kv.setItem(servedEpochKey(store), 'e1');
  recordSessionEpoch(store, 's1', kv);
  kv.setItem(servedEpochKey(store), 'e2');
  recordSessionEpoch(store, 's1', kv);
  recordSessionEpoch(store, 's2', kv);
  expect(readSessionEpochs(store, kv)).toEqual({ s1: 'e1', s2: 'e2' });
});

it('R-3', () => {
  recordSessionEpoch(store, 's1', kv);
  expect(kv.getItem(sessionEpochsKey(store))).toBeNull();
});

it('R-4', () => {
  kv.setItem(servedEpochKey(store), 'e1');
  kv.setItem(sessionEpochsKey(store), 'not json');
  recordSessionEpoch(store, 's1', kv);
  expect(kv.getItem(sessionEpochsKey(store))).toBe('not json');
  expect(readSessionEpochs(store, kv)).toEqual({});
});

it('R-5', () => {
  kv.setItem(servedEpochKey(store), 'e1');
  kv.setItem = () => { throw new Error('write failed'); };
  expect(() => recordSessionEpoch(store, 's1', kv)).not.toThrow();
});

it('R-6', () => {
  const other = { url: 'https://other.example' };
  kv.setItem(servedEpochKey(store), 'e1');
  kv.setItem(servedEpochKey(other), 'e2');
  recordSessionEpoch(store, 's1', kv);
  recordSessionEpoch(other, 's1', kv);
  expect(readSessionEpochs(store, kv)).toEqual({ s1: 'e1' });
  expect(readSessionEpochs(other, kv)).toEqual({ s1: 'e2' });
});

it('R-7', () => {
  kv.setItem(sessionEpochsKey(store), JSON.stringify({ s1: 5, s2: 'e1' }));
  expect(readSessionEpochs(store, kv)).toEqual({ s2: 'e1' });
});

const register = { actions: { openSession: async () => ({ id: 's9' }) }, other: 1 };

it('W-1', async () => {
  kv.setItem(servedEpochKey(store), 'e1');
  const wrapped = withSessionEpoch(register, store, kv);
  await expect(wrapped.actions.openSession()).resolves.toEqual({ id: 's9' });
  expect(readSessionEpochs(store, kv)).toEqual({ s9: 'e1' });
  expect(wrapped.other).toBe(1);
});

it('W-2', async () => {
  kv.setItem(servedEpochKey(store), 'e1');
  const error = new Error('refused');
  const wrapped = withSessionEpoch({ actions: { openSession: async () => { throw error; } } }, store, kv);
  await expect(wrapped.actions.openSession()).rejects.toBe(error);
  expect(kv.getItem(sessionEpochsKey(store))).toBeNull();
});

it('W-3', async () => {
  kv.setItem(servedEpochKey(store), 'e1');
  kv.setItem = () => { throw new Error('write failed'); };
  await expect(withSessionEpoch(register, store, kv).actions.openSession()).resolves.toEqual({ id: 's9' });
});
