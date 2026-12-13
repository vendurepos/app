import { useState } from 'react';
import { Pressable, Text, useWindowDimensions, View } from 'react-native';
import { Card, ToggleGroup, ToggleGroupItem, type SalesFilters } from '@tallyui/components';
import { formatMoney } from '@tallyui/core';
import type { SalesFigures } from '@tallyui/pos';
import type { Spread } from './store-sales';
import { compareLabel, isOneDay, runningTotal } from './till-reports';
import { useAppT } from './use-app-t';

const signed = (diff: number, format: (n: number) => string) =>
  diff === 0 ? '±0' : `${diff > 0 ? '+' : '−'}${format(Math.abs(diff))}`;

export function TillSalesHero({ figures, filters, onFiltersChange, currency, hourly, spread }: {
  figures: SalesFigures; filters: SalesFilters; onFiltersChange(next: SalesFilters): void; currency: string;
  hourly: { hours: number[]; compareHours: number[] } | null;
  // null in store mode (8.1f): the route has no per-order totals, so the median and largest tiles are not shown.
  spread: Spread | null;
}) {
  const t = useAppT();
  const [shape, setShape] = useState<'bars' | 'running'>('bars');
  const wide = useWindowDimensions().width >= 640;
  const money = (minor: number) => formatMoney({ amount: minor, currency }) ?? '';
  const { totals, series } = figures;
  const before = figures.comparison && figures.comparison.totals.orderCount > 0 ? figures.comparison.totals : undefined;
  const label = compareLabel(filters, t);
  const grossDiff = before ? totals.grossMinor - before.grossMinor : 0;
  const pct = before && before.grossMinor !== 0 ? Math.round((grossDiff / before.grossMinor) * 1000) / 10 : undefined;
  const companions = [
    { id: 'orders', name: t('vendurepos.till_sales_hero.orders'), value: totals.orderCount, prev: before?.orderCount, format: String },
    { id: 'average', name: t('vendurepos.till_sales_hero.average'), value: totals.averageMinor, prev: before?.averageMinor, format: money },
    ...(spread ? [
      { id: 'median', name: t('vendurepos.till_sales_hero.median'), value: spread.current.medianMinor, prev: before ? spread.comparison?.medianMinor : undefined, format: money },
      { id: 'largest', name: t('vendurepos.till_sales_hero.largest'), value: spread.current.largestMinor, prev: before ? spread.comparison?.largestMinor : undefined, format: money },
    ] : []),
    { id: 'items', name: t('vendurepos.till_sales_hero.items'), value: totals.items, prev: before?.items, format: String },
  ];
  const barValues = hourly ? hourly.hours : series.map((point) => point.grossMinor);
  const barCompareValues = hourly ? hourly.compareHours : (figures.comparison?.series ?? []).map((point) => point.grossMinor);
  const values = shape === 'running' ? runningTotal(barValues) : barValues;
  const compareValues = shape === 'running' ? runningTotal(barCompareValues) : barCompareValues;
  const max = Math.max(0, ...values, ...compareValues);
  const height = (gross: number) => `${max > 0 ? (Math.max(0, gross) / max) * 100 : 0}%` as const;
  const mode = hourly ? 'hour' : 'day';
  const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' });
  return (
    <Card testID="sales-hero" className="gap-4 p-4">
      <View className={wide ? 'flex-row items-start gap-8' : 'gap-4'}>
        <View className="gap-0.5">
          <Text testID="hero-total" className="text-4xl font-bold text-foreground">{money(totals.grossMinor)}</Text>
          {pct !== undefined && <Text testID="hero-delta" className={`text-sm ${pct === 0 ? 'text-muted-foreground' : pct > 0 ? 'text-success' : 'text-destructive'}`}>
            {pct === 0 ? '±0%' : signed(pct, (n) => `${n.toFixed(1)}%`)} {label}
          </Text>}
        </View>
        <View className="flex-row flex-wrap gap-6">
          {companions.map(({ id, name, value, prev, format }) => (
            <View key={id} className="gap-0.5">
              <Text className="text-xs text-muted-foreground">{name}</Text>
              <Text testID={`hero-${id}`} className="text-lg font-semibold text-foreground">{format(value)}</Text>
              {prev !== undefined && <Text testID={`hero-${id}-delta`} className={`text-sm ${value === prev ? 'text-muted-foreground' : value > prev ? 'text-success' : 'text-destructive'}`}>
                {signed(value - prev, format)}
              </Text>}
            </View>
          ))}
        </View>
      </View>
      <View className="flex-row flex-wrap items-center justify-between gap-2">
        <Pressable testID="hero-compare" accessibilityRole="button" disabled={!isOneDay(filters)}
          onPress={() => onFiltersChange({ ...filters, compare: filters.compare === 'previous' ? 'week' : 'previous' })}
          className="self-start rounded-md border border-border px-3 py-1">
          <Text className="text-sm text-muted-foreground">⇄ {label}</Text>
        </Pressable>
        <ToggleGroup type="single" accessibilityLabel={t('vendurepos.till_sales_hero.chart')} value={shape} onValueChange={(value) => { if (value === 'bars' || value === 'running') setShape(value); }}>
          <ToggleGroupItem value="bars" testID="hero-shape-bars" className={shape === 'bars' ? 'bg-secondary' : undefined}>
            <Text>{hourly ? t('vendurepos.till_sales_hero.by_hour') : t('vendurepos.till_sales_hero.by_day')}</Text>
          </ToggleGroupItem>
          <ToggleGroupItem value="running" testID="hero-shape-running" className={shape === 'running' ? 'bg-secondary' : undefined}>
            <Text>{t('vendurepos.till_sales_hero.running_total')}</Text>
          </ToggleGroupItem>
        </ToggleGroup>
      </View>
      <View testID="hero-chart" className="w-full">
        <View className="h-40 flex-row items-end border-b border-border">
          {values.map((gross, i) => (
            <View key={i} className="flex-1 h-full flex-row items-end justify-center">
              <View testID={`hero-${mode}-compare-${i}`} className="flex-1 rounded-sm bg-muted-foreground opacity-30"
                style={{ height: height(compareValues[i] ?? 0), maxWidth: 24 }} />
              <View testID={`hero-${mode}-bar-${i}`} className="flex-1 bg-primary rounded-sm" style={{ height: height(gross), maxWidth: 24 }} />
            </View>
          ))}
        </View>
        {hourly ? <View testID="hero-hour-labels" className="flex-row">
          {[0, 3, 6, 9, 12, 15, 18, 21].map((hour) => <Text key={hour} className="flex-1 text-left text-xs text-muted-foreground">{`${String(hour).padStart(2, '0')}:00`}</Text>)}
        </View> : <View className="flex-row">
          {series.map((point, i) => <Text key={point.day} className="flex-1 text-center text-xs text-muted-foreground">
            {series.length <= 7 || i % Math.ceil(series.length / 7) === 0 || i === series.length - 1 ? date.format(new Date(`${point.day}T00:00:00Z`)) : ''}
          </Text>)}
        </View>}
      </View>
    </Card>
  );
}
