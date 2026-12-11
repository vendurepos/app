import { useState, type JSX } from 'react';
import {
  Card, CardContent, CardHeader, CardTitle, CatalogueSettingsForm, SettingsRow, Switch, Text, ToggleGroup, ToggleGroupItem, VStack,
} from '@tallyui/components';
import { loadShowOutOfStock, saveShowOutOfStock } from './show-out-of-stock-setting';
import { loadTileSize, saveTileSize } from './tile-size-setting';
import { loadTileFields, saveTileFields } from './tile-fields-setting';
import { loadTableColumns, saveTableColumns } from './table-columns-setting';
import { loadProductSortOption, saveProductSortOption, PRODUCT_SORT_OPTIONS, type ProductSortOption } from './product-sort-setting';
import { loadCategoryBrowse, loadVariationsStyle, saveCategoryBrowse, saveVariationsStyle, CATEGORY_BROWSE_OPTIONS, VARIATIONS_STYLE_OPTIONS, type CategoryBrowse, type VariationsStyle } from './catalogue-browse-setting';
import { useAppT } from './use-app-t';

/** Settings › Products: the tile size, tile fields and the table columns (TallyUI's CatalogueSettingsForm), whether out-of-stock products show, the sort, Browse by and Variations, for this till. */
export function TileSizeSettings(): JSX.Element {
  const t = useAppT();
  const sortLabels: Record<ProductSortOption, string> = { 'name-asc': t('vendurepos.settings_products.sort_name_asc'), 'price-asc': t('vendurepos.settings_products.sort_price_asc'), 'price-desc': t('vendurepos.settings_products.sort_price_desc'), 'stock-desc': t('vendurepos.settings_products.sort_stock_desc') };
  const browseLabels: Record<CategoryBrowse, string> = { tiles: t('vendurepos.settings_products.browse_tiles'), chips: t('vendurepos.settings_products.browse_chips') };
  const variationsLabels: Record<VariationsStyle, string> = { drill: t('vendurepos.settings_products.variations_drill'), popover: t('vendurepos.settings_products.variations_popover'), list: t('vendurepos.settings_products.variations_list') };
  const [tileSize, setTileSize] = useState(() => loadTileSize());
  const [tileFields, setTileFields] = useState(() => loadTileFields());
  const [tableColumns, setTableColumns] = useState(() => loadTableColumns());
  const [showOutOfStock, setShowOutOfStock] = useState(() => loadShowOutOfStock());
  const [sortOption, setSortOption] = useState(() => loadProductSortOption());
  const [categoryBrowse, setCategoryBrowse] = useState(() => loadCategoryBrowse());
  const [variationsStyle, setVariationsStyle] = useState(() => loadVariationsStyle());
  return (
    <Card className="w-full max-w-[420px]">
      <CardHeader><CardTitle aria-level={2}>{t('vendurepos.settings_products.title')}</CardTitle></CardHeader>
      <CardContent>
        <VStack space="lg">
          <CatalogueSettingsForm gridColumns={tileSize} onGridColumnsChange={(size) => { saveTileSize(size); setTileSize(size); }}
            tileFields={tileFields} onTileFieldsChange={(next) => { saveTileFields(next); setTileFields(next); }}
            tableColumns={tableColumns} onTableColumnsChange={(next) => { saveTableColumns(next); setTableColumns(next); }} />
          <SettingsRow label={t('vendurepos.settings_products.out_of_stock')} description={t('vendurepos.settings_products.out_of_stock_help')}
            action={<Switch testID="show-out-of-stock-toggle" accessibilityLabel={t('vendurepos.settings_products.out_of_stock')} checked={showOutOfStock}
              onCheckedChange={(on) => { saveShowOutOfStock(on); setShowOutOfStock(on); }} />} />
          <Text>{t('vendurepos.settings_products.sort_help')}</Text>
          <ToggleGroup type="single" className="flex-wrap justify-start" accessibilityLabel={t('vendurepos.settings_products.sort')} testID="product-sort"
            value={sortOption} onValueChange={(value) => {
              if (value === '') return;
              const found = PRODUCT_SORT_OPTIONS.find((option) => option.value === value)!;
              saveProductSortOption(found.value);
              setSortOption(found.value);
            }}>
            {PRODUCT_SORT_OPTIONS.map((item) => (
              <ToggleGroupItem key={item.value} value={item.value} testID={`product-sort-${item.value}`}
                className={item.value === sortOption ? 'bg-secondary' : undefined}
                accessibilityLabel={sortLabels[item.value]}>
                <Text>{sortLabels[item.value]}</Text>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Text>{t('vendurepos.settings_products.browse_help')}</Text>
          <ToggleGroup type="single" className="flex-wrap justify-start" accessibilityLabel={t('vendurepos.settings_products.browse')} testID="category-browse-setting"
            value={categoryBrowse} onValueChange={(value) => {
              const found = CATEGORY_BROWSE_OPTIONS.find((option) => option.value === value);
              if (found) { saveCategoryBrowse(found.value); setCategoryBrowse(found.value); }
            }}>
            {CATEGORY_BROWSE_OPTIONS.map((item) => (
              <ToggleGroupItem key={item.value} value={item.value} testID={`category-browse-setting-${item.value}`}
                className={item.value === categoryBrowse ? 'bg-secondary' : undefined} accessibilityLabel={browseLabels[item.value]}>
                <Text>{browseLabels[item.value]}</Text>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
          <Text>{t('vendurepos.settings_products.variations_help')}</Text>
          <ToggleGroup type="single" className="flex-wrap justify-start" accessibilityLabel={t('vendurepos.settings_products.variations')} testID="variations-setting"
            value={variationsStyle} onValueChange={(value) => {
              const found = VARIATIONS_STYLE_OPTIONS.find((option) => option.value === value);
              if (found) { saveVariationsStyle(found.value); setVariationsStyle(found.value); }
            }}>
            {VARIATIONS_STYLE_OPTIONS.map((item) => (
              <ToggleGroupItem key={item.value} value={item.value} testID={`variations-setting-${item.value}`}
                className={item.value === variationsStyle ? 'bg-secondary' : undefined} accessibilityLabel={variationsLabels[item.value]}>
                <Text>{variationsLabels[item.value]}</Text>
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </VStack>
      </CardContent>
    </Card>
  );
}
