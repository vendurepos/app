import { useState } from 'react';
import { Button, Input, InputField, Text, VStack } from '@tallyui/components';
import type { Session } from './session';
import { useSession } from './session-context';
import { POS_ACCESS_REFUSED_TEXT, signIn } from './sign-in';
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
      setSignedIn(result.session);
      onSignedIn(result.session);
    } else {
      setError(result.error);
    }
  }

  return (
    <VStack space="sm">
      <Text>{accessRefused ? POS_ACCESS_REFUSED_TEXT : deviceKey ? "This till's device key was refused. Paste a new device key to keep selling; the cart stays."
        : 'Your session on the store ended. Enter your password to keep selling; the cart stays.'}</Text>
      <Input>
        <InputField testID={deviceKey ? 'sign-in-again-api-key' : 'sign-in-again-password'} accessibilityLabel={deviceKey ? 'Device key' : 'Password'} secureTextEntry
          {...(deviceKey ? { autoCapitalize: 'none' as const, autoCorrect: false } : {})}
          value={secret} onChangeText={setSecret} />
      </Input>
      {error ? <Text testID="sign-in-again-error" accessibilityRole="alert" className="text-destructive">{error}</Text> : null}
      <Button testID="sign-in-again-submit" disabled={pending || !secret} onPress={() => void submit()}>
        <Text>Sign in again</Text>
      </Button>
    </VStack>
  );
}
