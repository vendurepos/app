import { openCartCounts, type ParkedOrderSummary, type Order } from '@tallyui/pos';
import type { AppT } from './app-strings';
import { saveHandOverPrefill, type HandOverPrefill, type SavedCashier } from './saved-cashiers';
import { defaultStore, type KeyValueStore } from './session';
import { SWITCH_LOCK_MAX_MS } from './switch-lock';

/** #1072: a Forget button's accessible name; the email is added whenever the shown name is not the email, so two cashiers with one name differ. */
export function forgetCashierLabel(t: AppT, name: string, email: string): string {
  return name.trim().toLowerCase() !== email.trim().toLowerCase()
    ? t('vendurepos.till_frame.forget_cashier_email', { name, email })
    : t('vendurepos.till_frame.forget_cashier', { name });
}

export interface HandToRow { email: string; name: string; openCarts: number }
export function handToRows(saved: readonly SavedCashier[], currentEmail: string, parked: readonly Pick<ParkedOrderSummary, 'parkedBy'>[]): HandToRow[] {
  const counts = new Map<string, number>();
  for (const [email, count] of openCartCounts(parked)) {
    const key = email.trim().toLowerCase();
    counts.set(key, (counts.get(key) ?? 0) + count);
  }
  const current = currentEmail.trim().toLowerCase();
  return saved.filter(({ email }) => email.trim().toLowerCase() !== current).map(({ email, name }) => ({
    email, name: name || email, openCarts: counts.get(email.trim().toLowerCase()) ?? 0,
  }));
}

/** ADR 0014 §5: a parked sale on this till that the cashier's own list leaves out waits for the cashier who parked it. */
export function parkedByAnother(parked: readonly Pick<ParkedOrderSummary, 'id'>[], mine: readonly Pick<ParkedOrderSummary, 'id'>[], draftId: string): boolean {
  return parked.some(d => d.id === draftId) && !mine.some(d => d.id === draftId);
}

export interface SwitchSale { park(): Promise<string | null>; order: Pick<Order, 'lineItems' | 'fees' | 'shipping'>; switching?: boolean }
export function saleToPark(sale: SwitchSale | null): boolean {
  return !!sale && !!(sale.order.lineItems.length || sale.order.fees?.length || sale.order.shipping?.length);
}

export async function parkForSwitch(sale: SwitchSale | null | undefined): Promise<string | null> {
  if (!sale) return null;
  // A scan may have filled the live sale since this render, and an empty cart never blocks the cashier.
  // Parking an empty cart while a sale is resuming would show a saving error.
  if (sale.switching && !saleToPark(sale)) return null;
  let refusal: string | null;
  try {
    refusal = await sale.park();
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error);
  }
  return saleToPark(sale) ? refusal : null;
}

/** Park for the outgoing cashier (ADR 0014 §5), but let Sign out recover a hung switch or park (#831). */
export async function parkForSignOut(sale: (SwitchSale & { switching: boolean }) | null, maxMs = SWITCH_LOCK_MAX_MS): Promise<string | null> {
  if (!sale || sale.switching) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      parkForSwitch(sale),
      new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), maxMs); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** ADR 0014 §5. The open sale stays with the outgoing cashier: useSale stamps parkedBy with its cashierRef. */
export async function switchCashier(opts: { sale: SwitchSale | null; prefill: HandOverPrefill; signOut(): void | Promise<void> }, store: KeyValueStore = defaultStore()): Promise<string | null> {
  const refusal = await parkForSwitch(opts.sale);
  if (refusal !== null) return refusal;
  saveHandOverPrefill(opts.prefill, store);
  await opts.signOut();
  return null;
}
