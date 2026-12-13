import { Redirect, Stack } from 'expo-router';
import Head from 'expo-router/head';
import { DEMO_MODE } from '../lib/demo/mode';
import { DisplayPage } from '../lib/display-page';
import { useAppT } from '../lib/use-app-t';

// A second device's customer display: no session, never the till's, and none in the demo (Front desk ruling 2026-11-18).
export default function DisplayScreen() {
  const t = useAppT();
  if (DEMO_MODE) return <Redirect href="/" />;
  return (
    <>
      <Stack.Screen options={{ headerShown: false }} />
      <Head><title>{t('vendurepos.display_page.title')}</title></Head>
      <DisplayPage />
    </>
  );
}
