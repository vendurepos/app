import { expect, it } from 'vitest';
import { removeFromStrip, type StripSale } from './cart-strip-remove';

function fakeSale(refusal: string | null = null) {
  const calls: string[] = [];
  let present = true;
  const sale: StripSale = {
    remove(id) {
      calls.push(`remove ${id}`);
      if (id === 'mug' && refusal === null) present = false;
    },
    removal(kind, id) {
      calls.push(`removal ${kind} ${id}`);
      return present ? { id } : null;
    },
    removeFee(id) { calls.push(`removeFee ${id}`); return refusal; },
    removeShipping(id) { calls.push(`removeShipping ${id}`); return refusal; },
  };
  return { sale, calls };
}

it('U1 removes the line and checks it is gone after the remove', () => {
  const { sale, calls } = fakeSale();
  expect(removeFromStrip(sale, 'line', 'mug')).toBeNull();
  expect(calls).toEqual(['remove mug', 'removal line mug']);
});

it('U2 brings back a refused line and leaves the message to sale.error', () => {
  const { sale, calls } = fakeSale('Cannot remove this line');
  expect(removeFromStrip(sale, 'line', 'mug')).toBe('refused');
  expect(calls).toEqual(['remove mug', 'removal line mug']);
});

for (const [kind, method] of [['fee', 'removeFee'], ['shipping', 'removeShipping']] as const) {
  it(`U3 removes a ${kind} charge`, () => {
    const { sale, calls } = fakeSale();
    expect(removeFromStrip(sale, kind, 'charge')).toBeNull();
    expect(calls).toEqual([`${method} charge`]);
  });

  it(`U4 brings back a refused ${kind} charge and returns the refusal`, () => {
    const { sale, calls } = fakeSale('Cannot remove this charge');
    expect(removeFromStrip(sale, kind, 'charge')).toBe('Cannot remove this charge');
    expect(calls).toEqual([`${method} charge`]);
  });
}
