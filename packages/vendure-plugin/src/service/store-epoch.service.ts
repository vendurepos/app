import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { InternalServerError, RequestContext, SettingsStoreEntry, TransactionalConnection } from '@vendure/core';

/** Namespace of the settings key that reset.sh deletes after a restore. */
export const STORE_EPOCH_NAMESPACE = 'tallyPos';
/** Field of the settings key that reset.sh deletes after a restore. */
export const STORE_EPOCH_FIELD = 'storeEpoch';
/** reset.sh deletes this key after a restore so the next read mints a new epoch. */
export const STORE_EPOCH_KEY = `${STORE_EPOCH_NAMESPACE}.${STORE_EPOCH_FIELD}`;

@Injectable()
export class StoreEpochService {
  constructor(private readonly connection: TransactionalConnection) {}

  async current(ctx: RequestContext): Promise<string> {
    // Not replicationMode 'master': in @vendure/core 3.7 that opens a query runner per call and never releases it.
    const repository = this.connection.getRepository(ctx, SettingsStoreEntry);
    const where = { key: STORE_EPOCH_KEY, scope: '' };
    const existing = await repository.findOneBy(where);
    if (existing) return this.epochValue(existing.value);

    await repository.createQueryBuilder().insert().into(SettingsStoreEntry)
      .values(new SettingsStoreEntry({ ...where, value: randomUUID() })).orIgnore()
      // MySQL's ignored INSERT IGNORE returns no id, so TypeORM's re-select would throw. We read the stored row below.
      .updateEntity(false).execute();
    return this.epochValue((await repository.findOneByOrFail(where)).value);
  }

  private epochValue(value: unknown): string {
    // A hand-edited row must never be served as an invalid epoch.
    if (typeof value !== 'string' || value.length === 0) throw new InternalServerError('tallyPos.storeEpoch is not a string');
    return value;
  }
}
