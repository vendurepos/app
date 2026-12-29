import { useEffect } from 'react';
import { Platform, Text as NativeText, View } from 'react-native';
import { Link, Redirect, Stack } from 'expo-router';
import Head from 'expo-router/head';
import { Button, Card, CardContent, CardHeader, CardTitle, HStack, Text, VStack } from '../lib/first-screen';
import { trackDemoEvent } from '../lib/demo/analytics';
import { DEMO_CHANNEL_TOKEN, DEMO_CREDENTIALS, DEMO_STORE_NAME, DEMO_STORE_ORIGIN } from '../lib/demo/fetch';
import { DEMO_MODE } from '../lib/demo/mode';
import { useSession } from '../lib/session-context';
import { useStackColors } from '../lib/theme-colors';
import { useSignIn } from '../lib/use-sign-in';
import { useAppT } from '../lib/use-app-t';

// react-navigation's own web title font, so the replaced title looks the same.
const WEB_TITLE_FONT = {
  fontFamily: 'system-ui, "Segoe UI", Roboto, Helvetica, Arial, sans-serif, "Apple Color Emoji", "Segoe UI Emoji", "Segoe UI Symbol"',
  fontSize: 18,
};

export default function DemoScreen() {
  const { session } = useSession();
  const { pending, error, submit } = useSignIn();
  const t = useAppT();
  const { headerTitleStyle } = useStackColors();
  // Record the card once on mount, before sign-in can change the session.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (DEMO_MODE && !session) trackDemoEvent('demo_opened'); }, []);
  if (!DEMO_MODE) return <Redirect href="/sign-in" />;
  if (session) return <Redirect href="/" />;

  return (
    <VStack role="main" aria-label={DEMO_STORE_NAME} className="flex-1 items-center justify-center bg-background p-6">
      <Stack.Screen options={{
        title: t('vendurepos.demo.screen_title'),
        // The navigator's title bar has no landmark of its own.
        ...(Platform.OS === 'web' && {
          headerTitle: ({ children }) => (
            <View role="banner">
              <NativeText role="heading" aria-level={1} numberOfLines={1} style={[WEB_TITLE_FONT, headerTitleStyle]}>{children}</NativeText>
            </View>
          ),
        }),
      }} />
      <Head><title>{t('vendurepos.demo.head_title')}</title></Head>
      <Card className="w-full max-w-[420px]">
        <CardHeader>
          <CardTitle accessibilityRole="header" aria-level={2}>{DEMO_STORE_NAME}</CardTitle>
        </CardHeader>
        <CardContent>
          <VStack space="lg">
            <Text>{t('vendurepos.demo.intro')}</Text>
            <VStack testID="demo-try" space="sm">
              <Text className="font-semibold">{t('vendurepos.demo.what_to_try')}</Text>
              <Text className="text-sm">• {t('vendurepos.demo.try_sell')}</Text>
              <Text className="text-sm">• {t('vendurepos.demo.try_price')}</Text>
              <Text className="text-sm">• {t('vendurepos.demo.try_park')}</Text>
              <Text className="text-sm">• {t('vendurepos.demo.try_split')}</Text>
              <Text className="text-sm">• {t('vendurepos.demo.try_customer')}</Text>
              <Text className="text-sm">• {t('vendurepos.demo.try_register')}</Text>
              <Text className="text-sm text-muted-foreground" testID="demo-try-device-key">{t('vendurepos.demo.device_key')}</Text>
            </VStack>
            {error && (
              <Text testID="demo-error" accessibilityRole="alert" className="text-destructive">{error}</Text>
            )}
            <Button testID="demo-enter" disabled={pending} onPress={() => void submit({
              url: DEMO_STORE_ORIGIN, ...DEMO_CREDENTIALS, channel_token: DEMO_CHANNEL_TOKEN,
            }).then((signedIn) => {
              if (signedIn) trackDemoEvent('demo_signed_in');
            })}>
              <Text>{pending ? t('vendurepos.demo.entering') : t('vendurepos.demo.enter')}</Text>
            </Button>
            <VStack testID="demo-credentials" space="sm">
              <Text selectable className="text-sm text-muted-foreground">{t('vendurepos.demo.store_url', { url: DEMO_STORE_ORIGIN })}</Text>
              <Text selectable className="text-sm text-muted-foreground">{t('vendurepos.demo.email', { email: DEMO_CREDENTIALS.email })}</Text>
              <Text selectable className="text-sm text-muted-foreground">{t('vendurepos.demo.password', { password: DEMO_CREDENTIALS.password })}</Text>
            </VStack>
            <HStack space="md">
              <Link href="https://vendurepos.com" target="_blank" rel="noopener" testID="demo-link-site" className="text-sm text-primary">VendurePOS</Link>
              <Link href="https://vendurepos.com/docs/quick-start" target="_blank" rel="noopener" testID="demo-link-quickstart" className="text-sm text-primary">{t('vendurepos.demo.quick_start')}</Link>
            </HStack>
          </VStack>
        </CardContent>
      </Card>
    </VStack>
  );
}
