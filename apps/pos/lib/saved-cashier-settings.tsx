import { useState, type JSX } from 'react';
import { Button, Card, CardContent, CardHeader, CardTitle, HStack, Text, VStack } from '@tallyui/components';
import { forgetCashier, savedCashiers } from './saved-cashiers';
import type { Session } from './session';
import { forgetCashierLabel } from './switch-cashier';
import { useAppT } from './use-app-t';

export function SavedCashierSettings({ session }: { session: Session }): JSX.Element {
  const t = useAppT();
  const place = { url: session.url, channelToken: session.channelToken };
  const [cashiers, setCashiers] = useState(() => savedCashiers(place));
  return (
    <Card className="w-full max-w-[420px]">
      <CardHeader>
        <CardTitle aria-level={2}>{t('vendurepos.settings_saved_cashiers.title')}</CardTitle>
        <Text className="text-sm text-muted-foreground">{t('vendurepos.settings_saved_cashiers.help')}</Text>
      </CardHeader>
      <CardContent>
        <VStack testID="saved-cashiers" space="sm">
          {cashiers.length === 0 && <Text testID="saved-cashiers-empty">{t('vendurepos.settings_saved_cashiers.empty')}</Text>}
          {cashiers.map((cashier, index) => {
            const shownName = cashier.name || cashier.email;
            return (
              <HStack key={cashier.email} testID={`saved-cashier-${index}`} className="w-full items-center">
                <VStack className="flex-1">
                  <Text className="font-medium">{shownName}</Text>
                  {shownName !== cashier.email && <Text className="text-xs text-muted-foreground">{cashier.email}</Text>}
                </VStack>
                <Button testID={`saved-cashier-${index}-forget`} variant="ghost" size="sm" accessibilityLabel={forgetCashierLabel(t, shownName, cashier.email)}
                  onPress={() => { forgetCashier(place, cashier.email); setCashiers(savedCashiers(place)); }}>
                  <Text>{t('vendurepos.till_frame.forget')}</Text>
                </Button>
              </HStack>
            );
          })}
        </VStack>
      </CardContent>
    </Card>
  );
}
