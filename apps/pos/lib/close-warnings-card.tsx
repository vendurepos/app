import type { JSX } from 'react';
import { Card, Text, VStack } from '@tallyui/components';
import { closeWarningText, type CloseWarningLine } from './close-warnings';
import { useDateLocale } from './language-setting';
import { useAppT } from './use-app-t';

/** The count's warning card (AUDIT §4): what the close leaves behind, above RegisterCount. Nothing when nothing is left. */
export function CloseWarningsCard({ lines, currency }: { lines: readonly CloseWarningLine[]; currency: string }): JSX.Element | null {
  const t = useAppT();
  const locale = useDateLocale();
  if (lines.length === 0) return null;
  return <Card testID="close-warnings" className="mx-4 mt-3 border border-border p-3">
    <VStack space="xs">
      <Text testID="close-warnings-title" className="font-semibold">{t('vendurepos.close_warnings.title')}</Text>
      {lines.map((line) => <Text key={line.code === 'waitingRefund' ? line.id : line.code} testID={`close-warning-${line.code}`} className="text-sm">{closeWarningText(line, t, { currency, locale, now: new Date() })}</Text>)}
      <Text testID="close-warnings-follow-up" className="text-sm text-muted-foreground">{t('vendurepos.close_warnings.follow_up')}</Text>
    </VStack>
  </Card>;
}
