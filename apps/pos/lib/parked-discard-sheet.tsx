import { Button, Dialog, DialogContent, DialogTitle, Input, InputField, Label, saleErrorText, Text, useT } from '@tallyui/components';
import {
  EARLIER_CASH_OTHER_REGISTER, PARKED_CASH_ALREADY_RECORDED,
  EARLIER_CASH_NO_SESSION, EARLIER_CASH_STILL_OPEN, EARLIER_CASH_UNPROVEN, PARKED_PAYMENT_IN_MOTION, PARKED_SALE_GONE,
  PARKED_CASH_ANSWER_NEEDED, PARKED_CASH_CHANGED, PARKED_CASH_CLOSING, PARKED_CASH_NOT_RECORDED, PARKED_CASH_PARTLY,
  PARKED_CASH_UNKNOWN_SESSION, PARKED_SALE_SAVING, PARKED_SALE_SAVING_CASH, REGISTER_CLOSING, useCurrencyFormatter, type ParkedCashAnswer, type ParkedDiscardApproval,
} from '@tallyui/pos';
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { RxCollection } from 'rxdb';
import { useDateLocale } from './language-setting';
import { approvalFailureText } from './manager-approval';
import { discardMatches, parkedInstance, readParkedDiscardAdvertised, requestParkedDiscard, type ParkedDiscard, type ParkedTriple } from './parked-takeover';
import type { Session } from './session';
import { useAppT } from './use-app-t';

type DiscardTarget = { triple: ParkedTriple; sessionId: string; cash?: ParkedCashAnswer };
const finishRefusals = new Set<string>([
  EARLIER_CASH_OTHER_REGISTER, PARKED_CASH_ALREADY_RECORDED,
  EARLIER_CASH_NO_SESSION, EARLIER_CASH_STILL_OPEN, EARLIER_CASH_UNPROVEN, PARKED_PAYMENT_IN_MOTION, PARKED_SALE_GONE,
  PARKED_CASH_ANSWER_NEEDED, PARKED_CASH_CHANGED, PARKED_CASH_CLOSING, PARKED_CASH_NOT_RECORDED, PARKED_CASH_PARTLY, PARKED_CASH_UNKNOWN_SESSION,
  PARKED_SALE_SAVING, PARKED_SALE_SAVING_CASH, REGISTER_CLOSING,
]);

/**
 * U11: a manager approves, at the store, discarding a parked sale that holds a session payment. The till stamps the
 * draft only from the store's matching 200, with that 200's session and approver; if the stamp fails, Finish retries it
 * without a new request. When the store's record names another session or cashier, the sheet stays open after the
 * stamp to say who discarded it, and its close reports the discard. Cash that was kept stays in the tenders of the
 * session that took it; cash given back does not.
 */
export function ParkedDiscardSheet({ session, drafts, target, cashierRef, currency, discardWithApproval, onClose, onDiscarded }: {
  session: Session; drafts: RxCollection; target: DiscardTarget | null; cashierRef: string; currency: string;
  discardWithApproval(id: string, approval: ParkedDiscardApproval): Promise<void>;
  onClose(): void; onDiscarded(): void;
}): ReactNode {
  const t = useAppT();
  const tc = useT();
  const format = useCurrencyFormatter();
  const amount = target?.cash && format({ amount: target.cash.amountMinor, currency });
  const locale = useDateLocale();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [recorded, setRecorded] = useState('');
  const [approved, setApproved] = useState<ParkedDiscard | null>(null);
  // Another till's or session's stored discard: stamped, but the sheet stays open so the cashier can read who did it.
  const [done, setDone] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [busy, setBusy] = useState(false);
  const activeRequest = useRef<symbol | null>(null);
  const controller = useRef<AbortController | null>(null);
  const reset = useCallback(() => {
    activeRequest.current = null;
    controller.current?.abort();
    controller.current = null;
    setUsername('');
    setPassword('');
    setError('');
    setNotice('');
    setRecorded('');
    setApproved(null);
    setDone(false);
    setConfirmClose(false);
    setBusy(false);
  }, []);
  useLayoutEffect(() => {
    reset();
    return () => { activeRequest.current = null; controller.current?.abort(); };
  }, [target, cashierRef, reset]);
  const close = () => {
    reset();
    if (done) onDiscarded();
    else onClose();
  };
  const requestClose = () => {
    if (approved && !done) setConfirmClose(true);
    else close();
  };
  // Stamps with the 200's values only; never sends a request.
  const finish = async (current: DiscardTarget, discard: ParkedDiscard, pending: symbol) => {
    const differs = discard.sessionId !== current.sessionId || discard.discardedBy !== cashierRef;
    if (differs) {
      const date = new Date(discard.discardedAt);
      const discardedAt = Number.isNaN(date.getTime()) ? discard.discardedAt : date.toLocaleString(locale);
      setRecorded(t('vendurepos.parked_discard.recorded_by', { discardedBy: discard.discardedBy, approvedByName: discard.approvedByName, discardedAt }));
    }
    const discarded = () => (differs ? setDone(true) : onDiscarded());
    try {
      const instance = await parkedInstance(drafts, current.triple);
      if (pending !== activeRequest.current) return;
      if (instance === 'discarded') return discarded();
      if (instance !== 'same') {
        setApproved(null);
        setConfirmClose(false);
        return setNotice(instance === 'gone' ? t('vendurepos.parked_discard.gone') : t('vendurepos.parked_discard.changed'));
      }
      await discardWithApproval(current.triple.draftId, {
        sessionId: discard.sessionId, approvedBy: discard.approvedBy, approvedByName: discard.approvedByName,
        ...(current.cash ? { cash: current.cash } : {}),
      });
      if (pending === activeRequest.current) discarded();
    } catch (error) {
      if (pending === activeRequest.current) setError(error instanceof Error && finishRefusals.has(error.message)
        ? saleErrorText(tc, error.message) : t('vendurepos.parked_discard.finish_failed'));
    }
  };
  const start = () => {
    const pending = Symbol();
    activeRequest.current = pending;
    controller.current?.abort();
    controller.current = new AbortController();
    setBusy(true);
    setError('');
    setNotice('');
    return { pending, signal: controller.current.signal };
  };
  const confirm = async () => {
    if (!target || busy || approved || !username.trim() || !password) return;
    const { pending, signal } = start();
    try {
      const advertised = await readParkedDiscardAdvertised(session, signal);
      if (pending !== activeRequest.current) return;
      if (advertised === null) return setError(approvalFailureText('store_unreachable', t));
      if (!advertised) return setError(t('vendurepos.parked_discard.plugin_old'));
      const result = await requestParkedDiscard(session, { ...target.triple, sessionId: target.sessionId, discardedBy: cashierRef, username: username.trim(), password }, signal);
      if (pending !== activeRequest.current) return;
      if (result.ok) {
        const { discard } = result;
        if (!discardMatches(target.triple, discard)) return setError(t('vendurepos.parked_discard.mismatch'));
        setApproved(discard);
        await finish(target, discard, pending);
      } else if (result.code === 'taken_over') setError(t('vendurepos.parked_discard.taken_over'));
      else if (result.code === 'forbidden') setError(t('vendurepos.parked_discard.forbidden'));
      else if (result.code === 'failed' || result.code === 'request_unknown') setError(t('vendurepos.parked_discard.failed'));
      else setError(approvalFailureText(result.code, t));
    } catch {
      if (pending === activeRequest.current) setError(t('vendurepos.parked_discard.failed'));
    } finally {
      if (pending === activeRequest.current) { setPassword(''); setBusy(false); }
    }
  };
  const finishAgain = async () => {
    if (!target || !approved || busy || done) return;
    const { pending } = start();
    try {
      await finish(target, approved, pending);
    } finally {
      if (pending === activeRequest.current) setBusy(false);
    }
  };
  return <Dialog open={target !== null} onOpenChange={(next) => { if (!next) requestClose(); }}>
    <DialogContent>
      <DialogTitle>{t('vendurepos.parked_discard.title')}</DialogTitle>
      <Text>{t('vendurepos.parked_discard.manager_intro')}</Text>
      {target?.cash && amount ? <Text testID="discard-cash">{target.cash.answer === 'given_back'
        ? t('vendurepos.parked_discard.cash_given_back', { amount })
        : t('vendurepos.parked_discard.cash_kept', { amount })}</Text> : null}
      <Label nativeID="discard-username-label">{t('vendurepos.approval_sheet.username')}</Label>
      <Input><InputField testID="discard-username" value={username} onChangeText={setUsername} autoCapitalize="none" autoComplete="username"
        accessibilityLabel={t('vendurepos.approval_sheet.username')} accessibilityLabelledBy="discard-username-label" /></Input>
      <Label nativeID="discard-password-label">{t('vendurepos.approval_sheet.password')}</Label>
      <Input><InputField testID="discard-password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="password"
        accessibilityLabel={t('vendurepos.approval_sheet.password')} accessibilityLabelledBy="discard-password-label" /></Input>
      {recorded ? <Text testID="discard-recorded-by">{recorded}</Text> : null}
      {notice ? <Text testID="discard-notice">{notice}</Text> : null}
      {error && !confirmClose ? <Text testID="discard-error" role="alert" className="text-destructive">{error}</Text> : null}
      {confirmClose && !done ? <>
        <Text testID="discard-close-warning">{t('vendurepos.parked_discard.close_owed')}</Text>
        <Button testID="discard-close-keep" onPress={() => setConfirmClose(false)}><Text>{t('vendurepos.parked_discard.close_keep')}</Text></Button>
        <Button testID="discard-close-anyway" onPress={close}><Text>{t('vendurepos.parked_discard.close_anyway')}</Text></Button>
      </> : <>
        {done ? null : approved
          ? <Button testID="discard-finish" disabled={busy} onPress={() => void finishAgain()}><Text>{t('vendurepos.parked_discard.finish')}</Text></Button>
          : <Button testID="discard-confirm" disabled={busy || !username.trim() || !password} onPress={() => void confirm()}><Text>{t('vendurepos.parked_discard.confirm')}</Text></Button>}
        <Button testID="discard-close" onPress={requestClose}><Text>{t('vendurepos.parked_discard.close')}</Text></Button>
      </>}
    </DialogContent>
  </Dialog>;
}
