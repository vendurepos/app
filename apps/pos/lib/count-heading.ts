import type { AppT } from './app-strings';
import { openSince } from './open-since';

/** The close count's line under the title, as in v2's close sheet and the Reports drawer card. */
export function countDescription(store: string, openedAt: string | undefined, cashier: string, now: Date, t: AppT, locale: string): string | undefined {
  if (!openedAt) return undefined;
  const opened = new Date(openedAt);
  if (Number.isNaN(opened.getTime())) return undefined;
  return t('vendurepos.count_heading.open_since', { store, since: openSince(opened, now, locale), cashier });
}
