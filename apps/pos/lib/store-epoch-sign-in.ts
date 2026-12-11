import type { AppT } from './app-strings';
import { logout } from './logout';
import type { KeyValueStore, Session } from './session';
import { settleStoreEpoch, storeEpochChanged } from './store-epoch';

type SignedIn = { session: Session; storeEpoch?: string };

/** After signIn() succeeds and before the session is committed: settles the store epoch and gives the till's one-line notice, or the error that keeps the cashier on the sign-in screen. */
export async function settleSignIn(signedIn: SignedIn, t: AppT, deps: Pick<Parameters<typeof settleStoreEpoch>[2], 'platform' | 'kv' | 'readCapabilities'>): Promise<{ ok: true; notice: string | null } | { ok: false; error: string }> {
  try {
    const outcome = await settleStoreEpoch(signedIn.session, signedIn.storeEpoch, deps);
    switch (outcome.kind) {
      case 'unchanged': return { ok: true, notice: null };
      case 'waiting': return { ok: true, notice: t('vendurepos.store_epoch.waiting', { count: outcome.unsent }) };
      case 'cleared': return { ok: true, notice: t('vendurepos.store_epoch.refreshed') };
    }
  } catch (error) {
    void logout(signedIn.session);
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, error: t('vendurepos.store_epoch.refresh_failed', { reason }) };
  }
}

/** SignInAgain signs in over an open till, which holds the store's databases, so a changed epoch must go through sign-out first. Returns the refusal, or null to go ahead. */
export function signInAgainRefusal(signedIn: SignedIn, t: AppT, kv?: KeyValueStore): string | null {
  if (!storeEpochChanged(signedIn.session, signedIn.storeEpoch, kv)) return null;
  void logout(signedIn.session);
  return t('vendurepos.store_epoch.sign_in_again_refused');
}
