import { expect, it } from 'vitest';
import { removeFromStrip, type StripKind, type StripSale } from './cart-strip-remove';

function fakeSale(refusal: string | null = null) {
  const calls: string[] = [];
  let line: string | null = 'mug';
  const sale: StripSale = {
    registerView: () => ({ saleId: 'A' }),
    remove(id) {
      calls.push(`remove ${id}`);
      if (id === line && refusal === null) line = null;
    },
    removal(kind, id) {
      calls.push(`removal ${kind} ${id}`);
      return line;
    },
    removeFee(id) { calls.push(`removeFee ${id}`); return refusal; },
    removeShipping(id) { calls.push(`removeShipping ${id}`); return refusal; },
  };
  return { sale, calls };
}

const mug = { kind: 'line', id: 'mug', saleId: 'A', unlocked: true } as const;

it('U1 removes the line and checks it is gone after the remove', () => {
  const { sale, calls } = fakeSale();
  expect(removeFromStrip(sale, mug)).toEqual({ refusal: null, kept: false });
  expect(calls).toEqual(['remove mug', 'removal line mug']);
});

it('U2 brings back a refused line and leaves the message to sale.error', () => {
  const { sale, calls } = fakeSale('Cannot remove this line');
  expect(removeFromStrip(sale, mug)).toEqual({ refusal: null, kept: true });
  expect(calls).toEqual(['remove mug', 'removal line mug']);
});

for (const [kind, method] of [['fee', 'removeFee'], ['shipping', 'removeShipping']] as const) {
  const charge = { kind, id: 'charge', saleId: 'A', unlocked: true };
  it(`U3 removes a ${kind} charge`, () => {
    const { sale, calls } = fakeSale();
    expect(removeFromStrip(sale, charge)).toEqual({ refusal: null, kept: false });
    expect(calls).toEqual([`${method} charge`]);
  });

  it(`U4 brings back a refused ${kind} charge and returns the refusal`, () => {
    const { sale, calls } = fakeSale('Cannot remove this charge');
    expect(removeFromStrip(sale, charge)).toEqual({ refusal: 'Cannot remove this charge', kept: true });
    expect(calls).toEqual([`${method} charge`]);
  });
}

const kinds: StripKind[] = ['line', 'fee', 'shipping'];
it.each(kinds)('U5 keeps the %s if the cart locked or unmounted during the slide', (kind) => {
  const { sale, calls } = fakeSale();
  expect(removeFromStrip(sale, { ...mug, kind, unlocked: false })).toEqual({ refusal: null, kept: true });
  expect(calls).toEqual([]);
});

it.each(kinds)('U6 keeps the %s if another sale is live at the end of the slide', (kind) => {
  const { sale, calls } = fakeSale();
  expect(removeFromStrip(sale, { ...mug, kind, saleId: 'B' })).toEqual({ refusal: null, kept: true });
  expect(calls).toEqual([]);
});
