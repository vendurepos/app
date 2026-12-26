import type { VendureMoneyUnits } from '@tallyui/connector-vendure';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Button, Dialog, DialogContent, DialogTitle, Input, InputField, Label, Text } from '@tallyui/components';
import type { RegisterHeldPayment, ServerCapabilities } from '@tallyui/core';
import type { ApprovalNeeded, useRegisterSession } from '@tallyui/pos';
import { approvalFailureText, approvalOpening, lateRefunds, requestManagerApproval, requestReapproval, type ApprovalFailureCode, type ApprovalFigure } from './manager-approval';
import { typedApprover } from './register-approval';
import type { Session } from './session';
import { useAppT } from './use-app-t';

type Approved = { approvedBy: string; approvedByName?: string; approval?: string; approvedVariance?: Record<string, number>;
  approvedRefundIds?: string[]; approvedHeldPayments?: RegisterHeldPayment[] };
type Signed = { approvedBy: string; approvedByName: string; approval: string };
/** What the open sheet is for: a typed name, or a manager's sign-in bound to one session and variance (a refused closure's by its id). */
type Sheet = { kind: 'typed' } | { kind: 'refused' } | { kind: 'unreachable' } | { kind: 'manager'; sessionId: string; variance: Record<string, number>; figure?: ApprovalFigure; reapproval?: Pick<ApprovalNeeded, 'closureId' | 'code'>; liveAtStore: boolean;
  result: (signed: Signed) => unknown };

/** #332: a count over the store's limit asks a manager to sign in (the store checks it); otherwise a typed name, as before. */
export function useApprovalSheet({ session, register, capabilities, units }: {
  session: Session; units: VendureMoneyUnits | null; register: ReturnType<typeof useRegisterSession>; capabilities: ServerCapabilities | undefined;
}): {
  approve: (input: { counted: Record<string, number>; leaveOut?: { saleId: string; amountMinor: number }[] }) => Promise<Approved | null>;
  /** Keeps count navigation disabled during the store info read and approval sheet. */
  approving: boolean;
  reapprove: (needed: ApprovalNeeded) => Promise<{ approvedBy: string; approval: string } | null>;
  dialog: ReactNode;
} {
  const t = useAppT();
  const [sheet, setSheet] = useState<Sheet | null>(null);
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  // The manager's password lives only here: cleared on every open and close, never logged, toasted or stored.
  const [password, setPassword] = useState('');
  const [error, setError] = useState<ApprovalFailureCode | null>(null);
  const [busy, setBusy] = useState(false);
  const [approving, setApproving] = useState(false);
  const resolve = useRef<((value: never) => void) | null>(null);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; resolve.current?.(null as never); resolve.current = null; };
  }, []);
  const answer = (value: unknown) => {
    resolve.current?.(value as never);
    resolve.current = null;
    setSheet(null);
    setPassword('');
    setBusy(false);
  };
  const show = <T,>(next: Sheet) => new Promise<T | null>((done) => {
    resolve.current?.(null as never);
    resolve.current = done as (value: never) => void;
    setName('');
    setUsername('');
    setPassword('');
    setError(null);
    setBusy(false);
    setSheet(next);
  });
  const approve = async (input: { counted: Record<string, number>; leaveOut?: { saleId: string; amountMinor: number }[] }) => {
    const opening = await approvalOpening({ session, capabilities, liveAtStore: register.liveAtStore, sessionId: register.session?.id,
      units, counted: input.counted, expected: register.expected, late: lateRefunds(register.terms) });
    if (!mounted.current) return null;
    if (opening.kind !== 'manager') return show<Approved>({ kind: opening.kind });
    const { variance, figure } = opening;
    const approved: Pick<Approved, 'approvedRefundIds' | 'approvedHeldPayments'> = {};
    if ('counted' in figure && (capabilities?.register ?? 0) >= 7) {
      // #595, #1344: the store must work out approval against the same refunds and held payments as the close.
      const { refundIds, heldPayments } = await register.actions.closureApprovalInput(input.counted, { leaveOut: input.leaveOut });
      if (!mounted.current) return null;
      if (refundIds !== undefined) {
        figure.refundIds = refundIds;
        approved.approvedRefundIds = refundIds;
      }
      if (heldPayments !== undefined) {
        figure.heldPayments = heldPayments;
        approved.approvedHeldPayments = heldPayments;
      }
    }
    return show<Approved>({ ...opening, liveAtStore: true,
      result: ({ approvedBy, approvedByName, approval }) => ({ approvedBy, approvedByName, approval, approvedVariance: variance, ...approved }) });
  };
  const reapprove = (needed: ApprovalNeeded) => show<{ approvedBy: string; approval: string }>({
    kind: 'manager', sessionId: needed.sessionId, variance: needed.variance, reapproval: { closureId: needed.closureId, code: needed.code }, liveAtStore: needed.liveAtStore,
    result: ({ approvedBy, approval }) => ({ approvedBy, approval }),
  });
  const submit = async (manager: Extract<Sheet, { kind: 'manager' }>) => {
    const pending = resolve.current;
    setBusy(true);
    setError(null);
    const signIn = { sessionId: manager.sessionId, variance: manager.variance, username: username.trim(), password };
    const { variance, ...credentials } = signIn;
    const result = manager.reapproval ? await requestReapproval(session, { ...signIn, ...manager.reapproval }, units)
      : await requestManagerApproval(session, { ...credentials, ...(manager.figure ?? { variance }) }, units);
    if (resolve.current !== pending) return; // cancelled, or another sheet opened, while the store answered
    if (result.ok) return answer(manager.result(result));
    setError(result.code);
    setPassword('');
    setBusy(false);
  };
  const cancel = <Button testID="approver-cancel" onPress={() => answer(null)}><Text>{t('vendurepos.approval_sheet.cancel')}</Text></Button>;
  const dialog = (
    <Dialog open={sheet !== null} onOpenChange={(value) => { if (!value) answer(null); }}>
      <DialogContent>
        <DialogTitle>{t('vendurepos.approval_sheet.title')}</DialogTitle>
        {sheet?.kind === 'manager' && !sheet.liveAtStore ? (
          <Text testID="approver-not-live">{t('vendurepos.approval_sheet.not_live')}</Text>
        ) : sheet?.kind === 'manager' ? (
          <>
            <Text>{t('vendurepos.approval_sheet.manager_intro')}</Text>
            <Label nativeID="approver-username-label">{t('vendurepos.approval_sheet.username')}</Label>
            <Input><InputField testID="approver-username" value={username} onChangeText={setUsername} autoCapitalize="none" autoComplete="username"
              accessibilityLabel={t('vendurepos.approval_sheet.username')} accessibilityLabelledBy="approver-username-label" /></Input>
            <Label nativeID="approver-password-label">{t('vendurepos.approval_sheet.password')}</Label>
            <Input><InputField testID="approver-password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="password"
              accessibilityLabel={t('vendurepos.approval_sheet.password')} accessibilityLabelledBy="approver-password-label" /></Input>
            {error ? <Text testID="approver-error" role="alert" className="text-destructive">{approvalFailureText(error, t)}</Text> : null}
            <Button testID="approver-confirm" disabled={busy || !username.trim() || !password} onPress={() => void submit(sheet)}><Text>{t('vendurepos.approval_sheet.approve')}</Text></Button>
          </>
        ) : sheet?.kind === 'refused' ? (
          <Text testID="approver-refused">{t('vendurepos.approval_sheet.precision_unsupported')}</Text>
        ) : sheet?.kind === 'unreachable' ? (
          <Text testID="approver-unreachable" role="alert">{t('vendurepos.approval_sheet.store_unreachable')}</Text>
        ) : (
          <>
            <Text>{t('vendurepos.approval_sheet.typed_intro')}</Text>
            <Label nativeID="approver-name-label">{t('vendurepos.approval_sheet.typed_name')}</Label>
            <Input><InputField testID="approver-name" value={name} onChangeText={setName}
              accessibilityLabel={t('vendurepos.approval_sheet.typed_name')} accessibilityLabelledBy="approver-name-label" /></Input>
            <Button testID="approver-confirm" disabled={!name.trim()} onPress={() => answer(typedApprover(name))}><Text>{t('vendurepos.approval_sheet.approve')}</Text></Button>
          </>
        )}
        {cancel}
      </DialogContent>
    </Dialog>
  );
  return { approving, reapprove, dialog,
    approve: async (input) => {
      setApproving(true);
      try { return await approve(input); }
      finally { setApproving(false); }
    },
  };
}
