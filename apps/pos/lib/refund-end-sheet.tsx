import { Button, Dialog, DialogContent, DialogTitle, Input, InputField, Label, Text } from '@tallyui/components';
import type { PosRefund } from '@tallyui/pos';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { approvalFailureText } from './manager-approval';
import { readRefundReleaseAdvertised, refundEndFailureText, requestRefundRelease, type RefundEndFailure } from './refund-end';
import type { Session } from './session';
import { useAppT } from './use-app-t';

type Approved = { approvedBy: string; approvedByName: string };

export function useRefundEndSheet({ session, cashierRef }: { session: Session; cashierRef: string }): {
  approve(envelope: PosRefund['envelope']): Promise<Approved | null>;
  dialog: ReactNode;
} {
  const t = useAppT();
  const [sheet, setSheet] = useState<PosRefund['envelope'] | null>(null);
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
    setPassword('');
    setBusy(false);
  };
  const show = (envelope: PosRefund['envelope']) => new Promise<Approved | null>((done) => {
    resolve.current = done;
    setUsername('');
    setPassword('');
    setError(null);
    setBusy(false);
    setSheet(envelope);
  });
  const approve = async (envelope: PosRefund['envelope']) => {
    if (controller.current) answer(null);
    controller.current = new AbortController();
    const { signal } = controller.current;
    const advertised = await readRefundReleaseAdvertised(session, signal);
    if (signal.aborted) return null;
    if (advertised === null) throw new Error(approvalFailureText('store_unreachable', t));
    if (!advertised) throw new Error(t('vendurepos.refund_end.plugin_old'));
    return show(envelope);
  };
  const submit = async (envelope: PosRefund['envelope']) => {
    const pending = resolve.current;
    setBusy(true);
    setError(null);
    const result = await requestRefundRelease(session, { envelope, releasedBy: cashierRef, username: username.trim(), password }, controller.current?.signal);
    if (resolve.current !== pending) return;
    if (result.ok) return answer({ approvedBy: result.approvedBy, approvedByName: result.approvedByName });
    setError(result.code);
    setPassword('');
    setBusy(false);
  };
  const dialog = (
    <Dialog open={sheet !== null} onOpenChange={(value) => { if (!value) answer(null); }}>
      <DialogContent>
        <DialogTitle testID="refund-approver-title">{t('vendurepos.refund_end.title')}</DialogTitle>
        <Text>{t('vendurepos.refund_end.manager_intro')}</Text>
        <Label nativeID="refund-approver-username-label">{t('vendurepos.approval_sheet.username')}</Label>
        <Input><InputField testID="refund-approver-username" value={username} onChangeText={setUsername} autoCapitalize="none" autoComplete="username"
          accessibilityLabel={t('vendurepos.approval_sheet.username')} accessibilityLabelledBy="refund-approver-username-label" /></Input>
        <Label nativeID="refund-approver-password-label">{t('vendurepos.approval_sheet.password')}</Label>
        <Input><InputField testID="refund-approver-password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="password"
          accessibilityLabel={t('vendurepos.approval_sheet.password')} accessibilityLabelledBy="refund-approver-password-label" /></Input>
        {error ? <Text testID="refund-approver-error" role="alert" className="text-destructive">{refundEndFailureText(error, t)}</Text> : null}
        <Button testID="refund-approver-confirm" disabled={busy || !username.trim() || !password} onPress={() => sheet && void submit(sheet)}>
          <Text>{t('vendurepos.refund_end.confirm')}</Text>
        </Button>
        <Button testID="refund-approver-cancel" onPress={() => answer(null)}><Text>{t('vendurepos.approval_sheet.cancel')}</Text></Button>
      </DialogContent>
    </Dialog>
  );
  return { approve, dialog };
}
