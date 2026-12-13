import { useEffect, useState, useSyncExternalStore, type JSX } from 'react';
import { Platform, ScrollView, Share, View } from 'react-native';
import { Button, Card, CardContent, CardHeader, CardTitle, HStack, Text, VStack } from '@tallyui/components';
import { useDateLocale } from './language-setting';
import { filterLogEntries, formatLogLine, logActorName, logCopyText, logEntries, markLogSeen, subscribeLogEntries, type LogFilter } from './log-buffer';
import { useAppT } from './use-app-t';

export function SyncLogCard(): JSX.Element {
  const t = useAppT();
  const locale = useDateLocale();
  const entries = useSyncExternalStore(subscribeLogEntries, logEntries, logEntries);
  useEffect(() => { markLogSeen(); }, [entries]);
  const [filter, setFilter] = useState<LogFilter>('all');
  const [copied, setCopied] = useState<boolean | null>(null);
  const shown = filterLogEntries(entries, filter);
  return (
    <Card className="w-full max-w-[420px]">
      <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_sync_log.title')}</CardTitle></CardHeader>
      <CardContent>
        <VStack space="lg">
          <Text>{t('vendurepos.settings_sync_log.help')}</Text>
          <HStack space="sm">
            <Button size="sm" testID="sync-log-filter-all" variant={filter === 'all' ? 'default' : 'secondary'}
              onPress={() => { setFilter('all'); setCopied(null); }}><Text>{t('vendurepos.settings_sync_log.filter_all')}</Text></Button>
            <Button size="sm" testID="sync-log-filter-actions" variant={filter === 'actions' ? 'default' : 'secondary'}
              onPress={() => { setFilter('actions'); setCopied(null); }}><Text>{t('vendurepos.settings_sync_log.filter_actions')}</Text></Button>
            <Button size="sm" testID="sync-log-filter-errors" variant={filter === 'errors' ? 'default' : 'secondary'}
              onPress={() => { setFilter('errors'); setCopied(null); }}><Text>{t('vendurepos.settings_sync_log.filter_errors')}</Text></Button>
          </HStack>
          {(Platform.OS !== 'web' || (typeof navigator !== 'undefined' && !!navigator.clipboard)) && (
            <Button testID="sync-log-copy" variant="secondary" onPress={() => {
              const text = logCopyText(shown);
              if (Platform.OS === 'web') {
                navigator.clipboard.writeText(text).then(() => setCopied(true), () => setCopied(false));
              } else {
                void Share.share({ message: text });
              }
            }}><Text>{Platform.OS === 'web' ? t('vendurepos.settings_sync_log.copy') : t('vendurepos.settings_sync_log.share')}</Text></Button>
          )}
          {copied === true && <Text testID="sync-log-copied">{t('vendurepos.settings_sync_log.copied')}</Text>}
          {copied === false && <Text testID="sync-log-copy-error">{t('vendurepos.settings_sync_log.copy_error')}</Text>}
          <View testID="sync-log">
            <ScrollView nestedScrollEnabled style={{ maxHeight: 360 }}>
              {shown.map((entry) => (
                <Text key={entry.id} testID="sync-log-entry" selectable
                  className={`text-xs ${entry.level === 'error' ? 'text-destructive' : entry.level === 'warn' ? 'text-foreground' : 'text-muted-foreground'}`}>
                  {`${new Date(entry.timestamp).toLocaleTimeString(locale)} ${formatLogLine(entry)}${logActorName(entry) !== null ? ` · ${logActorName(entry)}` : ''}`}
                </Text>
              ))}
              {shown.length === 0 && <Text testID="sync-log-empty">{filter === 'all' ? t('vendurepos.settings_sync_log.empty_all') : filter === 'actions' ? t('vendurepos.settings_sync_log.empty_actions') : t('vendurepos.settings_sync_log.empty_errors')}</Text>}
            </ScrollView>
          </View>
        </VStack>
      </CardContent>
    </Card>
  );
}
