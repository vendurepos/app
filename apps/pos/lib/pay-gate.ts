import { RegisterSessionRequiredError, type useRegisterSession, type useSale } from '@tallyui/pos';
import type { AppT } from './app-strings';

/**
 * Starts the tender only inside an open register session, read from storage rather than the rendered one, and pins it
 * to the tender (INTEGRATION.md). Null means sessions are off, which this till never sells under: the settings gate
 * needs MIN_REGISTER, and a database still opening is refused the same way. Resolves to the refusal to show, or
 * undefined once the tender has started.
 * The pinned session's drawer is handed to pin in the same step, so the sale's register id and its session always name the same drawer (Front desk, 2026-11-20).
 * The closed-register refusal is worded with t (9.3br; RegisterSessionRequiredError carries only a code).
 */
export async function startTenderInSession(
  register: Pick<ReturnType<typeof useRegisterSession>, 'requireSaleSession'>,
  sale: Pick<ReturnType<typeof useSale>, 'startTender'>, method: 'cash' | 'external', t: AppT,
  pin?: (registerId: string) => void,
): Promise<string | undefined> {
  try {
    const confirmed = await register.requireSaleSession();
    if (!confirmed) throw new RegisterSessionRequiredError();
    const drawer = (await confirmed.sessions.findOne(confirmed.id).exec())?.register_id;
    if (drawer) pin?.(drawer);
    sale.startTender(method, { session: confirmed });
  } catch (refusal) {
    return refusal instanceof RegisterSessionRequiredError ? t('vendurepos.pay_gate.open_register') : String(refusal);
  }
}
