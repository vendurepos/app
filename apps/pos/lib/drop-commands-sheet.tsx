import { Button, Dialog, DialogContent, DialogTitle, Input, InputField, Label, Text } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import { previewRegisterDrop, type RegisterCommandCollection, type RegisterDropRiskKind, type RegisterSessionCollection } from '@tallyui/pos';
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { ScrollView, View } from 'react-native';
import type { AppT } from './app-strings';
import { dropLimits, droppedAmountMinor, dropRefusedCommands, fitDropSelection, type DropLimits, type DropOutcome, type DroppableCommand, type DropSelection } from './dropped-commands';
import { approvalFailureText, readInfoBody } from './manager-approval';
import type { Session } from './session';
import { useAppT } from './use-app-t';

function kindText(type: DroppableCommand['type'], t: AppT): string {
  switch (type) {
    case 'register.session.open': return t('vendurepos.register_drop.kind_open');
    case 'register.session.transition': return t('vendurepos.register_drop.kind_transition');
    case 'register.movement.record': return t('vendurepos.register_drop.kind_record');
    case 'register.movement.void': return t('vendurepos.register_drop.kind_void');
    case 'register.closure.submit': return t('vendurepos.register_drop.kind_closure');
    default: return type;
  }
}

function riskText(kind: RegisterDropRiskKind, t: AppT): string {
  switch (kind) {
    case 'unknown_session': return t('vendurepos.register_drop.risk_unknown_session');
    case 'expected_cash': return t('vendurepos.register_drop.risk_expected_cash');
    case 'session_state': return t('vendurepos.register_drop.risk_session_state');
    case 'closure_order': return t('vendurepos.register_drop.risk_closure_order');
  }
}

export function DropCommandsSheet({ session, commands, sessions, open, rows, cashierRef, currency, registerName, onClose }: {
  session: Session; commands: RegisterCommandCollection; sessions: RegisterSessionCollection; open: boolean;
  rows: DroppableCommand[]; cashierRef: string; currency: string; registerName: (registerId: string) => string; onClose(): void;
}): ReactNode {
  const t = useAppT();
  const [review, setReview] = useState<DropSelection & {
    limits: DropLimits; risks: Awaited<ReturnType<typeof previewRegisterDrop>>['risks'];
  } | null>(null);
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [done, setDone] = useState<Extract<DropOutcome, { ok: true }> | null>(null);
  const [busy, setBusy] = useState(false);
  const activeRequest = useRef<symbol | null>(null);
  const controller = useRef<AbortController | null>(null);
  const reset = useCallback(() => {
    activeRequest.current = null;
    controller.current?.abort();
    controller.current = null;
    setReview(null);
    setUsername('');
    setPassword('');
    setError('');
    setDone(null);
    setBusy(false);
  }, []);
  useLayoutEffect(() => {
    reset();
    return () => { activeRequest.current = null; controller.current?.abort(); };
  }, [open, cashierRef, reset]);
  useLayoutEffect(() => {
    // Capture the opening rows before /info answers. Live changes only affect the "more" count.
    if (!open || activeRequest.current) return;
    const pending = Symbol();
    activeRequest.current = pending;
    controller.current = new AbortController();
    void readInfoBody(session, controller.current.signal).then(async body => {
      if (pending !== activeRequest.current) return;
      if (body === null) return setError(approvalFailureText('store_unreachable', t));
      const limits = dropLimits(body);
      if (!limits) return setError(t('vendurepos.register_drop.plugin_old'));
      const { selected, oversized, held } = fitDropSelection(rows, limits);
      const { risks } = selected.length
        ? await previewRegisterDrop({ commands, commandIds: selected.map(row => row.commandId) }).catch(() => ({ risks: [] }))
        : { risks: [] };
      if (pending === activeRequest.current) setReview({ selected, oversized, held, limits, risks });
    });
  }, [open, cashierRef, session, commands, rows, t]);
  const close = () => {
    reset();
    onClose();
  };
  const confirm = async () => {
    if (!review || done || busy || !username.trim() || !password) return;
    const pending = Symbol();
    activeRequest.current = pending;
    setBusy(true);
    setError('');
    try {
      const result = await dropRefusedCommands({
        session, commands, sessions, selected: review.selected, limits: review.limits, droppedBy: cashierRef, username: username.trim(), password,
      });
      if (pending !== activeRequest.current) return;
      if (result.ok) setDone(result);
      else if (result.code === 'forbidden') setError(t('vendurepos.register_drop.forbidden'));
      else if (result.code === 'drop_too_large') setError(t('vendurepos.register_drop.too_large'));
      else if (result.code === 'mismatch') setError(t('vendurepos.register_drop.mismatch'));
      else if (result.code === 'too_many' || result.code === 'failed' || result.code === 'request_unknown') setError(t('vendurepos.register_drop.failed'));
      else setError(approvalFailureText(result.code, t));
    } catch {
      if (pending === activeRequest.current) setError(t('vendurepos.register_drop.failed'));
    } finally {
      if (pending === activeRequest.current) {
        setPassword('');
        setBusy(false);
      }
    }
  };
  const more = review ? rows.length - review.selected.length - review.oversized.length - review.held.length : 0;
  const canConfirm = review && !done && review.selected.length > 0;
  return <Dialog open={open} onOpenChange={next => { if (!next) close(); }}>
    <DialogContent className="max-h-full">
      <DialogTitle>{t('vendurepos.register_drop.title')}</DialogTitle>
      <ScrollView contentContainerClassName="gap-4" keyboardShouldPersistTaps="handled">
        <Text>{t('vendurepos.register_drop.intro')}</Text>
        {review && !done ? <>
          {more > 0 ? <Text testID="drop-more">{t('vendurepos.register_drop.more', { count: more })}</Text> : null}
          {review.oversized.map(row => <Text key={row.commandId} testID={`drop-oversized-${row.commandId}`}>
            {review.limits.maxRowBytes !== undefined
              ? t('vendurepos.register_drop.over_store_limit', { register: registerName(row.registerId), kind: kindText(row.type, t) })
              : t('vendurepos.register_drop.oversized', { register: registerName(row.registerId), kind: kindText(row.type, t) })}
          </Text>)}
          {[...new Set(review.held.map(row => row.registerId))].map(registerId => <Text key={registerId} testID={`drop-held-${registerId}`}>
            {t('vendurepos.register_drop.held', { register: registerName(registerId) })}
          </Text>)}
          {review.selected.map(row => {
            const amount = droppedAmountMinor(row);
            const kind = kindText(row.type, t);
            return <View key={row.commandId} testID={`drop-row-${row.commandId}`}>
              <Text>{t('vendurepos.register_drop.row', { register: registerName(row.registerId), kind, code: row.code ?? t('vendurepos.register_drop.no_code') })}</Text>
              {amount !== null ? <Text>{t('vendurepos.register_drop.amount', { amount: formatMoney({ amount, currency }) ?? '' })}</Text> : null}
              {review.risks.filter(risk => risk.commandId === row.commandId).map(risk =>
                <Text key={risk.kind} testID={`drop-risk-${row.commandId}-${risk.kind}`}>{riskText(risk.kind, t)}</Text>)}
            </View>;
          })}
        </> : null}
        {canConfirm ? <>
          <Label nativeID="drop-username-label">{t('vendurepos.approval_sheet.username')}</Label>
          <Input><InputField testID="drop-username" value={username} onChangeText={setUsername} autoCapitalize="none" autoComplete="username"
            accessibilityLabel={t('vendurepos.approval_sheet.username')} accessibilityLabelledBy="drop-username-label" /></Input>
          <Label nativeID="drop-password-label">{t('vendurepos.approval_sheet.password')}</Label>
          <Input><InputField testID="drop-password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="password"
            accessibilityLabel={t('vendurepos.approval_sheet.password')} accessibilityLabelledBy="drop-password-label" /></Input>
        </> : null}
        {error ? <Text testID="drop-error" role="alert" className="text-destructive">{error}</Text> : null}
        {done ? <>
          <Text testID="drop-done">{t('vendurepos.register_drop.done', { count: done.dropped.length, approvedByName: done.drop.approvedByName })}</Text>
          {done.refused.length ? <Text testID="drop-refused">{t('vendurepos.register_drop.refused', { count: done.refused.length })}</Text> : null}
        </> : null}
      </ScrollView>
      {canConfirm ? <Button testID="drop-confirm" disabled={busy || !username.trim() || !password} onPress={() => void confirm()}>
        <Text>{t('vendurepos.register_drop.confirm', { count: review.selected.length })}</Text>
      </Button> : null}
      <Button testID="drop-close" onPress={close}><Text>{t('vendurepos.register_drop.close')}</Text></Button>
    </DialogContent>
  </Dialog>;
}
