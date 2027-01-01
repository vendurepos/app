import type { VendureMoneyUnits } from '@tallyui/connector-vendure';
import { useEffect, useRef, useState } from 'react';
import { Platform, Pressable, ScrollView, View } from 'react-native';
import { Button, DateRangeMenu, Dialog, DialogContent, DialogTitle, Tabs, TabsList, TabsTrigger, Text } from '@tallyui/components';
import { formatClosureDate, presetRange, watchFresh, type Actor, type Closure, type ClosureCollection, type DatePreset, type DayRange, type RegisterSession, type useRegisterSession } from '@tallyui/pos';
import {
  useClosureRegisterNames,
  closureCashiers, closureCsvFileName, closureHistoryCsv, closureHistoryRows, closureSummary, fetchChannelClosures, mergeClosures, openSessionRows, zCopyLines, type ClosureFilters, type ClosureHistoryRow,
} from './closure-history';
import { printLines } from './print-lines';
import { printRemoteXReport, remoteXReport, xReportOffered } from './remote-x-report';
import type { Session } from './session';
import { useDateLocale } from './language-setting';
import { useAppT } from './use-app-t';
import { zReportLines } from './z-report';

// No other register's closures yet (or none loaded).
const NO_REMOTE: Awaited<ReturnType<typeof fetchChannelClosures>> = { closures: [], registers: [], floats: {}, printable: [] };
// The table view's figure columns (Expected, Counted, Result) and its Print again column, the same widths in the head and the rows.
const CELL = 'w-32 text-right', PRINT = 'w-36';

// A filter's choices as TallyUI's SalesFiltersBar draws them (its ChoiceSelect is not exported): the chosen label, and the choices below it while open.
function FilterSelect({ id, value, options, onChange }: {
  id: string; value: string; options: { value: string; label: string }[]; onChange(value: string): void;
}) {
  const [shown, setShown] = useState(false);
  return (
    <View className="gap-1">
      <Pressable testID={id} accessibilityRole="button" onPress={() => setShown(!shown)} className="rounded-md border border-border bg-card px-3 py-2">
        <Text className="text-sm text-foreground">{options.find((option) => option.value === value)?.label ?? value}</Text>
      </Pressable>
      {shown ? (
        <View className="rounded-md border border-border bg-card py-1">
          {options.map((option) => (
            <Pressable key={option.value} testID={`${id}-option-${option.value}`} accessibilityRole="radio"
              accessibilityState={{ checked: option.value === value }} onPress={() => { setShown(false); onChange(option.value); }}
              className={`px-3 py-2 ${option.value === value ? 'bg-muted' : ''}`}>
              <Text className="text-sm text-foreground">{option.label}</Text>
            </Pressable>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function ClosureList({ closures, session, units, registerId, storeKey, store, currency, timezone, blind, active: open, view = 'list', actor, ownSession }: {
  closures: ClosureCollection | null; units: VendureMoneyUnits | null; session: Session | null; registerId: string;
  storeKey: string; store: string; currency: string; timezone: string; blind: boolean; active: boolean; view?: 'list' | 'table'; actor?: Actor;
  ownSession?: RegisterSession | null;
}) {
  const t = useAppT();
  const locale = useDateLocale();
  const [filter, setFilter] = useState('all');
  const [found, setFound] = useState<Closure[]>([]);
  const [remote, setRemote] = useState(NO_REMOTE);
  const names = useClosureRegisterNames(remote.registers, t);
  const [remoteError, setRemoteError] = useState(false);
  const [error, setError] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  // Another register's X report that could not print, and a counter that reads the closures again.
  const [xNotice, setXNotice] = useState<{ registerId: string; text: string | null; retry: boolean } | null>(null);
  const [reload, setReload] = useState(0);
  // The table view's filters (v2 10b): the period, at Today first, a cashier and a register; the list view keeps every closure of 92 days.
  const [period, setPeriod] = useState<{ preset: DatePreset | 'custom'; range: DayRange }>(() => ({ preset: 'today', range: presetRange('today', new Date(), timezone) }));
  const [cashier, setCashier] = useState('all');
  const [register, setRegister] = useState('all');
  const unitsRef = useRef(units);
  unitsRef.current = units;
  // Every register's closures from the server, once per open; a late answer after the dialog closed is dropped.
  useEffect(() => {
    setRemote(NO_REMOTE); setRemoteError(false);
    if (!open || !session) return;
    let cancelled = false;
    const controller = new AbortController();
    // No time limit: one read covers every register of the store and may rightly take longer.
    fetchChannelClosures(session, storeKey, unitsRef.current, controller.signal).then((answer) => { if (!cancelled) setRemote(answer); }, () => { if (!cancelled) setRemoteError(true); });
    return () => { cancelled = true; controller.abort(); };
  }, [open, session, storeKey, reload, units?.precision, units?.currency, units?.capabilities?.moneyUnits]);
  useEffect(() => {
    setFound([]);
    if (!open || !closures || !registerId) return;
    const subscription = watchFresh(closures, { selector: { register_id: registerId } }).subscribe(setFound);
    return () => subscription.unsubscribe();
  }, [closures, registerId, open]);

  const today = formatClosureDate(new Date().toISOString(), { timezone, locale }).date_ymd;
  const merged = mergeClosures(found, remote.closures);
  const filters: ClosureFilters | undefined = view === 'table' ? {
    from: period.range.from, to: period.range.to, registerId: register === 'all' ? null : register, cashier: cashier === 'all' ? null : cashier,
  } : undefined;
  // This till's own rows keep their testIDs; another register's carry its id, as numbers repeat across registers.
  const suffix = (row: { registerId: string; number: number }) => row.registerId === registerId ? `${row.number}` : `${row.registerId}-${row.number}`;
  const rows = closureHistoryRows(merged, { ownRegisterId: registerId, names, storeKey, currency, timezone, locale, today, blind, filters, t });
  const exportCsv = () => {
    setError('');
    try {
      const csv = closureHistoryCsv(merged, { ownRegisterId: registerId, names, storeKey, currency, timezone, today, store, filters, t });
      const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = closureCsvFileName(merged, { storeKey, timezone, locale, today, filters });
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  const printCopy = async (id: string) => {
    setError('');
    const closure = merged.find((row) => row.id === id);
    if (!closure) return;
    try {
      await printLines(t('vendurepos.print_title.z_report_copy', { number: closure.number }),
        zCopyLines(closure, { store, currency, timezone, locale, printedAt: new Date().toISOString() }, t));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };
  // Another register's X report from a fresh read of its live session; this device's prints from the drawer card.
  const printRemoteX = async (target: { registerId: string }) => {
    setError(''); setXNotice(null);
    if (!session) return;
    const answer = await remoteXReport(session, target.registerId, { units, store, currency, timezone, locale, blind, printedAt: new Date().toISOString(), t });
    if ('notice' in answer) { setXNotice({ registerId: target.registerId, text: answer.notice, retry: answer.retry }); if (answer.refresh) setReload((count) => count + 1); return; }
    try { await printRemoteXReport(answer, target.registerId, actor, t); } catch (e) { setError(e instanceof Error ? e.message : String(e)); return; }
  };
  const openRow = rows.find((row) => row.id === openId);
  const openClosure = merged.find((row) => row.id === openId);
  if (openRow && openClosure) return (
    <View testID="closure-detail" className="gap-2">
      <Text testID="closure-detail-title" className="font-semibold">{t('vendurepos.closure_history.detail_title', { register: openRow.register, number: openRow.number })}</Text>
      <ScrollView className="max-h-96">{zReportLines(openClosure, { store, currency, timezone, locale, printedAt: new Date().toISOString() }, t).map((line, at) => <Text key={at}>{line}</Text>)}</ScrollView>
      {error ? <Text testID="closure-history-print-error" className="text-destructive">{error}</Text> : null}
      <Button testID="closure-detail-print" variant="secondary" onPress={() => printCopy(openClosure.id)}><Text>{t('vendurepos.closure_history.print_again')}</Text></Button>
      <Button testID="closure-detail-back" variant="secondary" onPress={() => setOpenId(null)}><Text>{t('vendurepos.closure_history.back')}</Text></Button>
    </View>
  );
  // This till's own session is read locally (the server has it only once the outbox sends the open); left out, the server's is used.
  const own = ownSession === undefined ? undefined : ownSession && { status: ownSession.status, openedAt: ownSession.opened_at_gmt };
  // Open sessions are listed whatever the period and the cashier (Front desk, 2026-11-21); the register filter applies to them.
  const openRows = openSessionRows(remote.registers, { ownRegisterId: registerId, timezone, locale, own, t })
    .filter((row) => !filters?.registerId || row.registerId === filters.registerId);
  const openFloats = openRows.map((row) => row.registerId === registerId && ownSession ? ownSession.counted_float_minor : remote.floats[row.registerId]);
  const summary = closureSummary(merged, { open: openRows.length, openFloats, storeKey, currency, timezone, today, blind, filters, t });
  const tiles = [['discrepancy', t('vendurepos.closure_history.tile_discrepancy'), summary.discrepancy, t('vendurepos.closure_history.tile_discrepancy_note')],
    ['sessions', t('vendurepos.closure_history.tile_sessions'), summary.sessions, summary.sessionsNote],
    ['cash-at-open', t('vendurepos.closure_history.tile_cash_at_open'), summary.cashAtOpen, t('vendurepos.closure_history.tile_cash_at_open_note')],
    ['cash-activity', t('vendurepos.closure_history.tile_cash_activity'), summary.cashActivity, t('vendurepos.closure_history.tile_cash_activity_note')],
    ['cash-at-close', t('vendurepos.closure_history.tile_cash_at_close'), summary.cashAtClose, t('vendurepos.closure_history.tile_cash_at_close_note')]];
  // The closed rows by close day, in list order (newest first).
  const days = rows.reduce<{ day: string; label: string; rows: ClosureHistoryRow[] }[]>((groups, row) => {
    const last = groups[groups.length - 1];
    if (last?.day === row.day) last.rows.push(row); else groups.push({ day: row.day, label: row.dayLabel, rows: [row] });
    return groups;
  }, []);
  const table = view === 'table' ? (
    <View className="mb-4 gap-4">
      <View testID="closures-filters" className="flex-row flex-wrap items-start gap-2">
        <DateRangeMenu testID="closures-filter-period" value={period} onChange={setPeriod} timezone={timezone} />
        <FilterSelect id="closures-filter-cashier" value={cashier} onChange={setCashier}
          options={[{ value: 'all', label: t('vendurepos.closure_history.all_cashiers') }, ...closureCashiers(merged, { storeKey, timezone, today }).map((value) => ({ value, label: value }))]} />
        <FilterSelect id="closures-filter-register" value={register} onChange={setRegister}
          options={[{ value: 'all', label: t('vendurepos.closure_history.all_registers') }, { value: registerId, label: t('vendurepos.register_choice.this_device') },
            ...Object.entries(names).filter(([id]) => id !== registerId).map(([value, label]) => ({ value, label }))]} />
        {Platform.OS === 'web' && !blind && rows.length > 0 ? (
          <Button testID="closure-history-export" variant="secondary" className="ml-auto" onPress={exportCsv}><Text>{t('vendurepos.closure_history.export_csv')}</Text></Button>
        ) : null}
      </View>
      <View className="flex-row flex-wrap gap-4">
        {tiles.map(([id, label, value, note]) => (
          <View key={id} testID={`closures-tile-${id}`} className="min-w-32 flex-1 gap-1 rounded-md border border-border p-4">
            <Text className="text-sm text-muted-foreground">{label}</Text>
            <Text className="text-lg font-semibold">{value}</Text>
            <Text className="text-xs text-muted-foreground">{note}</Text>
          </View>
        ))}
      </View>
      <View className="rounded-md border border-border">
        <Tabs value={filter} onValueChange={setFilter}>
          <TabsList className="m-2 flex-row self-start">
            <TabsTrigger testID="closures-filter-all" value="all"><Text>{t('vendurepos.closure_history.filter_all')}</Text></TabsTrigger>
            <TabsTrigger testID="closures-filter-open" value="open"><Text>{t('vendurepos.closure_history.filter_open')}</Text></TabsTrigger>
            <TabsTrigger testID="closures-filter-closed" value="closed"><Text>{t('vendurepos.closure_history.filter_closed')}</Text></TabsTrigger>
          </TabsList>
        </Tabs>
        <View className="flex-row gap-2 border-b border-border px-4 py-2">
          {[t('vendurepos.closure_history.head_closure'), t('vendurepos.closure_history.head_expected'), t('vendurepos.closure_history.head_counted'), t('vendurepos.closure_history.head_result')].map((head, at) => (
            <Text key={head} className={`text-xs uppercase text-muted-foreground ${at === 0 ? 'flex-1' : CELL}`}>{head}</Text>
          ))}
          {!blind ? <View className={PRINT} /> : null}
        </View>
        {filter !== 'closed' ? openRows.map((row) => (
          <View key={row.registerId} testID={`closures-open-${row.registerId}`} className="flex-row items-center gap-2 border-b border-border px-4 py-3">
            <Text className="flex-1">{row.status === 'open'
              ? t('vendurepos.closure_history.open_since', { register: row.register, since: row.since })
              : t('vendurepos.closure_history.counting_since', { register: row.register, since: row.since })}</Text>
            {session && xReportOffered(row.registerId, { ownRegisterId: registerId, status: row.status, printable: remote.printable }) ? (
              <Button testID={`closures-open-print-x-${row.registerId}`} variant="secondary" accessibilityLabel={t('vendurepos.closure_history.print_x_label', { register: row.register })}
                onPress={() => printRemoteX(row)}><Text>{t('vendurepos.closure_history.print_x')}</Text></Button>
            ) : null}
          </View>
        )) : null}
        {filter !== 'closed' && xNotice?.text ? <Text testID="closures-open-notice" className="px-4 py-3">{xNotice.text}</Text> : null}
        {filter !== 'closed' && xNotice?.retry ? <Button testID="closures-open-retry" variant="secondary" className="mx-4 mb-3 self-start" onPress={() => printRemoteX(xNotice)}><Text>{t('vendurepos.closure_history.retry')}</Text></Button> : null}
        {filter === 'open' && openRows.length === 0 ? <Text testID="closures-open-empty" className="px-4 py-3">{t('vendurepos.closure_history.open_empty')}</Text> : null}
        {filter !== 'open' ? days.map((group) => (
          <View key={group.day} testID={`closures-day-${group.day}`}>
            <Text className="border-b border-border bg-muted px-4 py-2 text-sm font-medium">{group.label}</Text>
            {group.rows.map((row) => (
              <View key={row.id} className="flex-row items-center gap-2 border-b border-border px-4 py-3">
                <Pressable testID={`closure-history-open-${suffix(row)}`} disabled={blind} accessibilityRole="button" onPress={() => setOpenId(row.id)}
                  className="flex-1 flex-row gap-2">
                  <Text testID={`closure-history-row-${suffix(row)}`} className="flex-1">{t('vendurepos.closure_history.row', { register: row.register, number: row.number, closed: row.closedAt })}</Text>
                  {[row.expected, row.cashAtClose, row.variance].map((cell, at) => <Text key={at} className={CELL}>{cell}</Text>)}
                </Pressable>
                {!blind ? (
                  <Button testID={`closure-history-print-${suffix(row)}`} variant="secondary" className={PRINT}
                    accessibilityLabel={t('vendurepos.closure_history.print_again_label', { number: row.number })} onPress={() => printCopy(row.id)}><Text>{t('vendurepos.closure_history.print_again')}</Text></Button>
                ) : null}
              </View>
            ))}
          </View>
        )) : null}
        {filter === 'all' && rows.length === 0 ? <Text testID="closure-history-empty" className="px-4 py-3">{t('vendurepos.closure_history.empty_period')}</Text> : null}
      </View>
    </View>
  ) : null;
  return (
    <>
      {table ?? <ScrollView className="max-h-96">
        {rows.map((row) => (
          <View key={row.id}>
            <Pressable testID={`closure-history-open-${suffix(row)}`} disabled={blind} accessibilityRole="button" onPress={() => setOpenId(row.id)}>
              <Text testID={`closure-history-row-${suffix(row)}`}>
                {[t('vendurepos.closure_history.row', { register: row.register, number: row.number, closed: row.closedAt }),
                  row.salesTotal ? t('vendurepos.closure_history.list_sales', { amount: row.salesTotal }) : '',
                  row.cashAtOpen ? t('vendurepos.closure_history.list_cash_at_open', { amount: row.cashAtOpen }) : '',
                  row.cashAtClose ? t('vendurepos.closure_history.list_cash_at_close', { amount: row.cashAtClose }) : '',
                  row.variance].filter(Boolean).join(' · ')}
              </Text>
            </Pressable>
            {!blind ? (
              <Button testID={`closure-history-print-${suffix(row)}`} variant="secondary"
                accessibilityLabel={t('vendurepos.closure_history.print_again_label', { number: row.number })} onPress={() => printCopy(row.id)}>
                <Text>{t('vendurepos.closure_history.print_again')}</Text>
              </Button>
            ) : null}
          </View>
        ))}
        {rows.length === 0 ? <Text testID="closure-history-empty">{t('vendurepos.closure_history.empty_recent')}</Text> : null}
      </ScrollView>}
      {remoteError ? <Text testID="closure-history-remote-error">{t('vendurepos.closure_history.remote_error')}</Text> : null}
      {error ? <Text testID="closure-history-print-error" className="text-destructive">{error}</Text> : null}
      {view !== 'table' && Platform.OS === 'web' && !blind && rows.length > 0 ? (
        <Button testID="closure-history-export" variant="secondary" onPress={exportCsv}><Text>{t('vendurepos.closure_history.export_csv')}</Text></Button>
      ) : null}
    </>
  );
}

export function ClosureHistory({ closures, session, units, register, registerId, storeKey, store, currency, timezone, open, onOpenChange }: {
  closures: ClosureCollection | null; units: VendureMoneyUnits | null; session: Session | null; register: ReturnType<typeof useRegisterSession>; registerId: string | null | undefined;
  storeKey: string; store: string; currency: string; timezone: string; open: boolean; onOpenChange: (open: boolean) => void;
}) {
  const t = useAppT();
  if (!closures || !registerId || !register.lastClosure) return null;
  return (
    <>
      <Button testID="closure-history-open" variant="secondary" onPress={() => onOpenChange(true)}><Text>{t('vendurepos.closure_history.open_button')}</Text></Button>
      {open ? (
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent testID="closure-history">
            <DialogTitle>{t('vendurepos.closure_history.title')}</DialogTitle>
            <ClosureList units={units} closures={closures} session={session} registerId={registerId} storeKey={storeKey} store={store} currency={currency} timezone={timezone} blind={register.blind} active={open} ownSession={register.session} />
            <Button testID="closure-history-close" onPress={() => onOpenChange(false)}><Text>{t('vendurepos.closure_history.close')}</Text></Button>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  );
}
