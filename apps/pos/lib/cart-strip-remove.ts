export type StripKind = 'line' | 'fee' | 'shipping';

/** What the strip needs of useSale. */
export type StripSale = {
  removal(kind: 'line', id: string): object | null;
  remove(id: string): void;
  removeFee(id: string): string | null;
  removeShipping(id: string): string | null;
};

export function removeFromStrip(sale: StripSale, kind: StripKind, id: string): string | null {
  if (kind === 'line') {
    sale.remove(id);
    // A refused line's reason is in sale.error.
    return sale.removal('line', id) !== null ? 'refused' : null;
  }
  return kind === 'fee' ? sale.removeFee(id) : sale.removeShipping(id);
}
