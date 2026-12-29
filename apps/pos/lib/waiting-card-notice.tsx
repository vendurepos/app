import { useEffect, useState } from 'react';
import { Text } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import { receiptHold, type Order, type PosOrder } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import { useDateLocale } from './language-setting';
import { openSince } from './open-since';
import { useAppT } from './use-app-t';

type PaidSale = Pick<Order, 'id' | 'lineItems'>;

/** The newest finished sale on this till whose approved card payment the store has not answered yet, with a product in common with `sale` (#1406). */
export function waitingCardSale(stored: readonly PosOrder[], sale: PaidSale): { amountMinor: number; currency: string; at: string } | null {
  let newest: { amountMinor: number; currency: string; at: string } | null = null;
  for (const order of stored) {
    // The sale being paid is stored a moment before the payment step closes: never match its own row.
    if (order.syncStatus !== 'pending' || order.saleId === sale.id || order.id === sale.id || receiptHold(order, order) !== 'wait') continue;
    if (!order.lines.some(line => !line.custom && sale.lineItems.some(item => !item.custom
      && item.productId === line.productId && item.variantId === line.variantId))) continue;
    const legs = order.payments.filter(payment => payment.captureMode === 'server');
    const at = legs.flatMap(leg => leg.takenAt ?? []).sort().at(-1) ?? order.createdAt;
    if (newest === null || at > newest.at) newest = { amountMinor: legs.reduce((sum, leg) => sum + leg.amountMinor, 0), currency: order.currency, at };
  }
  return newest;
}

/** Says at the payment step that a card sale with some of the same items still waits for the store (desk, 2026-12-29). Display only: it stops nothing. */
export function WaitingCardNotice({ orders, sale }: { orders: RxCollection<PosOrder> | null; sale: PaidSale }) {
  const t = useAppT();
  const locale = useDateLocale();
  const [read, setRead] = useState<{ from: RxCollection<PosOrder>; rows: PosOrder[] } | null>(null);
  useEffect(() => {
    if (orders === null) return;
    const subscription = orders.find({ selector: { syncStatus: 'pending' } }).$.subscribe((docs) => {
      setRead({ from: orders, rows: docs.map(doc => doc.toJSON() as PosOrder) });
    });
    return () => subscription.unsubscribe();
  }, [orders]);
  // Rows read from one collection are never shown for another.
  const waiting = read !== null && read.from === orders ? waitingCardSale(read.rows, sale) : null;
  if (waiting === null) return null;
  return (
    <Text testID="waiting-card-notice" accessibilityRole="alert" className="px-4 py-2 text-sm text-foreground">
      {t('vendurepos.waiting_card.notice', { amount: formatMoney({ amount: waiting.amountMinor, currency: waiting.currency }) ?? '',
        time: openSince(new Date(waiting.at), new Date(), locale) })}
    </Text>
  );
}
