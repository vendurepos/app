import { useEffect, useRef, useState, type JSX } from 'react';
import { Pressable, View } from 'react-native';
import { Button, Card, CardContent, CardHeader, CardTitle, Text, VStack } from '@tallyui/components';
import { fetchCardReaders, readerChoices, saveCardReader, useCardReader, type ListedCardReader } from './card-readers';
import type { Session } from './session';
import { useAppT } from './use-app-t';

export function CardReaderSettings({ session, methodIds }: { session: Session; methodIds: readonly string[] }): JSX.Element {
  const t = useAppT();
  const chosen = useCardReader(session);
  const [listed, setListed] = useState<ListedCardReader[] | null>(null);
  const [error, setError] = useState<{ message: string | null } | null>(null);
  const [refresh, setRefresh] = useState(0);
  const ids = useRef(methodIds); ids.current = methodIds;
  const methodKey = methodIds.join();
  useEffect(() => {
    let live = true;
    void fetchCardReaders(session, ids.current).then((answer) => {
      if (!live) return;
      if (answer.ok) { setListed(answer.readers); setError(null); }
      else setError({ message: answer.message ?? null });
    });
    return () => { live = false; };
  }, [session, methodKey, refresh]);
  return (
    <Card className="w-full max-w-[420px]">
      <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_card_readers.title')}</CardTitle></CardHeader>
      <CardContent>
        <VStack space="sm">
          <Text>{t('vendurepos.settings_card_readers.question')}</Text>
          <View testID="card-reader-choices" accessibilityRole="radiogroup" aria-label={t('vendurepos.settings_card_readers.question')}>
            {readerChoices(listed, chosen, t).map((row) => {
              const testID = `card-reader-choice-${row.id ?? 'none'}`;
              const checked = (chosen?.id ?? null) === row.id;
              return (
                <Pressable key={row.id ?? ''} testID={testID} accessibilityRole="radio" aria-checked={checked}
                  className={`rounded-md px-3 py-2${checked ? ' bg-muted' : ''}`}
                  onPress={() => saveCardReader(session, row.id === null ? null : { id: row.id, label: row.label })}>
                  <Text className="text-sm text-foreground">{row.label}</Text>
                  {row.status !== null ? <Text testID={`${testID}-status`} className="text-sm text-muted-foreground">{row.status}</Text> : null}
                </Pressable>
              );
            })}
          </View>
          {listed === null && error === null ? <Text testID="card-readers-loading" className="text-sm text-muted-foreground">{t('vendurepos.settings_card_readers.loading')}</Text> : null}
          {listed?.length === 0 ? <Text testID="card-readers-empty" className="text-sm text-muted-foreground">{t('vendurepos.settings_card_readers.empty')}</Text> : null}
          {error !== null ? <Text testID="card-readers-error" className="text-sm text-muted-foreground">{error.message ?? t('vendurepos.settings_card_readers.unreachable')}</Text> : null}
          <Button testID="card-readers-refresh" variant="link" onPress={() => setRefresh((previous) => previous + 1)}><Text>{t('vendurepos.settings_card_readers.refresh')}</Text></Button>
        </VStack>
      </CardContent>
    </Card>
  );
}
