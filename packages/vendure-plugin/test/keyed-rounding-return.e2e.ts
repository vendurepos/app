import { describe, expect, it } from 'vitest';
import { keyedRoundingEvents } from '../src/service/report.service';

const hour = (time: number) => new Date(time * 3_600_000);
function refund(time: number, total: number, keyedMinor: number | null = null, observation?: number) {
  return { id: String(time), createdAt: hour(time), total, keyedMinor, observedAt: observation === undefined ? null : hour(observation) };
}
const made = (id: string, minor: number) => ({ id, at: 'made', minor });
const observed = (id: string, minor: number) => ({ id, at: 'observed', minor });

function mulberry32(seed: number) {
  return () => {
    let bits = seed += 0x6D2B79F5;
    bits = Math.imul(bits ^ bits >>> 15, bits | 1);
    bits ^= bits + Math.imul(bits ^ bits >>> 7, bits | 61);
    return ((bits ^ bits >>> 14) >>> 0) / 4294967296;
  };
}

function generate(seed: number) {
  const random = mulberry32(seed);
  const integer = (low: number, high: number) => low + Math.floor(random() * (high - low + 1));
  const pick = <Value,>(values: Value[]) => values[integer(0, values.length - 1)];
  const paid = integer(100, 5000), unit = pick([-2, -1, 1, 2]), steps = integer(4, 12);
  const history: ReturnType<typeof refund>[] = [];
  for (let time = 1; time <= steps; time++) {
    const active = history.filter(row => row.observedAt === null), failed = history.filter(row => row.observedAt !== null);
    const standing = active.reduce((sum, row) => sum + row.total, 0);
    const actions = ['unkeyed'];
    if (standing < paid && !history.some(row => row.keyedMinor !== null)) actions.push('keyed');
    if (active.length) actions.push('observe');
    if (failed.length) actions.push('retry');
    switch (pick(actions)) {
      case 'unkeyed': history.push(refund(time, integer(1, paid))); break;
      case 'keyed': history.push(refund(time, paid - standing + integer(0, 2), unit)); break;
      case 'observe': pick(active).observedAt = hour(time); break;
      case 'retry': history.push(refund(time, pick(failed).total)); break;
    }
  }
  return { paid, unit, steps, history };
}

describe('keyedRoundingEvents', () => {
  const paid = 1005, unit = 1;
  const failedKey = refund(1, paid, unit, 2), retry = refund(3, paid), failedRetry = refund(3, paid, null, 4);
  const partial = refund(1, 600, null, 3), completing = refund(2, paid - 600, unit);

  it('k1: credits the retry of a failed keyed full refund', () => {
    expect(keyedRoundingEvents([failedKey, retry], paid)).toEqual([made('3', unit)]);
  });

  it('k2: debits the retry when its failure is observed', () => {
    expect(keyedRoundingEvents([failedKey, failedRetry], paid)).toEqual([made('3', unit), observed('3', -unit)]);
  });

  it('k3: credits a second full retry', () => {
    expect(keyedRoundingEvents([failedKey, failedRetry, refund(5, paid)], paid)).toEqual([
      made('3', unit), observed('3', -unit), made('5', unit),
    ]);
  });

  it('k4: debits when an earlier unkeyed partial fails', () => {
    expect(keyedRoundingEvents([partial, completing], paid)).toEqual([observed('1', -unit)]);
  });

  it('k5: restores the credit when the partial is retried', () => {
    expect(keyedRoundingEvents([partial, completing, refund(4, 600)], paid)).toEqual([observed('1', -unit), made('4', unit)]);
  });

  it('k6: offsets the keyed failure after the partial already removed the credit', () => {
    expect(keyedRoundingEvents([partial, { ...completing, observedAt: hour(4) }], paid)).toEqual([
      observed('1', -unit), observed('2', unit),
    ]);
  });

  it('k7: restores a keyed refund made short of the paid total at its own level', () => {
    expect(keyedRoundingEvents([refund(1, paid - 50, unit, 2), refund(3, paid - 50)], paid)).toEqual([made('3', unit)]);
  });

  it('k8: a retry one unit short of the level earns nothing', () => {
    expect(keyedRoundingEvents([failedKey, refund(3, paid - 1)], paid)).toEqual([]);
  });

  it('k9: offsets a second keyed refund while rounding is returned', () => {
    expect(keyedRoundingEvents([refund(1, paid, unit), refund(2, 10, unit)], paid)).toEqual([made('2', -unit)]);
  });

  it('k10: adds nothing to a single key with no failure', () => {
    expect(keyedRoundingEvents([refund(1, paid, unit)], paid)).toEqual([]);
    expect(keyedRoundingEvents([refund(1, 600), completing], paid)).toEqual([]);
    expect(keyedRoundingEvents([refund(1, paid, unit), refund(2, 600)], paid)).toEqual([]);
  });

  it('k11: adds nothing to an unkeyed history with failures', () => {
    expect(keyedRoundingEvents([refund(1, paid, null, 2), failedRetry], paid)).toEqual([]);
  });

  it('k12: ignores nonpositive payments and zero keys', () => {
    expect(keyedRoundingEvents([failedKey, retry], 0)).toEqual([]);
    expect(keyedRoundingEvents([failedKey, retry], -5)).toEqual([]);
    expect(keyedRoundingEvents([refund(1, paid, 0, 2), refund(3, paid, 0)], paid)).toEqual([]);
  });

  it('k13: a simultaneous retry counts before the keyed failure', () => {
    expect(keyedRoundingEvents([failedKey, refund(2, paid)], paid)).toEqual([observed('1', unit)]);
  });

  it('k14: reversed input gives the same tied event without mutation', () => {
    const reversed = [refund(2, paid), failedKey];
    const before = structuredClone(reversed);
    expect(keyedRoundingEvents(reversed, paid)).toEqual([observed('1', unit)]);
    expect(reversed).toEqual(before);
  });

  it('p1: counted rounding follows standing money at every step and future events never change the past', () => {
    for (let seed = 0; seed < 2000; seed++) {
      const { history, paid, unit, steps } = generate(seed);
      const events = keyedRoundingEvents(history, paid);
      for (let time = 1; time <= steps; time++) {
        const now = hour(time), context = `seed ${seed}, hour ${time}`;
        const prefix = history.filter(row => row.createdAt <= now).map(row => ({ ...row,
          observedAt: row.observedAt !== null && row.observedAt <= now ? row.observedAt : null }));
        const pastEvents = events.filter(event => {
          const row = history.find(row => row.id === event.id)!;
          return (event.at === 'made' ? row.createdAt : row.observedAt!) <= now;
        });
        const active = prefix.filter(row => row.observedAt === null);
        const standing = active.reduce((sum, row) => sum + row.total, 0);
        const counted = active.reduce((sum, row) => sum + (row.keyedMinor ?? 0), 0)
          + pastEvents.reduce((sum, event) => sum + event.minor, 0);
        expect([0, unit], context).toContain(counted);
        expect(counted === unit, context).toBe(prefix.some(row => row.keyedMinor !== null) && standing >= paid);
        expect(keyedRoundingEvents(prefix, paid), context).toEqual(pastEvents);
      }
    }
  });

  it('p2: generated histories without observations emit nothing', () => {
    let checked = 0;
    for (let seed = 0; seed < 2000; seed++) {
      const { history, paid } = generate(seed);
      if (history.some(row => row.observedAt !== null)) continue;
      expect(keyedRoundingEvents(history, paid), `seed ${seed}`).toEqual([]);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
  });
});
