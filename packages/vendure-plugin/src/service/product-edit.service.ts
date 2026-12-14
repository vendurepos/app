import { Injectable } from '@nestjs/common';
import type { GlobalFlag } from '@vendure/common/lib/generated-types';
import {
  ID, Permission, Product, ProductService, ProductTranslation, ProductVariant, ProductVariantPrice, ProductVariantService, RequestContext,
  StockLevel, StockLocation, StockMovementService, TransactionalConnection, idsAreEqual,
} from '@vendure/core';
import { lockChannelStockLevels } from './channel-stock-lock';
import { pluginBug } from './errors';
import { OrderCreateService } from './order-create.service';
import { MAX_INT4, MAX_STRING } from './value-ranges';

// TallyUI's product-edit contract (ADR-095 d9), copied from @tallyui/core 6.19.0's dist/refund-share-*.d.ts (source
// packages/core/src/types/product-edit.ts): the plugin's dev pin of @tallyui/core predates it. Only the parts used here.
interface ProductEditBasis { currency: string; taxInclusive: boolean }
interface ProductEditStatusOption { value: string; label: string; leavesTill: boolean }
type ProductEditCatalogueField = 'name' | 'sku' | 'status' | 'categories' | 'meta';
export interface ProductEditSnapshot {
  basePrice?: { amount: number; currency: string; taxInclusive: boolean };
  stockOnHand?: { quantity: number | null; location?: { id: string; name: string } };
  manageStock?: { value: 'on' | 'off' | 'inherit' };
  name?: { value: string };
  sku?: { value: string | null };
  status?: { value: string; options: ProductEditStatusOption[] };
  readOnly?: { [K in ProductEditCatalogueField]?: { reason: string } };
}
type ProductEditChange =
  | { field: 'basePrice'; from: number; to: number; basis: ProductEditBasis }
  | { field: 'stockOnHand'; from: number | null; to: number; locationId: string | null }
  | { field: 'manageStock'; from: 'on' | 'off' | 'inherit'; to: 'on' | 'off' }
  | { field: 'name'; from: string; to: string }
  | { field: 'sku'; from: string | null; to: string | null }
  | { field: 'status'; from: string; to: string };
export type ProductEditResult =
  | { status: 'saved' | 'already' | 'conflict'; snapshot: ProductEditSnapshot }
  | { status: 'refused'; code: 'invalid' | 'forbidden' | 'not_found'; message?: string };

const EDITABLE = ['basePrice', 'stockOnHand', 'manageStock', 'name', 'sku', 'status'] as const;
const KEYS: Record<string, string> = { basePrice: 'basis,field,from,to', stockOnHand: 'field,from,locationId,to',
  manageStock: 'field,from,to', name: 'field,from,to', sku: 'field,from,to', status: 'field,from,to' };
const MANAGE_STOCK: Record<string, 'on' | 'off' | 'inherit'> = { INHERIT: 'inherit', TRUE: 'on', FALSE: 'off' };
const STATUS_OPTIONS: ProductEditStatusOption[] = [{ value: 'enabled', label: 'Enabled', leavesTill: false },
  // connector-vendure 6.19.0's isSellable is false for a disabled product, so it leaves the till's Sell screen at the next pull.
  { value: 'disabled', label: 'Disabled', leavesTill: true }];
const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= MAX_INT4;
const plain = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const keys = (value: Record<string, unknown>) => Object.keys(value).sort().join();
const invalid = (message: string): ProductEditResult => ({ status: 'refused', code: 'invalid', message });

/** The body's shape, or the message of its refusal. */
function parseBody(body: unknown): { variantId?: string; change: ProductEditChange } | string {
  if (!plain(body) || !['change', 'change,variantId'].includes(keys(body)) || ('variantId' in body && typeof body.variantId !== 'string')) {
    return 'Expected a body of { change, variantId? } with variantId a string';
  }
  const change = body.change;
  if (!plain(change)) return 'Expected change to be an object';
  const { field, from, to } = change;
  if (field === 'salePrice' || field === 'categories' || field === 'meta') return `${field} is not editable in Vendure`;
  if (typeof field !== 'string' || !(field in KEYS) || keys(change) !== KEYS[field]) {
    return `Expected change to be one of ${EDITABLE.join(', ')} with exactly its keys`;
  }
  const basis = change.basis;
  const ok = field === 'basePrice' ? count(from) && count(to) && plain(basis) && keys(basis) === 'currency,taxInclusive'
      && typeof basis.currency === 'string' && typeof basis.taxInclusive === 'boolean'
    : field === 'stockOnHand' ? (from === null || count(from)) && count(to) && (change.locationId === null || typeof change.locationId === 'string')
    : field === 'manageStock' ? ['on', 'off', 'inherit'].includes(from as string) && (to === 'on' || to === 'off')
    // The name is written as sent; its trimmed length is 1 to MAX_STRING, and so, for the varchar(255) column, is its length.
    // Neither a name nor a sku may hold \u0000, which Postgres text cannot store; a sku of '' is invalid, as in TallyUI's core.
    : field === 'name' ? typeof from === 'string' && typeof to === 'string' && to.trim().length >= 1 && to.length <= MAX_STRING && !to.includes('\u0000')
    : field === 'sku' ? (from === null || typeof from === 'string')
      && (to === null || (typeof to === 'string' && to !== '' && to.length <= MAX_STRING && !to.includes('\u0000')))
    : typeof from === 'string' && typeof to === 'string';
  if (!ok) return `The ${field} change's values are out of range or of the wrong type`;
  return { variantId: body.variantId as string | undefined, change: change as ProductEditChange };
}

type Built = { snapshot: ProductEditSnapshot; keysFrom?: ID }; // keysFrom: the variant the variant keys came from

/** 10.2n (TallyUI/tallyui#2031): the till's product edit, one field at a time, compare-and-set against the store's fresh value. */
@Injectable()
export class ProductEditService {
  constructor(private connection: TransactionalConnection, private products: ProductService, private variants: ProductVariantService,
    private stockMovements: StockMovementService, private recipe: OrderCreateService) {}

  /** Any of the two (RequestContext.userHasPermissions intersects), as the stock route's @Allow. */
  canEdit(ctx: RequestContext): boolean {
    return ctx.userHasPermissions([Permission.UpdateCatalog, Permission.UpdateProduct]);
  }

  async read(ctx: RequestContext, productId: string, variantId?: string): Promise<{ snapshot: ProductEditSnapshot | null } | { notFound: 'product' | 'variant' }> {
    if (!this.canEdit(ctx)) return { snapshot: null };
    const built = await this.locate(ctx, productId, variantId);
    if (typeof built === 'string') return { notFound: built };
    return { snapshot: EDITABLE.some(key => key in built.snapshot) ? built.snapshot : null };
  }

  async update(ctx: RequestContext, productId: string, body: unknown): Promise<ProductEditResult> {
    if (!this.canEdit(ctx)) return { status: 'refused', code: 'forbidden' };
    const input = parseBody(body);
    if (typeof input === 'string') return invalid(input);
    const { change } = input;
    const target = await this.locate(ctx, productId, input.variantId);
    const notFound: ProductEditResult = { status: 'refused', code: 'not_found' };
    if (typeof target === 'string') return notFound;
    const ids = { product: this.recipe.decodeId(productId)!, variant: input.variantId === undefined ? undefined : this.recipe.decodeId(input.variantId) };
    return this.connection.withTransaction(ctx, async tx => {
      // Lock the one record the field lives on, then read it fresh.
      let levels: StockLevel[] | undefined;
      const locked = target.keysFrom;
      if (change.field === 'name' || change.field === 'status') {
        await this.connection.getRepository(tx, Product).createQueryBuilder('product').where('product.id = :id', { id: ids.product })
          .setLock('pessimistic_write', undefined, ['product']).getOne();
        if (change.field === 'name') {
          // An Admin rename writes product_translation, not the product row, so lock the translation row too (#885).
          await this.connection.getRepository(tx, ProductTranslation).createQueryBuilder('translation')
            .where('translation.base = :id', { id: ids.product })
            .andWhere('translation.languageCode = :languageCode', { languageCode: tx.languageCode })
            .setLock('pessimistic_write', undefined, ['translation']).getMany();
        }
      } else if (locked !== undefined && change.field === 'stockOnHand') {
        levels = await lockChannelStockLevels(this.connection, tx, locked);
      } else if (locked !== undefined) {
        await this.connection.getRepository(tx, ProductVariant).createQueryBuilder('variant').where('variant.id = :id', { id: locked })
          .setLock('pessimistic_write', undefined, ['variant']).getOne();
        if (change.field === 'basePrice') {
          // An Admin price-only change writes product_variant_price, not the variant row, so lock the price row too (#885).
          await this.connection.getRepository(tx, ProductVariantPrice).createQueryBuilder('price')
            .where('price.variant = :variantId', { variantId: locked })
            .andWhere('price.channelId = :channelId', { channelId: tx.channelId })
            .andWhere('price.currencyCode = :currency', { currency: tx.channel.defaultCurrencyCode })
            .setLock('pessimistic_write', undefined, ['price']).getMany();
        }
      }
      const fresh = await this.build(tx, ids.product, ids.variant);
      if (typeof fresh === 'string') return notFound;
      const { snapshot } = fresh;
      const variantField = !['name', 'status'].includes(change.field);
      if (!(change.field in snapshot) || (variantField && (locked === undefined || fresh.keysFrom === undefined || !idsAreEqual(locked, fresh.keysFrom)))
        || (change.field === 'stockOnHand' && levels?.length !== 1)) {
        return { status: 'conflict', snapshot }; // TallyUI's decideProductEdit: a field the fresh snapshot lacks is a conflict
      }
      if (change.field === 'basePrice'
        && (change.basis.currency !== snapshot.basePrice!.currency || change.basis.taxInclusive !== snapshot.basePrice!.taxInclusive)) {
        return { status: 'conflict', snapshot };
      }
      if (change.field === 'stockOnHand' && change.locationId !== snapshot.stockOnHand!.location?.id) return { status: 'conflict', snapshot };
      // TallyUI's decideProductEdit: "already" before "conflict", and both before the status options.
      const current = change.field === 'basePrice' ? snapshot.basePrice!.amount
        : change.field === 'stockOnHand' ? snapshot.stockOnHand!.quantity : snapshot[change.field]!.value;
      if (current === change.to) return { status: 'already', snapshot };
      if (current !== change.from) return { status: 'conflict', snapshot };
      if (change.field === 'status' && !snapshot.status!.options.some(option => option.value === change.to)) {
        return invalid(`${change.to} is not a status of this product`);
      }
      const variantId = locked!;
      switch (change.field) {
        case 'name':
          await this.products.update(tx, { id: ids.product, translations: [{ languageCode: tx.languageCode, name: change.to }] });
          break;
        case 'status':
          await this.products.update(tx, { id: ids.product, enabled: change.to === 'enabled' });
          break;
        case 'sku':
          await this.variants.update(tx, [{ id: variantId, sku: change.to ?? '' }]);
          break;
        case 'basePrice':
          await this.variants.update(tx, [{ id: variantId, prices: [{ currencyCode: change.basis.currency as never, price: change.to }] }]);
          break;
        case 'manageStock':
          // GlobalFlag's values as literals: the import above is type-only, because the plugin does not depend on @vendure/common at runtime.
          await this.variants.update(tx, [{ id: variantId, trackInventory: (change.to === 'on' ? 'TRUE' : 'FALSE') as GlobalFlag }]);
          break;
        case 'stockOnHand':
          await this.stockMovements.adjustProductVariantStock(tx, variantId, [{ stockLocationId: levels![0].stockLocationId, stockOnHand: change.to }]);
          break;
      }
      // The write is in; a target that vanished under the lock is a plugin bug, thrown so the write rolls back (#800):
      // returning a refusal here would commit the write and tell the till it was not made.
      const saved = await this.build(tx, ids.product, ids.variant);
      if (typeof saved === 'string') pluginBug(`product edit: ${saved} ${saved === 'product' ? productId : input.variantId} vanished after its ${change.field} write`);
      return { status: 'saved', snapshot: saved.snapshot };
    });
  }

  /** The target, found in the active channel only, with its snapshot; an id that does not decode is not found. */
  private async locate(ctx: RequestContext, productId: string, variantId?: string): Promise<Built | 'product' | 'variant'> {
    const product = this.recipe.decodeId(productId);
    if (product === undefined) return 'product';
    const variant = variantId === undefined ? undefined : this.recipe.decodeId(variantId);
    if (variantId !== undefined && variant === undefined) {
      return typeof await this.build(ctx, product) === 'string' ? 'product' : 'variant';
    }
    return this.build(ctx, product, variant);
  }

  /** The snapshot from fresh rows, never the till's cache. */
  private async build(ctx: RequestContext, productId: ID, variantId?: ID): Promise<Built | 'product' | 'variant'> {
    const product = await this.connection.findOneInChannel(ctx, Product, productId, ctx.channelId);
    if (!product || product.deletedAt) return 'product';
    if (variantId !== undefined) {
      const variant = await this.connection.findOneInChannel(ctx, ProductVariant, variantId, ctx.channelId);
      if (!variant || variant.deletedAt || !idsAreEqual(variant.productId, productId)) return 'variant';
      return { snapshot: await this.variantKeys(ctx, variant), keysFrom: variant.id };
    }
    const snapshot: ProductEditSnapshot = { readOnly: {
      // Collections are filter-based in Vendure, so no single record holds a product's membership.
      categories: { reason: 'Vendure sets a product\'s collections by each collection\'s filters; change them in the Vendure Admin.' },
      meta: { reason: 'Custom fields are edited in the Vendure Admin.' },
    } };
    const translation = await this.connection.getRepository(ctx, ProductTranslation)
      .findOne({ where: { base: { id: productId }, languageCode: ctx.languageCode } });
    if (translation) snapshot.name = { value: translation.name };
    else snapshot.readOnly!.name = { reason: `This product has no ${ctx.languageCode} name; add one in the Vendure Admin.` };
    snapshot.status = { value: product.enabled ? 'enabled' : 'disabled', options: STATUS_OPTIONS };
    const variants = await this.connection.getRepository(ctx, ProductVariant).createQueryBuilder('variant')
      .innerJoin('variant.channels', 'channel', 'channel.id = :channelId', { channelId: ctx.channelId })
      .where('variant.productId = :productId', { productId }).andWhere('variant.deletedAt IS NULL').getMany();
    if (variants.length !== 1) return { snapshot };
    return { snapshot: { ...snapshot, ...await this.variantKeys(ctx, variants[0]) }, keysFrom: variants[0].id };
  }

  private async variantKeys(ctx: RequestContext, variant: ProductVariant): Promise<ProductEditSnapshot> {
    const currency = ctx.channel.defaultCurrencyCode;
    const price = await this.connection.getRepository(ctx, ProductVariantPrice)
      .findOne({ where: { variant: { id: variant.id }, channelId: ctx.channelId, currencyCode: currency } });
    // lockChannelStockLevels' join, unlocked for a read. The figure is on-hand, never saleable.
    const levels = await this.connection.getRepository(ctx, StockLevel).createQueryBuilder('level').innerJoin('level.stockLocation', 'location')
      .innerJoin('location.channels', 'channel', 'channel.id = :channelId', { channelId: ctx.channelId })
      .where('level.productVariantId = :variantId', { variantId: variant.id }).getMany();
    const location = levels.length === 1
      ? await this.connection.getRepository(ctx, StockLocation).findOne({ where: { id: levels[0].stockLocationId } }) : null;
    return {
      sku: { value: variant.sku === '' ? null : variant.sku },
      ...price && { basePrice: { amount: price.price, currency, taxInclusive: ctx.channel.pricesIncludeTax } },
      ...location && { stockOnHand: { quantity: levels[0].stockOnHand, location: { id: this.recipe.encodeId(location.id), name: location.name } } },
      manageStock: { value: MANAGE_STOCK[variant.trackInventory] },
    };
  }
}
