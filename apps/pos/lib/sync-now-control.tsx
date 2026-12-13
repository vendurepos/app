import { useState, type JSX } from 'react';
import { Button, formatStockSyncTime, Text } from '@tallyui/components';
import { refreshCatalogue } from './catalogue';
import { syncNow, type Flushable } from './sync-now';
import { useAppT } from './use-app-t';

export function SyncNowControl({ lastSyncedAt, outboxes }: { lastSyncedAt: Date | null; outboxes: readonly Flushable[] }): JSX.Element {
  const t = useAppT();
  const [busy, setBusy] = useState(false);
  return (
    <>
      <Text testID="last-synced" numberOfLines={1} className="text-xs text-muted-foreground">
        {lastSyncedAt ? t('vendurepos.sync_now.last_synced', { time: formatStockSyncTime(lastSyncedAt) }) : t('vendurepos.sync_now.not_synced')}
      </Text>
      <Button testID="sync-now" variant="ghost" size="sm" className="px-2" disabled={busy} onPress={() => {
        setBusy(true);
        void syncNow(outboxes, refreshCatalogue).finally(() => setBusy(false));
      }}>
        <Text>{busy ? t('vendurepos.sync_now.syncing') : t('vendurepos.sync_now.sync_now')}</Text>
      </Button>
    </>
  );
}
