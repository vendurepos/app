import { useState, type JSX } from 'react';
import { Button, Dialog, DialogContent, DialogTitle, Input, InputField, Label, Text } from '@tallyui/components';
import type { CashierCheckFailure } from './cashier-check';
import { useAppT } from './use-app-t';

interface CashierCheckSheetProps {
  open: boolean;
  username: string;
  name: string | null;
  check(username: string, password: string): Promise<CashierCheckFailure | null>;
  onCancel(): void;
}

export function CashierCheckSheet(props: CashierCheckSheetProps): JSX.Element {
  return (
    <Dialog open={props.open} onOpenChange={open => { if (!open) props.onCancel(); }}>
      {props.open ? <CashierCheckForm {...props} /> : null}
    </Dialog>
  );
}

function CashierCheckForm(props: CashierCheckSheetProps): JSX.Element {
  const t = useAppT();
  const [username, setUsername] = useState(props.username);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<CashierCheckFailure | null>(null);
  const submit = async () => {
    setBusy(true);
    setError(null);
    try { setError(await props.check(username, password)); }
    catch { setError('failed'); }
    finally { setPassword(''); setBusy(false); }
  };
  const errorText = () => {
    switch (error) {
      case 'refused': return t('vendurepos.cashier_check.error_refused');
      case 'rate_limited': return t('vendurepos.cashier_check.error_rate_limited');
      case 'unavailable': return t('vendurepos.cashier_check.error_unavailable');
      case 'device_only':
      case 'session_ended': return t('vendurepos.cashier_check.error_session_ended');
      case 'unreachable': return t('vendurepos.cashier_check.error_unreachable');
      case 'failed': return t('vendurepos.cashier_check.error_failed');
    }
  };
  return (
    <DialogContent>
      <DialogTitle>{props.name ? t('vendurepos.cashier_check.title_person', { name: props.name }) : t('vendurepos.cashier_check.title_another')}</DialogTitle>
      <Label nativeID="cashier-check-username-label">{t('vendurepos.cashier_check.username')}</Label>
      <Input><InputField testID="cashier-check-username" value={username} onChangeText={setUsername} autoCapitalize="none" autoComplete="username"
        accessibilityLabel={t('vendurepos.cashier_check.username')} accessibilityLabelledBy="cashier-check-username-label" /></Input>
      <Label nativeID="cashier-check-password-label">{t('vendurepos.cashier_check.password')}</Label>
      <Input><InputField testID="cashier-check-password" value={password} onChangeText={setPassword} secureTextEntry autoComplete="password"
        accessibilityLabel={t('vendurepos.cashier_check.password')} accessibilityLabelledBy="cashier-check-password-label" /></Input>
      {error ? <Text testID="cashier-check-error" role="alert" className="text-destructive">{errorText()}</Text> : null}
      <Button testID="cashier-check-submit" disabled={busy || !username.trim() || !password} onPress={() => void submit()}><Text>{t('vendurepos.cashier_check.submit')}</Text></Button>
      <Button testID="cashier-check-cancel" onPress={props.onCancel}><Text>{t('vendurepos.cashier_check.cancel')}</Text></Button>
    </DialogContent>
  );
}
