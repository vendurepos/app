import { ID, RequestContext, StockLevel, TransactionalConnection } from '@vendure/core';
import { RECIPE_LOCK_TIMEOUT } from './command-ledger';
import { STOCK_LOCK_TIMEOUT } from './order-create.service';

/**
 * The variant's stock_level rows at the active channel's stock locations, locked as a sale locks them (lockStock's order and
 * timeout), so a sale in flight and a stock write serialise. It counts only the stock levels at the active channel's stock
 * locations, as the till's Admin `stockLevels` does. A lock held past STOCK_LOCK_TIMEOUT fails with 55P03 lock_not_available.
 */
export async function lockChannelStockLevels(connection: TransactionalConnection, tx: RequestContext, variantId: ID): Promise<StockLevel[]> {
  const levels = connection.getRepository(tx, StockLevel);
  await levels.query(`SET LOCAL lock_timeout = '${STOCK_LOCK_TIMEOUT}'`);
  const rows = await levels.createQueryBuilder('level').innerJoin('level.stockLocation', 'location')
    .innerJoin('location.channels', 'channel', 'channel.id = :channelId', { channelId: tx.channelId })
    .where('level.productVariantId = :variantId', { variantId })
    .orderBy('level.stockLocationId').setLock('pessimistic_write', undefined, ['level']).getMany();
  await levels.query(`SET LOCAL lock_timeout = '${RECIPE_LOCK_TIMEOUT}'`);
  return rows;
}
