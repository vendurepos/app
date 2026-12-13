import { openSince } from './open-since';

/** The close count's line under the title, as in v2's close sheet and the Reports drawer card. */
export function countDescription(store: string, openedAt: string | undefined, cashier: string, now: Date, locale: string): string | undefined {
  if (!openedAt) return undefined;
  const opened = new Date(openedAt);
  if (Number.isNaN(opened.getTime())) return undefined;
  return `${store} · Open since ${openSince(opened, now, locale)} · ${cashier}`;
}
