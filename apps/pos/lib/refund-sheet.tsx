import { useEffect, useRef, useState, type JSX } from 'react';
import { Button, HStack, Input, InputField, Label, Switch, Text, VStack } from '@tallyui/components';
import { vendureRefundable } from '@tallyui/connector-vendure';
import { formatMoney, type OrderRefundEnvelope, type ServerCapabilities } from '@tallyui/core';
import { mintUuid, type PosRefundCollection, type RegisterSession } from '@tallyui/pos';
import { sessionContext, type Session } from './session';
import { SignInAgain } from './sign-in-again';
import { sessionMoneyPrecision } from './store-money';
import { storeRefundTransport } from './store-wire';
import {
  buildRefundEnvelope, pendingRefund, refundAnswer, refundCorrectionButtonText, refundMessage, refundOrderMatches,
  refundTotalMinor, refundVersion, refundWire, sendTillRefund, type RefundCorrection, type RefundMessage, type TillOrder,
} from './till-refund';
import { useAppT } from './use-app-t';

/** A whole number from 0 to max, empty meaning 0 (Number('') is 0); null when it is anything else. */
function parseQuantity(text: string, max: number): number | null {
  const trimmed = text.trim();
  return /^\d*$/.test(trimmed) && Number(trimmed) <= max ? Number(trimmed) : null;
}

/** The till's refund of an order's items to their original payment, in OrderSheet's footer. */
export function RefundSheet({ order, session, cashierRef, refunds, registerSession, deviceId, capabilities, onRefunded, onReload }: {
  order: TillOrder; session: Session; cashierRef: string; refunds: PosRefundCollection | null;
  registerSession: RegisterSession | null; deviceId: string; capabilities: ServerCapabilities | undefined;
  onRefunded(): void;
  /** Re-reads the order from the store (OrderSheet's reload); the sheet stays mounted and keeps its form. */
  onReload(): void;
}): JSX.Element | null {
  const t = useAppT();
  const [formOpen, setFormOpen] = useState(false);
  const [quantityText, setQuantityText] = useState<Record<string, string>>({});
  const [reason, setReason] = useState('');
  const [restock, setRestock] = useState(true);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<RefundMessage | null>(null);
  // The envelope Send again resends; while it is set the form and the start button stay hidden.
  const [resend, setResend] = useState<OrderRefundEnvelope | null>(null);
  const [correction, setCorrection] = useState<RefundCorrection | null>(null);
  // One refund per opened form: every tap of Refund sends these ids, so a repeat is the same refund, never a second.
  const [ids, setIds] = useState<{ id: string; clientRefundId: string } | null>(null);
  const mintIds = () => setIds({ id: mintUuid(), clientRefundId: mintUuid() });
  // Set before the first await, so a second tap before React re-renders (and disables the button) sends nothing.
  const inFlight = useRef(false);

  useEffect(() => {
    setFormOpen(false);
    setMessage(null);
    setResend(null);
    setCorrection(null);
    if (!refunds) return;
    let cancelled = false;
    void pendingRefund(refunds, order.id).then((record) => {
      if (cancelled || !record) return;
      setMessage(refundMessage({ kind: 'pending', record }, order.currencyCode, t));
      setResend(record.envelope);
    }, () => {
      if (!cancelled) setMessage({ text: t('vendurepos.refund_sheet.failed'), sendAgain: false, signInAgain: false, done: false });
    });
    return () => { cancelled = true; };
    // t is left out: a language change must not reset an open refund.
  }, [refunds, order.id, order.currencyCode]);

  if ((capabilities?.orderRefund ?? 0) < 1 || !refunds || !order.customFields?.tallyClientOrderId) return null;
  if (!refundOrderMatches(order)) return (
    <VStack testID="refund-sheet" className="gap-2 border-t border-border p-4">
      <Text testID="refund-order-changed">{t('vendurepos.refund_sheet.order_changed')}</Text>
      <Button testID="refund-reload" onPress={onReload}><Text>{t('vendurepos.till_screen.reload')}</Text></Button>
    </VStack>
  );

  const units = { precision: sessionMoneyPrecision(session), currency: order.currencyCode };
  const money = (amount: number) => formatMoney({ amount, currency: order.currencyCode }) ?? '';
  const names = new Map(order.lines.map((line) => [line.id, line.customFields?.tallyCustomName || line.productVariant.name]));
  const lines = vendureRefundable(order).lines.filter((line) => line.refundableQuantity > 0)
    .map((line) => ({ ...line, name: names.get(line.orderLineId) ?? '' }));
  const parsed = lines.map((line) => parseQuantity(quantityText[line.orderLineId] ?? '', line.refundableQuantity));
  const valid = parsed.every((quantity) => quantity !== null) && parsed.some((quantity) => (quantity ?? 0) > 0);
  const quantities: Record<string, number> = Object.fromEntries(lines.map((line, index) => [line.orderLineId, parsed[index] ?? 0]));

  // The plugin re-checks quantities, amount, session and permission: a wrong envelope is refused, never paid out.
  async function send(build: () => OrderRefundEnvelope, fresh: boolean) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    try {
      const envelope = build();
      const wire = fresh ? await refundWire(sessionContext(session), envelope, units) : undefined;
      const attempt = await sendTillRefund(refunds!, storeRefundTransport(session, units), envelope, wire);
      const answer = refundAnswer(envelope, attempt, order.currencyCode, t);
      setCorrection(answer.correction);
      setMessage(answer.message);
      // The store refused that id, so the cashier's next try is a new refund, built from the store's current order (#581).
      if (attempt.kind === 'answered' && attempt.outcome.kind === 'rejected') { mintIds(); onReload(); }
      // Send again is always the same envelope: the pending record's own, or the one just sent. Never a new id.
      setResend(answer.message.sendAgain ? (attempt.kind === 'pending' ? attempt.record.envelope : envelope) : null);
      if (answer.message.done) {
        setFormOpen(false);
        setQuantityText({});
        setReason('');
        setRestock(true);
        onRefunded();
      }
    } catch {
      setCorrection(null);
      setMessage({ text: t('vendurepos.refund_sheet.failed'), sendAgain: false, signInAgain: false, done: false });
      mintIds();
    } finally {
      inFlight.current = false;
      setSending(false);
    }
  }

  const submit = () => void send(() => {
    if (!registerSession) throw new Error('No register session');
    return buildRefundEnvelope(order, { quantities, reason, restock }, {
      sessionId: registerSession.id, registerId: registerSession.register_id, deviceId, cashierRef,
    }, units.precision, ids ?? undefined, refundVersion(capabilities));
  }, true);

  return (
    <VStack testID="refund-sheet" className="gap-2 border-t border-border p-4">
      {message ? <Text testID="refund-message">{message.text}</Text> : null}
      {message?.signInAgain ? <SignInAgain session={session} onSignedIn={() => {}} /> : null}
      {resend ? (
        <Button testID="refund-send-again" disabled={sending} onPress={() => void send(() => resend, false)}>
          <Text>{t('vendurepos.refund_sheet.send_again')}</Text>
        </Button>
      ) : null}
      {correction ? (
        <HStack className="gap-2">
          <Button testID="refund-correction-confirm" disabled={sending} onPress={() => void send(() => correction.envelope, true)}>
            <Text>{refundCorrectionButtonText(correction.toMinor, order.currencyCode, t)}</Text>
          </Button>
          <Button testID="refund-correction-cancel" variant="secondary" disabled={sending} onPress={() => { setCorrection(null); setMessage(null); }}><Text>{t('vendurepos.refund_sheet.cancel')}</Text></Button>
        </HStack>
      ) : null}
      {!resend && !correction && !formOpen && lines.length > 0 ? (
        registerSession?.status !== 'open' ? (
          <Text testID="refund-needs-register" className="text-sm text-muted-foreground">{t('vendurepos.refund_sheet.needs_register')}</Text>
        ) : (
          <Button testID="refund-start" disabled={sending} onPress={() => { setMessage(null); mintIds(); setFormOpen(true); }}><Text>{t('vendurepos.refund_sheet.start')}</Text></Button>
        )
      ) : null}
      {!resend && !correction && formOpen ? (
        <VStack testID="refund-form" className="gap-2">
          {lines.map((line) => (
            <VStack key={line.orderLineId} className="gap-1">
              <Text>{line.name}</Text>
              <Text className="text-sm text-muted-foreground">{t('vendurepos.refund_sheet.left', { count: line.refundableQuantity })}</Text>
              <Input><InputField testID={`refund-qty-${line.orderLineId}`} accessibilityLabel={t('vendurepos.refund_sheet.quantity_label', { name: line.name })}
                keyboardType="number-pad" value={quantityText[line.orderLineId] ?? ''}
                onChangeText={(text) => setQuantityText((current) => ({ ...current, [line.orderLineId]: text }))} /></Input>
            </VStack>
          ))}
          <HStack className="items-center gap-2">
            <Switch testID="refund-restock" checked={restock} onCheckedChange={setRestock} accessibilityLabel={t('vendurepos.refund_sheet.restock')} />
            <Label>{t('vendurepos.refund_sheet.restock')}</Label>
          </HStack>
          <Label nativeID="refund-reason-label">{t('vendurepos.refund_sheet.reason')}</Label>
          <Input><InputField testID="refund-reason" value={reason} onChangeText={setReason}
            accessibilityLabel={t('vendurepos.refund_sheet.reason')} accessibilityLabelledBy="refund-reason-label" /></Input>
          <Text testID="refund-total">{valid ? t('vendurepos.refund_sheet.total', { amount: money(refundTotalMinor(order, quantities, units.precision)) }) : t('vendurepos.refund_sheet.pick_items')}</Text>
          <HStack className="gap-2">
            <Button testID="refund-submit" disabled={!valid || !reason.trim() || sending} onPress={submit}><Text>{t('vendurepos.refund_sheet.submit')}</Text></Button>
            <Button testID="refund-cancel" variant="secondary" disabled={sending} onPress={() => setFormOpen(false)}><Text>{t('vendurepos.refund_sheet.cancel')}</Text></Button>
          </HStack>
        </VStack>
      ) : null}
    </VStack>
  );
}
