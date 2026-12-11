import { TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPluginTestEnvironment } from './env';

describe('GET /tally/v1/info storeEpoch', () => {
  const environment = createPluginTestEnvironment();
  const { server, adminClient } = environment;
  const uuid = /^[0-9a-f-]{36}$/;
  let connection: TransactionalConnection;
  beforeAll(async () => {
    await environment.init();
    connection = server.app.get(TransactionalConnection);
  });
  afterAll(() => server.destroy());

  async function readEpoch(): Promise<string> {
    const response = await fetch(`${await server.app.getUrl()}/tally/v1/info`, {
      headers: { Authorization: `Bearer ${adminClient.getAuthToken()}` },
    });
    expect(response.status).toBe(200);
    return (await response.json()).storeEpoch;
  }

  function deleteEpoch() {
    return connection.rawConnection.query("DELETE FROM settings_store_entry WHERE key = 'tallyPos.storeEpoch'");
  }

  it('returns the same UUID on successive reads', async () => {
    const first = await readEpoch();
    expect(first).toMatch(uuid);
    expect(await readEpoch()).toBe(first);
  });

  it('gives five concurrent first reads one UUID and stores one row', async () => {
    await deleteEpoch();
    const values = await Promise.all(Array.from({ length: 5 }, readEpoch));
    expect(values[0]).toMatch(uuid);
    expect(new Set(values).size).toBe(1);
    const rows = await connection.rawConnection.query("SELECT scope, value FROM settings_store_entry WHERE key = 'tallyPos.storeEpoch'");
    expect(rows).toEqual([{ scope: '', value: values[0] }]);
  });

  it('mints a different stable UUID after the restore script deletes the row', async () => {
    const before = await readEpoch();
    await deleteEpoch();
    const after = await readEpoch();
    expect(after).toMatch(uuid);
    expect(after).not.toBe(before);
    expect(await readEpoch()).toBe(after);
  });

  it('refuses Admin API writes and keeps the stored epoch', async () => {
    const before = await readEpoch();
    const { setSettingsStoreValue } = await adminClient.query<{ setSettingsStoreValue: { result: boolean; error: string | null } }>(parse(`mutation {
      setSettingsStoreValue(input: { key: "tallyPos.storeEpoch", value: "x" }) { result error }
    }`));
    expect(setSettingsStoreValue.result).toBe(false);
    expect(setSettingsStoreValue.error).toMatch(/readonly/i);
    expect(await readEpoch()).toBe(before);
  });
});
