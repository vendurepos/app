import { Text } from '@tallyui/components';
import { legStatus, type Order } from '@tallyui/pos';
import type { PaymentDrivers } from './payment-drivers';
import { READER_UNKNOWN_NOTICE } from './server-terminal-client';

type TenderOrder = Pick<Order, 'payments'> & { afterClose?: { payments: { id: string }[] } };

export function readerUnknownLegIds(order: TenderOrder, readerKnown: PaymentDrivers['readerKnown']): string[] {
  return order.payments.filter(leg => legStatus(leg) === 'pending' && leg.captureMode === 'server'
    && !leg.partial && !leg.locked && !leg.reopened && !order.afterClose?.payments.some(payment => payment.id === leg.id)
    && typeof leg.paymentIntentId === 'string' && leg.paymentIntentId.length > 0 && !readerKnown(leg.id)).map(leg => leg.id);
}

export function ReaderUnknownNotice({ order, drivers }: { order: TenderOrder; drivers: PaymentDrivers }) {
  if (!readerUnknownLegIds(order, drivers.readerKnown).length) return null;
  return <Text testID="terminal-reader-unknown" className="px-4 py-2 text-sm text-destructive">{READER_UNKNOWN_NOTICE}</Text>;
}
