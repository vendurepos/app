import { saleErrorText, useT } from '@tallyui/components';
import { useState } from 'react';
import type { AppT } from './app-strings';
import { openSaleRefusalText } from './reopen-refused';
import { useAppT } from './use-app-t';

/** The app's own code for the open-sale line when another cashier parked the sale; not a TallyUI refusal. */
export const OPEN_SALE_PARKED_BY_ANOTHER = 'vendurepos.parked_by_another';
/** The open-sale line: the app's parked-by-another sentence, or TallyUI's refusal worded through saleErrorText. */
export function openSaleLineText(refusal: string, t: AppT, tc: Parameters<typeof saleErrorText>[0]): string {
  return refusal === OPEN_SALE_PARKED_BY_ANOTHER ? t('vendurepos.till_screen.parked_by_another')
    : openSaleRefusalText(refusal, t, (r) => saleErrorText(tc, r));
}

/** A refusal line held as its code (or null for none) and worded at render, so it shows in the till's language and follows a language switch (#1057). */
export function useRefusalLine(word: (refusal: string) => string): readonly [string, (refusal: string | null) => void] {
  const [refusal, setRefusal] = useState<string | null>(null);
  return [refusal === null ? '' : word(refusal), setRefusal] as const;
}
/** A TallyUI sale refusal line: hand-over, stop-cashier and sale switch. */
export function useSaleRefusalLine() {
  const tc = useT();
  return useRefusalLine((refusal) => saleErrorText(tc, refusal));
}
/** The open-sale line under the till. */
export function useOpenSaleRefusalLine() {
  const t = useAppT();
  const tc = useT();
  return useRefusalLine((refusal) => openSaleLineText(refusal, t, tc));
}
