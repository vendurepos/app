import type { ServerCapabilities } from '@tallyui/core';
import type { AppT } from './app-strings';
import { MIN_ORDER_CREATE, MIN_ORDER_CREATE_CHARGES, MIN_ORDER_CREATE_NOTE, MIN_REGISTER } from './use-sale-settings';

export interface TillNotice { id: string; title: string; body: string }

/** The till's notices (v2 parity 11.1), from what the app already reads: today, one notice while the store's VendurePOS plugin is below what this app needs. No capabilities read yet: no notices. */
export function tillNotices({ capabilities }: { capabilities?: ServerCapabilities }, t: AppT): TillNotice[] {
  if (!capabilities) return [];
  const held: { item: string; alone: string }[] = [];
  // Written so a missing or non-numeric version counts as below, as useSaleSettings reads it.
  if (!(capabilities.orderCreate >= MIN_ORDER_CREATE)) held.push({ item: t('vendurepos.notices.item_sales'), alone: t('vendurepos.notices.held_sales') });
  else {
    if (!(capabilities.orderCreate >= MIN_ORDER_CREATE_CHARGES)) held.push({ item: t('vendurepos.notices.item_charges'), alone: t('vendurepos.notices.held_charges') });
    if (!(capabilities.orderCreate >= MIN_ORDER_CREATE_NOTE)) held.push({ item: t('vendurepos.notices.item_note'), alone: t('vendurepos.notices.held_note') });
  }
  if (!((capabilities.orderRefund ?? 0) >= 1)) held.push({ item: t('vendurepos.notices.item_refunds'), alone: t('vendurepos.notices.held_refunds') });
  if (!((capabilities.register ?? 0) >= MIN_REGISTER)) held.push({ item: t('vendurepos.notices.item_register'), alone: t('vendurepos.notices.held_register') });
  if (held.length === 0) return [];
  let heldText = held[0].alone;
  if (held.length > 1) {
    let first = held[0].item;
    for (const { item: next } of held.slice(1, -1)) first = t('vendurepos.notices.list_comma', { first, next });
    const last = held[held.length - 1].item;
    const list = t('vendurepos.notices.list_pair', { first, last });
    heldText = t('vendurepos.notices.held_several', { list });
  }
  return [{
    id: 'plugin-update', title: t('vendurepos.notices.plugin_update_title'),
    body: t('vendurepos.notices.plugin_update_body', { held: heldText }),
  }];
}
