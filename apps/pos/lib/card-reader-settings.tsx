import { useEffect, useRef, useState, type JSX } from 'react';
import { Pressable, View } from 'react-native';
import { Button, Card, CardContent, CardHeader, CardTitle, Text, VStack } from '@tallyui/components';
import { fetchCardReaders, readerChoices, saveCardReader, useCardReader, type ListedCardReader } from './card-readers';
import type { Session } from './session';

export function CardReaderSettings({ session, methodIds }: { session: Session; methodIds: readonly string[] }): JSX.Element {
  const chosen = useCardReader(session);
  const [listed, setListed] = useState<ListedCardReader[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const ids = useRef(methodIds); ids.current = methodIds;
  const methodKey = methodIds.join();
  useEffect(() => {
    let live = true;
    void fetchCardReaders(session, ids.current).then((answer) => {
      if (!live) return;
      if (answer.ok) { setListed(answer.readers); setError(null); }
      else setError(answer.message ?? 'Card readers show when the store can be reached.');
    });
    return () => { live = false; };
  }, [session, methodKey, refresh]);
  return (
    <Card className="w-full max-w-[420px]">
      <CardHeader><CardTitle aria-level={2}>Card readers</CardTitle></CardHeader>
      <CardContent>
        <VStack space="sm">
          <Text>Which reader takes card payments at this till?</Text>
          <View testID="card-reader-choices" accessibilityRole="radiogroup" aria-label="Which reader takes card payments at this till?">
            {readerChoices(listed, chosen).map((row) => {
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
          {listed === null && error === null ? <Text testID="card-readers-loading" className="text-sm text-muted-foreground">Loading readers…</Text> : null}
          {listed?.length === 0 ? <Text testID="card-readers-empty" className="text-sm text-muted-foreground">No readers are registered at this store&apos;s Stripe location.</Text> : null}
          {error !== null ? <Text testID="card-readers-error" className="text-sm text-muted-foreground">{error}</Text> : null}
          <Button testID="card-readers-refresh" variant="link" onPress={() => setRefresh((previous) => previous + 1)}><Text>Refresh</Text></Button>
        </VStack>
      </CardContent>
    </Card>
  );
}
