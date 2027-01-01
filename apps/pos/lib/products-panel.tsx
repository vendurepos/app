import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { Image, Pressable, ScrollView, View } from 'react-native';
import { Button, CategoryNav, ChevronRightIcon, DEFAULT_PRODUCT_FILTERS, HStack, IconButton, Input, InputField, ProductEditSheet, ProductFilterBar, ProductTable, SearchInput, Switch, Text, VStack, XIcon, type ProductFilterChip, type ProductTableColumn } from '@tallyui/components';
import { currencySymbol, type ProductEdit as ConnectorProductEdit, type ProductEditTarget, type ProductTraits } from '@tallyui/core';
import { useProductEdit, type ProductSort } from '@tallyui/pos';
import { filterProductRows, groupProductRows, productCategories, productRows, productRowSortValue, sortProductRows, stockStatusText, type PanelRow, type ProductRow, type ProductRowFilters } from './product-rows';
import { useAppT } from './use-app-t';
import { productFacets, usePublicFacetIds } from './product-facets';
import { refreshCatalogue } from './catalogue';
import { FolderIcon, ProductsIcon, RefreshIcon, StoreIcon } from './nav-icons';
import { sessionContext, type Session } from './session';
import { afterHeldKeys } from './use-wedge-scanner';
import { checkStockEdit, productEditCashier, productEditSheetAllowed, productEditTarget, productEditText, productLevelTarget, refreshingProductEdit, saveStock, saveVariantUpdate, useCatalogueEditable, useProductEditAdvertised, useProductEditSelection, variantUpdateInput, type ProductEdit, type ProductEditError } from './product-edit';

// Rows shown at a time, as the Customers panel's page.
const PAGE_SIZE = 25;
const FILTER_CHIPS = ['inStock', 'category'] as const;
// v2's Products pill glyphs (08-products-wcpos): the shop on In Stock, the folder on Category.
const productChipIcon = (chip: ProductFilterChip) => (chip === 'inStock' ? <StoreIcon /> : chip === 'category' ? <FolderIcon /> : null);
const ALL_CATEGORIES = 'all';

// Draw a picked pill as ProductFilterBar's on chip with v2's folder glyph: FilterChip takes no icon in TallyUI 6.17.0 (#762).
function PickedPill({ label, iconTestID, onClear }: { label: string; iconTestID: string; onClear: () => void }): JSX.Element {
  return <Pressable role="button" aria-pressed onPress={onClear}
    className="min-h-11 flex-row items-center gap-1.5 rounded-full border border-primary/30 bg-primary/10 px-3">
    <View testID={iconTestID} className="text-primary" aria-hidden importantForAccessibility="no-hide-descendants"><FolderIcon className="text-primary" /></View>
    <Text className="text-sm text-primary">{label}</Text>
    <View className="text-primary"><XIcon size={14} className="text-primary" /></View>
  </Pressable>;
}

function EditField({ testID, label, value, prefix, keyboardType, disabled, onSave }: {
  testID: string; label: string; value: string; prefix?: string; keyboardType: 'decimal-pad' | 'number-pad'; disabled?: boolean; onSave(text: string): Promise<boolean>;
}): JSX.Element {
  const [draft, setDraft] = useState<string | null>(null);
  // The newest draft: a digit the scanner held goes in after the blur, so the blur's own render has not seen it (#1244).
  const newest = useRef<string | null>(null);
  const sent = useRef<string | null>(null);
  function change(text: string | null) { newest.current = text; setDraft(text); }
  useEffect(() => { change(null); sent.current = null; }, [value]);
  function commit() {
    const text = newest.current;
    if (text === null || text === value || text === sent.current) return;
    sent.current = text;
    void onSave(text).then(saved => { if (!saved) { sent.current = null; change(null); } });
  }
  return <Input disabled={disabled} className="h-9 w-24">
    {prefix ? <Input.Left><Text className="mr-1 text-sm text-muted-foreground">{prefix}</Text></Input.Left> : null}
    {/* min-w-0: a web <input> has an intrinsic ~20ch width and will not shrink into the 96 px box without it. */}
    <InputField testID={testID} accessibilityLabel={label} value={draft ?? value} onChangeText={change}
      onBlur={() => afterHeldKeys(commit)} onSubmitEditing={commit} keyboardType={keyboardType} className="min-w-0 text-right" />
  </Input>;
}

export function ProductsPanel({ products, traits, currency, session, searchText, productEdit }: { products: any[]; traits: ProductTraits; currency: string; session: Session; searchText?: (doc: any) => ReadonlyArray<string | number | null | undefined>; productEdit?: ConnectorProductEdit }): JSX.Element {
  const t = useAppT();
  const { editable, priceEditable } = useCatalogueEditable(session, currency);
  const advertised = useProductEditAdvertised(session);
  const context = useMemo(() => sessionContext(session), [session]);
  const cashier = useMemo(() => productEditCashier(session, productEditSheetAllowed({ editable, priceEditable }, advertised)), [session, editable, priceEditable, advertised]);
  const refreshing = useMemo(() => productEdit && refreshingProductEdit(productEdit, refreshCatalogue), [productEdit]);
  const [selection, setSelection] = useProductEditSelection<{ productId: string; doc: unknown; target: ProductEditTarget }>(Boolean(refreshing && cashier));
  // The re-pulled catalogue's document for the open product, so the sheet's title and JSON follow a save; the captured one if it left the list.
  const sheetDoc: unknown = selection ? products.find(product => product.id === selection.productId) ?? selection.doc : null;
  const targetOf = useCallback((doc: unknown) => (selection && doc === sheetDoc ? selection.target : null), [selection, sheetDoc]);
  const edit = useProductEdit({ productEdit: refreshing, context, cashier, targetOf });
  const openEdit = useCallback((row: PanelRow, target?: ProductEditTarget) => {
    const productId = row.group?.productId ?? row.productId;
    const doc = products.find(product => product.id === productId);
    if (!doc) return;
    setSelection({ productId, doc, target: target ?? productEditTarget(row, doc) });
  }, [products, setSelection]);
  const [error, setError] = useState<ProductEditError | null>(null);
  const save = useCallback(async (row: ProductRow, edit: ProductEdit): Promise<boolean> => {
    let input = variantUpdateInput(row.id, edit, currency);
    if (input && edit.field === 'stock') {
      const routed = await saveStock(sessionContext(session), row.id, row.stockText, edit.text);
      if (routed !== false) { setError(routed); if (routed === null || routed === 'stock_changed' || routed === 'unknown') refreshCatalogue(); return routed === null; }
      const checked = await checkStockEdit(sessionContext(session), row.id, edit, row.stockText);
      if (typeof checked === 'string') { setError(checked); if (checked === 'stock_changed') refreshCatalogue(); return false; }
      input = checked;
    }
    if (!input) { setError(edit.field === 'price' ? 'price_invalid' : 'stock_invalid'); return false; }
    const failure = await saveVariantUpdate(sessionContext(session), input); setError(failure);
    if (failure === 'unknown') refreshCatalogue();
    if (failure) return false;
    refreshCatalogue(); return true;
  }, [currency, session]);
  // The products whose "N variations" group is open (10.2j): kept across search, filters and sort, empty when the panel opens.
  const [open, setOpen] = useState<Set<string>>(() => new Set());
  const toggle = useCallback((productId: string) => setOpen(prev => {
    const next = new Set(prev);
    if (!next.delete(productId)) next.add(productId);
    return next;
  }), []);
  const COLUMNS = useMemo<ProductTableColumn<PanelRow>[]>(() => [
    { id: 'image', header: t('vendurepos.products.col_image'), hideHeader: true, flex: 0.6, render: row => row.imageUrl ?
      <Image source={{ uri: row.imageUrl }} testID={`product-image-${row.id}`} accessibilityLabel={row.name}
        resizeMode="cover" className="h-10 w-10 rounded" /> : <View testID={`product-image-${row.id}`} className="h-10 w-10 rounded bg-muted" /> },
    { id: 'name', header: t('vendurepos.products.col_name'), flex: 2.5, sortValue: row => productRowSortValue(row, 'name'), render: row => row.group ? <VStack className="items-start gap-0.5">
      <Text>{row.name}</Text>
      {/* v2's per-attribute lines (10.2m); v2's values are filter links, ours are plain text since they do nothing. */}
      {row.optionSummary.length ? <VStack testID={`product-options-${row.group.productId}`}>
        {row.optionSummary.map(option => <Text key={option.name} className="text-xs text-muted-foreground">{`${option.name}: ${option.values.join(', ')}`}</Text>)}
      </VStack> : null}
      <Pressable testID={`product-variations-${row.group.productId}`} accessibilityRole="button" aria-expanded={row.group.open}
        accessibilityLabel={t('vendurepos.products.show_variations', { name: row.name })} onPress={() => toggle(row.group!.productId)}>
        <Text className="text-sm text-primary">{`${t('vendurepos.products.variations', { count: row.group.count })} ${row.group.open ? '⌄' : '›'}`}</Text>
      </Pressable>
    </VStack> : <Text className={row.childOf ? 'pl-6' : undefined}>{row.name}</Text> },
    { id: 'sku', header: t('vendurepos.products.col_sku'), sortValue: row => productRowSortValue(row, 'sku'), render: row => <Text>{row.sku}</Text> },
    { id: 'stock', header: t('vendurepos.products.col_stock'), align: 'center', flex: 1, sortValue: row => productRowSortValue(row, 'stock'), render: row => editable && !row.group ? <VStack className="items-center gap-1">
      <EditField testID={`product-stock-${row.id}`} label={t('vendurepos.products.stock_of', { name: row.name })} value={row.stockText} keyboardType="number-pad"
        disabled={!row.managed || !row.stockTarget}
        onSave={text => row.stockTarget ? save(row, { field: 'stock', text, target: row.stockTarget }) : Promise.resolve(false)} />
      <HStack className="items-center gap-1"><Switch size="sm" testID={`product-manage-${row.id}`} accessibilityLabel={t('vendurepos.products.manage_stock_of', { name: row.name })}
        checked={row.managed} onCheckedChange={on => { void save(row, { field: 'manage', on }); }} />
        <Text className="text-xs text-muted-foreground">{t('vendurepos.products.manage')}</Text></HStack>
    </VStack> : <Text>{row.stock}</Text> },
    { id: 'stockStatus', header: t('vendurepos.products.col_stock_status'), flex: 1.2, render: row => <HStack className="items-center gap-2">
      {row.stockStatus !== 'unknown' ? <View className={`h-2 w-2 rounded-full ${row.stockStatus === 'in_stock' ? 'bg-green-600' : row.stockStatus === 'out_of_stock' ? 'bg-destructive' : 'bg-amber-500'}`} /> : null}
      <Text testID={`product-stock-status-${row.id}`}>{stockStatusText(row.stockStatus, t)}</Text>
    </HStack> },
    { id: 'categories', header: t('vendurepos.products.col_categories'), flex: 1.5, render: row => <Text numberOfLines={1} testID={`product-categories-${row.id}`}>{row.categories}</Text> },
    // Price 1.5, taken from Name: at 960 px a group's range ("€8.99 – €29.99") stays on one line (CHECKLIST 10.2l; v2's 08 wraps it, one line is our call).
    { id: 'price', header: t('vendurepos.products.col_price'), align: 'right', flex: 1.5, sortValue: row => productRowSortValue(row, 'price'), render: row => priceEditable && !row.group ?
      <EditField testID={`product-price-${row.id}`} label={t('vendurepos.products.price_of', { name: row.name })} prefix={currencySymbol(currency)} value={row.priceText}
        keyboardType="decimal-pad" onSave={text => save(row, { field: 'price', text })} /> : <Text testID={row.group ? `product-price-range-${row.group.productId}` : undefined}>{row.price}</Text> },
    ...(edit ? [{ id: 'edit', header: t('vendurepos.products.col_edit'), hideHeader: true, flex: 0.5, align: 'right' as const, render: (row: PanelRow) => {
      const doc = products.find(product => product.id === (row.group?.productId ?? row.productId));
      const target = doc && productLevelTarget(row, doc);
      const chevron = <IconButton testID={`product-edit-${row.id}`} variant="ghost" size="sm" accessibilityLabel={t('vendurepos.products.edit_of', { name: row.name })}
        onPress={() => openEdit(row)}><ChevronRightIcon /></IconButton>;
      return target ? <HStack className="items-center justify-end">
        <IconButton testID={`product-edit-product-${row.id}`} variant="ghost" size="sm" accessibilityLabel={t('vendurepos.products.edit_product_of', { name: row.productName })}
          onPress={() => openEdit(row, target)}><ProductsIcon /></IconButton>
        {chevron}
      </HStack> : chevron;
    } }] : []),
  ], [editable, priceEditable, save, currency, toggle, t, edit, openEdit, products]);
  const [search, setSearch] = useState('');
  const [limit, setLimit] = useState(PAGE_SIZE);
  const [sort, setSort] = useState<ProductSort | null>(null);
  // v2's Products screen lists out-of-stock products, unlike the till, whose In Stock starts on.
  const [filters, setFilters] = useState<ProductRowFilters>({ inStock: false, categoryId: null, facets: {} });
  const [categoryOpen, setCategoryOpen] = useState(false);
  const threshold = session.stock.outOfStockThreshold;
  const rows = useMemo(() => productRows(products, search, traits, currency, threshold, searchText), [products, search, traits, currency, threshold, searchText]);
  const categories = useMemo(() => productCategories(products, traits), [products, traits]);
  const shownFacets = usePublicFacetIds(session);
  const facets = useMemo(() => productFacets(products, shownFacets), [products, shownFacets]);
  const [facetOpen, setFacetOpen] = useState<string | null>(null);
  const openFacet = facets.find(facet => facet.id === facetOpen);
  const filtered = useMemo(() => filterProductRows(rows, filters), [rows, filters]);
  const sorted = useMemo(() => sortProductRows(filtered, sort), [filtered, sort]);
  const { shown, shownTop, totalTop } = useMemo(() => groupProductRows(sorted, open, limit), [sorted, open, limit]);
  return (
    <VStack testID="products-panel" className="flex-1">
      <HStack dataSet={{ print: 'hide' }} className="items-center border-b border-border px-4 py-2">
        <View className="min-w-[200px] flex-1">
          <SearchInput testID="products-search" value={search} onChangeText={value => { setSearch(value); setLimit(PAGE_SIZE); }} placeholder={t('vendurepos.products.search_placeholder')} />
        </View>
      </HStack>
      <HStack dataSet={{ print: 'hide' }} className="items-center gap-2 border-b border-border px-4 py-2" testID="products-filters">
        {/* !grow-0: TallyUI's bar is a growing ScrollView, and RN-web's own flexGrow class outranks a plain grow-0; without it the facet pills start mid-row. */}
        <ProductFilterBar className="!grow-0" value={{ ...DEFAULT_PRODUCT_FILTERS, inStock: filters.inStock }} chips={FILTER_CHIPS}
          chipIcon={productChipIcon}
          onChange={next => { setFilters(f => ({ ...f, inStock: next.inStock })); setLimit(PAGE_SIZE); }}
          onTermPress={() => { setFacetOpen(null); setCategoryOpen(open => !open); }} />
        {filters.categoryId ? <View testID="products-category-chip">
          <PickedPill label={categories.find(category => category.id === filters.categoryId)?.name ?? t('vendurepos.products.category')} iconTestID="products-category-chip-icon"
            onClear={() => { setFilters(f => ({ ...f, categoryId: null })); setLimit(PAGE_SIZE); }} />
        </View> : null}
        {/* Many facets scroll sideways; the row never wraps the panel taller (Front desk ruling, 2026-11-21). */}
        {facets.length ? <ScrollView horizontal testID="products-facet-pills" className="flex-1" contentContainerClassName="items-center gap-2"
          showsHorizontalScrollIndicator={false}>
          {facets.map(facet => {
            const value = facet.values.find(v => v.id === filters.facets?.[facet.id]);
            return <View key={facet.id} testID={`products-facet-${facet.id}`}>
              {value ? <PickedPill label={`${facet.name}: ${value.name}`} iconTestID={`products-facet-icon-${facet.id}`} onClear={() => {
                setFilters(f => ({ ...f, facets: Object.fromEntries(Object.entries(f.facets ?? {}).filter(([id]) => id !== facet.id)) }));
                setLimit(PAGE_SIZE);
              }} /> :
                // Match ProductFilterBar's Category chip, including v2's folder glyph on the Tags and Brands pills (TallyUI exports no single chip).
                <Pressable role="button" aria-pressed={false}
                  onPress={() => { setCategoryOpen(false); setFacetOpen(open => open === facet.id ? null : facet.id); }}
                  className="min-h-11 flex-row items-center gap-1.5 rounded-full border border-border bg-card px-3">
                  <View testID={`products-facet-icon-${facet.id}`} aria-hidden importantForAccessibility="no-hide-descendants"><FolderIcon className="text-foreground" /></View>
                  <Text className="text-sm text-foreground">{facet.name}</Text>
                </Pressable>}
            </View>;
          })}
        </ScrollView> : null}
      </HStack>
      {categoryOpen ? <View testID="products-category-picker" className="border-b border-border px-4 py-2">
        <CategoryNav categories={[{ id: ALL_CATEGORIES, name: t('vendurepos.products.all_categories') }, ...categories]} orientation="horizontal"
          selectedId={filters.categoryId ?? ALL_CATEGORIES}
          onSelect={id => { setFilters(f => ({ ...f, categoryId: id === ALL_CATEGORIES ? null : id })); setLimit(PAGE_SIZE); setCategoryOpen(false); }} />
      </View> : null}
      {openFacet ? <View testID={`products-facet-picker-${openFacet.id}`} className="border-b border-border px-4 py-2">
        <CategoryNav categories={openFacet.values} orientation="horizontal" selectedId=""
          onSelect={id => { setFilters(f => ({ ...f, facets: { ...f.facets, [openFacet.id]: id } })); setLimit(PAGE_SIZE); setFacetOpen(null); }} />
      </View> : null}
      <ProductTable items={shown} columns={COLUMNS} sort={sort} onSortChange={next => { setSort(next); setLimit(PAGE_SIZE); }} sortItems={false} showUnsellable emptyState={
        <Text testID="products-empty" className="p-4 text-muted-foreground">
          {search.trim() ? t('vendurepos.products.empty_search') : filters.inStock || filters.categoryId || Object.keys(filters.facets ?? {}).length ? t('vendurepos.products.empty_filters') : t('vendurepos.products.empty_device')}
        </Text>
      } />
      {edit && selection ? <ProductEditSheet doc={sheetDoc} edit={edit} traits={traits} open onOpenChange={open => { if (!open) setSelection(null); }}
        context={{ currency }} currencySymbol={currencySymbol(currency)} /> : null}
      {error ? <Text testID="products-save-error" className="border-t border-border px-4 py-2 text-sm text-destructive">{productEditText(error, t)}</Text> : null}
      {filtered.length > 0 ? <HStack className="items-center justify-between border-t border-border px-4 py-3">
        <HStack className="items-center gap-1">
          <Text testID="products-count">{t('vendurepos.products.count', { count: totalTop, shown: shownTop })}</Text>
          <IconButton testID="products-refresh" variant="ghost" size="sm" accessibilityLabel={t('vendurepos.products.refresh')} onPress={() => { refreshCatalogue(); }}>
            <RefreshIcon size={16} />
          </IconButton>
        </HStack>
        {shownTop < totalTop ? <Button testID="products-more" variant="secondary" size="sm" onPress={() => setLimit((n) => n + PAGE_SIZE)}>
          <Text>{t('vendurepos.products.show_more')}</Text>
        </Button> : null}
      </HStack> : null}
    </VStack>
  );
}
