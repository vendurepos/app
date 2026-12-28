import { paymentMethodOf, wireMethodOf } from '@tallyui/core';
import { payBackDescriptor } from '@tallyui/pos';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppT } from './app-strings';
import { DEMO_INFO } from './demo/store';
import { cardReaderMethodIds, MIN_ORDER_CREATE_METHOD_ID, parseTenderMethods, settlesLater, tenderMethodsLogger } from './tender-methods';

const t = ((key: string) => 't:' + key) as AppT;
const UNITS_UNKNOWN = { message: 't:vendurepos.tender_methods.units_unknown' };

let warn: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.restoreAllMocks();
  warn = vi.spyOn(tenderMethodsLogger, 'warn').mockImplementation(() => {});
});

describe('parseTenderMethods', () => {
  it('(r) gives a tile per listed method at order.create 10: cash is cash, card and other are external, all manual', () => {
    const methods = parseTenderMethods(DEMO_INFO, MIN_ORDER_CREATE_METHOD_ID)!;
    expect(methods.map(({ id, title, kind }) => ({ id, title, kind }))).toEqual([
      { id: 'cash', title: 'Cash', kind: 'cash' }, { id: 'card-terminal', title: 'Card terminal', kind: 'card' },
      { id: 'voucher', title: 'Gift voucher', kind: 'other' },
    ]);
    expect(methods.map(wireMethodOf)).toEqual(['cash', 'external', 'external']);
    // TenderPane offers each method whose capture is manual (components offeredMethods).
    expect(methods.filter((method) => method.capture.mode === 'manual')).toHaveLength(3);
    expect(methods.map((method) => method.capabilities.change)).toEqual([true, false, false]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('(s) gives undefined below order.create 10, where no methodId would be sent', () => {
    expect(parseTenderMethods(DEMO_INFO, 7)).toBeUndefined();
    expect(parseTenderMethods(DEMO_INFO, 9)).toBeUndefined();
    expect(parseTenderMethods(DEMO_INFO, Number.NaN)).toBeUndefined();
  });

  it.each([
    ['no key', {}], ['an empty list', { paymentMethods: [] }], ['a non-array', { paymentMethods: { code: 'cash' } }],
    ['no body', null], ['only bad entries', { paymentMethods: [{ code: '', name: 'Cash', kind: 'cash' }] }],
  ])('(t) gives undefined for %s', (_, body) => {
    expect(parseTenderMethods(body, 10)).toBeUndefined();
  });

  it('(u) drops an over-long code and keeps the others, logging only the count', () => {
    const long = 'x'.repeat(65);
    const methods = parseTenderMethods({ paymentMethods: [...DEMO_INFO.paymentMethods, { code: long, name: 'Long', kind: 'card' }] }, 10)!;
    expect(methods.map((method) => method.id)).toEqual(['cash', 'card-terminal', 'voucher']);
    expect(parseTenderMethods({ paymentMethods: [{ code: 'y'.repeat(64), name: 'Edge', kind: 'card' }] }, 10)).toHaveLength(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(long);
    expect(warn.mock.calls[0][0]).toContain('1');
  });

  it('(r2) drops a bad kind, an empty name and a NUL code; a repeated code keeps its first entry', () => {
    const methods = parseTenderMethods({ paymentMethods: [
      { code: 'cash', name: 'Cash', kind: 'cash' }, { code: 'bank', name: 'Bank', kind: 'bank_transfer' },
      { code: 'blank', name: '', kind: 'card' }, { code: 'nul\0', name: 'Nul', kind: 'other' }, { code: 'noname', kind: 'card' },
      'not an entry', { code: 'cash', name: 'Second cash', kind: 'card' }, { code: 'voucher', name: 'Gift voucher', kind: 'other' },
    ] }, 10)!;
    expect(methods.map(({ id, title }) => [id, title])).toEqual([['cash', 'Cash'], ['voucher', 'Gift voucher']]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('5');
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/bank|blank|nul|noname/i);
  });

  it('T1: a cash entry with a valid rounding gives its descriptor that rounding', () => {
    const rounding = { incrementMinor: 5, mode: 'nearest' as const };
    const [cash] = parseTenderMethods({ paymentMethods: [{ code: 'cash', name: 'Cash', kind: 'cash', rounding }] }, 10)!;
    expect(cash.defaults.rounding).toEqual(rounding);
    expect(cash.defaults.openDrawer).toBe(true);
    for (const mode of ['up', 'down'] as const) {
      const edge = { incrementMinor: mode === 'up' ? 2 : 100_000, mode };
      expect(parseTenderMethods({ paymentMethods: [{ code: 'cash', name: 'Cash', kind: 'cash', rounding: edge }] }, 10)![0].defaults.rounding).toEqual(edge);
    }
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    ['increment 1', { incrementMinor: 1, mode: 'nearest' }], ['increment 100001', { incrementMinor: 100_001, mode: 'nearest' }],
    ['increment 5.5', { incrementMinor: 5.5, mode: 'nearest' }], ["increment '5'", { incrementMinor: '5', mode: 'nearest' }],
    ["mode 'half'", { incrementMinor: 5, mode: 'half' }],
  ])("T2: a cash entry with %s keeps paymentMethodOf's rounding and is still listed, logging only the count", (_, rounding) => {
    const methods = parseTenderMethods({ paymentMethods: [
      { code: 'cash', name: 'Cash', kind: 'cash', rounding }, { code: 'till-cash', name: 'Till cash', kind: 'cash' },
    ] }, 10)!;
    expect(methods.map((method) => method.id)).toEqual(['cash', 'till-cash']);
    expect(methods.map((method) => method.defaults.rounding)).toEqual([paymentMethodOf('cash').defaults.rounding, paymentMethodOf('cash').defaults.rounding]);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('1');
  });

  it("T3: a card or other entry with a valid rounding keeps paymentMethodOf's rounding, unlogged", () => {
    const rounding = { incrementMinor: 5, mode: 'nearest' };
    const methods = parseTenderMethods({ paymentMethods: [
      { code: 'card-terminal', name: 'Card terminal', kind: 'card', rounding }, { code: 'voucher', name: 'Gift voucher', kind: 'other', rounding },
    ] }, 10)!;
    expect(methods.map((method) => method.defaults.rounding)).toEqual([paymentMethodOf('external').defaults.rounding, paymentMethodOf('external').defaults.rounding]);
    expect(warn).not.toHaveBeenCalled();
  });

  const jpy = { precision: 2, currency: 'JPY', capabilities: { orderCreate: 10, register: 1, moneyUnits: 'store' } } as const;
  const eur = { ...jpy, currency: 'EUR' };
  const cash = { code: 'cash', name: 'Cash', kind: 'cash' };
  const card = { code: 'card', name: 'Card', kind: 'card' };
  const rounding = { incrementMinor: 5, mode: 'nearest' };

  it('P1: omitted units and unadvertised EUR p2 units give the same descriptors', () => {
    const body = { paymentMethods: [{ ...cash, rounding }, card] };
    const methods = parseTenderMethods(body, 10);
    expect(parseTenderMethods(body, 10, { ...eur, capabilities: {} })).toEqual(methods);
  });

  it('N1: unknown units make only the rounding cash method unavailable', () => {
    const body = { paymentMethods: [{ ...cash, rounding: { ...rounding, incrementMinor: 500 } }, card, { ...cash, code: 'cash2' }] };
    const methods = parseTenderMethods(body, 10, null, t)!;
    expect(methods.map(({ id }) => id)).toEqual(['cash', 'card', 'cash2']);
    expect(methods[0].unavailable).toEqual(UNITS_UNKNOWN);
    expect(methods[0].defaults.rounding).toEqual(paymentMethodOf('cash').defaults.rounding);
    expect(methods.slice(1)).toEqual(parseTenderMethods(body, 10)!.slice(1));
    expect('unavailable' in methods[1]).toBe(false);
    expect('unavailable' in methods[2]).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([1, 100_001])('N2: unknown units still log and ignore invalid cash increment %i', (incrementMinor) => {
    const [method] = parseTenderMethods({ paymentMethods: [{ ...cash, rounding: { ...rounding, incrementMinor } }] }, 10, null, t)!;
    expect('unavailable' in method).toBe(false);
    expect(method.defaults.rounding).toEqual(paymentMethodOf('cash').defaults.rounding);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("Ignored 1 of the store's cash roundings that the till cannot apply");
  });

  it.each(['card', 'other'])('N3: unknown units still ignore rounding on a %s method', (kind) => {
    const [method] = parseTenderMethods({ paymentMethods: [{ ...card, kind, rounding: { ...rounding, incrementMinor: 500 } }] }, 10, null, t)!;
    expect('unavailable' in method).toBe(false);
    expect(method.defaults.rounding).toEqual(paymentMethodOf('external').defaults.rounding);
    expect(warn).not.toHaveBeenCalled();
  });

  it('L1: a store whose only method is a rounding cash method, with unknown units, gets that method unavailable, not the default tiles', () => {
    const methods = parseTenderMethods({ paymentMethods: [{ ...cash, rounding: { ...rounding, incrementMinor: 500 } }] }, 10, null, t);
    expect(methods).toBeDefined();
    expect(methods).toHaveLength(1);
    expect(methods![0].id).toBe('cash');
    expect(methods![0].unavailable).toEqual(UNITS_UNKNOWN);
    expect(methods![0].defaults.rounding).toEqual(paymentMethodOf('cash').defaults.rounding);
  });

  it("L2: a pay-back's cash rounding rule at JPY p2 is the ISO increment (five yen), not the raw 500", () => {
    const methods = parseTenderMethods({ paymentMethods: [card, { ...cash, code: 'cash-yen', rounding: { incrementMinor: 500, mode: 'nearest' } }] }, 10, jpy)!;
    expect(payBackDescriptor(methods, { method: 'cash', methodId: 'cash-yen' })?.defaults.rounding).toEqual({ incrementMinor: 5, mode: 'nearest' });
  });

  it('P2: an EUR p2 store increment is already in ISO cents', () => {
    const [method] = parseTenderMethods({ paymentMethods: [{ ...cash, rounding }] }, 10, eur)!;
    expect(method.defaults.rounding).toEqual({ incrementMinor: 5, mode: 'nearest' });
    expect('unavailable' in method).toBe(false);
  });

  it('P3: converts a JPY p2 increment of 500 to five yen', () => {
    const [method] = parseTenderMethods({ paymentMethods: [{ ...cash, rounding: { ...rounding, incrementMinor: 500 } }] }, 10, jpy)!;
    expect(method.defaults.rounding).toEqual({ incrementMinor: 5, mode: 'nearest' });
    expect('unavailable' in method).toBe(false);
  });

  it('P4: keeps an off-grid cash method in place with the connector reason and leaves its neighbours alone', () => {
    const body = { paymentMethods: [{ ...cash, rounding: { ...rounding, incrementMinor: 50 } }, card, { ...cash, code: 'cash2' }] };
    const methods = parseTenderMethods(body, 10, jpy)!;
    expect(methods.map(({ id }) => id)).toEqual(['cash', 'card', 'cash2']);
    expect(methods[0].unavailable).toEqual({ message: "This cash method's rounding cannot be paid in JPY; fix it in the store." });
    expect(methods[0].defaults.rounding).toEqual(paymentMethodOf('cash').defaults.rounding);
    expect(methods.slice(1)).toEqual(parseTenderMethods(body, 10)!.slice(1));
    expect('unavailable' in methods[1]).toBe(false);
    expect('unavailable' in methods[2]).toBe(false);
  });

  it('P5: a JPY p2 increment of 100 rounds nothing and is not logged as invalid', () => {
    const [method] = parseTenderMethods({ paymentMethods: [{ ...cash, rounding: { ...rounding, incrementMinor: 100 } }] }, 10, jpy)!;
    expect(method.defaults.rounding).toEqual(paymentMethodOf('cash').defaults.rounding);
    expect('unavailable' in method).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['card', 'other'])('P6: ignores off-grid rounding on a %s method', (kind) => {
    const [method] = parseTenderMethods({ paymentMethods: [{ ...card, kind, rounding: { ...rounding, incrementMinor: 50 } }] }, 10, jpy)!;
    expect(method.defaults.rounding).toEqual(paymentMethodOf('external').defaults.rounding);
    expect('unavailable' in method).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([1, 100_001])('P7: counts invalid raw cash increment %i before JPY conversion', (incrementMinor) => {
    const [method] = parseTenderMethods({ paymentMethods: [{ ...cash, rounding: { ...rounding, incrementMinor } }] }, 10, jpy)!;
    expect(method.defaults.rounding).toEqual(paymentMethodOf('cash').defaults.rounding);
    expect('unavailable' in method).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith("Ignored 1 of the store's cash roundings that the till cannot apply");
  });

  it('P8: propagates the connector RangeError for invalid store precision', () => {
    const body = { paymentMethods: [{ ...cash, rounding }] };
    const parse = () => parseTenderMethods(body, 10, { ...jpy, precision: 9 });
    expect(parse).toThrow(RangeError);
    expect(parse).toThrow('Money precision must be an integer from 0 to 8');
  });

  it('P9: an unknown store currency marks only the cash method unavailable', () => {
    const body = { paymentMethods: [{ ...cash, rounding }, card] };
    const methods = parseTenderMethods(body, 10, { ...jpy, currency: 'XXX' })!;
    expect(methods.map(({ id }) => id)).toEqual(['cash', 'card']);
    expect(methods[0].unavailable?.message).toBe('The store currency is unknown, so its money cannot be converted');
    expect('unavailable' in methods[1]).toBe(false);
  });

  const serverCard = {
    code: 'stripe-terminal', name: 'Card reader', kind: 'card',
    capture: { mode: 'server', provider: 'stripe_terminal', hardware: { discovery: 'server', readers: [], defaultReader: null, lockToDefault: false } },
  };

  it('d1: keeps Stripe Terminal and manual cards with their respective captures', () => {
    const plainCard = { code: 'manual-card', name: 'Manual card', kind: 'card' };
    const methods = parseTenderMethods({ paymentMethods: [
      ...DEMO_INFO.paymentMethods, { ...serverCard, capture: { ...serverCard.capture, hardware: null } }, { ...plainCard, capture: { mode: 'manual' } },
    ] }, 10)!;
    expect(methods.map(({ id }) => id)).toEqual(['cash', 'card-terminal', 'voucher', 'stripe-terminal', 'manual-card']);
    expect(methods[3]).toMatchObject({ capture: serverCard.capture, kind: 'card', title: 'Card reader', capabilities: { offline: 'none' } });
    expect(methods[4]).toEqual(parseTenderMethods({ paymentMethods: [plainCard] }, 10)![0]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('d2: counts and drops malformed or unsupported captures; repeated codes keep their first usable entry', () => {
    for (const capture of ['server', null, 42, {}, { mode: 'auto' }, { mode: 'device' }, { mode: 'gateway' },
      { mode: 'server' }, { mode: 'server', provider: 'adyen' }]) {
      const methods = parseTenderMethods({ paymentMethods: [DEMO_INFO.paymentMethods[0], { ...serverCard, capture }] }, 10)!;
      expect(methods.map(({ id }) => id)).toEqual(['cash']);
      expect(warn).toHaveBeenLastCalledWith("Dropped 1 of the store's payment methods that the till cannot offer");
      warn.mockClear();
    }
    expect(parseTenderMethods({ paymentMethods: [{ ...serverCard, kind: 'other' }] }, 10)).toBeUndefined();
    expect(warn).toHaveBeenCalledWith("Dropped 1 of the store's payment methods that the till cannot offer");
    expect(parseTenderMethods({ paymentMethods: [serverCard] }, 10)).toHaveLength(1);
    const methods = parseTenderMethods({ paymentMethods: [
      { ...serverCard, code: 'card' }, { code: 'card', name: 'Manual card', kind: 'card', capture: { mode: 'manual' } },
    ] }, 10)!;
    expect(methods.map(({ id, title }) => [id, title])).toEqual([['card', 'Card reader']]);
  });

  it('t1: does not offer a server method below order.create 10', () => {
    expect(parseTenderMethods({ paymentMethods: [serverCard] }, 9)).toBeUndefined();
  });

  it('t2: ignores rounding on a server card', () => {
    const [card] = parseTenderMethods({ paymentMethods: [{ ...serverCard, rounding: { incrementMinor: 5, mode: 'up' } }] }, 10)!;
    expect(card.defaults.rounding).toEqual(paymentMethodOf('external').defaults.rounding);
    expect(warn).not.toHaveBeenCalled();
  });

  it('settlesLater: cash and a manual card are sent later, a card reader is not', () => {
    const methods = parseTenderMethods({ paymentMethods: [...DEMO_INFO.paymentMethods, serverCard] }, 10)!;
    expect(methods.map(settlesLater)).toEqual([true, true, true, false]);
  });

  describe('cardReaderMethodIds', () => {
    const cash = DEMO_INFO.paymentMethods[0];

    it('(r1) returns only the server card id', () => {
      const methods = parseTenderMethods({ paymentMethods: [cash, serverCard] }, 10);
      expect(cardReaderMethodIds(methods)).toEqual([serverCard.code]);
    });

    it('(r2) returns no ids for cash and a manual card', () => {
      const manual = { code: 'manual-card', name: 'Manual card', kind: 'card', capture: { mode: 'manual' } };
      expect(cardReaderMethodIds(parseTenderMethods({ paymentMethods: [cash, manual] }, 10))).toEqual([]);
    });

    it('(r3) returns no ids for undefined methods', () => {
      expect(cardReaderMethodIds(parseTenderMethods(undefined, 10))).toEqual([]);
    });

    it('(r4) returns both server ids in listed order', () => {
      const methods = parseTenderMethods({ paymentMethods: [serverCard, { ...serverCard, code: 'another-reader' }] }, 10);
      expect(cardReaderMethodIds(methods)).toEqual([serverCard.code, 'another-reader']);
    });
  });
});
