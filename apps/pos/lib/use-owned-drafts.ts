import type { PosOrder } from '@tallyui/pos';
import { useEffect, useLayoutEffect, useState } from 'react';
import type { RxCollection } from 'rxdb';
import { releaseOthersLiveDrafts, setLiveDraftOwner } from './live-draft-owner';
import type { LiveSaleRef } from './live-sale';

export function useOwnedDrafts(
  drafts: RxCollection | null, orders: RxCollection<PosOrder> | null, owner: string, liveSale: LiveSaleRef,
): RxCollection | null {
  const [ready, setReady] = useState<{ drafts: RxCollection; owner: string } | null>(null);

  useLayoutEffect(() => {
    if (drafts) setLiveDraftOwner(drafts, owner);
  }, [drafts, owner]);

  useEffect(() => {
    if (!drafts || !orders) return;
    let active = true;
    void releaseOthersLiveDrafts(drafts, orders, owner, { mountedId: liveSale.current?.order.id })
      .catch(error => console.warn('Could not park other cashiers’ live drafts', error))
      .then(() => { if (active) setReady({ drafts, owner }); });
    return () => { active = false; };
    // liveSale is the stable ref published by Sale.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drafts, orders, owner]);

  // Only a sale that mounts can restore. Keep drafts available on a mounted cashier switch:
  // autosave would not write a paid leg again if the collection went away and came back.
  if (ready && (ready.drafts !== drafts || (ready.owner !== owner && !liveSale.current))) {
    setReady(null);
    return null;
  }
  return ready?.drafts ?? null;
}
