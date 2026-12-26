import { Button, Dialog, DialogContent, DialogTitle, Input, InputField, Label, Text } from '@tallyui/components';
import { toIsoMinor } from '@tallyui/connector-vendure';
import { formatMoney, minorUnitDigits } from '@tallyui/core';
import type { PosRefund } from '@tallyui/pos';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { approvalFailureText } from './manager-approval';
import { readRefundReleaseAdvertised, refundEndFailureText, requestRefundApproval, requestRefundRelease, type RefundEndFailure } from './refund-end';
import type { Session } from './session';
import { sessionMoneyPrecision } from './store-money';
import type { RefundDoubt } from './till-refund';
import { useAppT } from './use-app-t';

type Approved = { approvedBy: string; approvedByName: string; unread?: boolean };
type Sheet = { envelope: PosRefund['envelope']; version: number; unreadConfirmed?: true } | { doubt: RefundDoubt };

export function useRefundEndSheet({ session, cashierRef, currency }: { session: Session; cashierRef: string; currency: string }): {
  approve(envelope: PosRefund['envelope']): Promise<Approved | null>;
  approveDoubt(doubt: RefundDoubt): Promise<Approved | null>;
  dialog: ReactNode;
} {
  const t = useAppT();
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const inFlight = useRef(false);
  const [username, setUsername] = useState('');
  // The password lives only here, cleared on open, close and every answer, never logged or shown in an error.
  const [password, setPassword] = useState('');
  const [error, setError] = useState<RefundEndFailure | null>(null);
  const [busy, setBusy] = useState(false);
  const resolve = useRef<((value: Approved | null) => void) | null>(null);
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => {
    controller.current?.abort();
    resolve.current?.(null);
    resolve.current = null;
  }, []);
  const answer = (value: Approved | null) => {
    // The store may already have ended the refund when the manager cancels. The till still holds it,
    // and "Check again" ends it because the store then answers with released: true.
    if (!value) controller.current?.abort();
    controller.current = null;
    resolve.current?.(value);
    resolve.current = null;
    setSheet(null);
    inFlight.current = false;
    setPassword('');
    setBusy(false);
  };
  const show = (request: Sheet) => new Promise<Approved | null>((done) => {
    resolve.current = done;
    setUsername('');
    setPassword('');
    setError(null);
    setBusy(false);
    setSheet(request);
  });
  const approve = async (envelope: PosRefund['envelope']) => {
    if (controller.current) answer(null);
    controller.current = new AbortController();
    const { signal } = controller.current;
    const advertised = await readRefundReleaseAdvertised(session, signal);
    if (signal.aborted) return null;
    if (advertised === null) throw new Error(approvalFailureText('store_unreachable', t));
    if (!advertised) throw new Error(t('vendurepos.refund_end.plugin_old'));
    return show({ envelope, version: advertised });
  };
  const approveDoubt = (doubt: RefundDoubt) => {
    if (controller.current) answer(null);
    controller.current = new AbortController();
    return show({ doubt });
  };
  const submit = async (request: Sheet) => {
    const pending = resolve.current;
    if (!pending || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    const credentials = { username: username.trim(), password };
    const result = 'doubt' in request
      ? await requestRefundApproval(session, { refundInDoubt: request.doubt, refundedBy: cashierRef, ...credentials }, controller.current?.signal)
      : await requestRefundRelease(session, { envelope: request.envelope, unreadConfirmed: request.unreadConfirmed,
        releasedBy: cashierRef, ...credentials }, controller.current?.signal);
    if (resolve.current !== pending) return;
    inFlight.current = false;
    if (result.ok) {
      const { approvedBy, approvedByName } = result;
      return answer({ approvedBy, approvedByName, unread: 'unread' in result && result.unread === true });
    }
    const { code } = result;
    if ('envelope' in request && request.version >= 2 && code === 'refund_unreadable') {
      setSheet({ ...request, unreadConfirmed: true });
    } else {
      if ('envelope' in request && ['refund_mismatch', 'refund_paid', 'refund_recorded'].includes(code))
        setSheet({ envelope: request.envelope, version: request.version });
      setError('doubt' in request && (code === 'failed' || code === 'request_unknown') ? 'doubt_failed' : code);
    }
    setPassword('');
    setBusy(false);
  };
  const doubt = sheet && 'doubt' in sheet && sheet.doubt;
  const unread = sheet && 'envelope' in sheet && sheet.unreadConfirmed;
  const money = (raw: number) => formatMoney({ currency, amount: toIsoMinor(raw, sessionMoneyPrecision(session), minorUnitDigits(currency)) }) ?? '';
  const dialog = (
    <Dialog open={sheet !== null} onOpenChange={(value) => { if (!value) answer(null); }}>
      <DialogContent>
        <DialogTitle testID="refund-approver-title">{doubt ? t('vendurepos.refund_end.doubt_title') : t('vendurepos.refund_end.title')}</DialogTitle>
        <Text>{doubt ? t('vendurepos.refund_end.doubt_intro', { amount: money(doubt.givenUpMinor), total: money(doubt.totalMinor) })
          : unread ? t('vendurepos.refund_end.unread_warning', { amount: formatMoney({ currency, amount: sheet.envelope.payload.totalMinor }) ?? '' })
          : t('vendurepos.refund_end.manager_intro')}</Text>
        <Label nativeID="refund-approver-username-label">{t('vendurepos.approval_sheet.username')}</Label>
        <Input><InputField testID="refund-approver-username" value={username} onChangeText={setUsername} autoCapitalize="none" autoComplete="username"
          accessibilityLabel={t('vendurepos.approval_sheet.username')} accessibilityLabelledBy="refund-approver-username-label" /></Input>
        <Label nativeID="refund-approver-password-label">{t('vendurepos.approval_sheet.password')}</Label>
        <Input><InputField testID="refund-approver-password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="password"
          accessibilityLabel={t('vendurepos.approval_sheet.password')} accessibilityLabelledBy="refund-approver-password-label" /></Input>
        {error ? <Text testID="refund-approver-error" role="alert" className="text-destructive">{refundEndFailureText(error, t)}</Text> : null}
        <Button testID="refund-approver-confirm" disabled={busy || !username.trim() || !password} onPress={() => sheet && void submit(sheet)}>
          <Text>{doubt ? t('vendurepos.refund_end.doubt_confirm') : unread ? t('vendurepos.refund_end.unread_confirm') : t('vendurepos.refund_end.confirm')}</Text>
        </Button>
        <Button testID="refund-approver-cancel" onPress={() => answer(null)}><Text>{t('vendurepos.approval_sheet.cancel')}</Text></Button>
      </DialogContent>
    </Dialog>
  );
  return { approve, approveDoubt, dialog };
}
