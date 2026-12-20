import { useState } from 'react';
import { Button, Input, InputField, Text, VStack } from '@tallyui/components';
import type { Session } from './session';
import { useSession } from './session-context';
import { signIn } from './sign-in';
import { signInAgainRefusal } from './store-epoch-sign-in';
import { useAppT } from './use-app-t';

export function SignInAgain({ session, onSignedIn, accessRefused }: { session: Session; onSignedIn(session: Session): void; accessRefused?: boolean }) {
  const t = useAppT();
  const { setSignedIn } = useSession();
  const [secret, setSecret] = useState('');
  const deviceKey = session.kind === 'api-key';
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setPending(true);
    setError(null);
    const result = await signIn({
      url: session.url, ...(deviceKey ? { kind: 'api-key', api_key: secret } : { email: session.email, password: secret }),
      channel_token: session.channelToken, barcode_field: session.barcodeField,
    }, { t });
    setPending(false);
    if (result.ok) {
      const refusal = signInAgainRefusal(result, t);
      if (refusal !== null) {
        setError(refusal);
        return;
      }
      const renewed = { ...result.session, ...(session.signedInAt !== undefined ? { signedInAt: session.signedInAt } : {}) };
      setSignedIn(renewed);
      onSignedIn(renewed);
    } else {
      setError(result.error);
    }
  }

  return (
    <VStack space="sm">
      <Text>{accessRefused ? t('vendurepos.sign_in_error.access_refused') : deviceKey ? t('vendurepos.sign_in_again.device_key_refused')
        : t('vendurepos.sign_in_again.session_ended')}</Text>
      <Input>
        <InputField testID={deviceKey ? 'sign-in-again-api-key' : 'sign-in-again-password'} accessibilityLabel={deviceKey ? t('vendurepos.sign_in_again.device_key') : t('vendurepos.sign_in_again.password')} secureTextEntry
          {...(deviceKey ? { autoCapitalize: 'none' as const, autoCorrect: false } : {})}
          value={secret} onChangeText={setSecret} />
      </Input>
      {error ? <Text testID="sign-in-again-error" accessibilityRole="alert" className="text-destructive">{error}</Text> : null}
      <Button testID="sign-in-again-submit" disabled={pending || !secret} onPress={() => void submit()}>
        <Text>{t('vendurepos.sign_in_again.submit')}</Text>
      </Button>
    </VStack>
  );
}
