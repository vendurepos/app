import { useEffect, useState, type JSX, type ReactNode } from 'react';
import { View } from 'react-native';
import { Link } from 'expo-router';
import {
  Button, Card, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, HStack, MovementSheet, Text, VStack, type ShellNavItem,
} from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { MovementType, PosOrder, PosRefundCollection, useRegisterSession } from '@tallyui/pos';
import type { RxCollection } from 'rxdb';
import { BellIcon, CashIcon, CustomersIcon, HealthIcon, OrdersIcon, PosIcon, ProductsIcon, ReportsIcon, SettingsIcon, SupportIcon } from './nav-icons';
import type { TillNavEntry, TillNavId } from './till-nav';
import { useDateLocale } from './language-setting';
import { onTillText } from './on-till';
import { openSince } from './open-since';
import { forgetCashierLabel, type HandToRow } from './switch-cashier';
import { useFreshList } from './use-fresh-list';
import { cashierSalesToday } from './till-reports';
import { useAppT } from './use-app-t';

const GLYPH: Record<TillNavId, typeof PosIcon> = {
  pos: PosIcon, products: ProductsIcon, orders: OrdersIcon, customers: CustomersIcon, reports: ReportsIcon, notifications: BellIcon, health: HealthIcon, register: CashIcon, settings: SettingsIcon, support: SupportIcon,
};
// The ids the e2e specs press for the doors the nav took over. Register's stays on the bar's door, which phones show too.
const DOOR_TEST_ID: Partial<Record<TillNavId, string>> = { products: 'products-open', orders: 'orders-open', customers: 'customers-open', reports: 'reports-open', notifications: 'notifications-open', health: 'store-health-open', settings: 'settings-open', support: 'support-open' };
// The quick-start guide on the marketing site's docs (the demo banner's Quick start link).
const SUPPORT_QUICKSTART_URL = 'https://vendurepos.com/docs/quick-start';
// The app repo's GitHub issues, where a merchant reports a problem.
const SUPPORT_ISSUES_URL = 'https://github.com/vendurepos/app/issues';

/** The shell's nav items for the till's entries (lib/till-nav.ts), each with its glyph. */
export function tillNavItems(entries: TillNavEntry[]): ShellNavItem[] {
  return entries.map(({ id, ...entry }) => {
    const Glyph = GLYPH[id];
    return { id, ...entry, icon: <View testID={DOOR_TEST_ID[id]}><Glyph size={24} /></View> };
  });
}

function CashierOnTill({ store, since }: { store: string; since: Date | null }): JSX.Element {
  const t = useAppT();
  const locale = useDateLocale();
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    const timer = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(timer);
  }, []);
  return <DialogDescription testID="cashier-on-till">{onTillText(store, since, now, locale, t)}</DialogDescription>;
}

/**
 * The cashier's menu, opened from the bar's avatar: a side sheet as Tally Woo's `cashier-sheet.tsx` (v2's user sheet),
 * its header carries the register and since; the body holds the shift's actions, the saved-cashier section or Hand over, and Sign out with its lock message.
 */
export function CashierSheet({ open, onOpenChange, name, store, onTillSince, registerName, openedAt, children, locked, pending, handTo, onStopCashier, stopError, onHandOver, onSignOut, signOutError }: {
  open: boolean; onOpenChange(open: boolean): void; name: string; store: string; registerName?: string; openedAt: string | null; children: ReactNode;
  onTillSince: Date | null;
  locked: string | null | undefined; pending: boolean; onStopCashier?(): void; stopError?: string; onHandOver?(): void; onSignOut(): void; signOutError?: string;
  /** Password till (ADR 0014 §2): the saved cashiers to hand the till to, then the option to use another account. Replaces the Hand over button. */
  handTo?: { rows: readonly HandToRow[]; offline: boolean; onHandTo(row: HandToRow): void; onForget(row: HandToRow): void; onAnotherAccount(): void; error?: string };
}): JSX.Element {
  const t = useAppT();
  const locale = useDateLocale();
  const handToDisabled = pending || !!locked || !!handTo?.offline;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent testID="cashier-sheet" dataSet={{ print: 'hide' }}
        className="left-auto right-0 top-0 h-full max-w-sm translate-x-0 translate-y-0 rounded-none border-0 border-l">
        <DialogHeader className="text-left">
          <DialogTitle>{name}</DialogTitle>
          <CashierOnTill store={store} since={onTillSince} />
          {openedAt ? <Text testID="cashier-shift-since" className="text-sm text-muted-foreground">{t('vendurepos.till_frame.open_since', { register: registerName ?? t('vendurepos.till_frame.register'), time: openSince(new Date(openedAt), new Date(), locale) })}</Text> : null}
        </DialogHeader>
        <VStack className="items-start" space="sm">{children}</VStack>
        {onStopCashier ? (
          <Button testID="stop-cashier" variant="outline" disabled={pending || !!locked || (typeof navigator !== 'undefined' && navigator.onLine === false)} onPress={onStopCashier}>
            <Text>{t('vendurepos.till_frame.stop_cashier', { name })}</Text>
          </Button>
        ) : null}
        {onStopCashier && stopError ? <Text testID="stop-cashier-error" accessibilityRole="alert" className="text-sm text-destructive">{stopError}</Text> : null}
        {handTo ? (
          <VStack testID="hand-to" space="xs" className="w-full">
            <Text className="text-sm text-muted-foreground">{t('vendurepos.till_frame.hand_till_to')}</Text>
            {handTo.rows.map((row, index) => <HStack key={row.email} className="w-full items-center">
              <Button testID={`hand-to-${index}`} variant="ghost" className="h-auto flex-1 justify-start" disabled={handToDisabled} onPress={() => handTo.onHandTo(row)}>
                <VStack className="items-start">
                  <Text className="font-medium">{row.name}</Text>
                  {row.name !== row.email ? <Text className="text-xs text-muted-foreground">{row.email}</Text> : null}
                  {row.openCarts > 0 ? <Text testID={`hand-to-${index}-open-carts`} className="text-xs text-muted-foreground">{t('vendurepos.till_frame.open_carts', { count: row.openCarts })}</Text> : null}
                </VStack>
              </Button>
              <Button testID={`hand-to-${index}-forget`} variant="ghost" size="sm" accessibilityLabel={forgetCashierLabel(t, row.name, row.email)} onPress={() => handTo.onForget(row)}>
                <Text className="text-sm text-muted-foreground">{t('vendurepos.till_frame.forget')}</Text>
              </Button>
            </HStack>)}
            <Button testID="hand-over" variant="outline" className="self-start" disabled={handToDisabled} onPress={handTo.onAnotherAccount}>
              <Text>{t('vendurepos.till_frame.another_account')}</Text>
            </Button>
            {handTo.offline ? <Text testID="hand-to-offline" className="text-sm text-muted-foreground">{t('vendurepos.till_frame.needs_store')}</Text> : null}
            {handTo.error ? <Text testID="hand-to-error" accessibilityRole="alert" className="text-sm text-destructive">{handTo.error}</Text> : null}
          </VStack>
        ) : null}
        {/* A record() not yet settled would be lost with the sale, and a close with its Z; the outbox closes its store at unmount. */}
        {locked && !pending ? <Text testID="sign-out-locked" className="text-sm text-muted-foreground">{locked}</Text> : null}
        {signOutError ? <Text testID="sign-out-error" accessibilityRole="alert" className="text-sm text-destructive">{signOutError}</Text> : null}
        <HStack className="self-end" space="sm">
          {!handTo && onHandOver ? <Button testID="hand-over" variant="outline" disabled={pending || !!locked} onPress={onHandOver}><Text>{t('vendurepos.till_frame.hand_over')}</Text></Button> : null}
          <Button testID="sign-out" variant="destructive" disabled={pending || !!locked} onPress={onSignOut}>
            <Text>{t('vendurepos.till_frame.sign_out')}</Text>
          </Button>
        </HStack>
      </DialogContent>
    </Dialog>
  );
}

/** v2's avatar sheet's shift block (CHECKLIST 6.1): the cashier's sales today, the drawer, and its actions. */
export function CashierShift({ register, currency, orders, refunds, cashierRef, timezone, onClosing }: {
  register: ReturnType<typeof useRegisterSession>; currency: string; onClosing(): void;
  orders: RxCollection<PosOrder> | null; refunds: PosRefundCollection | null; cashierRef: string; timezone: string;
}): JSX.Element | null {
  const t = useAppT();
  const [type, setType] = useState<MovementType | null>(null);
  const [error, setError] = useState('');
  const orderList = useFreshList(orders);
  const refundList = useFreshList(refunds);
  if (register.session?.status !== 'open') return null;
  const money = (amount: number) => formatMoney({ amount, currency }) ?? '';
  const close = async () => {
    try {
      await register.actions.startCounting();
      onClosing();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <VStack testID="cashier-shift" className="w-full" space="sm">
      {!register.blind && register.terms ? (
        <>
          <HStack className="w-full items-center justify-between">
            <Text className="text-sm text-muted-foreground">{t('vendurepos.till_frame.sales_today')}</Text>
            <Text testID="cashier-shift-sales-today" className="font-semibold">
              {money(cashierSalesToday({ orders: orderList, refunds: refundList, cashierRef, now: new Date(), timezone }))}
            </Text>
          </HStack>
          <Card testID="cashier-shift-drawer-card" className="w-full flex-row items-center justify-between p-3">
            <Text className="text-sm text-muted-foreground">{t('vendurepos.till_frame.drawer')}</Text>
            <Text testID="cashier-shift-drawer" className="text-lg font-semibold">{money(register.terms.expected.cash ?? 0)}</Text>
          </Card>
        </>
      ) : null}
      <HStack space="sm">
        <Button testID="cashier-shift-pay-in" variant="outline" onPress={() => setType('paid_in')}><Text>{t('vendurepos.till_frame.pay_in')}</Text></Button>
        <Button testID="cashier-shift-pay-out" variant="outline" onPress={() => setType('paid_out')}><Text>{t('vendurepos.till_frame.pay_out')}</Text></Button>
        <Button testID="cashier-shift-close-register" variant="outline" onPress={close}><Text>{t('vendurepos.till_frame.close_register')}</Text></Button>
      </HStack>
      {error ? <Text testID="cashier-shift-error" className="text-sm text-destructive">{error}</Text> : null}
      {type ? (
        <MovementSheet register={register} type={type} currency={currency}
          onOpenChange={(open) => { if (!open) setType(null); }} onDone={() => setType(null)} />
      ) : null}
    </VStack>
  );
}

/**
 * Support, at the foot of the rail where v2 opens its chat (v2 parity 11.2): VendurePOS has no chat, so a side sheet as
 * the cashier's holds the quick-start guide, the GitHub issues and the app version.
 */
export function SupportSheet({ open, onOpenChange, version }: {
  open: boolean; onOpenChange(open: boolean): void; version: string;
}): JSX.Element {
  const t = useAppT();
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent testID="support-sheet" dataSet={{ print: 'hide' }}
        className="left-auto right-0 top-0 h-full max-w-sm translate-x-0 translate-y-0 rounded-none border-0 border-l">
        <DialogHeader className="text-left">
          <DialogTitle>{t('vendurepos.till_frame.support_title')}</DialogTitle>
          <DialogDescription>{t('vendurepos.till_frame.support_description')}</DialogDescription>
        </DialogHeader>
        <VStack className="items-start" space="sm">
          <Link href={SUPPORT_QUICKSTART_URL} target="_blank" rel="noopener" testID="support-quickstart" className="text-primary">{t('vendurepos.till_frame.quick_start')}</Link>
          <Link href={SUPPORT_ISSUES_URL} target="_blank" rel="noopener" testID="support-issues" className="text-primary">{t('vendurepos.till_frame.report_problem')}</Link>
        </VStack>
        <Text testID="support-version" className="text-sm text-muted-foreground">{t('vendurepos.till_frame.version', { version })}</Text>
      </DialogContent>
    </Dialog>
  );
}
