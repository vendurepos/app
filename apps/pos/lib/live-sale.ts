import { useLayoutEffect } from 'react';
import type { UseRegisterSessionOptions, useSale } from '@tallyui/pos';

type Live = ReturnType<typeof useSale>;
export type LiveSale = Pick<Live, 'registerView' | 'park' | 'order' | 'switching'>;
export type LiveSaleRef = { current: LiveSale | null };
export type LiveSaleView = ReturnType<NonNullable<UseRegisterSessionOptions['liveSale']>>;

/** What the register counts of the sale on screen, its id included (TallyUI counts a sale once); nothing when no sale is mounted. */
export function liveSaleView(ref: LiveSaleRef): LiveSaleView {
  return ref.current?.registerView() ?? { takenLegs: [], outsideSessionLegs: [], saving: false, cashRoundings: [] };
}

/** Publishes the mounted sale to the register, and withdraws it at unmount. */
export function usePublishLiveSale(ref: LiveSaleRef, sale: LiveSale): void {
  useLayoutEffect(() => {
    ref.current = sale;
    return () => {
      // Only its own sale: on a remount the old sale's cleanup must not withdraw the new one.
      if (ref.current === sale) ref.current = null;
    };
  });
}
