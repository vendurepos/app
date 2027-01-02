import { useCallback, useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react';
import { Button, HStack, Input, InputField, Label, parsePrice, RefundNeedsAdminNotice, Switch, Text, VStack, type RefundNeedsAdminNoticeProps } from '@tallyui/components';
import { getVendureOrder, vendureConnector, vendureRefundable, vendureRefundResultToIso } from '@tallyui/connector-vendure';
import { formatMoney, useMoneyFormat, type MoneyFormat, type OrderRefundEnvelope, type ServerCapabilities } from '@tallyui/core';
import { mintUuid, releaseRefund, type PosRefund, type PosRefundCollection, type RegisterSession } from '@tallyui/pos';
import { useRefundEndSheet } from './refund-end-sheet';
import { beginRefundSend, endRefundHold, useRefundSends, type RefundSendEnding } from './refund-sends';
import { refundFromOrder } from './refund-versions';
import { sessionContext, type Session } from './session';
import { SignInAgain } from './sign-in-again';
import { sessionMoneyPrecision } from './store-money';
import { storeRefundTransport } from './store-wire';
import {
  buildRefundEnvelope, heldRefund, orderRefundIds, pendingRefund, refundAnswer, refundCorrectionButtonText, refundMessage, refundOrderMatches, refundPayable,
  draftTotalMinor, moneyElsewhereMinor, refundDraftProblem, refundLimits, refundVersion, refundWire, sendTillRefund, type RefundAttempt, type RefundCorrection, type RefundMessage, type TillOrder,
} from './till-refund';
import { useAppT } from './use-app-t';
import { readCapabilities, readWithTimeout } from './use-sale-settings';

/** A whole number from 0 to max, empty meaning 0 (Number('') is 0); null when it is anything else. */
function parseQuantity(text: string, max: number): number | null {
  const trimmed = text.trim();
  return /^\d*$/.test(trimmed) && Number(trimmed) <= max ? Number(trimmed) : null;
}

function parseAmount(text: string, currency: string, signed: boolean, format?: MoneyFormat): number | null {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const negative = signed && trimmed.startsWith('-');
  const amount = parsePrice(negative ? trimmed.slice(1) : trimmed, currency, format);
  return typeof amount === 'string' ? null : amount === 0 ? 0 : negative ? -amount : amount;
}

/**
 * The id of the register session as of the last render, while it is open or counting: the store's answer can arrive after the register
 * closed or another session opened. Called in the screen that stays mounted, because the sheet can be left before the answer comes (#595).
 */
export function useOpenSessionId(registerSession: RegisterSession | null): () => string | undefined {
  const latestSession = useRef(registerSession);
  latestSession.current = registerSession;
  return useCallback(() => {
    const open = latestSession.current;
    return open?.status === 'open' || open?.status === 'counting' ? open.id : undefined;
  }, []);
}

/** The till's refund of an order's items to their original payment, in OrderSheet's footer. */
export function RefundSheet({ order, stale = false, session, cashierRef, cashierCheckId, refunds, registerSession, openSessionId, deviceId, capabilities, onRefunded, onReload }: {
  order: TillOrder;
  /** The order was read before the latest reload, or before the store's current answer on counting refunds: no new refund starts from it. */
  stale?: boolean;
  session: Session; cashierRef: string; cashierCheckId?: string; refunds: PosRefundCollection | null;
  registerSession: RegisterSession | null; openSessionId: () => string | undefined; deviceId: string; capabilities: ServerCapabilities | undefined;
  onRefunded(): void;
  /** Re-reads the order from the store (OrderSheet's reload); the sheet stays mounted and keeps its form. */
  onReload(): void;
}): JSX.Element | null {
  const t = useAppT();
  const format = useMoneyFormat();
  const [formOpen, setFormOpen] = useState(false);
  const [quantityText, setQuantityText] = useState<Record<string, string>>({});
  const [shippingText, setShippingText] = useState('');
  const [adjustmentText, setAdjustmentText] = useState('');
  const [reason, setReason] = useState('');
  const [restock, setRestock] = useState(true);
  const [sending, setSending] = useState(false);
  const [message, setMessage] = useState<RefundMessage | null>(null);
  const [record, setRecord] = useState<PosRefund | null>(null);
  const { approve, approveDoubt, dialog } = useRefundEndSheet({ session, cashierRef, currency: order.currencyCode });
  const unread = useRef(false);
  // The envelope Send again resends; while it is set the form and the start button stay hidden.
  const [resend, setResend] = useState<OrderRefundEnvelope | null>(null);
  const [correction, setCorrection] = useState<RefundCorrection | null>(null);
  // The store's answer was not stored: its write can still end, or a press can wait behind it, so this sheet cannot know what a new refund
  // would repeat. It shows only the message until the order is opened again (#1510).
  const [gaveUp, setGaveUp] = useState(false);
  // One refund per opened form: every tap of Refund sends these ids, so a repeat is the same refund, never a second.
  const [ids, setIds] = useState<{ id: string; clientRefundId: string } | null>(null);
  const mintIds = () => setIds({ id: mintUuid(), clientRefundId: mintUuid() });
  // Set before the first await, so a second tap before React re-renders (and disables the button) sends nothing.
  const inFlight = useRef(false);

  useEffect(() => {
    setFormOpen(false);
    setMessage(null);
    setRecord(null);
    setResend(null);
    setCorrection(null);
    setGaveUp(false);
    if (!refunds) return;
    let cancelled = false;
    void pendingRefund(refunds, order.id).then((record) => {
      if (cancelled || !record) return;
      setRecord(record);
      setMessage(refundMessage({ kind: 'pending', record }, order.currencyCode, t));
      setResend(record.envelope);
    }, () => {
      if (!cancelled) setMessage({ text: t('vendurepos.refund_sheet.pending_unread'), sendAgain: false, signInAgain: false, done: false });
    });
    return () => { cancelled = true; };
    // t is left out: a language change must not reset an open refund.
  }, [refunds, order.id, order.currencyCode]);

  const units = { precision: sessionMoneyPrecision(session), currency: order.currencyCode };
  const { open, changed: sendsChanged } = useRefundSends(session.url, order.id);
  // Send again can be for a refund another sheet of this order sent: once that send has ended, its stored answer is shown here (#1474).
  // Nothing is sent, and useOrderDetail reads the order again.
  useEffect(() => {
    if (!resend || !refunds || inFlight.current) return;
    let cancelled = false;
    void (async () => {
      const record = (await refunds.findOne(resend.payload.clientRefundId).exec())?.toMutableJSON();
      if (cancelled || inFlight.current || record?.commandId !== resend.id) return;
      if (record.status === 'applied') showAttempt(resend, { kind: 'answered', outcome: { kind: 'applied', refund: record.result!, duplicate: true }, record });
      if (record.status === 'rejected') showAttempt(resend, { kind: 'answered', outcome: { kind: 'rejected', error: record.error! }, record });
    })().catch(() => {});
    return () => { cancelled = true; };
    // refunds is left out: another collection resets resend above. The rest is left out as t is above.
  }, [sendsChanged, resend]);

  // The refunds on the order when the cashier typed the amounts.
  const seenRefunds = useRef<string[]>([]);
  const amountTyped = [...Object.values(quantityText), shippingText, adjustmentText].some(text => text !== '');
  // The order has a refund the cashier had not seen: the typed amounts can pay for it twice (#1527).
  // A layout effect, so no press lands between the new order showing and the form being cleared.
  useLayoutEffect(() => {
    const ids = orderRefundIds(order);
    if (!formOpen || !amountTyped) {
      seenRefunds.current = ids;
      return;
    }
    if (sending || resend || correction || gaveUp || ids.every(id => seenRefunds.current.includes(id))) return;
    clearForm();
    mintIds();
    setMessage({ text: t('vendurepos.till_refund.refunds_changed'), sendAgain: false, signInAgain: false, done: false });
  }, [order, formOpen, amountTyped, sending, resend, correction, gaveUp]);

  if ((capabilities?.orderRefund ?? 0) < 1 || !refunds || !order.customFields?.tallyClientOrderId) return null;
  if (!refundOrderMatches(order)) return (
    <VStack testID="refund-sheet" className="gap-2 border-t border-border p-4">
      <Text testID="refund-order-changed">{t('vendurepos.refund_sheet.order_changed')}</Text>
      <Button testID="refund-reload" onPress={onReload}><Text>{t('vendurepos.till_screen.reload')}</Text></Button>
    </VStack>
  );

  const money = (amount: number) => formatMoney({ amount, currency: order.currencyCode }) ?? '';
  const names = new Map(order.lines.map((line) => [line.id, line.customFields?.tallyCustomName || line.productVariant.name]));
  const allLines = vendureRefundable(order).lines.map((line) => ({ ...line, name: names.get(line.orderLineId) ?? '' }));
  const lines = allLines.filter((line) => line.refundableQuantity > 0);
  const parsed = lines.map((line) => parseQuantity(quantityText[line.orderLineId] ?? '', line.refundableQuantity));
  const quantities: Record<string, number> = Object.fromEntries(lines.map((line, index) => [line.orderLineId, parsed[index] ?? 0]));
  const limits = refundLimits(order, units.precision);
  const payable = refundPayable(order, units.precision);
  const elsewhereMinor = moneyElsewhereMinor(order, units.precision);
  const shippingMinor = limits.shippingMinor > 0 ? parseAmount(shippingText, units.currency, false, format) : 0;
  const adjustmentMinor = parseAmount(adjustmentText, units.currency, true, format);
  const draft = { quantities, shippingMinor: shippingMinor ?? 0, adjustmentMinor: adjustmentMinor ?? 0 };
  const problem = parsed.includes(null) ? 'empty' : shippingMinor === null || adjustmentMinor === null ? 'amount_invalid'
    : refundDraftProblem(order, draft, units.precision);
  const valid = problem === null;

  function clearForm() {
    setQuantityText({});
    setShippingText('');
    setAdjustmentText('');
    setReason('');
    setRestock(true);
  }

  /** Shows what became of a refund; true when it is done. */
  function showAttempt(envelope: OrderRefundEnvelope, attempt: RefundAttempt): boolean {
    const answer = refundAnswer(envelope, attempt, order.currencyCode, t, units.precision);
    setRecord(attempt.kind === 'not_sent' ? null : attempt.record);
    setCorrection(answer.correction);
    setMessage(answer.message);
    // The store refused that id, so the cashier's next try is a new refund, built from the store's current order (#581).
    if (attempt.kind === 'answered' && attempt.outcome.kind === 'rejected') {
      mintIds();
      if (attempt.outcome.error.code === 'refunds_changed') clearForm();
    }
    // Send again is always the same envelope: the pending record's own, or the one just sent. Never a new id.
    setResend(answer.message.sendAgain ? (attempt.kind === 'pending' ? attempt.record.envelope : envelope) : null);
    if (answer.message.done) {
      setFormOpen(false);
      clearForm();
    }
    return answer.message.done;
  }

  // The plugin re-checks quantities, amount, session and permission: a wrong envelope is refused, never paid out.
  async function send(build: () => OrderRefundEnvelope, fresh: boolean) {
    if (inFlight.current) return;
    inFlight.current = true;
    setSending(true);
    let endSend: ReturnType<typeof beginRefundSend> | undefined;
    let ending: RefundSendEnding = 'unchanged';
    let readingPending = false;
    try {
      const envelope = build();
      endSend = beginRefundSend(session.url, envelope.payload.orderId, envelope.payload.clientRefundId, refunds!);
      const wire = fresh ? await readWithTimeout((signal) => refundWire({ ...sessionContext(session), signal, capabilities }, envelope, units), new AbortController().signal) : undefined;
      if (fresh) {
        // A sheet opened before the record was written never saw it. A new refund queued behind
        // its stuck write would go out by itself when the write ends (#1510).
        readingPending = true;
        const record = await readWithTimeout(() => pendingRefund(refunds!, order.id), new AbortController().signal);
        readingPending = false;
        if (record) {
          showAttempt(envelope, { kind: 'pending', record });
          return;
        }
      }
      const store = storeRefundTransport(session, units);
      // Once the request is out, an error does not say what the store did (#1504).
      const transport: typeof store = { send: (batch) => { ending = 'unknown'; return store.send(batch); } };
      const attempt = await sendTillRefund(refunds!, transport, envelope, wire, {
        readVersion: async () => (await readCapabilities(session, vendureConnector))?.orderRefund,
        readRefund: async (payload) => {
          const held = await readWithTimeout((signal) => getVendureOrder({ ...sessionContext(session), signal }, payload.orderId), new AbortController().signal);
          if (!held) throw new Error(`Order ${payload.orderId} not found`);
          const refund = refundFromOrder(held, payload);
          return refund && vendureRefundResultToIso({ id: payload.clientRefundId, status: 'duplicate', refund }, units).refund!;
        },
      }, openSessionId);
      const rejected = attempt.kind === 'answered' && attempt.outcome.kind === 'rejected';
      // A record that is still pending: the store may have saved the refund, or may still save it (#1482).
      ending = rejected || (attempt.kind === 'answered' && attempt.outcome.kind === 'applied') ? 'changed'
        : attempt.kind === 'answered' && attempt.record.status === 'pending' ? 'unknown' : 'unchanged';
      const done = showAttempt(envelope, attempt);
      if (rejected) onReload();
      if (done) onRefunded();
    } catch {
      const sent = ending !== 'unchanged';
      // Nothing was sent again, so what the page says of the earlier send is still true.
      if (!sent && !fresh) return setMessage(current => current && { ...current, notSent: true });
      if (sent) { setResend(null); setGaveUp(true); }
      setRecord(null);
      setCorrection(null);
      const text = sent ? t('vendurepos.refund_sheet.answer_not_saved')
        : readingPending ? t('vendurepos.refund_sheet.pending_unread') : t('vendurepos.refund_sheet.failed');
      setMessage({ text, sendAgain: false, signInAgain: false, done: false });
      mintIds();
    } finally {
      inFlight.current = false;
      setSending(false);
      endSend?.(ending);
    }
  }

  const submit = () => void send(() => {
    if (!registerSession) throw new Error('No register session');
    return buildRefundEnvelope(order, { ...draft, reason, restock }, {
      sessionId: registerSession.id, registerId: registerSession.register_id, deviceId, cashierRef,
      ...(cashierCheckId ? { cashierCheckId } : {}),
    }, units.precision, ids ?? undefined, refundVersion(capabilities, cashierCheckId));
  }, true);

  const needsRegister = registerSession?.status !== 'open'
    ? <Text testID="refund-needs-register" className="text-sm text-muted-foreground">{t('vendurepos.refund_sheet.needs_register')}</Text> : null;
  const elsewhere = elsewhereMinor > 0 ? <Text testID="refund-elsewhere" className="text-sm text-muted-foreground">{t('vendurepos.refund_sheet.elsewhere', { amount: money(elsewhereMinor) })}</Text> : null;

  const held = record && heldRefund(record);
  const stripe = held?.reason === 'held_at_stripe';
  // The till ends its record only once the store blocks every later copy of the command.
  // If the till's half fails, "Check again" ends it because the store answers released: true.
  const release: NonNullable<RefundNeedsAdminNoticeProps['release']> | undefined = held && record ? {
    refundId: record.id, amount: money(record.envelope.payload.totalMinor), orderReference: order.code,
    approve: async () => {
      const approval = await approve(record.envelope);
      unread.current = approval?.unread === true;
      return approval;
    },
    onRelease: async ({ reason, approvedBy, approvedByName }) => {
      const result = await releaseRefund({ refunds, id: record.id, commandId: record.commandId, reason, approvedBy, approvedByName,
        sessionId: openSessionId(), registerId: deviceId, currency: order.currencyCode });
      if (result.released) {
        setRecord(null);
        setResend(null);
        setCorrection(null);
        setFormOpen(false);
        clearForm();
        mintIds();
        const text = unread.current ? t('vendurepos.refund_sheet.ended_unread', { amount: money(record.envelope.payload.totalMinor) })
          : t('vendurepos.refund_sheet.ended');
        setMessage({ text, sendAgain: false, signInAgain: false, done: false });
        endRefundHold(session.url, record.orderId, record.id);
        onReload();
      }
      return result;
    },
  } : undefined;

  return (
    <VStack testID="refund-sheet" className="gap-2 border-t border-border p-4">
      {held && record ? <RefundNeedsAdminNotice reason={held.reason} message={stripe ? undefined : held.message}
        onCheckAgain={needsRegister ? undefined : () => void send(() => record.envelope, false)} release={release} /> : null}
      {message && (!held || stripe || message.signInAgain) ? <Text testID="refund-message">{message.text}</Text> : null}
      {message?.notSent ? <Text testID="refund-not-sent">{t('vendurepos.refund_sheet.not_sent')}</Text> : null}
      {message?.doubt ? <Button testID="refund-ask-manager" disabled={sending} onPress={async () => {
        const approved = await approveDoubt(message.doubt!);
        if (approved) setMessage(current => current !== message ? current : {
          text: t('vendurepos.refund_sheet.approved', { name: approved.approvedByName || approved.approvedBy }),
          sendAgain: false, signInAgain: false, done: false,
        });
      }}><Text>{t('vendurepos.refund_sheet.ask_manager')}</Text></Button> : null}
      {message?.signInAgain ? <SignInAgain session={session} onSignedIn={() => {}} /> : null}
      {dialog}
      {/* The money leaves a drawer, so sending again needs an open register too (#595); the refund waits until then. */}
      {resend ? needsRegister ?? (!held && (
        <Button testID="refund-send-again" disabled={sending} onPress={() => void send(() => resend, false)}>
          <Text>{t('vendurepos.refund_sheet.send_again')}</Text>
        </Button>
      )) : null}
      {correction ? (
        <HStack className="gap-2">
          <Button testID="refund-correction-confirm" disabled={sending || stale} onPress={() => void send(() => correction.envelope, true)}>
            <Text>{refundCorrectionButtonText(correction.toMinor, order.currencyCode, t)}</Text>
          </Button>
          <Button testID="refund-correction-cancel" variant="secondary" disabled={sending} onPress={() => { setCorrection(null); setMessage(null); }}><Text>{t('vendurepos.refund_sheet.cancel')}</Text></Button>
        </HStack>
      ) : null}
      {!gaveUp && !resend && !correction && !formOpen ? (
        lines.length > 0 || payable.amountMinor > 0 || payable.shippingMinor > 0 ? needsRegister ?? (
          <>
            <Button testID="refund-start" disabled={sending || stale} onPress={() => { setMessage(null); mintIds(); setFormOpen(true); }}><Text>{t('vendurepos.refund_sheet.start')}</Text></Button>
            {open > 0 && !sending ? <Text testID="refund-waiting" className="text-sm text-muted-foreground">{t('vendurepos.refund_sheet.waiting')}</Text> : null}
          </>
        ) : elsewhere
      ) : null}
      {!gaveUp && !resend && !correction && formOpen ? (
        <VStack testID="refund-form" className="gap-2">
          {elsewhere}
          {lines.map((line) => (
            <VStack key={line.orderLineId} className="gap-1">
              <Text>{line.name}</Text>
              <Text className="text-sm text-muted-foreground">{t('vendurepos.refund_sheet.left', { count: line.refundableQuantity })}</Text>
              {line.refundAsAmount || line.uncertain ? (
                <VStack testID={`refund-note-${line.orderLineId}`} className="gap-1">
                  {line.refundAsAmount ? <Text className="text-sm text-muted-foreground">{t('vendurepos.till_refund.check_refunds')}</Text> : null}
                  {line.uncertain ? <Text className="text-sm text-muted-foreground">{t('vendurepos.refund_sheet.uncertain')}</Text> : null}
                </VStack>
              ) : null}
              <Input><InputField testID={`refund-qty-${line.orderLineId}`} accessibilityLabel={t('vendurepos.refund_sheet.quantity_label', { name: line.name })}
                keyboardType="number-pad" value={quantityText[line.orderLineId] ?? ''}
                onChangeText={(text) => setQuantityText((current) => ({ ...current, [line.orderLineId]: text }))} /></Input>
            </VStack>
          ))}
          {payable.amountMinor > 0 ? allLines.filter((line) => line.refundableQuantity === 0 && line.refundAsAmount).map((line) => (
            <VStack key={line.orderLineId} className="gap-1">
              <Text>{line.name}</Text>
              <VStack testID={`refund-note-${line.orderLineId}`} className="gap-1">
                <Text className="text-sm text-muted-foreground">{t('vendurepos.till_refund.as_amount')}</Text>
                <Text className="text-sm text-muted-foreground">{t('vendurepos.refund_sheet.stock_by_hand')}</Text>
              </VStack>
            </VStack>
          )) : null}
          {limits.shippingMinor > 0 ? (
            <VStack className="gap-1">
              <Label nativeID="refund-shipping-label">{t('vendurepos.refund_sheet.shipping')}</Label>
              <Text className="text-sm text-muted-foreground">{t('vendurepos.refund_sheet.shipping_up_to', { amount: money(payable.shippingMinor) })}</Text>
              <Input><InputField testID="refund-shipping" value={shippingText} onChangeText={setShippingText} keyboardType="decimal-pad"
                accessibilityLabel={t('vendurepos.refund_sheet.shipping')} accessibilityLabelledBy="refund-shipping-label" /></Input>
            </VStack>
          ) : null}
          <Label nativeID="refund-adjustment-label">{t('vendurepos.refund_sheet.adjustment')}</Label>
          <Text className="text-sm text-muted-foreground">{t('vendurepos.refund_sheet.adjustment_hint')}</Text>
          <Input><InputField testID="refund-adjustment" value={adjustmentText} onChangeText={setAdjustmentText} keyboardType="numbers-and-punctuation"
            accessibilityLabel={t('vendurepos.refund_sheet.adjustment')} accessibilityLabelledBy="refund-adjustment-label" /></Input>
          {lines.length > 0 ? <HStack className="items-center gap-2">
            <Switch testID="refund-restock" checked={restock} onCheckedChange={setRestock} accessibilityLabel={t('vendurepos.refund_sheet.restock')} />
            <Label>{t('vendurepos.refund_sheet.restock')}</Label>
          </HStack> : null}
          <Label nativeID="refund-reason-label">{t('vendurepos.refund_sheet.reason')}</Label>
          <Input><InputField testID="refund-reason" value={reason} onChangeText={setReason}
            accessibilityLabel={t('vendurepos.refund_sheet.reason')} accessibilityLabelledBy="refund-reason-label" /></Input>
          <Text testID="refund-total">{valid ? t('vendurepos.refund_sheet.total', { amount: money(draftTotalMinor(order, draft, units.precision)) })
            : problem === 'amount_invalid' ? t('vendurepos.refund_sheet.amount_invalid')
            // With less money than shipping left at the till, and short even for this draft (a negative other amount can make all of the
            // shipping fit), the money is what is short: name it, not a shipping figure the form then refuses (#1489).
            : problem === 'shipping' ? payable.shippingMinor < limits.shippingMinor
              && refundDraftProblem(order, { ...draft, shippingMinor: limits.shippingMinor }, units.precision) === 'too_much'
              ? t('vendurepos.refund_sheet.too_much', { amount: money(payable.shippingMinor) })
              : t('vendurepos.refund_sheet.shipping_exceeds', { amount: money(limits.shippingMinor) })
            : problem === 'too_little' ? t('vendurepos.refund_sheet.too_little')
            // All of the shipping is sent unrounded, so a total equal to the money left can still be too much: then one less fits (#1484).
            : problem === 'too_much' ? t('vendurepos.refund_sheet.too_much', { amount: money(Math.min(payable.amountMinor, draftTotalMinor(order, draft, units.precision) - 1)) })
            : t('vendurepos.refund_sheet.pick_items')}</Text>
          <HStack className="gap-2">
            <Button testID="refund-submit" disabled={!valid || !reason.trim() || sending || stale} onPress={submit}><Text>{t('vendurepos.refund_sheet.submit')}</Text></Button>
            <Button testID="refund-cancel" variant="secondary" disabled={sending} onPress={() => { setFormOpen(false); clearForm(); }}><Text>{t('vendurepos.refund_sheet.cancel')}</Text></Button>
          </HStack>
        </VStack>
      ) : null}
    </VStack>
  );
}
