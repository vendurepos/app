import { useState, type JSX } from 'react';
import { View } from 'react-native';
import { Button, Card, Text } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { useRegisterSession } from '@tallyui/pos';
import { useDateLocale } from './language-setting';
import { openSince } from './open-since';
import { useAppT } from './use-app-t';

/** v2's Reports drawer card (CHECKLIST 8.1): the open register, float + cash sales = expected in the drawer, Print X-report, and the panel. */
export function ReportsDrawerCard({ register, currency, cashier, onPrintXReport, onOpenRegister }: {
  register: ReturnType<typeof useRegisterSession>; currency: string; cashier: string;
  onPrintXReport(): Promise<void>; onOpenRegister(): void;
}): JSX.Element | null {
  const t = useAppT();
  const locale = useDateLocale();
  const [printError, setPrintError] = useState<string | null>(null);
  const [printing, setPrinting] = useState(false);
  if (register.session?.status !== 'open') return null;
  const opened = new Date(register.session.opened_at_gmt);
  const money = (amount: number) => formatMoney({ amount, currency }) ?? '';
  const terms = register.terms;
  const print = async () => {
    if (printing) return;
    setPrinting(true);
    try {
      await onPrintXReport();
      setPrintError(null);
    } catch (e) {
      setPrintError(e instanceof Error ? e.message : String(e));
    } finally {
      setPrinting(false);
    }
  };
  return (
    <Card testID="reports-drawer" className="flex-row flex-wrap items-center gap-4 p-4">
      <Text testID="reports-drawer-status" className="font-semibold">
        {t('vendurepos.reports_drawer.status', { since: openSince(opened, new Date(), locale), cashier })}
      </Text>
      {!register.blind && terms ? (
        <View className="flex-row flex-wrap items-center gap-2">
          <Text testID="reports-drawer-float">{t('vendurepos.reports_drawer.float', { amount: money(terms.floatMinor) })}</Text>
          <Text>+</Text>
          <Text testID="reports-drawer-cash-sales">{t('vendurepos.reports_drawer.cash_sales', { sales: terms.cashSales.count, amount: money(terms.cashSales.amountMinor) })}</Text>
          <Text>=</Text>
          <Text testID="reports-drawer-expected" className="font-semibold">{t('vendurepos.reports_drawer.expected', { amount: money(terms.expected.cash ?? 0) })}</Text>
        </View>
      ) : null}
      <Button testID="reports-drawer-print-x" variant="outline" disabled={printing} onPress={() => void print()}>
        <Text>{t('vendurepos.reports_drawer.print_x')}</Text>
      </Button>
      {printError ? <Text testID="reports-drawer-print-error" className="text-sm text-destructive">{printError}</Text> : null}
      <Button testID="reports-drawer-open-register" variant="ghost" accessibilityLabel={t('vendurepos.reports_drawer.open_register')} onPress={onOpenRegister}>
        <Text>›</Text>
      </Button>
    </Card>
  );
}
