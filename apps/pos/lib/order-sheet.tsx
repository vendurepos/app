import { Fragment, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from 'react';
import { Platform } from 'react-native';
import { Button, HStack, OrderCustomer, OrderDetail, RecordTabs, Text, VStack } from '@tallyui/components';
import type { VendureOrder } from '@tallyui/connector-vendure';
import type { ServerCapabilities } from '@tallyui/core';
import type { PosRefund } from '@tallyui/pos';
import { useDateLocale } from './language-setting';
import { readableIsoOrder, orderCustomer, orderCustomerName, orderHeaderMeta, orderDetailTarget, orderDetailView, useOrderDetail, type OpenOrderRow } from './order-detail';
import { useOrderFields } from './order-fields';
import { noteLabel, useOrderNotes } from './order-notes';
import { fetchRegisters, type ListedRegister } from './register-choice';
import { canReopen, reopenRefusedText } from './reopen-refused';
import type { Session } from './session';
import { adminRejected, attentionReason, canSendAgain, canSendWithoutAddress } from './store-health';
import { sessionMoneyPrecision } from './store-money';
import { useAppT } from './use-app-t';

// v2's JSON view copies a node's JSON; web only, where the browser offers a clipboard (as the sync log's Copy).
const ORDER_JSON_COPY = Platform.OS === 'web' && typeof navigator !== 'undefined' && navigator.clipboard
  ? (text: string) => { void navigator.clipboard.writeText(text).catch(() => {}); } : undefined;

/** One order's read-only detail from the store, opened from the Orders panel. */
export function OrderSheet({ session, row, timezone, onClose, onRetry, onMarkHandled, refunds, onReopen, footer, receipt, capabilities }: {
  session: Session; row: OpenOrderRow; timezone: string; onClose(): void;
  /** The till's retry (retryOrders): a refused sale Retry can fix gets a primary Retry (tax_zone_mismatch: Send without the address), and the sheet closes once it is sent. */
  onRetry?: (orderIds: string[]) => Promise<number>;
  refunds?: readonly PosRefund[];
  onMarkHandled?: (orderId: string) => Promise<unknown>;
  onReopen?: (orderId: string) => Promise<void>;
  /** Rendered in OrderDetail's footerSlot once the order is loaded; reload re-reads it from the store; stale: it was read before the latest reload, before a refund sent since, or before the store's current answer on counting refunds, or a refund is being sent. */
  footer?: (order: VendureOrder, reload: () => void, stale: boolean) => ReactNode;
  /** The loaded order's receipt, shown in place of the detail after Receipt; back returns to the detail. */
  receipt?: (order: VendureOrder, back: () => void) => ReactNode;
  /** What the store can do: whether it counts what is left to refund. */
  capabilities?: ServerCapabilities;
}): JSX.Element {
  const t = useAppT();
  const locale = useDateLocale();
  const target = orderDetailTarget(row, t);
  const orderId = 'orderId' in target ? target.orderId : null;
  const { order, stale, notice, loading, revision, reload } = useOrderDetail(session, orderId, t, capabilities);
  const notes = useOrderNotes(session, orderId, revision);
  const fields = useOrderFields(session, orderId, locale, revision);
  const [showReceipt, setShowReceipt] = useState(false);
  const iso = useMemo(() => order ? readableIsoOrder(order, sessionMoneyPrecision(session)) : null, [order, session]);
  const view = iso ? orderDetailView(iso, t) : null;
  const customer = order && view ? orderCustomer(order) : null;
  const refused = 'syncStatus' in row && row.syncStatus === 'rejected' ? row : null;
  const resend = refused && onRetry ? canSendAgain(refused) ? 'send-again' : canSendWithoutAddress(refused) ? 'send-without-address' : null : null;
  const [sending, setSending] = useState(false);
  const [reopening, setReopening] = useState(false);
  const reopenInProgress = useRef(false);
  const [reopenError, setReopenError] = useState('');
  const [registers, setRegisters] = useState<ListedRegister[]>([]);
  useEffect(() => {
    let live = true;
    void fetchRegisters(session).then(listed => { if (live) setRegisters(listed); }, () => {});
    return () => { live = false; };
  }, [session]);
  return (
    <VStack testID="order-sheet" className="flex-1">
      <HStack dataSet={{ print: 'hide' }} className="border-b border-border px-4 py-2">
        <Button testID="order-sheet-close" variant="secondary" size="sm" onPress={onClose}>
          <Text>{t('vendurepos.order_sheet.back')}</Text>
        </Button>
        {order && iso && receipt && !showReceipt ? (
          <Button testID="order-sheet-receipt" variant="secondary" size="sm" onPress={() => setShowReceipt(true)}>
            <Text>{t('vendurepos.order_sheet.receipt')}</Text>
          </Button>
        ) : null}
      </HStack>
      {'note' in target ? (
        <Text testID="order-sheet-note" className="px-4 py-2 text-sm text-muted-foreground">{target.note}</Text>
      ) : null}
      {refused ? (
        <HStack className="items-center border-b border-destructive bg-destructive/10 px-4 py-3" space="sm">
          <Text testID="order-sheet-refused" className="flex-1 font-semibold">{attentionReason(refused, t, undefined, refunds)}</Text>
          {adminRejected(refused) && onMarkHandled ? <Button testID="order-sheet-handled" onPress={async () => { await onMarkHandled(refused.id); onClose(); }}><Text>{t('vendurepos.order_sheet.mark_handled')}</Text></Button> : null}
          {onRetry && resend ? (
            <Button testID={`order-sheet-${resend}`} disabled={sending} onPress={() => { setSending(true); void onRetry([refused.id]).then(onClose, () => setSending(false)); }}>
              <Text>{resend === 'send-again' ? t('vendurepos.order_sheet.retry') : t('vendurepos.order_sheet.send_without_address')}</Text>
            </Button>
          ) : null}
          {onReopen && canReopen(refused) ? <Button testID="order-sheet-reopen" disabled={reopening} onPress={async () => {
            if (reopenInProgress.current) return;
            reopenInProgress.current = true;
            setReopening(true);
            setReopenError('');
            try { await onReopen(refused.id); } catch (error) { setReopenError(reopenRefusedText(error, t)); } finally {
              reopenInProgress.current = false;
              setReopening(false);
            }
          }}><Text>{t('vendurepos.order_sheet.reopen')}</Text></Button> : null}
          {reopenError ? <Text testID="order-sheet-reopen-error" className="text-sm text-destructive">{reopenError}</Text> : null}
        </HStack>
      ) : null}
      {loading && !order ? (
        <Text testID="order-sheet-loading" className="px-4 py-2 text-sm text-muted-foreground">{t('vendurepos.order_sheet.loading')}</Text>
      ) : null}
      {order && !iso ? (
        <Text testID="order-sheet-unreadable" className="px-4 py-2 text-sm text-muted-foreground">{t('vendurepos.order_sheet.unreadable')}</Text>
      ) : null}
      {notice ? (
        <HStack className="items-center border-b border-border px-4 py-2" space="sm">
          <Text testID="order-sheet-notice" className="flex-1 text-sm text-muted-foreground">{notice.text}</Text>
          {notice.retry ? (
            <Button testID="order-sheet-retry" variant="secondary" size="sm" disabled={loading} onPress={reload}>
              <Text>{t('vendurepos.order_sheet.try_again')}</Text>
            </Button>
          ) : null}
        </HStack>
      ) : null}
      {order && iso && receipt && showReceipt ? receipt(order, () => setShowReceipt(false)) : order && view ? (
        <RecordTabs testID="order-sheet-tabs" json={order} copyText={ORDER_JSON_COPY}
          tabs={[{ value: 'view', label: t('vendurepos.order_sheet.tab_view'), content: (
        <OrderDetail testID="order-sheet-detail" orderNumber={view.orderNumber} status={view.status} lineItems={view.lineItems}
          onSync={reload} syncDisabled={loading}
          subtotal={view.subtotal} tax={view.tax} total={view.total}
          customerSlot={(
            <VStack>
              <Text testID="order-sheet-customer" className="font-medium">{orderCustomerName(order, t)}</Text>
              <Text testID="order-sheet-meta" className="text-sm text-muted-foreground">{orderHeaderMeta(order, { timezone, now: new Date(), registers, t, locale })}</Text>
              <Text testID="order-sheet-state" className="text-sm text-muted-foreground">{view.state}</Text>
              {view.fulfilments.length > 0 ? (
                <VStack testID="order-sheet-fulfilments" className="mt-2">
                  {view.fulfilments.map(f => (
                    <Text key={f.id} testID={`order-sheet-fulfilment-${f.id}`} className="text-sm">
                      <Text className="font-semibold">{t('vendurepos.order_sheet.fulfilment')}: </Text>{f.text}
                    </Text>
                  ))}
                </VStack>
              ) : null}
              {fields.length > 0 ? (
                <VStack testID="order-sheet-fields" className="mt-2">
                  {fields.map(({ name, label, value }) => (
                    <Text key={name} testID={`order-sheet-field-${name}`} className="text-sm">
                      <Text className="font-semibold">{label}: </Text>{value}
                    </Text>
                  ))}
                </VStack>
              ) : null}
              {/* Never printed or on a receipt: notes stay on this sheet (Front desk ruling, 2026-11-21). */}
              {notes.length > 0 ? (
                <VStack testID="order-sheet-notes" dataSet={{ print: 'hide' }} className="mt-2">
                  {notes.map(note => (
                    <Text key={note.id} testID={`order-sheet-order-note-${note.id}`} className="text-sm">
                      <Text className="font-semibold">{noteLabel(note.staff, t)}: </Text>{note.text}
                    </Text>
                  ))}
                </VStack>
              ) : null}
            </VStack>
          )}
          paymentSlot={(
            <VStack>
              <Text className="font-semibold">{t('vendurepos.order_sheet.payment')}</Text>
              {view.payments.length === 0 ? <Text testID="order-sheet-no-payments">{t('vendurepos.order_sheet.no_payments')}</Text> : null}
              {view.payments.map(payment => (
                <Fragment key={payment.id}>
                  <Text testID={`order-sheet-payment-${payment.id}`}>{payment.text}</Text>
                  {payment.refunds.map(refund => (
                    <Text key={refund.id} testID={`order-sheet-refund-${refund.id}`}>{refund.text}</Text>
                  ))}
                </Fragment>
              ))}
              {([['total', t('vendurepos.order_sheet.total'), view.paymentTotals.total], ['paid', t('vendurepos.order_sheet.paid'), view.paymentTotals.paid],
                ['refunded', t('vendurepos.order_sheet.refunded'), view.paymentTotals.refunded], ['remaining', t('vendurepos.order_sheet.remaining'), view.paymentTotals.remaining]] as const)
                .map(([key, label, amount]) => amount === null ? null : (
                  <HStack key={key} testID={`order-sheet-payment-${key}`} className="justify-between">
                    <Text className={key === 'remaining' ? 'font-semibold' : undefined}>{label}</Text>
                    <Text className={key === 'remaining' ? 'font-semibold' : undefined}>{amount}</Text>
                  </HStack>
                ))}
            </VStack>
          )}
          footerSlot={<>{customer ? <OrderCustomer order={customer} className="mb-2" /> : null}{footer?.(order, reload, stale)}</>} />
          ) }]} />
      ) : null}
    </VStack>
  );
}
