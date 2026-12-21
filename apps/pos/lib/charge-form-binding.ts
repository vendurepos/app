/** A sale as the Add charge form's binding sees it: its id, and whether its cart has no lines, fees or shipping. */
export type BoundSale = { saleId: string; empty: boolean };

/** Desk ruling 2026-12-21 (H24b): when the live sale id changes, an Add charge form bound to an empty sale is rebound
 *  to the new sale when that one is empty too (TallyUI resetting an idle sale, or New on an empty sale); else it closes. */
export function chargeFormOnSaleChange(bound: BoundSale, live: BoundSale): 'keep' | 'rebind' | 'close' {
  if (bound.saleId === live.saleId) return 'keep';
  return bound.empty && live.empty ? 'rebind' : 'close';
}

/** Runs apply only while the live sale is still the one the form is bound to; else returns null and changes nothing. */
export function applyToBoundSale<T>(liveSaleId: string | undefined, boundSaleId: string, apply: () => T): T | null {
  return liveSaleId === boundSaleId ? apply() : null;
}
