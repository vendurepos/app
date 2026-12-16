import { ModuleRef } from '@nestjs/core';
import { defaultConfig, Injector, mergeConfig, RequestContext, RequestContextService, TransactionalConnection } from '@vendure/core';
import { getConfigurationFunction } from '@vendure/core/dist/plugin/plugin-metadata';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TallyPosPlugin, tallyPruneAttemptsTask } from '../src';
import { APPROVAL_FAILURE_WINDOW_MS, CASHIER_CHECK_FAILURE_WINDOW_MS } from '../src/service/constants';
import { createPluginTestEnvironment } from './env';

describe('attempt pruning', () => {
  const environment = createPluginTestEnvironment();
  const { server } = environment;
  let connection: TransactionalConnection;
  let ctx: RequestContext;
  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
    ctx = await server.app.get(RequestContextService).create({ apiType: 'custom' });
    const raw = connection.rawConnection;
    await raw.query(`DELETE FROM tally_register_approval WHERE id LIKE 'prune-974-%'`);
    await raw.query(`DELETE FROM tally_cashier_check WHERE id LIKE 'prune-974-%'`);
    await raw.query(`INSERT INTO tally_register_approval (id, "channelId", "requestedBy", "targetIdentifier", "createdAt") VALUES
      ('prune-974-a-old-failed', '1', 'actor', 'manager', now() - ($1 * interval '1 millisecond')),
      ('prune-974-a-old-failed-ch2', '2', 'actor', 'manager', now() - ($1 * interval '1 millisecond')),
      ('prune-974-a-fresh-failed', '1', 'actor', 'manager', now() - ($2 * interval '1 millisecond'))`,
    [APPROVAL_FAILURE_WINDOW_MS + 60_000, APPROVAL_FAILURE_WINDOW_MS - 60_000]);
    await raw.query(`INSERT INTO tally_register_approval (id, "channelId", "requestedBy", "targetIdentifier", "approvedBy", "usedAt",
      kind, "tokenHash", "draftId", "parkedBy", "parkedAt", "takenBy", "createdAt") VALUES
      ('prune-974-a-old-issued', '1', 'actor', 'manager', '1', now(), DEFAULT, 'prune-974-hash', NULL, NULL, NULL, NULL, now() - (86400000 * interval '1 millisecond')),
      ('prune-974-a-old-issued-unused', '1', 'actor', 'manager', '1', NULL, DEFAULT, 'prune-974-hash-unused', NULL, NULL, NULL, NULL, now() - (86400000 * interval '1 millisecond')),
      ('prune-974-a-old-takeover', '1', 'actor', 'manager', '1', now(), 'parked_takeover', NULL, 'prune-974-draft', '2', '2026-12-15T12:00:00.000Z', '1', now() - (86400000 * interval '1 millisecond'))`);
    await raw.query(`INSERT INTO tally_cashier_check (id, "channelId", "requestedBy", "targetIdentifier", "verifiedAt", "administratorId", "createdAt") VALUES
      ('prune-974-c-old-failed', '1', 'actor', 'cashier', NULL, NULL, now() - ($1 * interval '1 millisecond')),
      ('prune-974-c-fresh-failed', '1', 'actor', 'cashier', NULL, NULL, now() - ($2 * interval '1 millisecond')),
      ('prune-974-c-old-verified', '1', 'actor', 'cashier', now() - interval '1 day', '1', now() - (86400000 * interval '1 millisecond'))`,
    [CASHIER_CHECK_FAILURE_WINDOW_MS + 60_000, CASHIER_CHECK_FAILURE_WINDOW_MS - 60_000]);
  });
  afterAll(() => server.destroy());

  const run = () => tallyPruneAttemptsTask.options.execute({ injector: new Injector(server.app.get(ModuleRef)), scheduledContext: ctx, params: {} });
  const remaining = async () => (await connection.rawConnection.query<Array<{ id: string }>>(`
    SELECT id FROM tally_register_approval WHERE id LIKE 'prune-974-%'
    UNION ALL SELECT id FROM tally_cashier_check WHERE id LIKE 'prune-974-%' ORDER BY id`)).map(row => row.id);
  const kept = ['prune-974-a-fresh-failed', 'prune-974-a-old-issued', 'prune-974-a-old-issued-unused', 'prune-974-a-old-takeover', 'prune-974-c-fresh-failed', 'prune-974-c-old-verified'];

  it('prunes old failed attempts and keeps fresh failures, issued approvals, takeovers and verified checks', async () => {
    const counts = await run();
    expect(counts.approvals).toBeGreaterThanOrEqual(2);
    expect(counts.cashierChecks).toBeGreaterThanOrEqual(1);
    expect(await remaining()).toEqual(kept);
  });

  it('the task is registered once', async () => {
    const configure = getConfigurationFunction(TallyPosPlugin)!;
    const config = mergeConfig(defaultConfig, {});
    await configure(config);
    await configure(config);
    expect(config.schedulerOptions.tasks.filter(task => task.id === 'tally-prune-attempts')).toHaveLength(1);
  });

  it('a second run deletes nothing more of the seeded rows', async () => {
    await run();
    expect(await remaining()).toEqual(kept);
  });
});
