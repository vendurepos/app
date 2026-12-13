import type { AppT } from './app-strings';

/** Why Sign out is locked (#82 item 15), or undefined when it is not locked for a reason the cashier should see. */
export function signOutLockReason(state: { saving: boolean; savesInFlight: number; closing: boolean; holdsPayment: boolean }, t: AppT): string | undefined {
  if (state.closing) return t('vendurepos.sign_out_lock.closing');
  if (state.saving || state.savesInFlight > 0) return t('vendurepos.sign_out_lock.saving');
  // Sign-out unmounts the sale in progress, and its taken payment with it: off the till and off the Z (#504).
  if (state.holdsPayment) return t('vendurepos.sign_out_lock.holds_payment');
  return undefined;
}
