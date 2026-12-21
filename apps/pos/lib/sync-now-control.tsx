import { useState, type JSX, type ReactNode } from 'react';
import { Button, formatStockSyncTime, Text, VStack } from '@tallyui/components';
import { refreshCatalogue } from './catalogue';
import { syncNow, type Flushable } from './sync-now';
import { useAppT } from './use-app-t';

export function SyncNowControl({ lastSyncedAt, outboxes, above }: {
  lastSyncedAt: Date | null;
  outboxes: readonly Flushable[];
  /** Content stacked above the last sync time beside the button. */
  above?: ReactNode;
}): JSX.Element {
  const t = useAppT();
  const [busy, setBusy] = useState(false);
  const lastSynced = (
    <Text testID="last-synced" numberOfLines={1} className="text-xs text-muted-foreground">
      {lastSyncedAt ? t('vendurepos.sync_now.last_synced', { time: formatStockSyncTime(lastSyncedAt) }) : t('vendurepos.sync_now.not_synced')}
    </Text>
  );
  return (
    <>
      {above == null ? lastSynced : <VStack space="xs" className="min-w-0 max-w-[70%] shrink">{above}{lastSynced}</VStack>}
      <Button testID="sync-now" variant="ghost" size="sm" className="px-2" disabled={busy} onPress={() => {
        setBusy(true);
        void syncNow(outboxes, refreshCatalogue).finally(() => setBusy(false));
      }}>
        <Text>{busy ? t('vendurepos.sync_now.syncing') : t('vendurepos.sync_now.sync_now')}</Text>
      </Button>
    </>
  );
}
