import { Redirect, router, Stack } from 'expo-router';
import { useMemo } from 'react';
import { SettingsPanel } from '../components/settings-panel';
import type { Session } from '../lib/session';
import { useSession } from '../lib/session-context';
import { cardReaderMethodIds } from '../lib/tender-methods';
import { useCatalogueConnector } from '../lib/use-catalogue';
import { useSaleSettings } from '../lib/use-sale-settings';
import { useTenderMethods } from '../lib/use-tender-methods';

/** /settings as a deep link; the till opens the same panel beside its rail (app/index.tsx). */
export default function SettingsScreen() {
  const { session } = useSession();
  if (!session) return <Redirect href="/sign-in" />;
  return <SignedInSettings session={session} />;
}

function SignedInSettings({ session }: { session: Session }) {
  const connector = useCatalogueConnector(session);
  const saleSettings = useSaleSettings(session, connector);
  const methods = useTenderMethods(session, saleSettings.status === 'ready' ? saleSettings.capabilities : undefined);
  const ids = useMemo(() => cardReaderMethodIds(methods), [methods]);
  return (
    <>
      <Stack.Screen options={{ title: 'Settings' }} />
      {/* Back, never a push, because a second till can't open the order store the first one holds. */}
      <SettingsPanel session={session} cardReaderMethodIds={ids} onClose={() => router.canGoBack() ? router.back() : router.replace('/')} />
    </>
  );
}
