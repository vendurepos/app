export type StripKind = 'line' | 'fee' | 'shipping';

/** What the strip needs of useSale. */
export type StripSale = {
  registerView(): { saleId?: string };
  removal(kind: StripKind, id: string): unknown | null;
  remove(id: string): void;
  removeFee(id: string): string | null;
  removeShipping(id: string): string | null;
};

/** Removes an item once the strip has swept over it. `kept` means the row must come back; `refusal` is the reason, when the sale gives one. */
export function removeFromStrip(sale: StripSale, input: {
  kind: StripKind; id: string; saleId: string; unlocked: boolean;
}): { refusal: string | null; kept: boolean } {
  const { kind, id, saleId, unlocked } = input;
  if (!unlocked || sale.registerView().saleId !== saleId) return { refusal: null, kept: true };
  if (kind === 'line') {
    sale.remove(id);
    return { refusal: null, kept: sale.removal('line', id) !== null };
  }
  const refusal = kind === 'fee' ? sale.removeFee(id) : sale.removeShipping(id);
  return { refusal, kept: refusal !== null };
}
