import { useState } from 'react';
import { ScrollView } from 'react-native';
import { Link, Redirect, Stack } from 'expo-router';
import { vendureAuth, type VendureCredentialKind } from '@tallyui/connector-vendure';
import type { AuthField } from '@tallyui/core';
import {
  Button, Card, CardContent, CardHeader, CardTitle, HStack, Input, InputField, Label, Text, VStack,
} from '@tallyui/components';
import { useAppT } from '../lib/use-app-t';
import { DEMO_MODE } from '../lib/demo/mode';
import { loadHandOverPrefill } from '../lib/saved-cashiers';
import { useSession } from '../lib/session-context';
import { useSignIn } from '../lib/use-sign-in';

// The app's own setting (MVP §1.2), not the connector's.
const BARCODE_FIELD: Omit<AuthField, 'label'> = {
  key: 'barcode_field', placeholder: 'barcode', type: 'text',
};

export default function SignInScreen() {
  const t = useAppT();
  const { session } = useSession();
  const [kind, setKind] = useState<VendureCredentialKind>('password');
  const [prefill] = useState(loadHandOverPrefill);
  const [values, setValues] = useState<Record<string, string>>((): Record<string, string> => prefill ? {
    url: prefill.url, ...(prefill.email ? { email: prefill.email } : {}),
    ...(prefill.channelToken ? { channel_token: prefill.channelToken } : {}),
    ...(prefill.barcodeField ? { barcode_field: prefill.barcodeField } : {}),
  } : {});
  const { pending, error, submit } = useSignIn();

  if (session) return <Redirect href="/" />;

  return (
    // A short screen scrolls from the top; a tall one still centres the card (#765).
    <ScrollView className="flex-1 bg-background" contentContainerStyle={{ flexGrow: 1 }} keyboardShouldPersistTaps="handled">
    <VStack className="flex-1 items-center justify-center p-6">
      <Stack.Screen options={{ title: t('vendurepos.sign_in.title') }} />
      <Card className="w-full max-w-[420px]">
        <CardHeader>
          <CardTitle aria-level={2}>{t('vendurepos.sign_in.heading')}</CardTitle>
        </CardHeader>
        <CardContent>
          <VStack space="lg">
            <HStack space="sm">
              <Button testID="sign-in-kind-password" variant={kind === 'password' ? undefined : 'secondary'}
                accessibilityState={{ selected: kind === 'password' }} onPress={() => setKind('password')}>
                <Text>{t('vendurepos.sign_in.kind_password')}</Text>
              </Button>
              <Button testID="sign-in-kind-api-key" variant={kind === 'api-key' ? undefined : 'secondary'}
                accessibilityState={{ selected: kind === 'api-key' }} onPress={() => setKind('api-key')}>
                <Text>{t('vendurepos.sign_in.kind_device_key')}</Text>
              </Button>
            </HStack>
            {[...vendureAuth.fieldSets[kind], { ...BARCODE_FIELD, label: t('vendurepos.sign_in.barcode_field') }].map((field) => (
              <VStack key={field.key} space="sm">
                <Label nativeID={`sign-in-${field.key}-label`}>{field.label}</Label>
                <Input>
                  <InputField
                    testID={`sign-in-${field.key}`}
                    accessibilityLabel={field.label}
                    accessibilityLabelledBy={`sign-in-${field.key}-label`}
                    placeholder={field.placeholder}
                    value={values[field.key] ?? ''}
                    onChangeText={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
                    secureTextEntry={field.type === 'password'}
                    keyboardType={field.type === 'url' ? 'url' : field.key === 'email' ? 'email-address' : 'default'}
                    autoComplete={field.key === 'email' ? 'email' : undefined}
                    autoCapitalize={['url', 'email', 'api_key', 'channel_token', 'barcode_field'].includes(field.key) ? 'none' : undefined}
                    autoCorrect={['url', 'email', 'api_key', 'channel_token', 'barcode_field'].includes(field.key) ? false : undefined}
                    onSubmitEditing={() => void submit({ ...values, kind })}
                  />
                </Input>
              </VStack>
            ))}
            {error && (
              <Text testID="sign-in-error" accessibilityRole="alert" className="text-destructive">
                {error}
              </Text>
            )}
            <Button testID="sign-in-submit" disabled={pending} onPress={() => void submit({ ...values, kind })}>
              <Text>{pending ? t('vendurepos.sign_in.submitting') : t('vendurepos.sign_in.submit')}</Text>
            </Button>
            {DEMO_MODE && (
              <Link href="/demo" testID="sign-in-try-demo"><Text className="text-sm text-primary">{t('vendurepos.sign_in.try_demo')}</Text></Link>
            )}
          </VStack>
        </CardContent>
      </Card>
    </VStack>
    </ScrollView>
  );
}
