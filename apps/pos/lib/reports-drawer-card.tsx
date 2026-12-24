import { useState, type JSX } from 'react';
import { View } from 'react-native';
import { Button, Card, Text } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { useRegisterSession } from '@tallyui/pos';
import { useDateLocale } from './language-setting';
import { openSince } from './open-since';
import { useAppT } from './use-app-t';

/** v2's Reports drawer card (CHECKLIST 8.1): the open register, every term of the drawer's sum = expected in the drawer, Print X-report, and the panel. */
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
          {terms.cashRefunds.count > 0 ? <>
            <Text>−</Text>
            <Text testID="reports-drawer-cash-refunds">{t('vendurepos.reports_drawer.cash_refunds', { refunds: terms.cashRefunds.count, amount: money(terms.cashRefunds.amountMinor) })}</Text>
          </> : null}
          {terms.lateCashRefunds.count > 0 ? <>
            <Text>−</Text>
            <Text testID="reports-drawer-late-refunds">{t('vendurepos.reports_drawer.late_refunds', { refunds: terms.lateCashRefunds.count, amount: money(terms.lateCashRefunds.amountMinor) })}</Text>
          </> : null}
          {terms.paidIn.count > 0 ? <>
            <Text>+</Text>
            <Text testID="reports-drawer-paid-in">{t('vendurepos.reports_drawer.paid_in', { amount: money(terms.paidIn.amountMinor) })}</Text>
          </> : null}
          {terms.paidOut.count > 0 ? <>
            <Text>−</Text>
            <Text testID="reports-drawer-paid-out">{t('vendurepos.reports_drawer.paid_out', { amount: money(terms.paidOut.amountMinor) })}</Text>
          </> : null}
          <Text>=</Text>
          <Text testID="reports-drawer-expected" className="font-semibold">{t('vendurepos.reports_drawer.expected', { amount: money(terms.expected.cash ?? 0) })}</Text>
        </View>
      ) : null}
      <View className="flex-row items-center gap-4">
        <Button testID="reports-drawer-print-x" variant="outline" disabled={printing} onPress={() => void print()}>
          <Text>{t('vendurepos.reports_drawer.print_x')}</Text>
        </Button>
        <Button testID="reports-drawer-open-register" variant="ghost" accessibilityLabel={t('vendurepos.reports_drawer.open_register')} onPress={onOpenRegister}>
          <Text>›</Text>
        </Button>
      </View>
      {printError ? <Text testID="reports-drawer-print-error" className="text-sm text-destructive">{printError}</Text> : null}
    </Card>
  );
}
