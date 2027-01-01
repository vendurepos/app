import { useEffect, useState } from 'react';
import { minorUnitDigits, moneyFromDecimalString, type Cashier, type ProductEdit as ConnectorProductEdit, type ProductEditTarget, type SyncContext } from '@tallyui/core';
import type { AppT } from './app-strings';
import { narrowToCashier, useCashierPermissions } from './cashier-permissions';
import { channelPermissions } from './channel-permissions';
import type { PanelRow } from './product-rows';
import { sessionContext, type Session } from './session';

/** Vendure permissions that let a role change a variant's price, stock and stock tracking (updateProductVariants). */
export const CATALOGUE_EDIT_PERMISSIONS = ['UpdateCatalog', 'UpdateProduct'];
/** Why an inline product edit was not saved; productEditText gives its words. */
export type ProductEditError = 'price_invalid' | 'stock_invalid' | 'forbidden' | 'failed' | 'unknown' | 'stock_changed';

export function productEditText(error: ProductEditError, t: AppT): string {
  switch (error) {
    case 'price_invalid': return t('vendurepos.product_edit.price_invalid');
    case 'stock_invalid': return t('vendurepos.product_edit.stock_invalid');
    case 'forbidden': return t('vendurepos.product_edit.forbidden');
    case 'failed': return t('vendurepos.product_edit.failed');
    case 'unknown': return t('vendurepos.product_edit.unknown');
    case 'stock_changed': return t('vendurepos.product_edit.stock_changed');
  }
}
/** One inline edit in the Products panel. */
export type ProductEdit = { field: 'price'; text: string } | { field: 'stock'; text: string; target: StockTarget } | { field: 'manage'; on: boolean };
/** Where a stock edit lands: the variant's one stock level, and what Vendure holds back from sale there (allocated units and the out-of-stock threshold). */
export type StockTarget = { stockLocationId: string; stockAllocated: number; threshold: number };
/** The stock fields of a Vendure Admin API variant that a stock edit needs. */
export type VendureVariantStock = { stockLevels?: { stockLocationId: string; stockAllocated: number }[]; useGlobalOutOfStockThreshold?: boolean; outOfStockThreshold?: number };
/** Vendure's UpdateProductVariantInput, with only the fields the panel writes. */
export type VariantUpdateInput = { id: string; price?: number; stockLevels?: { stockLocationId: string; stockOnHand: number }[]; trackInventory?: 'TRUE' | 'FALSE' };

/** The variant's one stock level and threshold (global unless the variant opts out), the same rule as the connector's `variantStock`; null when not exactly one level. */
export function stockTarget(variant: VendureVariantStock | undefined, globalThreshold: number): StockTarget | null {
  if (variant?.stockLevels?.length !== 1) return null;
  const [level] = variant.stockLevels;
  const threshold = variant.useGlobalOutOfStockThreshold !== false ? globalThreshold : variant.outOfStockThreshold ?? 0;
  return { stockLocationId: String(level.stockLocationId), stockAllocated: level.stockAllocated, threshold };
}
export function variantUpdateInput(variantId: string, edit: ProductEdit, currency: string): VariantUpdateInput | null {
  if (edit.field === 'manage') return { id: variantId, trackInventory: edit.on ? 'TRUE' : 'FALSE' };
  if (edit.field === 'price') {
    const money = moneyFromDecimalString(edit.text, currency);
    return money ? { id: variantId, price: money.amount } : null;
  }
  const text = edit.text.trim();
  if (!/^\d+$/.test(text) || !Number.isSafeInteger(Number(text))) return null;
  // The row shows saleable stock, so on hand is the typed figure plus what Vendure holds back (allocated and threshold), never top-level stockOnHand.
  const { stockLocationId, stockAllocated, threshold } = edit.target;
  return { id: variantId, stockLevels: [{ stockLocationId, stockOnHand: Number(text) + stockAllocated + threshold }] };
}
export function canEditCatalogue(permissions: readonly string[]): boolean { return CATALOGUE_EDIT_PERMISSIONS.some(p => permissions.includes(p)); }
/** What the panel may edit. Vendure stores `price` in the channel's default currency and tax mode, so a price edit is offered only when the till shows that same currency and mode.
 * Vendure stores prices at money precision 2 (its default strategy, the plugin's `moneyPrecision`) while the till writes ISO minor units, so the price edit is offered only for currencies with 2 ISO minor digits (#884). */
export type CatalogueAccess = { editable: boolean; priceEditable: boolean };
const NO_ACCESS: CatalogueAccess = { editable: false, priceEditable: false };
export async function catalogueEditable(context: SyncContext, till: { currency: string; pricesIncludeTax: boolean }, cashier: readonly string[] | null = null): Promise<CatalogueAccess> {
  try {
    const permissions = narrowToCashier(await channelPermissions(context), cashier);
    if (!permissions) return NO_ACCESS;
    const query = 'query CatalogueChannel { activeChannel { id defaultCurrencyCode pricesIncludeTax } }';
    const response = await fetch(`${context.baseUrl}/admin-api`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...context.headers }, signal: context.signal, body: JSON.stringify({ query }) });
    if (!response.ok) return NO_ACCESS;
    const body = await response.json();
    if (body.errors?.length) return NO_ACCESS;
    const active = body.data?.activeChannel;
    if (!active) return NO_ACCESS;
    const editable = canEditCatalogue(permissions);
    return { editable, priceEditable: editable && active.defaultCurrencyCode === till.currency && active.pricesIncludeTax === till.pricesIncludeTax && minorUnitDigits(active.defaultCurrencyCode) === 2 };
  } catch { return NO_ACCESS; }
}
export function useCatalogueEditable(session: Session, currency: string): CatalogueAccess {
  const cashier = useCashierPermissions();
  const [access, setAccess] = useState(NO_ACCESS);
  useEffect(() => {
    setAccess(NO_ACCESS);
    let cancelled = false;
    const controller = new AbortController();
    catalogueEditable({ ...sessionContext(session), signal: controller.signal }, { currency, pricesIncludeTax: session.settings.pricesIncludeTax }, cashier)
      .then(result => { if (!cancelled) setAccess(result); });
    return () => { cancelled = true; controller.abort(); };
  }, [session, currency, cashier]);
  return access;
}
/** Whether the store advertises version 1 of the product edit route. */
export async function productEditAdvertised(context: SyncContext): Promise<boolean> {
  try {
    const response = await fetch(`${context.baseUrl}/tally/v1/info`, { headers: context.headers, signal: context.signal });
    return response.ok && (await response.json())?.productEdit?.v === 1;
  } catch { return false; }
}
/** Re-read the product edit capability when the till session changes. */
export function useProductEditAdvertised(session: Session): boolean {
  const [advertised, setAdvertised] = useState(false);
  useEffect(() => {
    setAdvertised(false);
    let cancelled = false;
    const controller = new AbortController();
    productEditAdvertised({ ...sessionContext(session), signal: controller.signal }).then(result => { if (!cancelled) setAdvertised(result); });
    return () => { cancelled = true; controller.abort(); };
  }, [session]);
  return advertised;
}
/** The sheet edits the store's own price in its currency and tax basis (TallyUI products-screen-edit-cells.tsx: parsePrice(price.currency), basisHint), so it needs catalogue edit access, not till-matching priceEditable (#881). */
export function productEditSheetAllowed(access: CatalogueAccess, advertised: boolean): boolean {
  return access.editable && advertised;
}
/** VendurePOS builds no Cashier elsewhere; this one only opens TallyUI's product edit, which asks can(cashier, 'editProducts'). */
export function productEditCashier(session: Session, allowed: boolean): Cashier | null {
  return allowed ? { id: session.email, name: session.email, permissions: ['editProducts'] } : null;
}
/** The plugin merges a single variant's keys into its product; multi-variant price and stock need the variant even when a search leaves one plain row. */
export function productEditTarget(row: PanelRow, doc: { variants?: readonly unknown[] }): ProductEditTarget {
  if (row.group) return { productId: row.group.productId };
  if ((doc.variants?.length ?? 0) === 1) return { productId: row.productId };
  return { productId: row.productId, variantId: row.id };
}
/** A plain row of a product with more than one stored variant (disabled ones counted) also offers the product itself, so its name and status stay editable (#883, desk 2026-12-14); null for a group row, a group's child row (its group row offers it) and a single-variant product. */
export function productLevelTarget(row: PanelRow, doc: { variants?: readonly unknown[] }): ProductEditTarget | null {
  return !row.group && !row.childOf && (doc.variants?.length ?? 0) > 1 ? { productId: row.productId } : null;
}
/** Re-pull the catalogue after any update answer carrying the store's current state. */
export function refreshingProductEdit(base: ConnectorProductEdit, refresh: () => void): ConnectorProductEdit {
  return { read: base.read, async update(context, target, change) {
    const result = await base.update(context, target, change);
    if (result.status === 'saved' || result.status === 'already' || result.status === 'conflict') refresh();
    return result;
  } };
}
/** The variant's stock re-read from the store right before a stock write: its target and its saleable figure by the connector's `variantStock` rule (on hand less allocated less threshold, never below 0); null when the read fails or the variant has not exactly one level. */
export async function freshStock(context: SyncContext, variantId: string): Promise<{ target: StockTarget; saleable: number } | null> {
  try {
    const query = 'query VariantStockLevel($id: ID!) { productVariant(id: $id) { stockLevels { stockLocationId stockOnHand stockAllocated } useGlobalOutOfStockThreshold outOfStockThreshold } globalSettings { outOfStockThreshold } }';
    const response = await fetch(`${context.baseUrl}/admin-api`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...context.headers }, body: JSON.stringify({ query, variables: { id: variantId } }) });
    const body = response.ok ? await response.json() : null;
    const variant = body?.data?.productVariant, globalThreshold = body?.data?.globalSettings?.outOfStockThreshold, onHand = variant?.stockLevels?.[0]?.stockOnHand;
    const target = !body?.errors?.length && typeof globalThreshold === 'number' ? stockTarget(variant ?? undefined, globalThreshold) : null;
    return target && typeof onHand === 'number' ? { target, saleable: Math.max(onHand - target.stockAllocated - target.threshold, 0) } : null;
  } catch { return null; }
}
/** The write is absolute and another till may have sold since the sync: the stock input on the fresh target while the store's saleable figure is still the one shown, else the code for why nothing is written. */
export async function checkStockEdit(context: SyncContext, variantId: string, edit: ProductEdit & { field: 'stock' }, shown: string): Promise<VariantUpdateInput | ProductEditError | null> {
  const fresh = await freshStock(context, variantId);
  if (!fresh) return 'failed';
  return String(fresh.saleable) === shown ? variantUpdateInput(variantId, { ...edit, target: fresh.target }, '') : 'stock_changed';
}
export async function saveVariantUpdate(context: SyncContext, input: VariantUpdateInput): Promise<ProductEditError | null> {
  try {
    const query = 'mutation UpdateProductVariants($input: [UpdateProductVariantInput!]!) { updateProductVariants(input: $input) { id } }';
    const response = await fetch(`${context.baseUrl}/admin-api`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...context.headers }, body: JSON.stringify({ query, variables: { input: [input] } }) });
    if (response.status === 401 || response.status === 403) return 'forbidden';
    const body = response.ok ? await response.json() : (await response.json().catch(() => null) ?? {});
    if ((response.status >= 500 || response.status === 408) && !body.errors?.length) return 'unknown';
    if (body.errors?.[0]?.extensions?.code === 'FORBIDDEN') return 'forbidden';
    return response.ok && !body.errors?.length ? null : 'failed';
  } catch { return 'unknown'; }
}
/** 10.2: the stock edit as one compare-and-set on the plugin's POST /tally/v1/variants/:id/stock (plugin README). null: saved; a code: why not; false: a plugin without the route (a 404 with no `code`), so the caller takes checkStockEdit + saveVariantUpdate. */
export async function saveStock(context: SyncContext, variantId: string, shown: string, text: string): Promise<ProductEditError | null | false> {
  try {
    const saleable = Number(text.trim());
    const response = await fetch(`${context.baseUrl}/tally/v1/variants/${encodeURIComponent(variantId)}/stock`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...context.headers }, body: JSON.stringify({ expectedSaleable: Number(shown), saleable }) });
    if (response.status === 401 || response.status === 403) return 'forbidden';
    const body = await response.json().catch(() => null);
    const code = typeof body?.code === 'string' ? body.code : undefined;
    if (response.status === 404 && !code) return false;
    // Only the figure we sent confirms the save. A proxy page tells us nothing.
    if (response.ok) return body?.saleable === saleable ? null : code ? 'failed' : 'unknown';
    if ((response.status >= 500 || response.status === 408) && !code) return 'unknown';
    // The store already holds the figure sent (a resend after a lost answer): the edit is saved.
    if (response.status === 409 && code === 'stock_changed') return body.saleable === saleable ? null : 'stock_changed';
    return 'failed';
  } catch { return 'unknown'; }
}

/** The product the edit sheet is open on. Cleared whenever the sheet's gate is shut, so a session replaced in place (a 401, then signing in again) never reopens the sheet on its own (#883). */
export function useProductEditSelection<T>(available: boolean): [T | null, (selection: T | null) => void] {
  const [selection, setSelection] = useState<T | null>(null);
  useEffect(() => { if (!available) setSelection(null); }, [available]);
  return [selection, setSelection];
}
