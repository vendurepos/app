import type { StoreSettings } from '@tallyui/core';
import { Card, CardContent, CardHeader, CardTitle, Text, VStack } from '@tallyui/components';
import { pricesIncludeTaxText, taxRateRows } from './tax-settings';
import { useAppT } from './use-app-t';

/** Settings › Tax (CHECKLIST 9.6): read-only, Vendure's way. The channel and its default tax zone decide tax on the server. */
export function TaxSettings({ settings }: { settings: StoreSettings }) {
  const t = useAppT();
  return (
    <Card className="w-full max-w-[420px]">
      <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_tax.title')}</CardTitle></CardHeader>
      <CardContent>
        <VStack space="md">
          <Text testID="tax-prices-include">{pricesIncludeTaxText(settings.pricesIncludeTax, t)}</Text>
          <Text testID="tax-based-on">{t('vendurepos.settings_tax.based_on')}</Text>
          <Text className="text-sm text-muted-foreground">
            {t('vendurepos.settings_tax.help')}
          </Text>
          {taxRateRows(settings, t).map(row => (
            <Text key={row.key} testID={`tax-rate-${row.key}`}>{`${row.name} · ${row.rate}`}</Text>
          ))}
        </VStack>
      </CardContent>
    </Card>
  );
}
