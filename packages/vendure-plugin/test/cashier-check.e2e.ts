import { randomUUID } from 'node:crypto';
import { ConfigService, NativeAuthenticationMethod, Session, TransactionalConnection, User } from '@vendure/core';
import { parse } from 'graphql';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TallyCashierCheck, TallyRegisterApproval } from '../src';
import { attemptIdentifier } from '../src/service/attempt-identifier';
import { configuredNativeStrategy } from '../src/service/cashier-check.service';
import { MAX_CASHIER_CHECK_FAILURES_PER_ACTOR, MAX_CASHIER_CHECK_FAILURES_PER_IDENTIFIER } from '../src/service/constants';
import { bootstrapSecondInstance, createPluginTestEnvironment } from './env';

const password = 'secret-password';
const refused = { code: 'cashier_check_refused', message: "The username or password is wrong, or this account can't use this till." };
const limited = { code: 'cashier_check_rate_limited', message: 'Too many failed sign-ins. Try again in a few minutes.' };

describe('device-key cashier checks', () => {
  const environment = createPluginTestEnvironment({ authOptions: { tokenMethod: ['bearer', 'api-key'] } });
  const { server, adminClient, decode } = environment;
  let base: string;
  let connection: TransactionalConnection;
  let second: Awaited<ReturnType<typeof bootstrapSecondInstance>> | undefined;
  let channel: { id: string; token: string; defaultTaxZone: { id: string } };
  let sellRole: string;
  beforeAll(async () => {
    await environment.init();
    base = await server.app.getUrl();
    connection = server.app.get(TransactionalConnection);
    channel = (await adminClient.query(parse('query { activeChannel { id token defaultTaxZone { id } } }'))).activeChannel;
    sellRole = await role(['TallyPosSell']);
  });
  // The instances share the default config's authentication strategy objects, so close the second only when the file ends.
  afterAll(async () => {
    await second?.app.close();
    await server.destroy();
  });

  const attempts = () => connection.rawConnection.getRepository(TallyCashierCheck);
  async function role(permissions: string[], channelIds = [channel.id]): Promise<string> {
    const { createRole } = await adminClient.query(parse(`mutation Role($input: CreateRoleInput!) { createRole(input: $input) { id } }`),
      { input: { code: `cashier-${randomUUID()}`, description: 'test', permissions, channelIds } });
    return createRole.id;
  }
  async function admin(roleId = sellRole, username = `${randomUUID()}@staff.example`) {
    const { createAdministrator } = await adminClient.query(parse(`mutation Admin($input: CreateAdministratorInput!) {
      createAdministrator(input: $input) { id user { id } } }`),
    { input: { firstName: 'First', lastName: 'Last', emailAddress: username, password, roleIds: [roleId] } });
    return { username, userId: decode(createAdministrator.user.id), adminId: createAdministrator.id };
  }
  async function key(roleId?: string) {
    const id = roleId ?? (await adminClient.query(parse('mutation { tallyEnsurePosTillRole { id } }'))).tallyEnsurePosTillRole.id;
    const { createApiKey } = await adminClient.query(parse(`mutation Key($input: CreateApiKeyInput!) { createApiKey(input: $input) { apiKey } }`),
      { input: { roleIds: [id], translations: [{ languageCode: 'en', name: 'Cashier test till' }] } });
    expect(createApiKey.apiKey).toEqual(expect.any(String));
    return { 'vendure-token': channel.token, 'vendure-api-key': String(createApiKey.apiKey) };
  }
  async function check(body: unknown, headers: Record<string, string>, url = base) {
    const response = await fetch(`${url}/tally/v1/cashier-checks`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
      body: JSON.stringify(body) });
    return { status: response.status, body: await response.json(), headers: response.headers };
  }

  it('An administrator with TallyPosSell in the channel is checked', async () => {
    const cashier = await admin();
    const headers = await key();
    const sessions = connection.rawConnection.getRepository(Session);
    const before = await sessions.count();
    const result = await check({ username: cashier.username, password }, headers);
    expect(result.status).toBe(200);
    expect(Object.keys(result.body).sort()).toEqual(['checkId', 'id', 'identifier', 'name', 'permissions']);
    expect(result.body).toEqual({ checkId: expect.any(String), id: cashier.userId, identifier: cashier.username, name: 'First Last', permissions: expect.arrayContaining(['TallyPosSell']) });
    expect(result.headers.has('vendure-auth-token')).toBe(false);
    expect(result.headers.has('set-cookie')).toBe(false);
    expect(await sessions.count()).toBe(before);
    expect(await attempts().findBy({ targetIdentifier: attemptIdentifier(cashier.username) })).toEqual([expect.objectContaining({ id: result.body.checkId, verifiedAt: expect.any(Date), administratorId: String(decode(cashier.adminId)) })]);
  });

  it('SuperAdmin is checked', async () => {
    const credentials = server.app.get(ConfigService).authOptions.superadminCredentials;
    expect(await check({ username: credentials.identifier, password: credentials.password }, await key())).toMatchObject({ status: 200 });
  });

  it('Every refusal is the same answer', async () => {
    const wrongPassword = await admin();
    const customer = `${randomUUID()}@customer.example`;
    const { createCustomer } = await adminClient.query(parse(`mutation Customer($input: CreateCustomerInput!, $password: String) {
      createCustomer(input: $input, password: $password) { ... on Customer { user { id } } } }`),
    { input: { firstName: 'Test', lastName: 'Customer', emailAddress: customer }, password });
    expect(createCustomer.user.id).toEqual(expect.any(String));
    const reader = await admin(await role(['ReadCatalog']));
    const zone = channel.defaultTaxZone.id;
    const { createChannel } = await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) { createChannel(input: $input) { ... on Channel { id } } }`),
      { input: { code: 'cashier-other', token: 'cashier-other-token', defaultLanguageCode: 'en', pricesIncludeTax: false,
        defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: zone, defaultShippingZoneId: zone } });
    const other = await admin(await role(['TallyPosSell'], [createChannel.id]));
    const deleted = await admin();
    const { deleteAdministrator } = await adminClient.query(parse(`mutation Delete($id: ID!) { deleteAdministrator(id: $id) { result } }`), { id: deleted.adminId });
    expect(deleteAdministrator.result).toBe('DELETED');
    const unverified = await admin();
    expect((await connection.rawConnection.getRepository(User).update(unverified.userId, { verified: false })).affected).toBe(1);
    const nonNative = await admin();
    expect((await connection.rawConnection.getRepository(NativeAuthenticationMethod).delete({ identifier: nonNative.username })).affected).toBe(1);

    let baseline: [string, string][] | undefined;
    for (const username of [wrongPassword.username, `${randomUUID()}@unknown.example`, customer, reader.username,
      other.username, deleted.username, unverified.username, nonNative.username]) {
      const result = await check({ username, password: username === wrongPassword.username ? 'wrong' : password }, await key());
      expect(result.status).toBe(401);
      expect(result.body).toEqual(refused);
      const headers = [...result.headers.entries()].filter(([name]) => name !== 'date');
      baseline ??= headers;
      expect(headers).toEqual(baseline);
      expect(await attempts().findBy({ targetIdentifier: attemptIdentifier(username) })).toEqual([expect.objectContaining({ verifiedAt: null, administratorId: null })]);
      expect(JSON.stringify(await attempts().findBy({ targetIdentifier: attemptIdentifier(username) }))).not.toContain(username.trim().toLowerCase());
    }
  });

  it('A password typed as the username is not stored', async () => {
    const username = `pw-${randomUUID()}`;
    const headers = await key();
    expect((await check({ username, password }, headers)).status).toBe(401);
    const { lookupId } = server.app.get(ConfigService).authOptions.adminApiKeyStrategy.parse(headers['vendure-api-key'])!;
    const [device] = await connection.rawConnection.query('SELECT "userId" FROM api_key WHERE "lookupId" = $1', [lookupId]);
    const [row] = await connection.rawConnection.query('SELECT * FROM tally_cashier_check WHERE "requestedBy" = $1 ORDER BY "createdAt" DESC LIMIT 1', [device.userId]);
    expect(JSON.stringify(row)).not.toContain(username);
    expect(row.targetIdentifier).toBe(attemptIdentifier(username));
  });

  it('Identifier variants share one counter', async () => {
    const { username } = await admin(sellRole, 'ann@x.example');
    const variants = ['Ann@X.example', ` ${username} `, username.toUpperCase()];
    for (let attempt = 0; attempt < MAX_CASHIER_CHECK_FAILURES_PER_IDENTIFIER; attempt++) {
      expect((await check({ username: variants[attempt % variants.length], password: 'wrong' }, await key())).status).toBe(401);
    }
    expect(await check({ username, password }, await key())).toMatchObject({ status: 429, body: limited });
  });

  it('The per-key limit', async () => {
    const headers = await key();
    for (let attempt = 0; attempt < MAX_CASHIER_CHECK_FAILURES_PER_ACTOR; attempt++) {
      expect((await check({ username: (await admin()).username, password: 'wrong' }, headers)).status).toBe(401);
    }
    expect(await check({ username: (await admin()).username, password }, headers)).toMatchObject({ status: 429, body: limited });
  });

  it("The failure window does not depend on the session's time zone", async () => {
    const headers = await key();
    const { lookupId } = server.app.get(ConfigService).authOptions.adminApiKeyStrategy.parse(headers['vendure-api-key'])!;
    const [device] = await connection.rawConnection.query('SELECT "userId" FROM api_key WHERE "lookupId" = $1', [lookupId]);
    for (const [zone, createdAt, status] of [
      ['Etc/GMT+11', 'DEFAULT', 429],
      ['Etc/GMT-14', "now() - interval '16 minutes'", 200],
    ] as const) {
      const { username, userId } = await admin();
      expect(userId).not.toBe(String(device.userId));
      const runner = connection.rawConnection.createQueryRunner();
      try {
        await runner.query(`SET TIME ZONE '${zone}'`);
        for (let attempt = 0; attempt < MAX_CASHIER_CHECK_FAILURES_PER_IDENTIFIER; attempt++) {
          await runner.query(`INSERT INTO tally_cashier_check (id, "channelId", "requestedBy", "targetIdentifier", "createdAt")
            VALUES ($1, $2, $3, $4, ${createdAt})`, [randomUUID(), decode(channel.id), userId, attemptIdentifier(username)]);
        }
      } finally {
        await runner.query('RESET TIME ZONE');
        await runner.release();
      }
      const result = await check({ username, password }, headers);
      expect(result.status).toBe(status);
      if (status === 429) expect(result.body).toEqual(limited);
    }
  });

  it('Concurrent attempts cannot pass the limit', async () => {
    const headers = await key();
    const requestCount = MAX_CASHIER_CHECK_FAILURES_PER_ACTOR + 3;
    const runner = connection.rawConnection.createQueryRunner();
    await runner.connect();
    try {
      await runner.startTransaction();
      await runner.query('LOCK TABLE "tally_cashier_check" IN SHARE MODE');
      const pending = Promise.all(Array.from({ length: requestCount }, () =>
        check({ username: `${randomUUID()}@unknown.example`, password: 'wrong' }, headers)));
      const start = performance.now();
      let waiters = 0;
      while (performance.now() - start < 10_000) {
        const [{ n }] = await connection.rawConnection.query(`SELECT count(*)::int AS n
          FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE NOT l.granted AND a.pid <> pg_backend_pid() AND a.datname = current_database()
            AND l.locktype IN ('relation', 'advisory')`);
        waiters = n;
        if (waiters >= requestCount) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      expect(waiters).toBeGreaterThanOrEqual(requestCount);
      await runner.commitTransaction();
      const responses = await pending;
      expect(responses.filter(result => result.status === 401)).toHaveLength(MAX_CASHIER_CHECK_FAILURES_PER_ACTOR);
      const rateLimited = responses.filter(result => result.status === 429);
      expect(rateLimited).toHaveLength(3);
      for (const response of rateLimited) expect(response.body).toEqual(limited);
    } finally {
      try {
        if (runner.isTransactionActive) await runner.rollbackTransaction();
      } finally {
        await runner.release();
      }
    }
  });

  it('Concurrent attempts cannot pass the limit at REPEATABLE READ (#1155)', async () => {
    second = await bootstrapSecondInstance(connection.rawConnection.options.database as string, {
      authOptions: { tokenMethod: ['bearer', 'api-key'] },
      dbConnectionOptions: { extra: { options: '-c default_transaction_isolation=repeatable\\ read' } },
    });
    expect((await second.app.get(TransactionalConnection).rawConnection.query('SHOW default_transaction_isolation'))[0])
      .toEqual({ default_transaction_isolation: 'repeatable read' });
    const url = second.url;
    const headers = await key();
    const requestCount = MAX_CASHIER_CHECK_FAILURES_PER_ACTOR + 3;
    // Vendure updates a session's active channel on its first use on an instance; at REPEATABLE READ concurrent first uses conflict (40001) before the plugin runs, so use the session once here.
    const warmup = await fetch(`${url}/tally/v1/registers`, {
      method: 'GET', headers: headers,
    });
    expect(warmup.status).toBe(200);
    const runner = connection.rawConnection.createQueryRunner();
    await runner.connect();
    try {
      await runner.startTransaction();
      await runner.query('LOCK TABLE "tally_cashier_check" IN SHARE MODE');
      const pending = Promise.all(Array.from({ length: requestCount }, () =>
        check({ username: `${randomUUID()}@unknown.example`, password: 'wrong' }, headers, url)));
      const start = performance.now();
      let waiters = 0;
      while (performance.now() - start < 10_000) {
        const [{ n }] = await connection.rawConnection.query(`SELECT count(*)::int AS n
          FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid
          WHERE NOT l.granted AND a.pid <> pg_backend_pid() AND a.datname = current_database()
            AND l.locktype IN ('relation', 'advisory')`);
        waiters = n;
        if (waiters >= requestCount) break;
        await new Promise(resolve => setTimeout(resolve, 50));
      }
      expect(waiters).toBeGreaterThanOrEqual(requestCount);
      await runner.commitTransaction();
      const responses = await pending;
      expect(responses.filter(result => result.status === 401)).toHaveLength(MAX_CASHIER_CHECK_FAILURES_PER_ACTOR);
      const rateLimited = responses.filter(result => result.status === 429);
      expect(rateLimited).toHaveLength(3);
      for (const response of rateLimited) expect(response.body).toEqual(limited);
    } finally {
      try {
        if (runner.isTransactionActive) await runner.rollbackTransaction();
      } finally {
        await runner.release();
      }
    }
  });

  it("Approvals' counters are untouched", async () => {
    const approvals = connection.rawConnection.getRepository(TallyRegisterApproval);
    const before = await approvals.count();
    const { username } = await admin();
    const headers = await key();
    for (let attempt = 0; attempt < MAX_CASHIER_CHECK_FAILURES_PER_ACTOR; attempt++) {
      expect((await check({ username, password: 'wrong' }, headers)).status).toBe(401);
    }
    expect(await approvals.count()).toBe(before);
  });

  it('A password session is refused before the credential', async () => {
    const { username } = await admin();
    const login = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${username}", password: "${password}") { ... on CurrentUser { id } } }` }) });
    const token = login.headers.get('vendure-auth-token');
    expect(token).toEqual(expect.any(String));
    const before = await attempts().count();
    expect(await check({ username, password }, { Authorization: `Bearer ${token}` })).toMatchObject({ status: 403,
      body: { code: 'cashier_check_device_only', message: 'Only a device-key till checks a cashier here.' } });
    expect(await attempts().count()).toBe(before);
  });

  it('A soft-deleted API key does not make a password session a device', async () => {
    const { username, userId } = await admin();
    const headers = await key();
    const { lookupId } = server.app.get(ConfigService).authOptions.adminApiKeyStrategy.parse(headers['vendure-api-key'])!;
    const updated = await connection.rawConnection.createQueryBuilder().update('ApiKey').set({ userId, deletedAt: () => 'now()' })
      .where('"lookupId" = :lookupId', { lookupId }).execute();
    expect(updated.affected).toBe(1);
    const login = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${username}", password: "${password}") { ... on CurrentUser { id } } }` }) });
    const token = login.headers.get('vendure-auth-token');
    expect(token).toEqual(expect.any(String));
    const before = await attempts().count();
    expect(await check({ username, password }, { Authorization: `Bearer ${token}` })).toMatchObject({ status: 403,
      body: { code: 'cashier_check_device_only' } });
    expect(await attempts().count()).toBe(before);
  });

  it('A key without the till permission never reaches the route', async () => {
    const before = await attempts().count();
    for (const headers of [await key(await role(['ReadCatalog'])), {}]) {
      const result = await check({ username: 'anonymous', password }, headers);
      expect(result.status).toBe(403);
      expect(result.body.code).not.toBe('cashier_check_device_only');
      expect(await attempts().count()).toBe(before);
    }
  });

  it('The body is strict and never echoed', async () => {
    const headers = await key();
    const before = await attempts().count();
    const username = 'cashier';
    for (const body of [{ username, password, extra: true }, { username, password: '' }, { username, password: 'p'.repeat(1025) }, []]) {
      const result = await check(body, headers);
      expect(result).toMatchObject({ status: 400, body: { code: 'invalid_payload', message: expect.any(String) } });
      if ('password' in body && body.password) expect(result.body.message).not.toContain(body.password);
      if ('extra' in body) expect(result.body.message).toBe('unknown field in the body');
    }
    expect(await attempts().count()).toBe(before);
  });

  it('A store without native admin sign-in does not check', async () => {
    expect(configuredNativeStrategy([])).toBeUndefined();
    const options = server.app.get(ConfigService).authOptions;
    const strategies = options.adminAuthenticationStrategy;
    const headers = await key();
    const { username } = await admin();
    const before = await attempts().count();
    const info = async () => {
      const response = await fetch(`${base}/tally/v1/info`, { headers });
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      options.adminAuthenticationStrategy = [];
      expect(await check({ username, password }, headers)).toMatchObject({ status: 404,
        body: { code: 'cashier_check_unavailable', message: 'This store does not check cashier passwords.' } });
      expect(await attempts().count()).toBe(before);
      expect(await info()).not.toHaveProperty('cashierCheck');
    } finally { options.adminAuthenticationStrategy = strategies; }
    expect((await info()).cashierCheck).toEqual({ v: 2 });
  });
});
