import { router } from 'expo-router';
import { useMemo } from 'react';
import type { Session } from '../lib/session';
import { cardReaderMethodIds } from '../lib/tender-methods';
import { useCatalogueConnector } from '../lib/use-catalogue';
import { useSaleSettings } from '../lib/use-sale-settings';
import { useTenderMethods } from '../lib/use-tender-methods';
import { SettingsPanel } from './settings-panel';

/** The signed-in half of /settings (app/settings.tsx). */
export function SettingsScreen({ session }: { session: Session }) {
  const connector = useCatalogueConnector(session);
  const saleSettings = useSaleSettings(session, connector);
  const methods = useTenderMethods(session, saleSettings.status === 'ready' ? saleSettings.capabilities : undefined);
  const ids = useMemo(() => cardReaderMethodIds(methods), [methods]);
  // Back, never a push, because a second till can't open the order store the first one holds.
  return <SettingsPanel session={session} cardReaderMethodIds={ids} onClose={() => router.canGoBack() ? router.back() : router.replace('/')} />;
}
