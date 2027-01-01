import { Fragment, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { Pressable, ScrollView, useWindowDimensions, View } from 'react-native';
import {
  Button, HStack, IconButton, OrderFilterBar, OrdersList, OrderStatusBadge, SearchInput,
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow, Text, ToggleGroup, ToggleGroupItem, VStack,
  type OrderFilterOption, type OrderHistoryRow,
} from '@tallyui/components';
import { searchVendureCustomers } from '@tallyui/connector-vendure';
import { formatMoney, useOptionalConnector, type PaymentMethodDescriptor } from '@tallyui/core';
import { markTakenOverHandled, needsAttention, type OrderFilterValue, type OutboxState, type PosOrder } from '@tallyui/pos';
import { isWalkIn } from './customer-list';
import { useDateLocale } from './language-setting';
import { RefreshIcon } from './nav-icons';
import {
  groupOrdersByDay, ORDER_SEARCH_DEBOUNCE_MS, orderStatusOptions, storeDayOf,
  toOrderTableRow, useOrderList, VENDURE_ORDER_FILTER_FIELDS, type OrderListQuery, type OrderTableRow,
} from './order-list';
import { fetchRegisters, registerFilterOptions, type ListedRegister } from './register-choice';
import { sessionContext, type Session } from './session';
import { useTakenOverSessions, type TakeOverCollections } from './taken-over';
import { useAppT } from './use-app-t';
import { readWithTimeout } from './use-sale-settings';

export type OrdersScope = 'store' | 'till';
export function OrdersPanel({ session, timezone, scope, onScopeChange, till, paymentMethods, registerId, cashier, onOpen }: {
  session: Session; timezone: string;
  paymentMethods?: readonly PaymentMethodDescriptor[];
  scope: OrdersScope; onScopeChange: (scope: OrdersScope) => void;
  till: { orders: PosOrder[]; onRetry: (orderIds: string[]) => Promise<number>; stuck: OutboxState['stuck'];
    onReopen?: (orderId: string, options?: { withoutCoupons: true }) => Promise<void>; onResume?: (orderId: string) => void;
    takeOver: TakeOverCollections };
  registerId: string; cashier: string;
  onOpen: (row: PosOrder | OrderHistoryRow) => void;
}): JSX.Element {
  const t = useAppT();
  const locale = useDateLocale();
  const wide = useWindowDimensions().width >= 640;
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState<OrderFilterValue>({});
  const [registers, setRegisters] = useState<ListedRegister[]>([]);
  useEffect(() => {
    let live = true;
    void fetchRegisters(session).then(
      (listed) => { if (live) setRegisters(listed); },
      () => { if (live) setRegisters([]); },
    );
    return () => { live = false; };
  }, [session]);
  const registerOptions = useMemo(() => registerFilterOptions(registerId, registers, t), [registerId, registers, t]);
  const statusOptions = useMemo(() => orderStatusOptions(t), [t]);
  const query = useMemo<OrderListQuery>(() => ({ search, filters }), [search, filters]);
  const { orders, totalItems, notice, loading, hasMore, loadMore, reload } = useOrderList(session, scope === 'store', query, timezone, t);
  const rows = useMemo(() => orders.map(order => toOrderTableRow(order, timezone, t)), [orders, timezone, t]);
  const groups = groupOrdersByDay(rows, storeDayOf(new Date().toISOString(), timezone), t, locale);
  const discountsAreTaxedRows = useOptionalConnector()?.discountsAreTaxedRows === true;
  const takenOver = useTakenOverSessions({ ...till.takeOver, discountsAreTaxedRows });
  const attention = needsAttention(till.orders, { stuckCommandIds: till.stuck?.commandIds, discountsAreTaxedRows }).length + takenOver.length;
  const [customers, setCustomers] = useState<OrderFilterOption[]>([]);
  const [pickedCustomer, setPickedCustomer] = useState<OrderFilterOption>();
  useEffect(() => {
    const picked = customers.find(option => option.value === filters.customerId);
    if (picked) setPickedCustomer(picked);
  }, [customers, filters.customerId]);
  const customerOptions = pickedCustomer?.value === filters.customerId && pickedCustomer
    && !customers.some(option => option.value === pickedCustomer.value) ? [...customers, pickedCustomer] : customers;
  const cashierOptions = useMemo(() => [...new Set([cashier, ...till.orders.map(order => order.cashierRef)]
    .filter((value): value is string => !!value))].sort().map(value => ({ value, label: value })), [cashier, till.orders]);
  const customerTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const customerRequest = useRef(0);
  const customerRead = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => { clearTimeout(customerTimer.current); customerRequest.current++; customerRead.current?.abort(); }, []);
  const onCustomerSearch = (text: string) => {
    clearTimeout(customerTimer.current);
    customerRead.current?.abort();
    const request = ++customerRequest.current;
    if (!text.trim()) return;
    customerTimer.current = setTimeout(() => {
      const controller = customerRead.current = new AbortController();
      void readWithTimeout(signal => searchVendureCustomers({ ...sessionContext(session), signal }, text, { limit: 10 }), controller.signal).then(results => {
        if (request === customerRequest.current) setCustomers(results.filter(c => !isWalkIn(c)).map(({ id, name }) => ({ value: id, label: name })));
      }).catch(() => { /* Keep the last options when the search fails. */ });
    }, ORDER_SEARCH_DEBOUNCE_MS);
  };
  const columns = [
    { id: 'status', label: t('vendurepos.orders.column_status') },
    { id: 'order', label: t('vendurepos.orders.column_order') },
    { id: 'customer', label: t('vendurepos.orders.column_customer') },
    { id: 'date', label: t('vendurepos.orders.column_date') },
    { id: 'cashier', label: t('vendurepos.orders.column_cashier') },
    { id: 'payment', label: t('vendurepos.orders.column_payment') },
    { id: 'total', label: t('vendurepos.orders.column_total') },
  ];
  return (
    <VStack className="flex-1">
      <HStack dataSet={{ print: 'hide' }} className="flex-wrap items-center gap-2 border-b border-border px-4 py-2">
        <ToggleGroup type="single" accessibilityLabel={t('vendurepos.orders.scope')} value={scope} onValueChange={(value) => {
          if (value === '') return;
          onScopeChange(value as OrdersScope);
        }}>
          <ToggleGroupItem value="store" testID="orders-scope-store" className={scope === 'store' ? 'bg-secondary' : undefined}>
            <Text>{t('vendurepos.orders.scope_store')}</Text>
          </ToggleGroupItem>
          <ToggleGroupItem value="till" testID="orders-scope-till" className={scope === 'till' ? 'bg-secondary' : undefined}>
            <Text>{t('vendurepos.orders.scope_till')}</Text>
            {attention > 0 ? <Text testID="orders-scope-till-count" className="text-destructive font-semibold">{attention}</Text> : null}
          </ToggleGroupItem>
        </ToggleGroup>
        {scope === 'store' ? <View className="min-w-[200px] flex-1">
          <SearchInput testID="orders-search" value={search} onChangeText={setSearch} placeholder={t('vendurepos.orders.search_placeholder')} />
        </View> : null}
      </HStack>
      {scope === 'till' ? <OrdersList orders={till.orders} onRetry={till.onRetry} stuck={till.stuck}
        paymentMethods={paymentMethods}
        onReopen={till.onReopen ? (order, options) => till.onReopen!(order.id, options) : undefined}
        onResume={till.onResume ? (order) => till.onResume!(order.id) : undefined}
        // No registerName: the store lists a register under its newest device's name, after a takeover the other till's.
        takenOver={takenOver}
        onTakenOverHandled={(entry) => markTakenOverHandled(till.takeOver.orders!, entry, { discountsAreTaxedRows })}
        formatDate={(iso) => new Date(iso).toLocaleString(locale)} onOpen={onOpen} /> : <>
        <View dataSet={{ print: 'hide' }} className="border-b border-border px-4 py-2">
          <OrderFilterBar fields={VENDURE_ORDER_FILTER_FIELDS} value={filters} onChange={setFilters} initial={{}}
            timezone={timezone} onCustomerSearch={onCustomerSearch} options={{ status: statusOptions,
              customer: customerOptions, cashier: cashierOptions, register: registerOptions }} />
        </View>
        {notice ? (
          <HStack dataSet={{ print: 'hide' }} className="items-center border-b border-border px-4 py-2" space="sm">
            <Text testID="orders-history-notice" className="flex-1 text-sm text-muted-foreground">{notice.text}</Text>
            {notice.retry ? (
              <Button testID="orders-history-retry" variant="secondary" size="sm" disabled={loading} onPress={reload}>
                <Text>{t('vendurepos.orders.try_again')}</Text>
              </Button>
            ) : null}
          </HStack>
        ) : null}
        <ScrollView className="flex-1">
          <Table>
            {wide ? <TableHeader><TableRow>
              {columns.map(column => (
                <TableHead key={column.id} className={column.id === 'total' ? 'items-end' : undefined}><Text>{column.label}</Text></TableHead>
              ))}
            </TableRow></TableHeader> : null}
            <TableBody>
              {groups.map(group => <Fragment key={group.day}>
                <Text testID={`orders-day-${group.day}`} className="bg-muted/50 px-4 py-1.5 text-xs font-medium text-muted-foreground">{group.label}</Text>
                {group.rows.map(row => <OrderTableRowView key={row.id} row={row} wide={wide} timezone={timezone} onOpen={onOpen} />)}
              </Fragment>)}
            </TableBody>
          </Table>
          {loading && rows.length === 0 ? <Text testID="orders-loading" className="p-4">{t('vendurepos.orders.loading')}</Text> : null}
          {!loading && rows.length === 0 && !notice ? <Text testID="orders-store-empty" className="p-4 text-muted-foreground">
            {search || Object.values(filters).some(value => value !== undefined)
              ? t('vendurepos.orders.no_match') : t('vendurepos.orders.empty')}
          </Text> : null}
          {rows.length > 0 ? <HStack className="items-center justify-between px-4 py-3">
            <HStack className="items-center gap-1">
              <Text testID="orders-count">{t('vendurepos.orders.count', { count: totalItems, shown: orders.length })}</Text>
              <IconButton testID="orders-refresh" variant="ghost" size="sm" accessibilityLabel={t('vendurepos.orders.refresh')} disabled={loading} onPress={reload}>
                <RefreshIcon size={16} />
              </IconButton>
            </HStack>
            {hasMore ? <Button testID="orders-more" variant="secondary" size="sm" disabled={loading} onPress={loadMore}>
              <Text>{t('vendurepos.orders.show_more')}</Text>
            </Button> : null}
          </HStack> : null}
        </ScrollView>
      </>}
    </VStack>
  );
}

function OrderTableRowView({ row, wide, timezone, onOpen }: {
  row: OrderTableRow; wide: boolean; timezone: string; onOpen: (row: OrderHistoryRow) => void;
}) {
  const t = useAppT();
  const locale = useDateLocale();
  const time = new Date(row.placedAt).toLocaleTimeString(locale, {
    hour: '2-digit', minute: '2-digit', timeZone: timezone === 'device' ? undefined : timezone,
  });
  const total = formatMoney({ amount: row.totalMinor, currency: row.currency });
  // Front desk ruling 2026-11-21: v2's made-at marker, in words (POS / Online), not v2's icon.
  const via = <Text testID={`orders-via-${row.id}`} accessibilityLabel={row.via === 'pos' ? t('vendurepos.orders.made_at_till') : t('vendurepos.orders.made_online')}
    className="text-xs text-muted-foreground">{row.via === 'pos' ? t('vendurepos.orders.via_pos') : t('vendurepos.orders.via_online')}</Text>;
  return (
    <Pressable testID={`orders-row-${row.id}`} accessibilityRole="button" accessibilityLabel={t('vendurepos.orders.row_label', { code: row.code })} onPress={() => onOpen(row.history)}>
      <TableRow>
        {wide ? <>
          <TableCell><OrderStatusBadge status={row.status} /></TableCell>
          <TableCell><Text className="font-medium">{row.code}</Text></TableCell>
          <TableCell><Text className={row.customer === null ? 'text-muted-foreground' : undefined}>{row.customer ?? t('vendurepos.orders.guest')}</Text></TableCell>
          <TableCell><HStack className="items-center gap-2"><Text>{time}</Text>{via}</HStack></TableCell>
          <TableCell><Text>{row.cashierRef ?? ''}</Text></TableCell>
          <TableCell><Text>{row.paymentMethods}</Text></TableCell>
          <TableCell><Text className="text-right tabular-nums">{total}</Text></TableCell>
        </> : <TableCell className="gap-2">
          <HStack className="justify-between"><Text className="font-medium">{row.code}</Text><Text className="tabular-nums">{total}</Text></HStack>
          <HStack className="items-center gap-2"><OrderStatusBadge status={row.status} />
            <Text className="text-muted-foreground">{t('vendurepos.orders.row_summary', { customer: row.customer ?? t('vendurepos.orders.guest'), time })}</Text>{via}
          </HStack>
        </TableCell>}
      </TableRow>
    </Pressable>
  );
}
