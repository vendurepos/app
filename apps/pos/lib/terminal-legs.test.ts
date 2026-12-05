import { expect, it } from 'vitest';
import type { KeyValueStore } from './session';
import { TERMINAL_LEGS_KEY, terminalLegStore } from './terminal-legs';

const session = { url: 'https://store.test' };
const key = `${TERMINAL_LEGS_KEY}:${session.url}|`;
const record = { methodId: 'stripe-terminal', readerId: 'tmr_X' };
function memoryStore(): KeyValueStore {
  const values = new Map<string, string>();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: key => values.delete(key) };
}

it('t3: isolates the same leg id by store URL and channel', () => {
  const store = memoryStore();
  const sessions = [session, { ...session, channelToken: 'second' }, { url: 'https://other.test' }];
  for (const [index, scope] of sessions.entries()) {
    const legs = terminalLegStore(scope, store);
    expect(legs.load('leg')).toBeNull();
    legs.save('leg', { ...record, readerId: `reader-${index}` });
  }
  for (const [index, scope] of sessions.entries()) {
    expect(terminalLegStore(scope, store).load('leg')).toEqual({ ...record, readerId: `reader-${index}` });
  }
});

it('t4: keeps the newest 50 legs and moves a re-saved leg to the end', () => {
  const store = memoryStore();
  const legs = terminalLegStore(session, store);
  for (let id = 1; id <= 51; id++) legs.save(`${id}`, record);
  expect(legs.load('1')).toBeNull();
  for (let id = 2; id <= 51; id++) expect(legs.load(`${id}`)).toEqual(record);
  const updated = { ...record, readerId: 'tmr_Y' };
  legs.save('2', updated);
  const pairs = JSON.parse(store.getItem(key)!);
  expect(pairs).toHaveLength(50);
  expect(pairs.at(-1)).toEqual(['2', updated]);
  legs.save('52', record);
  expect(legs.load('2')).toEqual(updated);
  expect(legs.load('3')).toBeNull();
});

it('t5: replaces a leg’s saved reader without leaving a duplicate', () => {
  const store = memoryStore();
  const legs = terminalLegStore(session, store);
  legs.save('a', { ...record, readerId: 'tmr_1' });
  const updated = { ...record, readerId: 'tmr_2' };
  legs.save('a', updated);
  expect(legs.load('a')).toEqual(updated);
  expect(JSON.parse(store.getItem(key)!)).toEqual([['a', updated]]);
});

it.each(['not json', '{}', '[["a",{"methodId":""}]]', '[["a",{"methodId":"m","readerId":""}]]'])('t6: treats %s as empty on read and write', raw => {
  const store = memoryStore();
  const legs = terminalLegStore(session, store);
  store.setItem(key, raw);
  expect(legs.load('a')).toBeNull();
  legs.save('new', record);
  expect(JSON.parse(store.getItem(key)!)).toEqual([['new', record]]);
  expect(legs.load('new')).toEqual(record);
});

it('t6: keeps valid pairs beside malformed pairs on read and write', () => {
  const store = memoryStore();
  const legs = terminalLegStore(session, store);
  store.setItem(key, JSON.stringify([['valid', record], ['malformed', { ...record, readerId: '' }]]));
  expect(legs.load('valid')).toEqual(record);
  expect(legs.load('malformed')).toBeNull();
  legs.save('new', record);
  expect(legs.load('valid')).toEqual(record);
  expect(JSON.parse(store.getItem(key)!)).toEqual([['valid', record], ['new', record]]);
});

it('t7: blocked writes do not fail a collect', () => {
  const legs = terminalLegStore(session, { ...memoryStore(), setItem() { throw new Error('full'); } });
  expect(() => legs.save('a', record)).not.toThrow();
  expect(legs.load('a')).toBeNull();
});
