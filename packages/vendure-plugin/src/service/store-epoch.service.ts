import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { RequestContext, SettingsStoreEntry, TransactionalConnection } from '@vendure/core';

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
    const repository = this.connection.getRepository(ctx, SettingsStoreEntry);
    const where = { key: STORE_EPOCH_KEY, scope: '' };
    const existing = await repository.findOneBy(where);
    if (existing) return existing.value;

    await repository.createQueryBuilder().insert().into(SettingsStoreEntry)
      .values(new SettingsStoreEntry({ ...where, value: randomUUID() })).orIgnore().execute();
    return (await repository.findOneByOrFail(where)).value;
  }
}
