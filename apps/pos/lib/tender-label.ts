import type { AppT } from './app-strings';

/**
 * A tender as the till's screens name it: cash and external (the card terminal, as on the receipt) read the catalogue;
 * any other method id is shown as it is. The printed documents (the Z and X reports and the hand-over slip) name their tenders with it too.
 */
export function tenderLabel(method: string, t: AppT): string {
  if (method === 'cash') return t('vendurepos.tender.cash');
  if (method === 'external') return t('vendurepos.tender.card');
  return method;
}
