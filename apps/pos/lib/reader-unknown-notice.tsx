import { Text } from '@tallyui/components';
import { legStatus, type Order } from '@tallyui/pos';
import type { AppT } from './app-strings';
import type { PaymentDrivers } from './payment-drivers';

type TenderOrder = Pick<Order, 'payments'> & { afterClose?: { payments: { id: string }[] } };

export function readerUnknownLegIds(order: TenderOrder, readerKnown: PaymentDrivers['readerKnown']): string[] {
  return order.payments.filter(leg => legStatus(leg) === 'pending' && leg.captureMode === 'server'
    && !leg.partial && !leg.locked && !leg.reopened && !order.afterClose?.payments.some(payment => payment.id === leg.id)
    && typeof leg.paymentIntentId === 'string' && leg.paymentIntentId.length > 0 && !readerKnown(leg.id)).map(leg => leg.id);
}

/** Shown beside a held card leg whose reader this till no longer knows (desk ruling R13, 2026-12-06); worded at render (9.3bz). */
export function ReaderUnknownNotice({ order, drivers, t }: { order: TenderOrder; drivers: PaymentDrivers; t: AppT }) {
  if (!readerUnknownLegIds(order, drivers.readerKnown).length) return null;
  return <Text testID="terminal-reader-unknown" className="px-4 py-2 text-sm text-destructive">{t('vendurepos.reader_unknown.notice')}</Text>;
}
