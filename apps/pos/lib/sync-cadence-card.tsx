import { useState, type JSX } from 'react';
import { Pressable, View } from 'react-native';
import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Input, InputField, Label, Text, VStack } from '@tallyui/components';
import { defaultStore } from './session';
import { CADENCE_LIMITS, CADENCE_PRESETS, STANDARD_PAGE_RECORDS, STANDARD_SYNC_CADENCE, cadenceSummary, loadSyncCadence, saveSyncCadence, type CadenceChoice } from './sync-cadence';
import { useAppT } from './use-app-t';

export function SyncCadenceCard(): JSX.Element {
  const t = useAppT();
  const [cadence, setCadence] = useState(() => loadSyncCadence());
  const [choice, setChoice] = useState<CadenceChoice>(cadence.choice);
  const [seconds, setSeconds] = useState(String(cadence.checkIntervalMs / 1000));
  const [records, setRecords] = useState(String(cadence.pullBatchSize ?? STANDARD_PAGE_RECORDS));
  const [error, setError] = useState(false);
  return (
    <Card testID="sync-cadence">
      <CardHeader>
        <CardTitle>{t('vendurepos.sync_cadence.title')}</CardTitle>
        <CardDescription>{t('vendurepos.sync_cadence.description')}</CardDescription>
      </CardHeader>
      <CardContent><VStack space="sm">
        <View testID="sync-cadence-choices" accessibilityRole="radiogroup" aria-label={t('vendurepos.sync_cadence.title')}>
          {(['standard', 'eco', 'balanced', 'realtime', 'custom'] as const).map(value => (
            <Pressable key={value} testID={`sync-cadence-${value}`} accessibilityRole="radio" aria-checked={choice === value}
              className={`rounded-md px-3 py-2${choice === value ? ' bg-muted' : ''}`}
              onPress={() => {
                const next = value === 'custom' ? cadence : saveSyncCadence(defaultStore(), value);
                setCadence(next);
                setChoice(value);
                setSeconds(String(next.checkIntervalMs / 1000));
                setRecords(String(next.pullBatchSize ?? STANDARD_PAGE_RECORDS));
                setError(false);
              }}>
              <Text className="text-sm text-foreground">{{ standard: t('vendurepos.sync_cadence.choice_standard'), eco: t('vendurepos.sync_cadence.choice_eco'), balanced: t('vendurepos.sync_cadence.choice_balanced'), realtime: t('vendurepos.sync_cadence.choice_realtime'), custom: t('vendurepos.sync_cadence.choice_custom') }[value]}</Text>
              {value !== 'custom' ? <Text testID={`sync-cadence-${value}-summary`} className="text-sm text-muted-foreground">
                {cadenceSummary(value === 'standard' ? STANDARD_SYNC_CADENCE : { choice: value, ...CADENCE_PRESETS[value] }, t)}
              </Text> : null}
            </Pressable>
          ))}
        </View>
        {choice === 'custom' ? <>
          <Label nativeID="sync-cadence-seconds-label">{t('vendurepos.sync_cadence.seconds')}</Label>
          <Input><InputField testID="sync-cadence-custom-seconds" accessibilityLabelledBy="sync-cadence-seconds-label"
            keyboardType="number-pad" value={seconds} onChangeText={setSeconds} /></Input>
          <Label nativeID="sync-cadence-records-label">{t('vendurepos.sync_cadence.records')}</Label>
          <Input><InputField testID="sync-cadence-custom-records" accessibilityLabelledBy="sync-cadence-records-label"
            keyboardType="number-pad" value={records} onChangeText={setRecords} /></Input>
          <Button testID="sync-cadence-custom-save" className="self-start" onPress={() => {
            const interval = Number(seconds), batchSize = Number(records);
            if (!Number.isFinite(interval) || !Number.isFinite(batchSize)) { setError(true); return; }
            const next = saveSyncCadence(defaultStore(), { checkIntervalMs: interval * 1000, pullBatchSize: batchSize });
            setCadence(next);
            setChoice(next.choice);
            setSeconds(String(next.checkIntervalMs / 1000));
            setRecords(String(next.pullBatchSize ?? STANDARD_PAGE_RECORDS));
            setError(false);
          }}><Text>{t('vendurepos.sync_cadence.save')}</Text></Button>
          {error ? <Text testID="sync-cadence-custom-error">{t('vendurepos.sync_cadence.error')}</Text> : null}
          <Text testID="sync-cadence-custom-summary" className="text-sm text-muted-foreground">
            {cadence.choice === 'custom' ? cadenceSummary(cadence, t) : t('vendurepos.sync_cadence.limits', {
              min_seconds: CADENCE_LIMITS.checkIntervalMs.min / 1000,
              max_minutes: CADENCE_LIMITS.checkIntervalMs.max / 60000,
              min_records: CADENCE_LIMITS.pullBatchSize.min,
              max_records: CADENCE_LIMITS.pullBatchSize.max,
            })}
          </Text>
        </> : null}
      </VStack></CardContent>
    </Card>
  );
}
