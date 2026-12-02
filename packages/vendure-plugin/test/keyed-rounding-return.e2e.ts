import { describe, expect, it } from 'vitest';
import { keyedRoundingEvents } from '../src/service/report.service';

const hour = (time: number) => new Date(time * 3_600_000);
function refund(time: number, total: number, keyedMinor: number | null = null, observation?: number) {
  return { id: String(time), createdAt: hour(time), total, keyedMinor, carriesLines: true, observedAt: observation === undefined ? null : hour(observation) };
}
function leg(id: number, time: number, total: number, keyedMinor: number | null = null, observation?: number) {
  return { ...refund(time, total, keyedMinor, observation), id: String(id) };
}
const made = (id: string, minor: number, credit = true) => ({ id, at: 'made', minor, credit });
const moneyOnly = <Row extends object>(row: Row) => ({ ...row, carriesLines: false });
const observed = (id: string, minor: number) => ({ id, at: 'observed', minor, credit: false });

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
  const paid = integer(101, 5000), unit = pick([-2, -1, 1, 2]), steps = integer(4, 12);
  const kept = integer(1, 4) === 1 ? integer(1, 100) : 0, lines = paid - kept;
  const history: ReturnType<typeof refund>[] = [];
  const retried = new Set<string>();
  let remaining = lines, nextId = 1;
  for (let time = 1; time <= steps; time++) {
    const active = history.filter(row => row.observedAt === null);
    const failed = history.filter(row => row.observedAt !== null && !retried.has(row.id));
    const actions: string[] = [];
    if (remaining > 1) actions.push('unkeyed');
    if (remaining > 0) actions.push('keyed');
    if (active.length) actions.push('observe');
    if (failed.length) actions.push('retry');
    switch (pick(actions)) {
      case 'unkeyed': {
        const total = integer(1, remaining - 1);
        history.push(leg(nextId++, time, total));
        remaining -= total;
        break;
      }
      case 'keyed': {
        const first = remaining > 1 && integer(1, 3) === 1 ? integer(1, remaining - 1) : remaining;
        history.push(leg(nextId++, time, first, unit));
        if (first < remaining) history.push(moneyOnly(leg(nextId++, time, remaining - first)));
        remaining = 0;
        break;
      }
      case 'observe': pick(active).observedAt = hour(time); break;
      case 'retry': {
        const original = pick(failed);
        retried.add(original.id);
        history.push(moneyOnly(leg(nextId++, time, original.total)));
        break;
      }
    }
  }
  return { paid, unit, lines, steps, history };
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
    expect(keyedRoundingEvents([refund(1, paid, unit), refund(2, 10, unit)], paid)).toEqual([made('2', -unit, false)]);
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

  it('k15: a failure observed before the key withholds its rounding until retry', () => {
    const history = [refund(1, 600, null, 2), refund(3, 405, unit)];
    expect(keyedRoundingEvents(history, paid)).toEqual([made('3', -unit, false)]);
    expect(keyedRoundingEvents([...history, refund(4, 600)], paid)).toEqual([made('3', -unit, false), made('4', unit)]);
  });

  it('k16: both split legs set the level regardless of input order', () => {
    const history = [leg(10, 1, 505, unit), leg(11, 1, 500, null, 2), leg(12, 3, 500)];
    const expected = [observed('11', -unit), made('12', unit)];
    expect(keyedRoundingEvents(history, paid)).toEqual(expected);
    const reversed = [...history].reverse(), before = structuredClone(reversed);
    expect(keyedRoundingEvents(reversed, paid)).toEqual(expected);
    expect(reversed).toEqual(before);
  });

  it('k17: a split refund needs no correction when only its keyed leg fails or neither fails', () => {
    expect(keyedRoundingEvents([leg(10, 1, 500, unit, 2), leg(11, 1, 505)], paid)).toEqual([]);
    expect(keyedRoundingEvents([leg(10, 1, 505, unit), leg(11, 1, 500)], paid)).toEqual([]);
  });

  it('k18: keeping shipping leaves the level at the refunded line value, including on retry', () => {
    expect(keyedRoundingEvents([refund(1, 600), refund(2, 305, unit)], paid)).toEqual([]);
    expect(keyedRoundingEvents([refund(1, 905, unit, 2), refund(3, 905)], paid)).toEqual([made('3', unit)]);
  });

  it('k19: a money-only retry before the key does not lift the level above the line money', () => {
    const history = [refund(1, 600, null, 2), moneyOnly(refund(3, 600)), refund(4, 305, unit)];
    expect(keyedRoundingEvents(history, paid)).toEqual([]);
    expect(keyedRoundingEvents([...history, refund(5, 100)], paid)).toEqual([]);
  });

  it('k20: a negative key earns a retry credit but no credit at the second failure', () => {
    const negativeKey = refund(1, paid, -1, 2);
    expect(keyedRoundingEvents([negativeKey, retry], paid)).toEqual([made('3', -1)]);
    expect(keyedRoundingEvents([negativeKey, failedRetry], paid)).toEqual([made('3', -1), observed('3', 1)]);
  });

  it('k21: a retry folded into the keyed command pins the known under-report (ADR 0010 known gaps)', () => {
    const history = [refund(1, 600, null, 2), refund(3, 1005, unit)];
    expect(keyedRoundingEvents(history, 1105)).toEqual([made('3', -unit, false)]);
  });

  it('k22: a money-only goodwill refund made before the key that fails after it does not withdraw the rounding', () => {
    const history = [refund(1, 600), moneyOnly(refund(2, 50, null, 4)), refund(3, 405, unit)];
    expect(keyedRoundingEvents(history, 1105)).toEqual([]);
  });

  it('k23: a split leg without lines counts toward the level with the leg that carries them', () => {
    const history = [leg(10, 1, 505, unit), moneyOnly(leg(11, 1, 500, null, 2)), moneyOnly(leg(12, 3, 500))];
    expect(keyedRoundingEvents(history, paid)).toEqual([observed('11', -unit), made('12', unit)]);
  });

  it('k24: a keyed refund stored without lines still sets the level at its own instant', () => {
    expect(keyedRoundingEvents([moneyOnly(failedKey), retry], paid)).toEqual([made('3', unit)]);
  });

  it('p1: counted rounding follows standing money at every step and future events never change the past', () => {
    for (let seed = 0; seed < 2000; seed++) {
      const { history, paid, unit, lines, steps } = generate(seed);
      const events = keyedRoundingEvents(history, paid);
      let previous = 0, credits = 0;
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
        const key = prefix.find(row => row.keyedMinor !== null);
        const wanted = key && standing >= lines ? unit : 0;
        if (key && key.createdAt < now && previous === 0 && wanted === unit && prefix.some(row => +row.createdAt === +now)) credits++;
        previous = wanted;
        expect(counted, context).toBe(wanted);
        expect(keyedRoundingEvents(prefix, paid), context).toEqual(pastEvents);
        expect(pastEvents.filter(event => event.at === 'made' && event.credit), context).toHaveLength(credits);
        expect(pastEvents.some(event => event.at === 'observed' && event.credit), context).toBe(false);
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
