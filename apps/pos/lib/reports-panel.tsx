import type { VendureMoneyUnits } from '@tallyui/connector-vendure';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Platform, ScrollView, View } from 'react-native';
import { Button, SalesCardPanel, SalesCards, SalesFiltersBar, Tabs, TabsList, TabsTrigger, Text, VStack, type SalesPanelId } from '@tallyui/components';
import type { PosOrder, PosRefundCollection } from '@tallyui/pos';
import { formatMoney, type ProductTraits } from '@tallyui/core';
import type { RxCollection } from 'rxdb';
import type { AppT } from './app-strings';
import { useDateLocale } from './language-setting';
import { printLines } from './print-lines';
import { useBrandFacetIds, withBrands } from './product-facets';
import { cardPanel, panelCsvFileName, panelScope } from './reports-card-panels';
import { salesCsv, salesCsvFileName } from './sales-csv';
import { salesSummaryLines } from './sales-summary-lines';
import { catalogueJoin, cashierNameOf, initialSalesFilters, refundTimeOfDay, storeCashierNameOf, reportOptions, reportStatusOptions, tillHourly, tillOrderSpread, tillSalesFigures, unfilteredStoreCashiers, withCashierOptions } from './till-reports';
import type { Session } from './session';
import type { CollectionImage } from './collection-categories';
import { reportsView, type ReportsView } from './store-sales';
import { TillSalesHero } from './till-sales-hero';
import { useAppT } from './use-app-t';
import { useFreshList } from './use-fresh-list';
import { useStoreSales } from './use-store-sales';

// The desk's 8.1q ruling: the store's Categories card counts a product in every collection it is in, and says so.
// TallyUI 5.0.0's cards take no help text, so the app shows the line, as it shows the till-only caption.

/** The help line only over the store's Categories card (a v3 answer); the till view and a v2 answer have none. */
export function categoriesHelp(view: Pick<ReportsView, 'storeWide' | 'hide'>, t: AppT): string | null {
  return view.storeWide && !view.hide.includes('categories') ? t('vendurepos.reports.categories_help') : null;
}

export function paymentCancelledLines(view: Pick<ReportsView, 'paymentCancelled'>, currency: string, t: AppT): string[] {
  if (!view.paymentCancelled) return [];
  const { rows, more } = view.paymentCancelled;
  const lines = rows.map(({ code, amountMinor }) => t('vendurepos.reports.payment_cancelled', { code, amount: formatMoney({ amount: amountMinor, currency }) ?? '' }));
  if (more > 0) lines.push(t('vendurepos.reports.payment_cancelled_more', { count: more }));
  return lines;
}

export function ReportsPanel({ session, units, orders, refunds, products, traits, collections, currency, timezone, drawer, closures, onOpenOrders, onOpenOrder }: {
  collections: readonly CollectionImage[] | null;
  products: readonly unknown[]; traits: ProductTraits<any>;
  session: Session | null; units: VendureMoneyUnits | null; orders: RxCollection<PosOrder> | null; refunds: PosRefundCollection | null; currency: string; timezone: string; drawer?: ReactNode; closures?: ReactNode;
  onOpenOrders: () => void;
  onOpenOrder(orderId: string): void;
}) {
  const t = useAppT();
  const locale = useDateLocale();
  const [tab, setTab] = useState('sales');
  const [openCard, setOpenCard] = useState<SalesPanelId | null>(null);
  const orderList = useFreshList(orders);
  const brandIds = useBrandFacetIds(session);
  const join = useMemo(() => catalogueJoin(products, withBrands(traits, brandIds), collections), [products, traits, brandIds, collections]);
  const options = useMemo(() => reportOptions(orderList), [orderList]);
  const cashierName = useMemo(() => cashierNameOf(options.cashierOptions), [options.cashierOptions]);
  const refundList = useFreshList(refunds);
  const [filters, setFilters] = useState(() => initialSalesFilters(new Date(), timezone));
  const [printFailed, setPrintFailed] = useState(false);
  const [exportFailed, setExportFailed] = useState(false);
  // A sale or refund reaching the store changes the key, so the store's figures are fetched again.
  const refreshKey = `${orderList.filter((order) => order.syncStatus === 'applied').length}:${refundList.filter((refund) => refund.status === 'applied').length}`;
  const store = useStoreSales({ session, units, filters, timezone, refreshKey });
  // A filtered store answer names only the picked cashier (#650).
  // Remember the unfiltered ids so the other cashiers stay available.
  const [storeCashierIds, setStoreCashierIds] = useState<string[]>([]);
  useEffect(() => { setStoreCashierIds([]); }, [session]);
  useEffect(() => {
    const ids = unfilteredStoreCashiers(store, filters.cashierId);
    if (ids !== null) setStoreCashierIds(ids);
  }, [store, filters.cashierId]);
  const cashierOptions = useMemo(() => withCashierOptions(options.cashierOptions,
    [...(store.status === 'ok' || store.status === 'loading' ? storeCashierIds : []), filters.cashierId]),
    [options.cashierOptions, store.status, storeCashierIds, filters.cashierId]);
  const statusOptions = useMemo(() => reportStatusOptions(t), [t]);
  // The store's figures when they came (8.1f), else this till's own: never a mix of the two.
  const view = useMemo(() => reportsView(store, () => ({
    figures: tillSalesFigures({ orders: orderList, refunds: refundList, filters, timezone, join }),
    hourly: tillHourly({ orders: orderList, filters, timezone }),
    spread: tillOrderSpread({ orders: orderList, filters, timezone }),
  }), statusOptions, t), [store, orderList, refundList, filters, timezone, join, statusOptions, t]);
  // The panel's notes go by order, but the filters go by refund.
  const panelRefunds = useMemo(() => {
    const ids = new Set(view.figures.refunds.rows?.map((row) => row.id));
    return refundList.filter((refund) => ids.has(refund.id));
  }, [refundList, view.figures]);
  // The store's cashiers may never have sold on this till, so an id the filter does not list names itself.
  const storeCashierName = useMemo(() => storeCashierNameOf(cashierName), [cashierName]);
  const shownCashierName = view.storeWide ? storeCashierName : cashierName;
  const categoriesHelpText = categoriesHelp(view, t);
  const cancelledLines = paymentCancelledLines(view, currency, t);
  const visiblePanel = openCard && !view.hide.includes(openCard) ? cardPanel(openCard, view.figures) : null;
  useEffect(() => { if (openCard && !visiblePanel) setOpenCard(null); }, [openCard, visiblePanel]);
  // The web downloads the period's figures as the closures sheet does: a Blob URL on an <a download>.
  const downloadCsv = (csv: string, filename: string) => {
    try {
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch {
      setExportFailed(true);
    }
  };
  const exportCsv = () => {
    setExportFailed(false);
    downloadCsv(salesCsv(view.figures, currency, t, view.tillOnly, view.paymentCancelled), salesCsvFileName(view.figures, view.tillOnly));
  };
  return (
    <VStack testID="reports-panel" className="flex-1">
      {closures ? (
        <Tabs value={tab} onValueChange={setTab}>
          <TabsList dataSet={{ print: 'hide' }} className="m-2 flex-row">
            <TabsTrigger testID="reports-tab-sales" value="sales" className="flex-1"><Text>{t('vendurepos.reports.tab_sales')}</Text></TabsTrigger>
            <TabsTrigger testID="reports-tab-closures" value="closures" className="flex-1"><Text>{t('vendurepos.reports.tab_closures')}</Text></TabsTrigger>
          </TabsList>
        </Tabs>
      ) : null}
      {closures && tab === 'closures' ? <ScrollView contentContainerClassName="p-4">{closures}</ScrollView> : null}
      <ScrollView contentContainerClassName="p-4" style={closures && tab === 'closures' ? { display: 'none' } : undefined}>
        <View testID="sales-room" className="gap-4">
          {drawer}
          <SalesFiltersBar filters={view.storeWide ? { ...filters, status: 'all' } : filters} onFiltersChange={setFilters} timezone={timezone}
            statusOptions={view.statusOptions} {...options} cashierOptions={cashierOptions} />
          {/* data-status tells loading from a refusal, which read the same line; TallyUI's Text takes no dataSet. */}
          {view.tillOnly ? (
            <View testID="reports-till-only" dataSet={{ status: store.status }}>
              <Text className="text-sm text-muted-foreground">{view.tillOnly}</Text>
            </View>
          ) : null}
          {categoriesHelpText ? (
            <Text testID="reports-categories-help" className="text-sm text-muted-foreground">{categoriesHelpText}</Text>
          ) : null}
          <TillSalesHero figures={view.figures} filters={filters} onFiltersChange={setFilters} currency={currency} hourly={view.hourly} spread={view.spread} />
          {cancelledLines.length > 0 ? (
            <View testID="reports-payment-cancelled">
              {cancelledLines.map(line => <Text key={line} className="text-sm text-muted-foreground">{line}</Text>)}
            </View>
          ) : null}
          <View dataSet={{ print: 'hide' }} className="gap-1">
            <View className="flex-row gap-2">
              <Button testID="reports-print-summary" variant="secondary" onPress={() => {
                setPrintFailed(false);
                printLines(t('vendurepos.reports.print_title'), salesSummaryLines(view.figures, currency, t, view.tillOnly, view.paymentCancelled)).catch(() => setPrintFailed(true));
              }}><Text>{t('vendurepos.reports.print_summary')}</Text></Button>
              {Platform.OS === 'web' ? (
                <Button testID="reports-export-csv" variant="secondary" onPress={exportCsv}><Text>{t('vendurepos.reports.export_csv')}</Text></Button>
              ) : null}
            </View>
            {printFailed ? <Text testID="reports-print-error" className="text-sm text-destructive">{t('vendurepos.reports.print_failed')}</Text> : null}
            {exportFailed ? <Text testID="reports-export-error" className="text-sm text-destructive">{t('vendurepos.reports.export_failed')}</Text> : null}
          </View>
          <SalesCards figures={view.figures} currency={currency} hide={view.hide} cashierName={shownCashierName} onOpenCard={(card) => {
            const panel = card === 'refunds' && store.status === 'loading' ? null : cardPanel(card, view.figures);
            if (panel) setOpenCard(panel);
            else onOpenOrders();
          }} />
        </View>
      </ScrollView>
      <SalesCardPanel card={visiblePanel}
        figures={view.figures} currency={currency} scope={panelScope(view.figures, view.tillOnly)} cashierName={shownCashierName}
        refunds={panelRefunds} refundTime={(refund) => refundTimeOfDay(refund.at, timezone, locale)}
        onClose={() => setOpenCard(null)}
        onOpenOrder={(orderId) => { setOpenCard(null); onOpenOrder(orderId); }}
        onExportCsv={Platform.OS === 'web' ? (csv, filename) => {
          setExportFailed(false);
          downloadCsv(csv, panelCsvFileName(openCard!, filename, view.tillOnly));
        } : undefined} />
    </VStack>
  );
}
