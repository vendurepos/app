import { useState, type JSX } from 'react';
import { View } from 'react-native';
import {
  Card, CardContent, CardHeader, CardTitle, ChevronDownIcon, HStack, IconButton, SettingsRow, Switch, Text, ToggleGroup, ToggleGroupItem, VStack,
} from '@tallyui/components';
import { loadCartSide, saveCartSide } from './cart-side-setting';
import { CART_COLUMN_ORDER, cartColumnShown, loadCartColumns, moveCartColumn, saveCartColumns } from './cart-columns-setting';
import { loadCartSort, saveCartSort } from './cart-sort-setting';
import { useAppT } from './use-app-t';

/** Settings › General: v2's Cart settings Panel position, Sort items and Columns (CHECKLIST 9.10). */
export function CartSideSettings(): JSX.Element {
  const t = useAppT();
  const [side, setSide] = useState(() => loadCartSide());
  const [columns, setColumns] = useState(() => loadCartColumns());
  const [sort, setSort] = useState(() => loadCartSort());
  const shown = cartColumnShown(columns);
  return (
    <Card className="w-full max-w-[420px]">
      <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_cart.title')}</CardTitle></CardHeader>
      <CardContent>
        <VStack space="lg">
          <Text>{t('vendurepos.settings_cart.side_help')}</Text>
          <ToggleGroup type="single" accessibilityLabel={t('vendurepos.settings_cart.side')} testID="cart-side" value={side} onValueChange={(value) => {
            if (value !== 'left' && value !== 'right') return;
            saveCartSide(value);
            setSide(value);
          }}>
            {(['left', 'right'] as const).map((item) => (
              <ToggleGroupItem key={item} value={item} testID={`cart-side-${item}`} className={item === side ? 'flex-1 bg-secondary' : 'flex-1'}>
                <Text>{item === 'left' ? t('vendurepos.settings_cart.side_left') : t('vendurepos.settings_cart.side_right')}</Text>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Text className="font-semibold">{t('vendurepos.settings_cart.sort')}</Text>
          <ToggleGroup type="single" accessibilityLabel={t('vendurepos.settings_cart.sort')} testID="cart-sort" value={sort} onValueChange={(value) => {
            if (value !== 'newest' && value !== 'oldest') return;
            saveCartSort(value);
            setSort(value);
          }}>
            {(['newest', 'oldest'] as const).map((item) => (
              <ToggleGroupItem key={item} value={item} testID={`cart-sort-${item}`} className={item === sort ? 'flex-1 bg-secondary' : 'flex-1'}>
                <Text>{item === 'newest' ? t('vendurepos.settings_cart.sort_newest') : t('vendurepos.settings_cart.sort_oldest')}</Text>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Text>{t('vendurepos.settings_cart.sort_help')}</Text>
          <Text className="font-semibold">{t('vendurepos.settings_cart.columns')}</Text>
          <Text>{t('vendurepos.settings_cart.columns_help')}</Text>
          <VStack space="none">
            {(columns.order ?? CART_COLUMN_ORDER).flatMap((id, at, order) => ([
              ['quantity', 'show', t('vendurepos.settings_cart.column_quantity'), shown.quantity, false],
              ['quantity', 'split', t('vendurepos.settings_cart.column_quantity_split'), shown.quantitySplit, !shown.quantity],
              ['image', 'show', t('vendurepos.settings_cart.column_image'), shown.image, false],
              ['name', 'show', t('vendurepos.settings_cart.column_name'), shown.name, false],
              ['name', 'sku', t('vendurepos.settings_cart.column_name_sku'), shown.nameSku, !shown.name],
              ['sku', 'show', t('vendurepos.settings_cart.column_sku'), shown.sku, false],
              ['price', 'show', t('vendurepos.settings_cart.column_price'), shown.price, false],
              ['total', 'show', t('vendurepos.settings_cart.column_total'), shown.total, false],
            ] as const).filter(([column]) => column === id).map(([column, field, label, checked, disabled]) => (
              <SettingsRow key={`${column}-${field}`} label={label} className={field === 'show' ? undefined : 'pl-6'}
                action={<HStack space="xs" className="items-center">
                  {field === 'show' && ([[-1, 'up', at === 0], [1, 'down', at === order.length - 1]] as const).map(([by, way, edge]) => (
                    // v2 04l's Move up / Move down: TallyUI's own CartColumnsForm turns its chevron the same way.
                    <IconButton key={way} testID={`cart-column-${column}-${way}`} variant="ghost" size="sm" disabled={edge}
                      accessibilityLabel={way === 'up' ? t('vendurepos.settings_cart.move_up', { label }) : t('vendurepos.settings_cart.move_down', { label })} onPress={() => {
                        const next = moveCartColumn(columns, column, by);
                        saveCartColumns(next);
                        setColumns(next);
                      }}>
                      <View style={way === 'up' ? { transform: [{ rotate: '180deg' }] } : undefined}><ChevronDownIcon size={18} /></View>
                    </IconButton>
                  ))}
                  <Switch testID={`cart-column-${column}${field === 'show' ? '' : `-${field}`}`} accessibilityLabel={label}
                    checked={checked} disabled={disabled} onCheckedChange={(on) => {
                      const next = { ...columns, [column]: { ...columns[column], [field]: on } };
                      saveCartColumns(next);
                      setColumns(next);
                    }} />
                </HStack>} />
            )))}
          </VStack>
        </VStack>
      </CardContent>
    </Card>
  );
}
