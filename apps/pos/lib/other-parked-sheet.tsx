import { Button, Dialog, DialogContent, DialogTitle, Input, InputField, Label, Text } from '@tallyui/components';
import { useCurrencyFormatter, type ParkedOrderSummary } from '@tallyui/pos';
import { Fragment, useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { RxCollection } from 'rxdb';
import { useDateLocale } from './language-setting';
import { approvalFailureText } from './manager-approval';
import { readParkedTakeoverAdvertised, requestParkedTakeover, restampTakenOver } from './parked-takeover';
import type { Session } from './session';
import { useAppT } from './use-app-t';

export function OtherParkedSheet({ session, drafts, others, cashierRef, currency, open, onOpenChange, onTakenOver }: {
  session: Session; drafts: RxCollection; others: ParkedOrderSummary[]; cashierRef: string; currency: string;
  open: boolean; onOpenChange(open: boolean): void; onTakenOver(): void;
}): ReactNode {
  const t = useAppT();
  const format = useCurrencyFormatter();
  const locale = useDateLocale();
  const [row, setRow] = useState<ParkedOrderSummary | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [recorded, setRecorded] = useState('');
  const [busy, setBusy] = useState(false);
  const activeRequest = useRef<symbol | null>(null);
  const controller = useRef<AbortController | null>(null);
  const reset = useCallback(() => {
    activeRequest.current = null;
    controller.current?.abort();
    controller.current = null;
    setRow(null);
    setUsername('');
    setPassword('');
    setError('');
    setRecorded('');
    setBusy(false);
  }, []);
  useLayoutEffect(() => {
    reset();
    setNotice('');
    return () => { activeRequest.current = null; controller.current?.abort(); };
  }, [open, cashierRef, reset]);
  const changeOpen = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
  };
  const confirm = async () => {
    if (!row || busy || !username.trim() || !password) return;
    const pending = Symbol();
    activeRequest.current = pending;
    controller.current = new AbortController();
    const { signal } = controller.current;
    setBusy(true);
    setError('');
    try {
      const advertised = await readParkedTakeoverAdvertised(session, signal);
      if (pending !== activeRequest.current) return;
      if (advertised === null) return setError(approvalFailureText('store_unreachable', t));
      if (!advertised) return setError(t('vendurepos.parked_takeover.plugin_old'));
      const expected = { draftId: row.id, parkedBy: row.parkedBy!, parkedAt: row.parkedAt };
      const result = await requestParkedTakeover(session, { ...expected, takenBy: cashierRef, username: username.trim(), password }, signal);
      if (pending !== activeRequest.current) return;
      if (result.ok) {
        const outcome = await restampTakenOver(drafts, expected, result.takeover, cashierRef);
        if (pending !== activeRequest.current) return;
        switch (outcome) {
          case 'restamped': reset(); onTakenOver(); break;
          case 'mismatch': setError(t('vendurepos.parked_takeover.mismatch')); break;
          case 'gone': reset(); setNotice(t('vendurepos.parked_takeover.gone')); break;
          case 'changed': reset(); setNotice(t('vendurepos.parked_takeover.changed')); break;
        }
      } else if (result.code === 'recorded') {
        if (!result.recorded.takenBy.trim() || !result.recorded.approvedByName.trim()) setError(t('vendurepos.parked_takeover.mismatch'));
        else setRecorded(t('vendurepos.parked_takeover.recorded', result.recorded));
      } else if (result.code === 'discarded') {
        setError(t('vendurepos.parked_takeover.discarded'));
      } else if (result.code === 'forbidden') {
        setError(t('vendurepos.parked_takeover.forbidden'));
      } else if (result.code === 'failed' || result.code === 'session_gone' || result.code === 'request_unknown') {
        setError(t('vendurepos.parked_takeover.failed'));
      } else setError(approvalFailureText(result.code, t));
    } catch {
      if (pending === activeRequest.current) setError(t('vendurepos.parked_takeover.restamp_failed'));
    } finally {
      if (pending === activeRequest.current) { setPassword(''); setBusy(false); }
    }
  };
  const summary = (sale: ParkedOrderSummary) => {
    const date = new Date(sale.parkedAt);
    const when = Number.isNaN(date.getTime()) ? sale.parkedAt : date.toLocaleString(locale);
    return <>
      <Text testID={`other-parked-${sale.id}-by`}>{t('vendurepos.parked_takeover.parked_by', { name: sale.parkedBy!, when })}</Text>
      <Text testID={`other-parked-${sale.id}-items`}>{t('vendurepos.parked_takeover.items', { count: sale.itemCount, total: format({ amount: sale.totalMinor, currency }) })}</Text>
    </>;
  };
  return <Dialog open={open} onOpenChange={changeOpen}>
    <DialogContent>
      <DialogTitle>{t('vendurepos.parked_takeover.title')}</DialogTitle>
      {row ? <>
        {summary(row)}
        <Text>{t('vendurepos.parked_takeover.manager_intro')}</Text>
        <Label nativeID="takeover-username-label">{t('vendurepos.approval_sheet.username')}</Label>
        <Input><InputField testID="takeover-username" value={username} onChangeText={setUsername} autoCapitalize="none" autoComplete="username"
          accessibilityLabel={t('vendurepos.approval_sheet.username')} accessibilityLabelledBy="takeover-username-label" /></Input>
        <Label nativeID="takeover-password-label">{t('vendurepos.approval_sheet.password')}</Label>
        <Input><InputField testID="takeover-password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="password"
          accessibilityLabel={t('vendurepos.approval_sheet.password')} accessibilityLabelledBy="takeover-password-label" /></Input>
        {error ? <Text testID="takeover-error" role="alert" className="text-destructive">{error}</Text> : null}
        {recorded ? <Text testID="takeover-recorded">{recorded}</Text> :
          <Button testID="takeover-confirm" disabled={busy || !username.trim() || !password} onPress={() => void confirm()}><Text>{t('vendurepos.parked_takeover.confirm')}</Text></Button>}
        <Button testID="takeover-back" onPress={reset}><Text>{t('vendurepos.parked_takeover.back')}</Text></Button>
      </> : <>
        <Text>{t('vendurepos.parked_takeover.intro')}</Text>
        {notice ? <Text testID="other-parked-notice">{notice}</Text> : null}
        {others.map(sale => <Fragment key={sale.id}>
          {summary(sale)}
          {(sale.paidMinor ?? 0) > 0 ? <Text testID={`other-parked-${sale.id}-payment`}>{t('vendurepos.parked_takeover.holds_payment')}</Text> : null}
          <Button testID={`other-parked-${sale.id}-take-over`} onPress={() => { setNotice(''); setRow(sale); }}><Text>{t('vendurepos.parked_takeover.take_over')}</Text></Button>
        </Fragment>)}
      </>}
      <Button testID="other-parked-close" onPress={() => changeOpen(false)}><Text>{t('vendurepos.parked_takeover.close')}</Text></Button>
    </DialogContent>
  </Dialog>;
}
