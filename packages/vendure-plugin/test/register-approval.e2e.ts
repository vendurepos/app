import { createHash, randomUUID } from 'node:crypto';
import { SUPER_ADMIN_ROLE_CODE } from '@vendure/common/lib/shared-constants';
import { Logger, NativeAuthenticationStrategy, RequestContextService, Role, TransactionalConnection } from '@vendure/core';
import { parse } from 'graphql';
import { In, IsNull, Not } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { RegisterService, TallyCommand, TallyPosPlugin, TallyRegisterApproval, TallyRegisterClosure } from '../src';
import type { RegisterEnvelope } from '../src';
import { markTallyRoute } from '../src/config/strategies';
import type { CommandResult, RegisterCommandType } from '../src/vendored/commands';
import { TallyRegisterSession, TallyRegisterSessionAlias } from '../src/entities/register.entities';
import { attemptIdentifier } from '../src/service/attempt-identifier';
import { APPROVALS_BODY_MAX_BYTES, COMMANDS_BODY_MAX_BYTES, MAX_APPROVAL_FAILURES_PER_ACTOR, MAX_APPROVAL_FAILURES_PER_IDENTIFIER, MAX_DROPPED_COMMANDS_BYTES, REGISTER_LOCK_NAMESPACE } from '../src/service/constants';
import { RegisterApprovalService } from '../src/service/register-approval.service';
import { bootstrapSecondInstance, createPluginTestEnvironment } from './env';
import { orderCommand } from './payloads';

const NOW = Date.parse('2026-10-01T00:00:00.000Z');
const AT = '2026-09-30T10:00:00.000Z';
const THRESHOLD = 500;
const uuid = () => randomUUID();
let n = 0;
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');
const INVALID = { code: 'approval_invalid_credentials', message: 'The username or password is wrong.' };

// #332: register contract 3, with the plugin's approval option set (case 14, and each open below v3, turn it off).
describe('register approval (contract 3)', () => {
  const environment = createPluginTestEnvironment({}, [TallyPosPlugin.init({ registerApproval: { thresholdMinor: THRESHOLD } })]);
  const { server, adminClient, decode } = environment;
  let registers: RegisterService;
  let connection: TransactionalConnection;
  let base: string;
  let channelId: string;
  let manager: { email: string; userId: string };
  let second: Awaited<ReturnType<typeof bootstrapSecondInstance>>;
  let third: Awaited<ReturnType<typeof bootstrapSecondInstance>>;
  beforeAll(async () => {
    await environment.init();
    registers = server.app.get(RegisterService);
    connection = server.app.get(TransactionalConnection);
    base = await server.app.getUrl();
    channelId = (await adminClient.query<{ activeChannel: { id: string } }>(parse('query { activeChannel { id } }'))).activeChannel.id;
    manager = await admin(['ApproveTallyPosVariance'], 'Mia', 'Manager');
  });
  // All instances share the default config's authentication strategy objects, so close them only when the file ends (#1123, #1155).
  afterAll(async () => {
    await third?.app.close();
    await second?.app.close();
    await server.destroy();
  });

  async function admin(permissions: string[], firstName = 'Till', lastName = 'User', channelIds = [channelId]) {
    const { createRole } = await adminClient.query<{ createRole: { id: string } }>(parse(`mutation Role($input: CreateRoleInput!) {
      createRole(input: $input) { id } }`), { input: { code: `role-${uuid()}`, description: 'test', permissions, channelIds } });
    const email = `${uuid()}@staff.example`;
    const { createAdministrator } = await adminClient.query<{ createAdministrator: { user: { id: string } } }>(parse(`
      mutation Admin($input: CreateAdministratorInput!) { createAdministrator(input: $input) { user { id } } }`),
    { input: { firstName, lastName, emailAddress: email, password: 'secret-password', roleIds: [createRole.id] } });
    return { email, userId: decode(createAdministrator.user.id) };
  }
  // A till cashier of its own, so each test's failures count only against its own limit (test 30 passes a role without the till).
  async function cashier(permissions = ['TallyPosSell']) {
    const { email } = await admin(permissions);
    const response = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: `mutation { login(username: "${email}", password: "secret-password") { ... on CurrentUser { id } } }` }) });
    return `Bearer ${response.headers.get('vendure-auth-token')}`;
  }
  const superAdmin = () => `Bearer ${adminClient.getAuthToken()}`;
  // A null auth sends no Authorization header at all (test 30's anonymous caller).
  async function approve(body: unknown, auth: string | null = superAdmin(), channelToken?: string) {
    const response = await fetch(`${base}/tally/v1/register-approvals`, { method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(auth === null ? {} : { Authorization: auth }),
        ...(channelToken === undefined ? {} : { 'vendure-token': channelToken }) }, body: JSON.stringify(body) });
    return { status: response.status, body: await response.json(), headers: response.headers };
  }
  const request = (sessionId: string, extra: Record<string, unknown> = {}) =>
    ({ sessionId, variance: { cash: 600 }, username: manager.email, password: 'secret-password', ...extra });
  async function proofFor(sessionId: string, variance = { cash: 600 }) {
    const { status, body } = await approve(request(sessionId, { variance }));
    expect(status).toBe(200);
    return body.approval as string;
  }

  async function send(command: RegisterEnvelope, channelOrToken?: string) {
    const ctx = markTallyRoute(await server.app.get(RequestContextService).create({ apiType: 'custom', channelOrToken }));
    return registers.apply(ctx, command, { requestTimeMs: NOW });
  }
  const envelope = (type: RegisterCommandType, version: number, payload: Record<string, unknown>): RegisterEnvelope =>
    ({ id: uuid(), type, version, createdAt: AT, deviceId: 'till-1', attempt: 1, payload });
  const open = (s: string, r: string, version = 3) => envelope('register.session.open', version, { sessionId: s, registerId: r, openedAt: AT, countedFloatMinor: 10000 });
  // The server expects 10000 cash (the float, no sales), so its variance is counted − 10000; tillExpected says the till's own figure.
  const closure = (s: string, r: string, cash: number, extra: Record<string, unknown> = {}, version = 3) => envelope('register.closure.submit', version, {
    closureId: uuid(), sessionId: s, registerId: r, number: 1, openedAt: AT, closedAt: AT, tillExpected: { cash }, counted: { cash },
    periodSalesTotalMinor: 0, periodRefundsTotalMinor: 0, perpetualSalesTotalMinor: 0, perpetualRefundsTotalMinor: 0,
    unsyncedCount: 0, unsyncedTotalMinor: 0, softwareVersion: '3.20.0', orderIds: [], movementIds: [], ...extra });
  // #334: with the option set no session opens below v3, so such a send switches it off for that send alone.
  async function withoutApproval(command: RegisterEnvelope, channelOrToken?: string) {
    const saved = TallyPosPlugin.options.registerApproval;
    TallyPosPlugin.options.registerApproval = undefined;
    try {
      return await send(command, channelOrToken);
    } finally {
      TallyPosPlugin.options.registerApproval = saved;
    }
  }
  // A session below v3 is one opened before the option was set.
  async function session(version = 3, channelOrToken?: string) {
    const [s, r] = [uuid(), uuid()];
    expect(await (version < 3 ? withoutApproval : send)(open(s, r, version), channelOrToken)).toMatchObject({ status: 'applied' });
    return { s, r };
  }
  const ledger = (command: { id: string }) => connection.rawConnection.getRepository(TallyCommand).findOneBy({ id: command.id });
  const approvals = () => connection.rawConnection.getRepository(TallyRegisterApproval);
  async function refused(command: RegisterEnvelope, code: string, message: string, data: Record<string, unknown>) {
    const result = await send(command);
    expect(result).toEqual({ id: command.id, status: 'rejected', error: { code, message, data } });
    expect(await ledger(command)).toMatchObject({ status: 'rejected', result });
    expect(await send(command)).toEqual(result);
  }
  const invalid = (command: RegisterEnvelope, reason: string, variance = { cash: 600 }) =>
    refused(command, 'register_approval_invalid', `The approval is not valid for this closure: ${reason}`,
      { reason, sessionId: command.payload.sessionId, closureId: command.payload.closureId, variance });
  async function channel(code: string) {
    const { activeChannel } = await adminClient.query(parse('query { activeChannel { defaultTaxZone { id } } }'));
    const zone = activeChannel.defaultTaxZone.id;
    const { createChannel } = await adminClient.query(parse(`mutation Channel($input: CreateChannelInput!) {
      createChannel(input: $input) { ... on Channel { id } } }`), { input: { code, token: `${code}-token`, defaultLanguageCode: 'en',
      pricesIncludeTax: false, defaultCurrencyCode: 'EUR', availableCurrencyCodes: ['EUR'], defaultTaxZoneId: zone, defaultShippingZoneId: zone } });
    return createChannel.id as string;
  }
  const transition = (s: string) => envelope('register.session.transition', 3, { sessionId: s, status: 'closed', at: AT, approvedBy: 'mallory' });
  // reapproveClosure: the refused closure resent with a new command id and the proof, every other field as it was.
  const resend = (command: RegisterEnvelope, approval: string) => ({ ...command, id: uuid(), payload: { ...command.payload, approval } });
  async function closureRead(r: string) {
    const response = await fetch(`${base}/tally/v1/registers/${r}`, { headers: { Authorization: superAdmin() } });
    return (await response.json()).closures.items[0];
  }

  it('1. a manager with ApproveTallyPosVariance gets a proof; only its sha256 is stored, with the manager as approvedBy', async () => {
    const { s } = await session();
    const { status, body } = await approve(request(s));
    expect(status).toBe(200);
    expect(body).toEqual({ approval: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), approvedBy: manager.userId, approvedByName: 'Mia Manager',
      expiresAt: expect.any(String) });
    expect(Date.parse(body.expiresAt) - Date.now()).toBeGreaterThan(14 * 60_000);
    const row = await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) });
    expect(row).toMatchObject({ sessionId: s, variance: { cash: 600 }, approvedBy: manager.userId, targetIdentifier: attemptIdentifier(manager.email), usedAt: null });
    expect(JSON.stringify(row)).not.toContain(body.approval);
  });

  it('2. a wrong password and an unknown username answer the identical 401, and both rows count as failures', async () => {
    const { s } = await session();
    const auth = await cashier();
    const wrong = await approve(request(s, { password: 'not-the-password' }), auth);
    const unknown = await approve(request(s, { username: `${uuid()}@nobody.example` }), auth);
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(INVALID);
    expect(unknown.body).toEqual(wrong.body);
    const headers = (h: Headers) => [...h.entries()].filter(([name]) => name !== 'date');
    expect(headers(unknown.headers)).toEqual(headers(wrong.headers));
    expect(await approvals().countBy({ sessionId: s, tokenHash: IsNull() })).toBe(2);
  });

  it('2b. a password typed as the username is not stored', async () => {
    const { s } = await session();
    const username = `pw-${uuid()}`;
    expect((await approve(request(s, { username }), await cashier())).status).toBe(401);
    const row = await approvals().findOneOrFail({ where: { targetIdentifier: attemptIdentifier(username) }, order: { createdAt: 'DESC' } });
    expect(row.targetIdentifier).toBe(attemptIdentifier(username));
    expect(JSON.stringify(row)).not.toContain(username);
  });

  it('3. the 6th failure from one cashier, and the 11th for one username from cashiers under their own limit, answer 429', async () => {
    const { s } = await session();
    const one = await cashier();
    for (let i = 0; i < 5; i++) expect((await approve(request(s, { username: `${uuid()}@nobody.example` }), one)).status).toBe(401);
    expect(await approve(request(s, { username: `${uuid()}@nobody.example` }), one)).toMatchObject({ status: 429,
      body: { code: 'approval_rate_limited', message: 'Too many failed approvals. Try again in a few minutes.' } });
    const target = `${uuid()}@target.example`;
    for (const auth of [await cashier(), await cashier()]) {
      for (let i = 0; i < 5; i++) expect((await approve(request(s, { username: `  ${target.toUpperCase()} ` }), auth)).status).toBe(401);
    }
    expect((await approve(request(s, { username: target }), await cashier())).body.code).toBe('approval_rate_limited');
  });

  it("3b. the failure window does not depend on the session's time zone (#974)", async () => {
    const { s } = await session();
    const auth = await cashier();
    for (const [zone, createdAt, status] of [
      ['Etc/GMT+11', 'DEFAULT', 429],
      ['Etc/GMT-14', "now() - interval '16 minutes'", 200],
    ] as const) {
      const { email } = await admin(['ApproveTallyPosVariance']);
      const runner = connection.rawConnection.createQueryRunner();
      try {
        await runner.query(`SET TIME ZONE '${zone}'`);
        for (let attempt = 0; attempt < MAX_APPROVAL_FAILURES_PER_IDENTIFIER; attempt++) {
          await runner.query(`INSERT INTO tally_register_approval (id, "channelId", "requestedBy", "targetIdentifier", "approvedBy", "createdAt")
            VALUES ($1, $2, $3, $4, NULL, ${createdAt})`, [uuid(), decode(channelId), uuid(), attemptIdentifier(email)]);
        }
      } finally {
        await runner.query('RESET TIME ZONE');
        await runner.release();
      }
      const result = await approve(request(s, { username: email }), auth);
      expect(result.status).toBe(status);
      if (status === 429) expect(result.body.code).toBe('approval_rate_limited');
    }
  });

  it("4. an administrator without ApproveTallyPosVariance gets 403; a customer's correct credentials get the unknown username's 401", async () => {
    const { s } = await session();
    const auth = await cashier();
    const clerk = await admin(['ReadOrder']);
    expect(await approve(request(s, { username: clerk.email }), auth)).toMatchObject({ status: 403,
      body: { code: 'approval_forbidden', message: "This user can't approve register variances." } });
    const email = `${uuid()}@customer.example`;
    await adminClient.query(parse(`mutation C($input: CreateCustomerInput!, $password: String) { createCustomer(input: $input, password: $password) {
      ... on Customer { id } } }`), { input: { firstName: 'Cus', lastName: 'Tomer', emailAddress: email }, password: 'secret-password' });
    const shopLogin = await environment.shopClient.query(parse(`mutation { login(username: "${email}", password: "secret-password") {
      ... on CurrentUser { id } ... on ErrorResult { errorCode } } }`));
    expect(shopLogin.login).toEqual({ id: expect.any(String) });
    const customer = await approve(request(s, { username: email }), auth);
    const nobody = await approve(request(s, { username: `${uuid()}@nobody.example` }), auth);
    expect([customer.status, nobody.status]).toEqual([401, 401]);
    expect(customer.body).toEqual(nobody.body);
    expect(await approvals().countBy({ sessionId: s, tokenHash: IsNull() })).toBe(3);
  });

  it('5. an unknown session answers 404 and a closed one 409', async () => {
    expect(await approve(request(uuid()))).toMatchObject({ status: 404, body: { code: 'approval_session_unknown' } });
    const { s, r } = await session();
    expect(await send(closure(s, r, 10000))).toMatchObject({ status: 'applied' });
    expect(await approve(request(s))).toMatchObject({ status: 409, body: { code: 'approval_session_closed' } });
  });

  it('6. no Logger call carries the password, the proof or its hash while approving and failing', async () => {
    const spies = (['error', 'warn', 'info', 'verbose', 'debug'] as const).map(level => vi.spyOn(Logger, level));
    try {
      const { s } = await session();
      const proof = await proofFor(s);
      const auth = await cashier();
      await approve(request(s, { password: 'wrong-secret' }), auth);
      await approve(request(s, { username: `${uuid()}@nobody.example` }), auth);
      const logged = JSON.stringify(spies.flatMap(spy => spy.mock.calls));
      for (const secret of ['secret-password', 'wrong-secret', proof, sha256(proof)]) expect(logged).not.toContain(secret);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });

  it('7. a successful approval creates no Vendure session for the manager', async () => {
    const count = async () => (await connection.rawConnection.query('SELECT count(*)::int AS n FROM "session" WHERE "userId" = $1', [manager.userId]))[0].n;
    const before = await count();
    const { s } = await session();
    await proofFor(s);
    expect(await count()).toBe(before);
  });

  it('8. over the threshold with no proof is register_approval_required, carrying the server variance, not counted − tillExpected', async () => {
    const { s, r } = await session();
    // The till expects 10600 (no variance on its side); the server expects 10000, so the variance is 600.
    const command = closure(s, r, 10600);
    await refused(command, 'register_approval_required', `Session ${s} needs a manager's approval: its cash variance is over ${THRESHOLD}`,
      { sessionId: s, closureId: command.payload.closureId, thresholdMinor: THRESHOLD, variance: { cash: 600 } });
  });

  it('9a. register_approval_invalid unknown: a proof the store never issued', async () => {
    const { s, r } = await session();
    await invalid(closure(s, r, 10600, { approval: 'never-issued' }), 'unknown');
  });

  it('9b. register_approval_invalid used: a proof that already closed a session', async () => {
    const first = await session();
    const proof = await proofFor(first.s);
    expect(await send(closure(first.s, first.r, 10600, { approval: proof }))).toMatchObject({ status: 'applied' });
    const second = await session();
    await invalid(closure(second.s, second.r, 10600, { approval: proof }), 'used');
  });

  it('9c. register_approval_invalid expired: a proof past its expiresAt', async () => {
    const { s, r } = await session();
    const proof = await proofFor(s);
    await approvals().update({ tokenHash: sha256(proof) }, { expiresAt: new Date(Date.now() - 1000) });
    await invalid(closure(s, r, 10600, { approval: proof }), 'expired');
  });

  it('9d. register_approval_invalid session_mismatch: a proof for another session', async () => {
    const other = await session();
    const { s, r } = await session();
    await invalid(closure(s, r, 10600, { approval: await proofFor(other.s) }), 'session_mismatch');
  });

  it('9e. register_approval_invalid variance_mismatch: a proof for another variance', async () => {
    const { s, r } = await session();
    await invalid(closure(s, r, 10600, { approval: await proofFor(s, { cash: 700 }) }), 'variance_mismatch');
  });

  it("10. a valid proof applies with the manager's approvedBy, reads approvalVerified: true and marks the approval used", async () => {
    const { s, r } = await session();
    const proof = await proofFor(s);
    const command = closure(s, r, 10600, { approval: proof, approvedBy: 'till-label' });
    expect(await send(command)).toMatchObject({ status: 'applied', register: { closure: { variance: { cash: 600 }, approvalVerified: true } } });
    expect(await closureRead(r)).toMatchObject({ closureId: command.payload.closureId, approvedBy: manager.userId, approvalVerified: true });
    expect(await approvals().findOneByOrFail({ tokenHash: sha256(proof) })).toMatchObject({
      usedAt: expect.any(Date), usedByCommandId: command.id, closureId: command.payload.closureId });
  });

  it('11. a proof minted in one channel is unknown to a closure in another', async () => {
    await channel('approval-b');
    const a = await session();
    const proof = await proofFor(a.s);
    const b = await session(3, 'approval-b-token');
    const command = closure(b.s, b.r, 10600, { approval: proof });
    expect(await send(command, 'approval-b-token')).toEqual({ id: command.id, status: 'rejected', error: { code: 'register_approval_invalid',
      message: 'The approval is not valid for this closure: unknown',
      data: { reason: 'unknown', sessionId: b.s, closureId: command.payload.closureId, variance: { cash: 600 } } } });
  });

  it('12. a v2 closure over the threshold needs approval on a session opened at v3, and applies unverified on one opened at v2', async () => {
    const v3 = await session(3);
    const v2Closure = closure(v3.s, v3.r, 10600, {}, 2);
    await refused(v2Closure, 'register_approval_required', `Session ${v3.s} needs a manager's approval: its cash variance is over ${THRESHOLD}`,
      { sessionId: v3.s, closureId: v2Closure.payload.closureId, thresholdMinor: THRESHOLD, variance: { cash: 600 } });
    const v2 = await session(2);
    const applied = await send(closure(v2.s, v2.r, 10600, { approvedBy: 'manager-1' }, 2));
    expect(applied).toMatchObject({ status: 'applied', register: { closure: { variance: { cash: 600 } } } });
    expect(applied.register!.closure).not.toHaveProperty('approvalVerified');
    expect(await closureRead(v2.r)).toMatchObject({ approvedBy: 'manager-1', approvalVerified: false });
  });

  it("13. a transition's approvedBy never becomes a closure's approver", async () => {
    const under = await session();
    expect(await send(transition(under.s))).toMatchObject({ status: 'applied' });
    expect(await send(closure(under.s, under.r, 10100, { approvedBy: 'mallory' }))).toMatchObject({ status: 'applied',
      register: { closure: { approvalVerified: false } } });
    expect(await closureRead(under.r)).toMatchObject({ approvedBy: null, approvalVerified: false });
    const over = await session();
    const proof = await proofFor(over.s);
    expect(await send(transition(over.s))).toMatchObject({ status: 'applied' });
    expect(await send(closure(over.s, over.r, 10600, { approval: proof }))).toMatchObject({ status: 'applied' });
    expect(await closureRead(over.r)).toMatchObject({ approvedBy: manager.userId, approvalVerified: true });
  });

  it('14. with the option off, a v3 closure over the would-be threshold applies without a proof', async () => {
    const saved = TallyPosPlugin.options.registerApproval;
    TallyPosPlugin.options.registerApproval = undefined;
    try {
      const { s, r } = await session();
      expect(await send(closure(s, r, 10600))).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: false } } });
      expect(await closureRead(r)).toMatchObject({ approvedBy: null, approvalVerified: false });
    } finally {
      TallyPosPlugin.options.registerApproval = saved;
    }
  });

  it('16. a closure stored as a v2 closure would be reads approvalVerified: false, its approvedBy as the till sent it', async () => {
    const { s, r } = await session(2);
    expect(await send(closure(s, r, 10000, { approvedBy: 'manager-1' }, 2))).toMatchObject({ status: 'applied' });
    expect(await closureRead(r)).toMatchObject({ approvedBy: 'manager-1', approvalVerified: false });
  });

  it('17. a closure whose counted has no cash key is held to the server cash variance, and a proof for it applies', async () => {
    const { s, r } = await session();
    // deriveVariance maps only counted's keys; the server still expects the 10000 float in cash.
    const command = closure(s, r, 0, { tillExpected: {}, counted: {} });
    await refused(command, 'register_approval_required', `Session ${s} needs a manager's approval: its cash variance is over ${THRESHOLD}`,
      { sessionId: s, closureId: command.payload.closureId, thresholdMinor: THRESHOLD, variance: { cash: -10000 } });
    const applied = await send(resend(command, await proofFor(s, { cash: -10000 })));
    expect(applied).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: true } } });
    expect((applied as { register: { closure: { variance: unknown } } }).register.closure.variance).toEqual({});
    // The stored and applied variance stay deriveVariance's output (counted has no keys), not the approval's cash figure.
    const row = await connection.rawConnection.getRepository(TallyRegisterClosure).findOneByOrFail({ id: String(command.payload.closureId) });
    expect(row.variance).toEqual({});
  });

  let approvedAfterTransition: string;
  it('18. a session the till transitioned to closed is admitted, and its refused closure resent with the proof applies', async () => {
    const { s, r } = await session();
    expect(await send(transition(s))).toMatchObject({ status: 'applied' });
    const command = closure(s, r, 10600);
    expect(await send(command)).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required' } });
    expect(await send(resend(command, await proofFor(s)))).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: true } } });
    expect(await closureRead(r)).toMatchObject({ approvedBy: manager.userId, approvalVerified: true });
    approvedAfterTransition = s;
  });

  it("18b. once test 18's closure has applied, its session answers 409", async () => {
    expect(approvedAfterTransition).toBeDefined();
    expect(await approve(request(approvedAfterTransition))).toMatchObject({ status: 409, body: { code: 'approval_session_closed' } });
  });

  it('19. a superseded session answers 409', async () => {
    const { s, r } = await session();
    // A takeover from another till, at v3 as #334 requires; the same device would resume instead.
    const takeover = { ...envelope('register.session.open', 3, { sessionId: uuid(), registerId: r, openedAt: AT, countedFloatMinor: 10000,
      supersedes: s }), deviceId: 'till-2' };
    expect(await send(takeover)).toMatchObject({ status: 'applied', register: { superseded: { sessionId: s } } });
    expect(await approve(request(s))).toMatchObject({ status: 409, body: { code: 'approval_session_closed' } });
  });

  it('20. ApproveTallyPosVariance held only on another channel answers 403 for a session in this one', async () => {
    const elsewhere = await admin(['ApproveTallyPosVariance'], 'Else', 'Where', [await channel('approval-c')]);
    const { s } = await session();
    expect(await approve(request(s, { username: elsewhere.email }), await cashier())).toMatchObject({ status: 403,
      body: { code: 'approval_forbidden' } });
  });

  it("21. a SuperAdmin approves, and the closure stores the superadmin's user id as approvedBy", async () => {
    const { me } = await adminClient.query<{ me: { id: string } }>(parse('query { me { id } }'));
    const { s, r } = await session();
    const asCashier = await cashier();
    // Vendure gives the SuperAdmin role every assignable permission; take ours off so only SuperAdmin itself can admit it.
    const roles = connection.rawConnection.getRepository(Role);
    const role = await roles.findOneByOrFail({ code: SUPER_ADMIN_ROLE_CODE });
    await roles.update(role.id, { permissions: role.permissions.filter(permission => String(permission) !== 'ApproveTallyPosVariance') });
    let result: Awaited<ReturnType<typeof approve>>;
    try {
      result = await approve(request(s, { username: 'superadmin', password: 'superadmin' }), asCashier);
    } finally {
      await roles.update(role.id, { permissions: role.permissions });
    }
    const { status, body } = result;
    expect(role.permissions).toContain('ApproveTallyPosVariance');
    expect(status).toBe(200);
    expect(await send(closure(s, r, 10600, { approval: body.approval }))).toMatchObject({ status: 'applied' });
    expect(await closureRead(r)).toMatchObject({ approvedBy: decode(me.id), approvalVerified: true });
  });

  it('22. with the option set, a session opened at v2 closes over the threshold unapproved, and its record says so', async () => {
    const { s, r } = await session(2);
    expect(await send(closure(s, r, 10600, {}, 2))).toMatchObject({ status: 'applied' });
    expect(await closureRead(r)).toMatchObject({ approvedBy: null, approvalVerified: false });
  });

  // #334: while the option is set, a new session opens only at v3; a resume or a replay still answers as before.
  const sessions = () => connection.rawConnection.getRepository(TallyRegisterSession);
  async function needsV3(command: RegisterEnvelope) {
    expect(await send(command)).toEqual({ id: command.id, status: 'rejected', error: { code: 'unsupported_version',
      message: `register version ${command.version} cannot open a new session while manager approval is required; this server needs 3`,
      data: { register: 3 } } });
    expect(await ledger(command)).toBeNull();
    expect(await sessions().findOneBy({ id: String(command.payload.sessionId) })).toBeNull();
  }

  let refusedV1: RegisterEnvelope;
  it('23. a v1 open of a fresh session is refused unsupported_version, and nothing is stored', async () => {
    refusedV1 = open(uuid(), uuid(), 1);
    await needsV3(refusedV1);
  });

  it('24. a v2 open of a fresh session, and a v2 take-over, are refused the same way; the live session stays open', async () => {
    await needsV3(open(uuid(), uuid(), 2));
    const { s, r } = await session();
    await needsV3({ ...envelope('register.session.open', 2, { sessionId: uuid(), registerId: r, openedAt: AT, countedFloatMinor: 10000,
      supersedes: s }), deviceId: 'till-2' });
    const read = await fetch(`${base}/tally/v1/registers/${r}`, { headers: { Authorization: superAdmin() } });
    expect((await read.json()).session).toMatchObject({ id: s, status: 'open' });
  });

  it("25. test 23's command id and payload, resent at v3, apply", async () => {
    expect(refusedV1).toBeDefined();
    expect(await send({ ...refusedV1, version: 3 })).toMatchObject({ id: refusedV1.id, status: 'applied',
      register: { session: { id: refusedV1.payload.sessionId } } });
  });

  it('26. a v2 open stored with the option off replays its stored result once the option is on', async () => {
    const command = open(uuid(), uuid(), 2);
    const stored = await withoutApproval(command);
    expect(stored).toMatchObject({ status: 'applied' });
    expect(await send(command)).toEqual({ ...stored, status: 'duplicate' });
  });

  it('27. a v1 session resumes at v1 from the same device, with no new session row', async () => {
    const { s, r } = await session(1);
    expect(await send(open(s, r, 1))).toMatchObject({ status: 'applied', register: { session: { id: s } } });
    expect(await sessions().countBy({ registerId: r })).toBe(1);
  });

  it('28. a v2 session resumes at v2 from the same device under a new session id, which aliases the live session', async () => {
    const { s, r } = await session(2);
    const alias = uuid();
    expect(await send(open(alias, r, 2))).toMatchObject({ status: 'applied',
      register: { session: { id: s }, resumed: { fromSessionId: alias } } });
    expect(await connection.rawConnection.getRepository(TallyRegisterSessionAlias).findOneBy({ id: alias })).toMatchObject({ sessionId: s });
    expect(await sessions().countBy({ registerId: r })).toBe(1);
  });

  it('29. malformed bodies are refused 400 invalid_payload and count no attempt', async () => {
    const { s } = await session();
    const valid = request(s);
    const without = (field: string) => Object.fromEntries(Object.entries(valid).filter(([key]) => key !== field));
    const counted = { ...without('variance'), counted: { cash: 10600 } };
    const draftId = uuid();
    // One case per approvalBody branch, each a valid body (open session, variance, a manager's credentials) with one fault.
    const cases: Record<string, unknown> = {
      'not an object': [valid], 'unknown field': { ...valid, extra: 1 },
      'no sessionId': without('sessionId'), 'numeric sessionId': { ...valid, sessionId: 1 },
      'unknown tender': { ...valid, variance: { card: 600 } }, 'non-integer': { ...valid, variance: { cash: 1.5 } },
      'unsafe integer': { ...valid, variance: { cash: 2 ** 53 } }, 'no username': without('username'), 'no password': without('password'),
      // #1012: the counted form.
      'counted not an object': { ...counted, counted: 10600 }, 'counted an array': { ...counted, counted: [10600] },
      'counted unknown tender': { ...counted, counted: { card: 10600 } }, 'counted negative': { ...counted, counted: { cash: -1 } },
      'counted fractional': { ...counted, counted: { cash: 1.5 } }, 'counted unsafe': { ...counted, counted: { cash: 2 ** 53 } },
      'counted with variance': { ...valid, counted: { cash: 10600 } }, 'counted with closureId': { ...counted, closureId: uuid() },
      'counted with parkedSale': { ...without('sessionId'), variance: undefined, counted: { cash: 10600 }, takenBy: 'cashier-b',
        parkedSale: { draftId, parkedBy: 'cashier-a', parkedAt: new Date().toISOString() } },
    };
    for (const [label, body] of Object.entries(cases)) {
      const answer = await approve(body);
      expect.soft({ status: answer.status, body: answer.body }, label)
        .toEqual({ status: 400, body: { code: 'invalid_payload', message: expect.any(String) } });
      expect.soft(JSON.stringify(answer.body), label).not.toContain('secret-password');
    }
    expect(await approvals().countBy({ sessionId: s })).toBe(0);
    expect(await approvals().countBy({ draftId })).toBe(0);
  });

  it('30. a caller without the till permission is refused 403 and counts no attempt', async () => {
    const { s } = await session();
    const sent = vi.spyOn(globalThis, 'fetch');
    try {
      const anonymous = await approve(request(s), null);
      // The request really went out bare: no Authorization header and no cookie (Node's fetch keeps no cookie jar).
      const headers = new Headers(sent.mock.calls[0][1]?.headers);
      expect([headers.has('authorization'), headers.has('cookie')]).toEqual([false, false]);
      expect.soft(anonymous.status, 'anonymous').toBe(403);
    } finally {
      sent.mockRestore();
    }
    const clerk = await cashier(['ReadOrder']);
    expect.soft((await approve(request(s), clerk)).status, 'ReadOrder only').toBe(403);
    expect(await approvals().countBy({ sessionId: s })).toBe(0);
  });

  // 4.3d: a blind till (TallyPosSell only) learns no variance from a refusal, and asks for its proof by closure id.
  async function post(auth: string, command: RegisterEnvelope) {
    const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST', body: JSON.stringify({ commands: [command] }),
      headers: { 'Content-Type': 'application/json', Authorization: auth, 'X-Tally-Protocol': '1' } });
    expect(response.status).toBe(200);
    return (await response.json()).results[0];
  }
  async function blindRefusal() {
    const { s, r } = await session();
    const auth = await cashier();
    const command = closure(s, r, 10600);
    const fresh = await post(auth, command);
    return { s, r, auth, command, fresh, closureId: String(command.payload.closureId) };
  }

  it("31. a blind cashier's over-threshold closure is refused without the variance, fresh and replayed; a holder's replay carries it", async () => {
    const { s, auth, command, fresh, closureId } = await blindRefusal();
    expect(fresh).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required' } });
    expect(fresh.error.data).toEqual({ sessionId: s, closureId, thresholdMinor: THRESHOLD });
    expect(JSON.stringify(fresh)).not.toMatch(/"(variance|expected|tillExpected)"/);
    expect(await post(auth, command)).toEqual(fresh);
    expect((await post(superAdmin(), command)).error.data).toEqual({ sessionId: s, closureId, thresholdMinor: THRESHOLD, variance: { cash: 600 } });
  });

  it('32. the cashier gets a proof by closure id, without sending a variance, and the closure resent with it applies', async () => {
    const { s, r, auth, command, closureId } = await blindRefusal();
    const { status, body } = await approve({ sessionId: s, closureId, username: manager.email, password: 'secret-password' }, auth);
    expect(status).toBe(200);
    expect(body).not.toHaveProperty('variance');
    expect(await post(auth, resend(command, body.approval))).toMatchObject({ status: 'applied' });
    expect(await closureRead(r)).toMatchObject({ closureId, approvalVerified: true });
    expect((await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) })).variance).toEqual({ cash: 600 });
  });

  it('33. closure-id approvals are refused', async () => {
    const { s, auth, command, closureId } = await blindRefusal();
    const ask = (extra: Record<string, unknown>) => approve({ sessionId: s, username: manager.email, password: 'secret-password', ...extra }, auth);
    const UNKNOWN = { status: 404, body: { code: 'approval_request_unknown', message: 'The store has no refused closure to approve for this session.' } };
    expect(await ask({ closureId: uuid() })).toMatchObject(UNKNOWN);
    // The same closure id, refused under another session of this channel.
    const other = await session();
    expect(await ask({ sessionId: other.s, closureId })).toMatchObject(UNKNOWN);
    // The refusal moved to another channel: this channel holds no refusal for it.
    const elsewhere = decode(await channel('approval-d'));
    await connection.rawConnection.getRepository(TallyCommand).update({ id: command.id }, { channelId: String(elsewhere) });
    expect(await ask({ closureId })).toMatchObject(UNKNOWN);
    const BOTH = { status: 400, body: { code: 'invalid_payload', message: 'Expected exactly one of variance, closureId, counted, parkedSale or parkedDiscard' } };
    expect(await ask({ closureId, variance: { cash: 600 } })).toMatchObject(BOTH);
    expect(await ask({})).toMatchObject(BOTH);
  });

  describe('#1338: approval by closure id after an invalid proof', () => {
    it('N1. an expired proof on the first send can be replaced until the close applies', async () => {
      const { s, r } = await session();
      const proof = await proofFor(s);
      await approvals().update({ tokenHash: sha256(proof) }, { expiresAt: new Date(Date.now() - 1000) });
      const command = closure(s, r, 10600, { approval: proof });
      await invalid(command, 'expired');
      const ask = { sessionId: s, closureId: command.payload.closureId, username: manager.email, password: 'secret-password' };
      const { status, body } = await approve(ask);
      expect(status).toBe(200);
      expect((await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) })).variance).toEqual({ cash: 600 });
      expect(await send(resend(command, body.approval))).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: true } } });
      expect(await closureRead(r)).toMatchObject({ closureId: ask.closureId, approvedBy: manager.userId, approvalVerified: true });
      expect(await approve(ask)).toMatchObject({ status: 409, body: { code: 'approval_session_closed' } });
    });

    it.each(['unknown', 'used', 'session_mismatch', 'variance_mismatch'])('N2. a proof refused as %s can be replaced', async (reason) => {
      const { s, r } = await session();
      let approval = 'never-issued';
      if (reason === 'variance_mismatch') approval = await proofFor(s, { cash: 700 });
      if (reason === 'used' || reason === 'session_mismatch') {
        const other = await session();
        approval = await proofFor(other.s);
        if (reason === 'used') expect(await send(closure(other.s, other.r, 10600, { approval }))).toMatchObject({ status: 'applied' });
      }
      const command = closure(s, r, 10600, { approval });
      await invalid(command, reason);
      const { status, body } = await approve({ sessionId: s, closureId: command.payload.closureId, username: manager.email, password: 'secret-password' });
      expect(status).toBe(200);
      expect(await send(resend(command, body.approval))).toMatchObject({ status: 'applied' });
    });

    it('N3. a paid-in after the counted approval changes the variance to approve', async () => {
      const { s, r } = await session();
      const proof = await countedProof(s);
      expect((await approvals().findOneByOrFail({ tokenHash: sha256(proof) })).variance).toEqual({ cash: 600 });
      const movementId = uuid();
      expect(await send(paidIn(s, movementId))).toMatchObject({ status: 'applied' });
      const command = closure(s, r, 10600, { approval: proof, movementIds: [movementId] });
      await invalid(command, 'variance_mismatch', { cash: 580 });
      const { status, body } = await approve({ sessionId: s, closureId: command.payload.closureId, username: manager.email, password: 'secret-password' });
      expect(status).toBe(200);
      expect((await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) })).variance).toEqual({ cash: 580 });
      expect(await send(resend(command, body.approval))).toMatchObject({ status: 'applied', register: { closure: { variance: { cash: 580 } } } });
    });

    it('N4. the newest refusal wins when a paid-in arrives between missing and invalid proofs', async () => {
      const { s, r } = await session();
      const movementId = uuid();
      const command = closure(s, r, 10600, { movementIds: [movementId] });
      const { closureId } = command.payload;
      await refused(command, 'register_approval_required', `Session ${s} needs a manager's approval: its cash variance is over ${THRESHOLD}`,
        { sessionId: s, closureId, thresholdMinor: THRESHOLD, variance: { cash: 600 } });
      expect(await send(paidIn(s, movementId))).toMatchObject({ status: 'applied' });
      const next = resend(command, 'never-issued');
      await invalid(next, 'unknown', { cash: 580 });
      const { status, body } = await approve({ sessionId: s, closureId, username: manager.email, password: 'secret-password' });
      expect(status).toBe(200);
      expect((await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) })).variance).toEqual({ cash: 580 });
      expect(await send(resend(next, body.approval))).toMatchObject({ status: 'applied' });
    });

    it.each(['blind cashier', 'superadmin'])('N5. a %s receives no invalid-proof variance, fresh or replayed', async (role) => {
      const { s, r } = await session();
      const auth = role === 'blind cashier' ? await cashier() : superAdmin();
      const command = closure(s, r, 10600, { approval: 'never-issued' });
      const fresh = await post(auth, command);
      expect(fresh).toMatchObject({ status: 'rejected', error: { code: 'register_approval_invalid' } });
      const data = { reason: 'unknown', sessionId: s, closureId: command.payload.closureId };
      expect(fresh.error.data).toEqual(data);
      expect(await post(auth, command)).toEqual(fresh);
      expect(await ledger(command)).toMatchObject({ result: { error: { data: { ...data, variance: { cash: 600 } } } } });
    });

    it('N6. after an old refusal, a wrong till variance produces a refusal with the store variance', async () => {
      const { s, r } = await session();
      const proof = await proofFor(s);
      await approvals().update({ tokenHash: sha256(proof) }, { expiresAt: new Date(Date.now() - 1000) });
      const command = closure(s, r, 10600, { approval: proof });
      await invalid(command, 'expired');
      const row = (await ledger(command))!;
      (row.result!.error as CommandResult['error'])!.data = { reason: 'expired' };
      await connection.rawConnection.getRepository(TallyCommand).save(row);
      const ask = { sessionId: s, closureId: command.payload.closureId, username: manager.email, password: 'secret-password' };
      expect(await approve(ask)).toMatchObject({ status: 404, body: { code: 'approval_request_unknown' } });
      const next = resend(command, await proofFor(s, { cash: 590 }));
      await invalid(next, 'variance_mismatch');
      const { status, body } = await approve(ask);
      expect(status).toBe(200);
      expect((await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) })).variance).toEqual({ cash: 600 });
      expect(await send(resend(next, body.approval))).toMatchObject({ status: 'applied' });
    });

    it('N7. an invalid proof refusal is scoped to its session and channel', async () => {
      const { s, r } = await session();
      const command = closure(s, r, 10600, { approval: 'never-issued' });
      await invalid(command, 'unknown');
      const ask = { sessionId: s, closureId: command.payload.closureId, username: manager.email, password: 'secret-password' };
      const unknown = { status: 404, body: { code: 'approval_request_unknown' } };
      expect(await approve({ ...ask, sessionId: (await session()).s })).toMatchObject(unknown);
      const elsewhere = decode(await channel('approval-invalid'));
      await connection.rawConnection.getRepository(TallyCommand).update({ id: command.id }, { channelId: String(elsewhere) });
      expect(await approve(ask)).toMatchObject(unknown);
    });

    it('N8. an expired proof can be replaced even under the threshold', async () => {
      const { s, r } = await session();
      const proof = await proofFor(s, { cash: 100 });
      await approvals().update({ tokenHash: sha256(proof) }, { expiresAt: new Date(Date.now() - 1000) });
      const command = closure(s, r, 10100, { approval: proof });
      await invalid(command, 'expired', { cash: 100 });
      const { status, body } = await approve({ sessionId: s, closureId: command.payload.closureId, username: manager.email, password: 'secret-password' });
      expect(status).toBe(200);
      expect(await send(resend(command, body.approval))).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: true } } });
    });
  });

  // #1012: the counted form. The store computes the variance from counted and its own live expected, by the close's formula.
  async function countedProof(sessionId: string, auth = superAdmin()) {
    const { status, body } = await approve({ sessionId, counted: { cash: 10600 }, username: manager.email, password: 'secret-password' }, auth);
    expect(status).toBe(200);
    return body.approval as string;
  }
  const paidIn = (s: string, movementId: string) => envelope('register.movement.record', 3,
    { movementId, sessionId: s, type: 'paid_in', amountMinor: 20, reason: 'float', createdAt: AT });

  it('34. a blind cashier gets a proof from its counted figures: no figure in the answer, the close variance stored, and the closure applies', async () => {
    const { s, r } = await session();
    const auth = await cashier();
    const { status, body } = await approve({ sessionId: s, counted: { cash: 10600 }, username: manager.email, password: 'secret-password' }, auth);
    expect(status).toBe(200);
    expect(body).toEqual({ approval: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), approvedBy: manager.userId, approvedByName: 'Mia Manager',
      expiresAt: expect.any(String) });
    expect(JSON.stringify(body)).not.toMatch(/"(variance|expected|counted|tillExpected)"/);
    expect(await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) })).toMatchObject({ sessionId: s, kind: 'variance', variance: { cash: 600 } });
    const command = closure(s, r, 10600, { approval: body.approval });
    expect(await post(auth, command)).toMatchObject({ status: 'applied' });
    expect(await closureRead(r)).toMatchObject({ closureId: command.payload.closureId, approvedBy: manager.userId, approvalVerified: true });
  });

  it('35. a counted proof is refused variance_mismatch when a movement lands between the approval and the close', async () => {
    const { s, r } = await session();
    const proof = await countedProof(s);
    const movementId = uuid();
    expect(await send(paidIn(s, movementId))).toMatchObject({ status: 'applied' });
    await invalid(closure(s, r, 10600, { approval: proof, movementIds: [movementId] }), 'variance_mismatch', { cash: 580 });
  });

  it("35b. a counted proof reads the session's live movements: a closure that leaves one out is refused variance_mismatch", async () => {
    const { s, r } = await session();
    expect(await send(paidIn(s, uuid()))).toMatchObject({ status: 'applied' });
    const proof = await countedProof(s);
    expect((await approvals().findOneByOrFail({ tokenHash: sha256(proof) })).variance).toEqual({ cash: 580 });
    await invalid(closure(s, r, 10600, { approval: proof, movementIds: [] }), 'variance_mismatch');
  });

  it('36. a counted proof is refused session_mismatch on another session, applies on its own, then is refused used', async () => {
    const a = await session();
    const b = await session();
    const proof = await countedProof(a.s);
    await invalid(closure(b.s, b.r, 10600, { approval: proof }), 'session_mismatch');
    expect(await send(closure(a.s, a.r, 10600, { approval: proof }))).toMatchObject({ status: 'applied', register: { closure: { approvalVerified: true } } });
    const c = await session();
    await invalid(closure(c.s, c.r, 10600, { approval: proof }), 'used');
  });

  it('37. the counted form: a wrong password is 401 and counts a failure; an unknown session is 404 and a closed one 409', async () => {
    const { s, r } = await session();
    const auth = await cashier();
    // A manager of its own, so this failure never pushes manager's username toward the per-identifier limit (T10).
    const own = await admin(['ApproveTallyPosVariance'], 'Mia', 'Manager');
    const ask = (extra: Record<string, unknown> = {}) =>
      approve({ sessionId: s, counted: { cash: 10600 }, username: own.email, password: 'secret-password', ...extra }, auth);
    const failures = () => approvals().countBy({ sessionId: s, approvedBy: IsNull() });
    const before = await failures();
    expect(await ask({ password: 'not-the-password' })).toMatchObject({ status: 401, body: INVALID });
    expect(await failures()).toBe(before + 1);
    expect(await ask({ sessionId: uuid() })).toMatchObject({ status: 404, body: { code: 'approval_session_unknown' } });
    expect(await send(closure(s, r, 10000))).toMatchObject({ status: 'applied' });
    expect(await ask()).toMatchObject({ status: 409, body: { code: 'approval_session_closed' } });
  });

  it("38. a counted proof over a session with a cash sale and its cash refund: the store's figures agree and the closure applies", async () => {
    const { s, r } = await session();
    async function applied(command: unknown): Promise<CommandResult> {
      const response = await fetch(`${base}/tally/v1/commands`, { method: 'POST', body: JSON.stringify({ commands: [command] }),
        headers: { 'Content-Type': 'application/json', Authorization: superAdmin(), 'X-Tally-Protocol': '1' } });
      expect(response.status).toBe(200);
      const result = (await response.json()).results[0];
      expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
      return result;
    }
    const sale = orderCommand([{ variantId: environment.variantIds.mug[0], unitPriceMinor: 1000, quantity: 1, taxInclusive: true }],
      [{ method: 'cash', amountMinor: 1000 }]);
    Object.assign(sale.payload, { sessionId: s, registerId: r, createdAt: AT });
    const { clientOrderId } = sale.payload;
    const result = await applied({ ...sale, createdAt: AT, version: 10 });
    const orderId = result.serverRefs!.orderId;
    const { order } = await adminClient.query<{ order: { lines: Array<{ id: string; quantity: number }> } }>(
      parse(`query Order($id: ID!) { order(id: $id) { lines { id quantity } } }`), { id: orderId });
    const refund = await applied({ id: uuid(), type: 'order.refund', version: 1, createdAt: AT, deviceId: 'till-1', attempt: 1,
      payload: { clientRefundId: uuid(), orderId, sessionId: s, registerId: r, createdAt: AT,
        lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })),
        shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till', totalMinor: 1000 } });
    expect(refund.refund?.byMethod).toEqual({ cash: 1000 });
    const proof = await countedProof(s);
    expect((await approvals().findOneByOrFail({ tokenHash: sha256(proof) })).variance).toEqual({ cash: 600 });
    expect(await send(closure(s, r, 10600, { approval: proof, orderIds: [clientOrderId] }))).toMatchObject({ status: 'applied' });
    expect(await closureRead(r)).toMatchObject({ approvalVerified: true });
  });

  it('39. a counted proof with no cash key: the store still binds cash from its own expected', async () => {
    const { s, r } = await session();
    const counted = { external: 0 };
    const { status, body } = await approve({ sessionId: s, counted, username: manager.email, password: 'secret-password' }, superAdmin());
    expect(status).toBe(200);
    expect((await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) })).variance).toEqual({ external: 0, cash: -10000 });
    expect(await send(closure(s, r, 0, { approval: body.approval, counted, tillExpected: { cash: 10000 } }))).toMatchObject({ status: 'applied' });
  });

  // #595: a cash refund of 1000 made in session A whose answer the till only got in session B, on the same register. The till takes it
  // out of B's drawer; this store counts it in A. So the till expects 11000 in A and 9000 in B, the store 10000 in both.
  it("40. a late refund at threshold 0: each close applies with its proof, and a variance proof has to carry the store's figure", async () => {
    const saved = TallyPosPlugin.options.registerApproval;
    TallyPosPlugin.options.registerApproval = { thresholdMinor: 0 };
    const accepted = async (command: unknown): Promise<CommandResult> => {
      const result = await post(superAdmin(), command as RegisterEnvelope);
      expect(result, JSON.stringify(result.error)).toMatchObject({ status: 'applied' });
      return result;
    };
    const proof = async (sessionId: string, figure: Record<string, unknown>) => {
      const { status, body } = await approve({ sessionId, ...figure, username: manager.email, password: 'secret-password' });
      expect(status, JSON.stringify(body)).toBe(200);
      return body.approval as string;
    };
    /**
     * p1: session A with a cash sale and its refund, closed on 11000, exactly what the till expects. The till sees no variance and
     * asks for nothing; the store refuses with its own variance, and the manager approves that closure.
     */
    async function closedA() {
      const { s, r } = await session();
      const sale = orderCommand([{ variantId: environment.variantIds.mug[0], unitPriceMinor: 1000, quantity: 1, taxInclusive: true }],
        [{ method: 'cash', amountMinor: 1000 }]);
      Object.assign(sale.payload, { sessionId: s, registerId: r, createdAt: AT });
      const { orderId } = (await accepted({ ...sale, createdAt: AT, version: 10 })).serverRefs!;
      const { order } = await adminClient.query<{ order: { lines: Array<{ id: string; quantity: number }> } }>(
        parse(`query Order($id: ID!) { order(id: $id) { lines { id quantity } } }`), { id: orderId });
      const refund = await accepted({ id: uuid(), type: 'order.refund', version: 1, createdAt: AT, deviceId: 'till-1', attempt: 1,
        payload: { clientRefundId: uuid(), orderId, sessionId: s, registerId: r, createdAt: AT,
          lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })),
          shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till', totalMinor: 1000 } });
      expect(refund.refund?.byMethod).toEqual({ cash: 1000 });
      const close = closure(s, r, 11000, { orderIds: [sale.payload.clientOrderId] });
      const { closureId } = close.payload;
      expect(await post(superAdmin(), close)).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required',
        data: { sessionId: s, closureId, thresholdMinor: 0, variance: { cash: 1000 } } } });
      const applied = await accepted(resend(close, await proof(s, { closureId })));
      expect(applied.register?.closure).toMatchObject({ expected: { cash: 10000 }, variance: { cash: 1000 } });
      return r;
    }
    const sessionB = async (r: string) => {
      const s = uuid();
      expect(await send(open(s, r))).toMatchObject({ status: 'applied' });
      return s;
    };
    // B counted 8900: the till's own variance is −100, the store's −1100.
    const closeB = (s: string, r: string, approval: string) => closure(s, r, 8900, { number: 2, tillExpected: { cash: 9000 }, approval });
    try {
      // p2: B from the counted figures: the store works out −1100 itself.
      const first = await closedA();
      const b = await sessionB(first);
      const counted = await proof(b, { counted: { cash: 8900 } });
      expect((await approvals().findOneByOrFail({ tokenHash: sha256(counted) })).variance).toEqual({ cash: -1100 });
      expect((await accepted(closeB(b, first, counted))).register?.closure).toMatchObject({ expected: { cash: 10000 }, variance: { cash: -1100 } });

      // p3: B from a variance: the till's own −100 is refused, counted − (expected + late refund) applies.
      const other = await closedA();
      const later = await sessionB(other);
      const refusedClose = closeB(later, other, await proof(later, { variance: { cash: -100 } }));
      await invalid(refusedClose, 'variance_mismatch', { cash: -1100 });
      // The same closure id, sent again as a new command with the right proof.
      await accepted(resend(refusedClose, await proof(later, { variance: { cash: -1100 } })));
      expect(await closureRead(other)).toMatchObject({ closureId: refusedClose.payload.closureId, approvalVerified: true });
    } finally {
      TallyPosPlugin.options.registerApproval = saved;
    }
  });

  it.each([
    { name: 'p1: a counted proof has zero variance and the closure needs no proof', cash: 9000, withList: true },
    { name: 'p2: a short drawer claims the refund only after approval', cash: 8900, withList: true },
    { name: 'p3: a proof without the refund list fails with variance_mismatch', cash: 8900, withList: false },
  ])('$name', async ({ cash, withList }) => {
    const auth = await cashier(['TallyPosSell', 'TallyPosRefund']);
    const saved = TallyPosPlugin.options.registerApproval;
    TallyPosPlugin.options.registerApproval = { thresholdMinor: 0 };
    try {
      const { s, r } = await session(7);
      const sale = orderCommand([{ variantId: environment.variantIds.mug[0], unitPriceMinor: 1000, quantity: 1, taxInclusive: true }],
        [{ method: 'cash', amountMinor: 1000 }]);
      Object.assign(sale.payload, { sessionId: s, registerId: r, createdAt: AT });
      const sold = await post(auth, { ...sale, createdAt: AT, version: 10 } as unknown as RegisterEnvelope);
      expect(sold).toMatchObject({ status: 'applied' });
      const { orderId } = sold.serverRefs;
      const { order } = await adminClient.query<{ order: { lines: Array<{ id: string; quantity: number }> } }>(
        parse(`query Order($id: ID!) { order(id: $id) { lines { id quantity } } }`), { id: orderId });
      const clientRefundId = uuid();
      const refund = await post(auth, { id: uuid(), type: 'order.refund', version: 1, createdAt: AT, deviceId: 'till-1', attempt: 1,
        payload: { clientRefundId, orderId, sessionId: s, registerId: r, createdAt: AT,
          lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })),
          shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till', totalMinor: 1000 },
      } as unknown as RegisterEnvelope);
      expect(refund).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 1000 } } });
      expect(await send(closure(s, r, 11000, { orderIds: [sale.payload.clientOrderId], refundIds: [] }, 7))).toMatchObject({ status: 'applied' });

      const b = uuid(), refundIds = [clientRefundId];
      expect(await send(open(b, r, 7))).toMatchObject({ status: 'applied' });
      const close = closure(b, r, cash, { number: 2, tillExpected: { cash: 9000 }, refundIds }, 7);
      const claims = 'SELECT "closureId" FROM tally_register_closure_refund WHERE "clientRefundId" = $1';
      if (withList && cash === 8900) {
        expect(await send(close)).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required',
          data: { thresholdMinor: 0, variance: { cash: -100 } } } });
        expect(await connection.rawConnection.query(claims, refundIds)).toEqual([]);
      }
      const { status, body } = await approve({ sessionId: b, counted: { cash }, ...(withList ? { refundIds } : {}),
        username: manager.email, password: 'secret-password' }, auth);
      expect(status).toBe(200);
      const proof = await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) });
      expect(proof.variance).toEqual({ cash: withList ? cash - 9000 : -1100 });
      if (!withList) {
        await invalid(resend(close, body.approval), 'variance_mismatch', { cash: -100 });
      } else {
        expect(await send(cash === 9000 ? close : resend(close, body.approval))).toMatchObject({ status: 'applied',
          register: { closure: { expected: { cash: 9000 }, variance: { cash: cash - 9000 }, approvalVerified: cash === 8900 } } });
        expect(await connection.rawConnection.query(claims, refundIds)).toEqual([{ closureId: close.payload.closureId }]);
      }
    } finally {
      TallyPosPlugin.options.registerApproval = saved;
    }
  });

  it('p5: a counted proof without a list leaves out a refund another register named', async () => {
    const auth = await cashier(['TallyPosSell', 'TallyPosRefund']);
    const saved = TallyPosPlugin.options.registerApproval;
    TallyPosPlugin.options.registerApproval = { thresholdMinor: 0 };
    try {
      const { s, r } = await session(7);
      const sale = orderCommand([{ variantId: environment.variantIds.mug[0], unitPriceMinor: 1000, quantity: 1, taxInclusive: true }],
        [{ method: 'cash', amountMinor: 1000 }]);
      Object.assign(sale.payload, { sessionId: s, registerId: r, createdAt: AT });
      const sold = await post(auth, { ...sale, createdAt: AT, version: 10 } as unknown as RegisterEnvelope);
      expect(sold).toMatchObject({ status: 'applied' });
      const { orderId } = sold.serverRefs;
      const { order } = await adminClient.query<{ order: { lines: Array<{ id: string; quantity: number }> } }>(
        parse(`query Order($id: ID!) { order(id: $id) { lines { id quantity } } }`), { id: orderId });
      const clientRefundId = uuid();
      const refund = await post(auth, { id: uuid(), type: 'order.refund', version: 1, createdAt: AT, deviceId: 'till-1', attempt: 1,
        payload: { clientRefundId, orderId, sessionId: s, registerId: r, createdAt: AT,
          lines: order.lines.map(line => ({ orderLineId: line.id, quantity: line.quantity, restock: true })),
          shippingMinor: 0, adjustmentMinor: 0, destination: 'original_method', reason: 'Returned at till', totalMinor: 1000 },
      } as unknown as RegisterEnvelope);
      expect(refund).toMatchObject({ status: 'applied', refund: { byMethod: { cash: 1000 } } });

      const b = await session(7);
      expect(await send(closure(b.s, b.r, 9000, { refundIds: [clientRefundId] }, 7))).toMatchObject({ status: 'applied',
        register: { closure: { expected: { cash: 9000 } } } });

      const { status, body } = await approve({ sessionId: s, counted: { cash: 10900 },
        username: manager.email, password: 'secret-password' }, auth);
      expect(status).toBe(200);
      const proof = await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) });
      expect(proof.variance).toEqual({ cash: -100 });
      const close = closure(s, r, 10900, { orderIds: [sale.payload.clientOrderId], approval: body.approval }, 7);
      expect(await send(close)).toMatchObject({ status: 'applied',
        register: { closure: { expected: { cash: 11000 }, variance: { cash: -100 }, approvalVerified: true } } });
    } finally {
      TallyPosPlugin.options.registerApproval = saved;
    }
  });

  it.each([
    { name: 'v1: a counted proof includes held cash and verifies the closure', withList: true, variance: 600 },
    { name: 'v2: a counted proof omitting held cash is refused for variance_mismatch', withList: false, variance: 1200 },
  ])('$name', async ({ withList, variance }) => {
    const { s, r } = await session(7);
    const heldPayments = [{ clientPaymentId: uuid(), method: 'cash', amountMinor: 600 }];
    const { status, body } = await approve({ sessionId: s, counted: { cash: 11200 }, ...(withList ? { heldPayments } : {}),
      username: manager.email, password: 'secret-password' });
    expect(status).toBe(200);
    expect((await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) })).variance).toEqual({ cash: variance });
    const close = closure(s, r, 11200, { heldPayments, approval: body.approval }, 7);
    if (!withList) return invalid(close, 'variance_mismatch');
    expect(await send(close)).toMatchObject({ status: 'applied' });
    expect(await closureRead(r)).toMatchObject({ approvalVerified: true });
  });

  it('v3: counting 10600 requires approval only without the held cash', async () => {
    const { s, r } = await session(7);
    const heldPayments = [{ clientPaymentId: uuid(), method: 'cash', amountMinor: 600 }];
    expect(await send(closure(s, r, 10600, { heldPayments }, 7))).toMatchObject({ status: 'applied' });
    const other = await session(7);
    const result = await send(closure(other.s, other.r, 10600, {}, 7));
    expect(result).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required' } });
    expect(result.error!.data!.variance).toEqual({ cash: 600 });
  });

  it('v4: the proof and closure count the held 900 in place of the sale payment of 1000', async () => {
    const { s, r } = await session(7);
    const sale = orderCommand([{ variantId: environment.variantIds.mug[0], unitPriceMinor: 1000, quantity: 1, taxInclusive: true }],
      [{ method: 'cash', amountMinor: 1000 }]);
    Object.assign(sale.payload, { sessionId: s, registerId: r, createdAt: AT });
    const sold = await post(superAdmin(), { ...sale, createdAt: AT, version: 17 } as unknown as RegisterEnvelope);
    expect(sold).toMatchObject({ status: 'applied' });
    const heldPayments = [{ clientPaymentId: sale.payload.payments[0].clientPaymentId, method: 'cash', amountMinor: 900 }];
    const { status, body } = await approve({ sessionId: s, counted: { cash: 11500 }, heldPayments,
      username: manager.email, password: 'secret-password' });
    expect(status).toBe(200);
    expect((await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) })).variance).toEqual({ cash: 600 });
    const result = await send(closure(s, r, 11500, { orderIds: [sale.payload.clientOrderId], heldPayments, approval: body.approval }, 7));
    expect(result.status).toBe('applied');
    expect(result.register!.closure!.expected).toEqual({ cash: 10900 });
  });

  it("v5: the proof and closure count held cash from another session's order once", async () => {
    const { s, r } = await session(7), other = await session(7);
    const held = { clientPaymentId: uuid(), method: 'cash' as const, amountMinor: 600 };
    const payment = { ...held, sessionId: s };
    const sale = orderCommand([{ variantId: environment.variantIds.mug[0], unitPriceMinor: 1000, quantity: 1, taxInclusive: true }],
      [payment, { method: 'cash', amountMinor: 400 }]);
    Object.assign(sale.payload, { sessionId: other.s, registerId: other.r, createdAt: AT });
    const sold = await post(superAdmin(), { ...sale, createdAt: AT, version: 17 } as unknown as RegisterEnvelope);
    expect(sold).toMatchObject({ status: 'applied' });
    const { status, body } = await approve({ sessionId: s, counted: { cash: 11200 }, heldPayments: [held],
      username: manager.email, password: 'secret-password' });
    expect(status).toBe(200);
    expect((await approvals().findOneByOrFail({ tokenHash: sha256(body.approval) })).variance).toEqual({ cash: 600 });
    const result = await send(closure(s, r, 11200, { heldPayments: [held], approval: body.approval }, 7));
    expect(result.status).toBe('applied');
    expect(result.register!.closure!.expected).toEqual({ cash: 10600 });
  });

  // #515 S5: the closure lookup casts the result of every rejected row in the channel, so one stored lone-surrogate escape
  // broke every approval by closureId there. The envelope now refuses such a string, so the stored text is written directly.
  it('S5: a rejected ledger row whose stored result holds \\ud83d in its error message: an approval by closureId answers as before', async () => {
    const target = await blindRefusal();
    const other = await blindRefusal();
    const ask = () => approve({ sessionId: target.s, closureId: target.closureId, username: manager.email, password: 'secret-password' }, target.auth);
    const shape = ({ status, body }: { status: number; body: Record<string, unknown> }) =>
      ({ status, body: { ...body, approval: typeof body.approval, expiresAt: typeof body.expiresAt } });
    const earlier = await ask();
    expect(earlier.status).toBe(200);
    const table = connection.rawConnection.getRepository(TallyCommand).metadata.tableName;
    for (const command of [other.command, target.command]) {
      const [{ result }] = await connection.rawConnection.query(`SELECT "result" FROM "${table}" WHERE "id" = $1`, [command.id]);
      const stored = JSON.parse(result);
      expect(stored.error.code).toBe('register_approval_required');
      stored.error.message = `${stored.error.message} \ud83d`;
      await connection.rawConnection.query(`UPDATE "${table}" SET "result" = $1 WHERE "id" = $2`, [JSON.stringify(stored), command.id]);
      const [rewritten] = await connection.rawConnection.query(`SELECT "result" FROM "${table}" WHERE "id" = $1`, [command.id]);
      expect(rewritten.result).toContain(String.raw`\ud83d`);
    }
    const later = await ask();
    expect(shape(later)).toEqual(shape(earlier));
    expect((await approvals().findOneByOrFail({ tokenHash: sha256(later.body.approval) })).variance).toEqual({ cash: 600 });
  });

  type Subject = { draftId: string; parkedBy: string; parkedAt: string; takenBy: string };
  const stamp = () => `cashier-${uuid()}`;
  const subject = (): Subject => ({ draftId: uuid(), parkedBy: stamp(), parkedAt: new Date(Date.now() + n++).toISOString(), takenBy: stamp() });
  const takeover = ({ draftId, parkedBy, parkedAt, takenBy }: Subject, extra: Record<string, unknown> = {}) =>
    ({ parkedSale: { draftId, parkedBy, parkedAt }, takenBy, username: manager.email, password: 'secret-password', ...extra });
  async function whoAmI(auth: string) {
    const response = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth },
      body: JSON.stringify({ query: 'query { me { id } }' }) });
    return decode((await response.json()).data.me.id);
  }
  const issued = async (draftId: string) => (await approvals().findBy({ draftId })).filter(row => row.approvedBy !== null);

  // #970: the same route records a manager's take-over of a parked sale; no proof, so it can never approve a closure.
  describe('parked-sale take-over (#970)', () => {
    let first: Subject & { takenAt: string };

    it('T1. a manager with ApproveTallyPosVariance records the take-over: approver, time, draft, stamp and taker, and no proof', async () => {
      const auth = await cashier();
      const sale = subject();
      const { status, body } = await approve(takeover(sale), auth);
      expect(status).toBe(200);
      expect(body).toEqual({ takeover: { ...sale, approvedBy: manager.userId, approvedByName: 'Mia Manager', takenAt: expect.any(String) } });
      const row = await approvals().findOneByOrFail({ draftId: sale.draftId });
      expect(row).toMatchObject({ kind: 'parked_takeover', ...sale, approvedBy: manager.userId, approvedByName: 'Mia Manager',
        usedAt: expect.any(Date), tokenHash: null, expiresAt: null, sessionId: null, variance: null, requestedBy: await whoAmI(auth) });
      expect(row.usedAt!.toISOString()).toBe(body.takeover.takenAt);
      first = { ...sale, takenAt: body.takeover.takenAt };
    });

    it('T2. a wrong password answers 401, and the row stays unissued, a failure for the rate limit', async () => {
      const sale = subject();
      expect(await approve(takeover(sale, { password: 'not-the-password' }), await cashier())).toMatchObject({ status: 401, body: INVALID });
      expect(await approvals().findOneByOrFail({ draftId: sale.draftId })).toMatchObject({ kind: 'parked_takeover', approvedBy: null });
    });

    it('T3. an administrator without ApproveTallyPosVariance gets 403 with the take-over message', async () => {
      const clerk = await admin(['ReadOrder']);
      expect(await approve(takeover(subject(), { username: clerk.email }), await cashier())).toEqual({ status: 403, headers: expect.anything(),
        body: { code: 'approval_forbidden', message: "This user can't approve taking over a parked sale." } });
    });

    it("T4. T1's triple from a different taker answers 409 takeover_recorded before any credential check; nothing is stored", async () => {
      expect(first).toBeDefined();
      const auth = await cashier();
      const before = await approvals().countBy({ draftId: first.draftId });
      const RECORDED = { status: 409, body: { code: 'takeover_recorded', message: 'This parked sale was already taken over.',
        data: { takenBy: first.takenBy, approvedByName: 'Mia Manager', takenAt: first.takenAt } } };
      const again = { ...first, takenBy: stamp() };
      expect(await approve(takeover(again), auth)).toMatchObject(RECORDED);
      expect(await approve(takeover(again, { password: 'not-the-password' }), auth)).toMatchObject(RECORDED);
      expect(await approvals().countBy({ draftId: first.draftId })).toBe(before);
      expect(await issued(first.draftId)).toHaveLength(1);
    });

    it("T4b. T1's triple from T1's taker is a true retry: 200 with the original row, even with a wrong password, and no new row", async () => {
      const auth = await cashier();
      const before = await approvals().countBy({ draftId: first.draftId });
      const original = { status: 200, headers: expect.anything(), body: { takeover: { ...first, approvedBy: manager.userId, approvedByName: 'Mia Manager' } } };
      expect(await approve(takeover(first), auth)).toEqual(original);
      expect(await approve(takeover(first, { password: 'not-the-password' }), auth)).toEqual(original);
      expect(await approvals().countBy({ draftId: first.draftId })).toBe(before);
    });

    it('T5. the cycle A→B, B→A, A→B again: each park instance needs and gets its own approval', async () => {
      const auth = await cashier();
      const start = subject();
      const second = { ...start, parkedBy: start.takenBy, takenBy: start.parkedBy, parkedAt: subject().parkedAt };
      const third = { ...start, parkedAt: subject().parkedAt };
      const original = await approve(takeover(start), auth);
      expect(original).toMatchObject({ status: 200, body: { takeover: start } });
      expect(await approve(takeover(second), auth)).toMatchObject({ status: 200, body: { takeover: second } });
      expect(await approve(takeover(third, { password: 'not-the-password' }), auth)).toMatchObject({ status: 401, body: INVALID });
      expect(await approve(takeover(third), auth)).toMatchObject({ status: 200, body: { takeover: third } });
      expect((await issued(start.draftId)).map(row => row.parkedAt).sort()).toEqual([start.parkedAt, second.parkedAt, third.parkedAt].sort());
      expect(await approve(takeover(start), auth)).toEqual({ status: 200, headers: expect.anything(), body: original.body });
    });

    it('T6. no string a take-over answers with approves a closure: each is refused register_approval_invalid unknown', async () => {
      const { s, r } = await session();
      const command = closure(s, r, 10600);
      expect(await send(command)).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required' } });
      const { status, body } = await approve(takeover(subject()), await cashier());
      expect(status).toBe(200);
      expect(body).not.toHaveProperty('approval');
      const strings = Object.values(body.takeover as Record<string, unknown>).filter((value): value is string => typeof value === 'string');
      expect(strings).toEqual(expect.arrayContaining([body.takeover.draftId, body.takeover.takenAt]));
      for (const value of strings) {
        expect(await send(resend(command, value)), value).toMatchObject({ status: 'rejected',
          error: { code: 'register_approval_invalid', data: { reason: 'unknown' } } });
      }
    });

    it('T7. failed take-overs and failed variance approvals share one rate limit', async () => {
      const { s } = await session();
      const auth = await cashier();
      for (let i = 0; i < MAX_APPROVAL_FAILURES_PER_ACTOR - 2; i++) {
        expect((await approve(takeover(subject(), { password: 'not-the-password' }), auth)).status).toBe(401);
      }
      for (let i = 0; i < 2; i++) expect((await approve(request(s, { password: 'not-the-password' }), auth)).status).toBe(401);
      expect(await approve(request(s), auth)).toMatchObject({ status: 429, body: { code: 'approval_rate_limited' } });
    });

    it('T8. malformed take-over bodies are refused 400 invalid_payload with their messages, and nothing is stored', async () => {
      const sale = subject();
      const valid = takeover(sale);
      const cases: Array<[unknown, string]> = [
        [{ ...valid, variance: { cash: 600 } }, 'Expected exactly one of variance, closureId, counted, parkedSale or parkedDiscard'],
        [{ ...valid, sessionId: uuid() }, 'sessionId: not allowed with parkedSale'],
        [request(uuid(), { takenBy: sale.takenBy }), 'takenBy: allowed only with parkedSale'],
        [{ ...valid, takenBy: sale.parkedBy }, 'takenBy: expected a cashier other than parkedBy'],
        [{ ...valid, parkedSale: { ...valid.parkedSale, extra: 1 } }, 'parkedSale: expected { draftId, parkedBy, parkedAt }'],
        [{ ...valid, parkedSale: { draftId: sale.draftId, parkedBy: sale.parkedBy } }, 'parkedSale: expected { draftId, parkedBy, parkedAt }'],
        [{ ...valid, parkedSale: { ...valid.parkedSale, draftId: 'd'.repeat(65) } }, 'parkedSale.draftId: expected a non-empty string of at most 64 characters'],
      ];
      for (const parkedAt of ['yesterday', '2026-12-16T10:00:00Z', '2026-02-30T10:00:00.000Z']) {
        cases.push([{ ...valid, parkedSale: { ...valid.parkedSale, parkedAt } }, 'parkedSale.parkedAt: expected an ISO 8601 UTC timestamp']);
      }
      for (const [body, message] of cases) {
        const answer = await approve(body);
        expect.soft({ status: answer.status, body: answer.body }, message).toEqual({ status: 400, body: { code: 'invalid_payload', message } });
      }
      expect(await approvals().countBy({ draftId: sale.draftId })).toBe(0);
    });

    it('T9. GET /tally/v1/info advertises parkedTakeover: { v: 1 }', async () => {
      const response = await fetch(`${base}/tally/v1/info`, { headers: { Authorization: superAdmin() } });
      expect(response.status).toBe(200);
      expect((await response.json()).parkedTakeover).toEqual({ v: 1 });
    });

    it('T10. successful take-overs are not failures: one cashier records more than the failure limit, then a variance approval still issues', async () => {
      const auth = await cashier();
      for (let count = 0; count < MAX_APPROVAL_FAILURES_PER_ACTOR + 1; count++) {
        expect((await approve(takeover(subject()), auth)).status).toBe(200);
      }
      const { s } = await session();
      const { status, body } = await approve(request(s), auth);
      expect(status).toBe(200);
      expect(typeof body.approval).toBe('string');
    });

    it('T11. two takers of one parked sale, both admitted before either issues: exactly one 200, the other 409 takeover_recorded naming the winner, one row stored', async () => {
      // Use a separate manager so earlier failures for manager's username can't trigger a per-identifier 429 before the second request reaches the barrier.
      const own = await admin(['ApproveTallyPosVariance'], 'Mia', 'Manager');
      const auth = await cashier();
      const sale = subject();
      const other = { ...sale, takenBy: stamp() };
      let arrivals = 0;
      let release!: () => void;
      const bothAdmitted = new Promise<void>(resolve => { release = resolve; });
      const real = NativeAuthenticationStrategy.prototype.authenticate;
      const spy = vi.spyOn(NativeAuthenticationStrategy.prototype, 'authenticate').mockImplementation(async function (this: NativeAuthenticationStrategy, ...args: Parameters<typeof real>) {
        if (++arrivals === 2) release();
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('T11 barrier: the second take-over never reached the credential check')), 10_000);
        });
        await Promise.race([bothAdmitted, timeout]).finally(() => clearTimeout(timer));
        return real.apply(this, args);
      });
      try {
        const [a, b] = await Promise.all([approve(takeover(sale, { username: own.email }), auth), approve(takeover(other, { username: own.email }), auth)]);
        expect([a.status, b.status].sort()).toEqual([200, 409]);
        const [winner, loser] = a.status === 200 ? [a.body.takeover, b.body] : [b.body.takeover, a.body];
        expect([sale.takenBy, other.takenBy]).toContain(winner.takenBy);
        expect(loser).toMatchObject({ code: 'takeover_recorded', message: 'This parked sale was already taken over.',
          data: { takenBy: winner.takenBy, approvedByName: 'Mia Manager', takenAt: winner.takenAt } });
        const rows = await issued(sale.draftId);
        expect(rows).toHaveLength(1);
        expect(rows[0].takenBy).toBe(winner.takenBy);
        expect(await approvals().countBy({ draftId: sale.draftId })).toBe(1);
        expect(spy).toHaveBeenCalledTimes(2);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('parked-sale discard (U11)', () => {
    const discard = ({ draftId, parkedBy, parkedAt }: Subject, sessionId: string, discardedBy: string, extra: Record<string, unknown> = {}) =>
      ({ parkedDiscard: { draftId, parkedBy, parkedAt }, sessionId, discardedBy, username: manager.email, password: 'secret-password', ...extra });
    const first = subject();
    let firstSession: string;
    let firstBody: Record<string, unknown>;

    it('D1. a manager records a discard by the parking cashier, with the session id as sent', async () => {
      const auth = await cashier();
      const { s, r } = await session(2);
      firstSession = uuid();
      expect(await send(open(firstSession, r, 2))).toMatchObject({ status: 'applied', register: { session: { id: s }, resumed: { fromSessionId: firstSession } } });
      const payload = discard(first, firstSession, first.parkedBy);
      const { status, body } = await approve(payload, auth);
      expect(status).toBe(200);
      expect(body).toEqual({ discard: { ...payload.parkedDiscard, sessionId: firstSession, discardedBy: first.parkedBy,
        approvedBy: manager.userId, approvedByName: 'Mia Manager', discardedAt: expect.any(String) } });
      const row = await approvals().findOneByOrFail({ draftId: first.draftId });
      expect(row).toMatchObject({ kind: 'parked_discard', ...payload.parkedDiscard, sessionId: firstSession, takenBy: first.parkedBy,
        approvedBy: manager.userId, approvedByName: 'Mia Manager', requestedBy: await whoAmI(auth), targetIdentifier: attemptIdentifier(manager.email),
        variance: null, tokenHash: null, expiresAt: null });
      expect(row.usedAt!.toISOString()).toBe(body.discard.discardedAt);
      firstBody = body;
    });

    it('D2. a wrong password leaves an unissued row, not a replayable discard', async () => {
      const auth = await cashier();
      const own = await admin(['ApproveTallyPosVariance']);
      const payload = discard(subject(), (await session()).s, stamp(), { username: own.email });
      expect(await approve({ ...payload, password: 'wrong' }, auth)).toMatchObject({ status: 401, body: INVALID });
      expect(await approvals().findOneByOrFail({ draftId: payload.parkedDiscard.draftId })).toMatchObject({ kind: 'parked_discard', approvedBy: null });
      expect(await approve(payload, auth)).toMatchObject({ status: 200, body: { discard: { approvedBy: own.userId } } });
    });

    it('D3. a manager without approval permission gets the discard refusal', async () => {
      const clerk = await admin(['ReadOrder']);
      expect(await approve(discard(subject(), (await session()).s, stamp(), { username: clerk.email }), await cashier())).toMatchObject({ status: 403,
        body: { code: 'approval_forbidden', message: "This user can't approve discarding a parked sale." } });
    });

    it('D4. every replay of D1 returns the stored manager, session, cashier and time', async () => {
      const auth = await cashier();
      const other = await admin(['ApproveTallyPosVariance'], 'Max', 'Other');
      const original = discard(first, firstSession, first.parkedBy);
      const before = await approvals().countBy({ draftId: first.draftId });
      for (const payload of [discard(first, (await session()).s, stamp(), { password: 'wrong' }), { ...original, username: other.email }, original]) {
        const { status, body } = await approve(payload, auth);
        expect(status).toBe(200);
        expect(body).toEqual(firstBody);
      }
      expect(await approvals().countBy({ draftId: first.draftId })).toBe(before);
      expect(await issued(first.draftId)).toHaveLength(1);
    });

    it('D5. re-parking the same draft requires a new discard record', async () => {
      const auth = await cashier();
      const { s } = await session();
      const sale = subject();
      for (const parkedAt of [sale.parkedAt, new Date(Date.parse(sale.parkedAt) + 1).toISOString()]) {
        expect(await approve(discard({ ...sale, parkedAt }, s, sale.parkedBy), auth)).toMatchObject({ status: 200, body: { discard: { parkedAt } } });
      }
      expect(await issued(sale.draftId)).toHaveLength(2);
    });

    it('D6. a take-over refuses a discard before credentials and stores nothing more', async () => {
      const auth = await cashier();
      const sale = subject();
      const { s } = await session();
      const { status, body } = await approve(takeover(sale), auth);
      expect(status).toBe(200);
      for (const password of ['secret-password', 'wrong']) {
        expect(await approve(discard(sale, s, sale.takenBy, { password }), auth)).toEqual({ status: 409, headers: expect.anything(),
          body: { code: 'takeover_recorded', message: 'This parked sale was already taken over.',
            data: { takenBy: sale.takenBy, approvedByName: 'Mia Manager', takenAt: body.takeover.takenAt } } });
      }
      expect(await approvals().countBy({ draftId: sale.draftId })).toBe(1);
    });

    it('D7. a discard refuses a take-over before credentials and stores nothing more', async () => {
      const auth = await cashier();
      const sale = subject();
      const { status, body } = await approve(discard(sale, (await session()).s, sale.parkedBy), auth);
      expect(status).toBe(200);
      for (const password of ['secret-password', 'wrong']) {
        expect(await approve(takeover(sale, { password }), auth)).toEqual({ status: 409, headers: expect.anything(),
          body: { code: 'discard_recorded', message: 'This parked sale was already discarded.',
            data: { discardedBy: sale.parkedBy, approvedByName: 'Mia Manager', discardedAt: body.discard.discardedAt } } });
      }
      expect(await approvals().countBy({ draftId: sale.draftId })).toBe(1);
    });

    it('D8. a discard and a take-over both admitted before issue leave only the winner', async () => {
      const own = await admin(['ApproveTallyPosVariance']);
      const auth = await cashier();
      const sale = subject();
      const { s } = await session();
      let arrivals = 0;
      let release!: () => void;
      const bothAdmitted = new Promise<void>(resolve => { release = resolve; });
      const real = NativeAuthenticationStrategy.prototype.authenticate;
      const spy = vi.spyOn(NativeAuthenticationStrategy.prototype, 'authenticate').mockImplementation(async function (this: NativeAuthenticationStrategy, ...args: Parameters<typeof real>) {
        if (++arrivals === 2) release();
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('D8 barrier: the second request never reached the credential check')), 10_000);
        });
        await Promise.race([bothAdmitted, timeout]).finally(() => clearTimeout(timer));
        return real.apply(this, args);
      });
      try {
        const [take, drop] = await Promise.all([approve(takeover(sale, { username: own.email }), auth),
          approve(discard(sale, s, sale.takenBy, { username: own.email }), auth)]);
        expect([take.status, drop.status].sort()).toEqual([200, 409]);
        if (drop.status === 200) expect(take.body.code).toBe('discard_recorded');
        else expect(drop.body.code).toBe('takeover_recorded');
        expect(spy).toHaveBeenCalledTimes(2);
        expect(await approvals().countBy({ draftId: sale.draftId })).toBe(1);
        expect(await issued(sale.draftId)).toHaveLength(1);
      } finally {
        spy.mockRestore();
      }
    });

    it('D9. session refusals precede credentials but follow a stored replay', async () => {
      const auth = await cashier();
      const { s, r } = await session();
      const payload = discard(subject(), s, stamp());
      const original = await approve(payload, auth);
      expect(original.status).toBe(200);
      expect(await send(closure(s, r, 10000))).toMatchObject({ status: 'applied' });
      const replay = await approve({ ...payload, password: 'wrong' }, auth);
      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(original.body);
      for (const [id, status, code] of [[uuid(), 404, 'approval_session_unknown'], [s, 409, 'approval_session_closed']] as const) {
        const sale = subject();
        for (const password of ['secret-password', 'wrong']) {
          expect(await approve(discard(sale, id, stamp(), { password }), auth)).toMatchObject({ status, body: { code } });
        }
        expect(await approvals().countBy({ draftId: sale.draftId })).toBe(0);
      }
    });

    it('D10. no discard answer string can approve a closure', async () => {
      const { s, r } = await session();
      const command = closure(s, r, 10600);
      expect(await send(command)).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required' } });
      const { status, body } = await approve(discard(subject(), s, stamp()), await cashier());
      expect(status).toBe(200);
      expect(body).not.toHaveProperty('approval');
      for (const value of Object.values(body.discard)) {
        if (typeof value === 'string') expect(await send(resend(command, value))).toMatchObject({ status: 'rejected',
          error: { code: 'register_approval_invalid', data: { reason: 'unknown' } } });
      }
    });

    it('D11. failed discards count against the same actor limit as failed proofs', async () => {
      const auth = await cashier();
      const { s } = await session();
      const own = await admin(['ApproveTallyPosVariance']);
      const wrong = { username: own.email, password: 'wrong' };
      for (let count = 0; count < 3; count++) expect((await approve(discard(subject(), s, stamp(), wrong), auth)).status).toBe(401);
      for (let count = 0; count < MAX_APPROVAL_FAILURES_PER_ACTOR - 3; count++) expect((await approve(request(s, wrong), auth)).status).toBe(401);
      expect(await approve(request(s, { username: own.email }), auth)).toMatchObject({ status: 429, body: { code: 'approval_rate_limited' } });
    });

    it('D12. invalid discard shapes give their validation message and store no row', async () => {
      const auth = await cashier();
      const { s } = await session();
      const sale = subject();
      const valid = discard(sale, s, stamp());
      const oneOf = 'Expected exactly one of variance, closureId, counted, parkedSale or parkedDiscard';
      const cases: Array<[unknown, string]> = [
        [{ ...valid, parkedSale: valid.parkedDiscard }, oneOf], [{ ...valid, variance: {} }, oneOf],
        [{ ...valid, sessionId: undefined }, 'sessionId: expected a non-empty string of at most 64 characters'],
        [{ ...valid, takenBy: stamp() }, 'takenBy: allowed only with parkedSale'],
        [request(s, { discardedBy: stamp() }), 'discardedBy: allowed only with parkedDiscard'],
        [takeover(sale, { discardedBy: stamp() }), 'discardedBy: allowed only with parkedDiscard'],
        [{ ...valid, parkedDiscard: { ...valid.parkedDiscard, extra: 1 } }, 'parkedDiscard: expected { draftId, parkedBy, parkedAt }'],
        [{ ...valid, parkedDiscard: { ...valid.parkedDiscard, parkedAt: '2026-12-17T10:00:00Z' } }, 'parkedDiscard.parkedAt: expected an ISO 8601 UTC timestamp'],
      ];
      const before = await approvals().count();
      for (const [payload, message] of cases) {
        const { status, body } = await approve(payload, auth);
        expect({ status, body }).toEqual({ status: 400, body: { code: 'invalid_payload', message } });
      }
      expect(await approvals().count()).toBe(before);
    });

    it('D13. GET /tally/v1/info advertises parkedDiscard', async () => {
      const response = await fetch(`${base}/tally/v1/info`, { headers: { Authorization: await cashier() } });
      expect(response.status).toBe(200);
      expect((await response.json()).parkedDiscard).toEqual({ v: 1 });
    });

    it('D14. the database holds one issued parked row per sale, whatever its kind (#1098)', async () => {
      const sale = subject();
      const prefix = `d14-${uuid()}-`;
      const insert = (kind: 'parked_discard' | 'parked_takeover' | 'variance', parked: Subject | null, approvedBy: string | null) =>
        connection.rawConnection.query(`INSERT INTO "tally_register_approval"
          ("id", "channelId", "kind", "draftId", "parkedBy", "parkedAt", "requestedBy", "targetIdentifier", "approvedBy")
          VALUES ($1, '1', $2, $3, $4, $5, 'd14', 'd14', $6) RETURNING "id"`,
        [prefix + uuid(), kind, parked?.draftId ?? null, parked?.parkedBy ?? null, parked?.parkedAt ?? null, approvedBy])
          .catch(error => { throw error.driverError ?? error; });
      const duplicate = expect.objectContaining({ code: '23505', constraint: 'IDX_tally_register_approval_parked' });
      try {
        await expect(insert('parked_discard', sale, '1')).resolves.toHaveLength(1);
        await expect(insert('parked_discard', sale, '1')).rejects.toEqual(duplicate);
        await expect(insert('parked_takeover', sale, '1')).rejects.toEqual(duplicate);
        await expect(insert('parked_discard', sale, null)).resolves.toHaveLength(1);
        await expect(insert('parked_takeover', sale, null)).resolves.toHaveLength(1);
        const reparked = { ...subject(), draftId: sale.draftId, parkedBy: sale.parkedBy };
        await expect(insert('parked_takeover', reparked, '1')).resolves.toHaveLength(1);
        await expect(insert('variance', null, '1')).resolves.toHaveLength(1);
        await expect(insert('variance', null, '1')).resolves.toHaveLength(1);
      } finally {
        await connection.rawConnection.query(`DELETE FROM "tally_register_approval" WHERE "id" LIKE $1`, [`${prefix}%`]);
      }
    });
  });

  describe('parked approvals at REPEATABLE READ and SERIALIZABLE (#1123, #1155)', () => {
    let auth: string;
    let own: Awaited<ReturnType<typeof admin>>;
    let sale: Subject;
    let competitorId: string;
    const usedAt = '2026-12-17T12:34:56.789Z';
    const discard = ({ draftId, parkedBy, parkedAt }: Subject, sessionId: string, discardedBy: string) =>
      ({ parkedDiscard: { draftId, parkedBy, parkedAt }, sessionId, discardedBy, username: own.email, password: 'secret-password' });

    beforeAll(async () => {
      second = await bootstrapSecondInstance(connection.rawConnection.options.database as string,
        { dbConnectionOptions: { extra: { options: '-c default_transaction_isolation=repeatable\\ read' } } }, [TallyPosPlugin]);
      expect((await second.app.get(TransactionalConnection).rawConnection.query('SHOW default_transaction_isolation'))[0])
        .toEqual({ default_transaction_isolation: 'repeatable read' });
      third = await bootstrapSecondInstance(connection.rawConnection.options.database as string,
        { dbConnectionOptions: { extra: { options: '-c default_transaction_isolation=serializable' } } }, [TallyPosPlugin]);
      expect((await third.app.get(TransactionalConnection).rawConnection.query('SHOW default_transaction_isolation'))[0])
        .toEqual({ default_transaction_isolation: 'serializable' });
    });
    beforeEach(async () => {
      auth = await cashier();
      own = await admin(['ApproveTallyPosVariance'], 'Mia', 'Manager');
      sale = subject();
      competitorId = uuid();
    });

    async function approveAt(url: string, body: unknown, auth: string) {
      const response = await fetch(`${url}/tally/v1/register-approvals`, { method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: auth }, body: JSON.stringify(body) });
      return { status: response.status, body: await response.json() };
    }

    async function race(at: string, payload: ReturnType<typeof takeover | typeof discard>,
      competitor: { kind: 'parked_takeover' | 'parked_discard'; takenBy: string; sessionId?: string }) {
      const { draftId, parkedBy, parkedAt } = 'parkedSale' in payload ? payload.parkedSale : payload.parkedDiscard;
      const key = [REGISTER_LOCK_NAMESPACE, `approval-takeover:1:${draftId}:${parkedBy}:${parkedAt}`];
      let arrive!: () => void;
      let release!: () => void;
      const reached = new Promise<void>(resolve => { arrive = resolve; });
      const go = new Promise<void>(resolve => { release = resolve; });
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('#1123 barrier: the request never reached the credential check')), 10_000);
      });
      const real = NativeAuthenticationStrategy.prototype.authenticate;
      const spy = vi.spyOn(NativeAuthenticationStrategy.prototype, 'authenticate').mockImplementationOnce(async function (this: NativeAuthenticationStrategy, ...args: Parameters<typeof real>) {
        arrive();
        await Promise.race([go, timeout]);
        return real.apply(this, args);
      });
      try {
        const request = approveAt(at, payload, auth);
        await Promise.race([reached, timeout]);
        const runner = connection.rawConnection.createQueryRunner();
        await runner.connect();
        try {
          await runner.query('SELECT pg_advisory_lock($1, hashtext($2))', key);
          try {
            release();
            const deadline = Date.now() + 10_000;
            const waiting = `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
            while ((await runner.query(waiting))[0].n < 1) {
              if (Date.now() >= deadline) throw new Error('#1123: the issue step never waited on the parked lock');
              await new Promise(resolve => setTimeout(resolve, 20));
            }
            // At SERIALIZABLE the competitor reads then writes in its own serializable transaction, as a racing approval does, so the issue step fails with 40001 and the retry is what answers (#1155).
            const insert = () => runner.query(`INSERT INTO "tally_register_approval"
              ("id", "channelId", "kind", "draftId", "parkedBy", "parkedAt", "requestedBy", "targetIdentifier",
               "approvedBy", "takenBy", "approvedByName", "usedAt", "sessionId")
              VALUES ($1, '1', $2, $3, $4, $5, 'r1123', 'r1123', $6, $7, 'Rae Racer', $8, $9)`,
            [competitorId, competitor.kind, draftId, parkedBy, parkedAt, own.userId, competitor.takenBy, usedAt, competitor.sessionId ?? null]);
            if (at === third.url) {
              await runner.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
              await runner.query('SELECT count(*)::int AS n FROM "tally_register_approval" WHERE "draftId" = $1 AND "approvedBy" IS NOT NULL', [draftId]);
              await insert();
              await runner.query('COMMIT');
            } else {
              await insert();
            }
          } finally {
            await runner.query('SELECT pg_advisory_unlock($1, hashtext($2))', key);
          }
          return await request;
        } finally {
          await runner.release();
        }
      } finally {
        clearTimeout(timer!);
        release();
        spy.mockRestore();
      }
    }

    it('R1. the same taker gets the racing take-over and the pending row is gone', async () => {
      const { status, body } = await race(second.url, takeover(sale, { username: own.email }), { kind: 'parked_takeover', takenBy: sale.takenBy });
      expect(status).toBe(200);
      expect(body.takeover).toEqual({ ...sale, approvedBy: own.userId, approvedByName: 'Rae Racer', takenAt: usedAt });
      expect(await approvals().countBy({ draftId: sale.draftId })).toBe(1);
      expect(await issued(sale.draftId)).toHaveLength(1);
    });

    it('R2. another taker gets the recorded conflict', async () => {
      const takenBy = stamp();
      const result = await race(second.url, takeover(sale, { username: own.email }), { kind: 'parked_takeover', takenBy });
      expect(result).toEqual({ status: 409, body: { code: 'takeover_recorded', message: 'This parked sale was already taken over.',
        data: { takenBy, approvedByName: 'Rae Racer', takenAt: usedAt } } });
      expect(await approvals().countBy({ draftId: sale.draftId })).toBe(1);
    });

    it('R3. a discard racing a take-over gets takeover_recorded', async () => {
      const result = await race(second.url, discard(sale, (await session()).s, stamp()), { kind: 'parked_takeover', takenBy: sale.takenBy });
      expect(result).toMatchObject({ status: 409, body: { code: 'takeover_recorded' } });
      expect(await approvals().countBy({ draftId: sale.draftId })).toBe(1);
    });

    type Recorded = { recorded: RegisterApprovalService['recorded'] };
    it('R4. a missing record on the fresh read leaves the request pending and returns 500', async () => {
      const service = second.app.get(RegisterApprovalService);
      const real = service['recorded'].bind(service);
      const spy = vi.spyOn<Recorded, 'recorded'>(service as never, 'recorded');
      spy.mockImplementation(async (...args) => {
        if (spy.mock.calls.length === 3) await approvals().delete(competitorId);
        return real(...args);
      });
      try {
        const result = await race(second.url, takeover(sale, { username: own.email }), { kind: 'parked_takeover', takenBy: sale.takenBy });
        expect(result.status).toBe(500);
        expect(spy).toHaveBeenCalledTimes(3);
        expect(await approvals().findOneByOrFail({ draftId: sale.draftId, requestedBy: await whoAmI(auth) })).toMatchObject({ approvedBy: null });
        expect(await issued(sale.draftId)).toHaveLength(0);
      } finally {
        spy.mockRestore();
      }
    });

    it('R5. READ COMMITTED sees the racing take-over at issue without a fresh read', async () => {
      expect((await connection.rawConnection.query('SHOW default_transaction_isolation'))[0])
        .toEqual({ default_transaction_isolation: 'read committed' });
      const spy = vi.spyOn<Recorded, 'recorded'>(server.app.get(RegisterApprovalService) as never, 'recorded');
      try {
        const { status, body } = await race(base, takeover(sale, { username: own.email }), { kind: 'parked_takeover', takenBy: sale.takenBy });
        expect(status).toBe(200);
        expect(body.takeover).toEqual({ ...sale, approvedBy: own.userId, approvedByName: 'Rae Racer', takenAt: usedAt });
        expect(await approvals().countBy({ draftId: sale.draftId })).toBe(1);
        expect(spy).toHaveBeenCalledTimes(2);
      } finally {
        spy.mockRestore();
      }
    });

    it('R6. a burst of wrong take-over approvals at REPEATABLE READ stops at the per-actor limit', async () => {
      const requestCount = MAX_APPROVAL_FAILURES_PER_ACTOR + 3;
      // Vendure updates a session's active channel on its first use on an instance; at REPEATABLE READ concurrent first uses conflict (40001) before the plugin runs, so use the session once here.
      const warmup = await fetch(`${second.url}/tally/v1/registers`, {
        method: 'GET', headers: { Authorization: auth },
      });
      expect(warmup.status).toBe(200);
      const runner = connection.rawConnection.createQueryRunner();
      await runner.connect();
      try {
        await runner.startTransaction();
        await runner.query('LOCK TABLE "tally_register_approval" IN SHARE MODE');
        const pending = Promise.all(Array.from({ length: requestCount }, () =>
          approveAt(second.url, takeover(subject(), { username: `${uuid()}@unknown.example` }), auth)));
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
        const invalid = responses.filter(result => result.status === 401);
        expect(invalid).toHaveLength(MAX_APPROVAL_FAILURES_PER_ACTOR);
        for (const response of invalid) expect(response.body).toEqual(INVALID);
        const rateLimited = responses.filter(result => result.status === 429);
        expect(rateLimited).toHaveLength(3);
        for (const response of rateLimited) expect(response.body.code).toBe('approval_rate_limited');
        expect(await approvals().countBy({ requestedBy: await whoAmI(auth), approvedBy: IsNull() })).toBe(MAX_APPROVAL_FAILURES_PER_ACTOR);
      } finally {
        try {
          if (runner.isTransactionActive) await runner.rollbackTransaction();
        } finally {
          await runner.release();
        }
      }
    });

    it('S1. the same taker gets the racing take-over at SERIALIZABLE', async () => {
      const { status, body } = await race(third.url, takeover(sale, { username: own.email }), { kind: 'parked_takeover', takenBy: sale.takenBy });
      expect(status).toBe(200);
      expect(body.takeover).toEqual({ ...sale, approvedBy: own.userId, approvedByName: 'Rae Racer', takenAt: usedAt });
      expect(await approvals().countBy({ draftId: sale.draftId })).toBe(1);
      expect(await issued(sale.draftId)).toHaveLength(1);
    });

    it('S2. another taker gets the recorded conflict at SERIALIZABLE', async () => {
      const takenBy = stamp();
      const result = await race(third.url, takeover(sale, { username: own.email }), { kind: 'parked_takeover', takenBy });
      expect(result).toEqual({ status: 409, body: { code: 'takeover_recorded', message: 'This parked sale was already taken over.',
        data: { takenBy, approvedByName: 'Rae Racer', takenAt: usedAt } } });
      expect(await approvals().countBy({ draftId: sale.draftId })).toBe(1);
    });

    it('S3. a persistent serialization failure is tried 4 times, then answers 500, and the password is checked once', async () => {
      const service = third.app.get(RegisterApprovalService);
      const real = service['recorded'].bind(service);
      const recorded = vi.spyOn<Recorded, 'recorded'>(service as never, 'recorded')
        .mockImplementationOnce(real)
        .mockRejectedValue(Object.assign(new Error('could not serialize access'), { driverError: { code: '40001' } }));
      const authenticate = vi.spyOn(NativeAuthenticationStrategy.prototype, 'authenticate');
      try {
        const result = await approveAt(third.url, takeover(sale, { username: own.email }), auth);
        expect(result.status).toBe(500);
        expect(recorded).toHaveBeenCalledTimes(5);
        expect(authenticate).toHaveBeenCalledTimes(1);
        expect(await approvals().findOneByOrFail({ draftId: sale.draftId, requestedBy: await whoAmI(auth) })).toMatchObject({ approvedBy: null });
        expect(await issued(sale.draftId)).toHaveLength(0);
      } finally {
        authenticate.mockRestore();
        recorded.mockRestore();
      }
    });

    const dropItem = (overrides: Record<string, unknown> = {}) => ({ commandId: uuid(), registerId: 'reg-1151', type: 'register.movement.record',
      seq: 3, createdAt: AT, code: 'register_session_unknown', payload: { amountMinor: 1250, type: 'paid_out', reason: 'stamps' }, ...overrides });

    async function raceDrop(at: string, list: ReturnType<typeof dropItem>[], competitor: { droppedBy: string }) {
      const payload = { droppedCommands: list, droppedBy: 'cashier-1151', username: own.email, password: 'secret-password' };
      const droppedKey = sha256(JSON.stringify(list.map(c => c.commandId).sort()));
      const key = [REGISTER_LOCK_NAMESPACE, `approval-dropped:1:${droppedKey}`];
      let arrive!: () => void;
      let release!: () => void;
      const reached = new Promise<void>(resolve => { arrive = resolve; });
      const go = new Promise<void>(resolve => { release = resolve; });
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('#1151 barrier: the request never reached the credential check')), 10_000);
      });
      const real = NativeAuthenticationStrategy.prototype.authenticate;
      const spy = vi.spyOn(NativeAuthenticationStrategy.prototype, 'authenticate').mockImplementationOnce(async function (this: NativeAuthenticationStrategy, ...args: Parameters<typeof real>) {
        arrive();
        await Promise.race([go, timeout]);
        return real.apply(this, args);
      });
      try {
        const request = approveAt(at, payload, auth);
        await Promise.race([reached, timeout]);
        const runner = connection.rawConnection.createQueryRunner();
        await runner.connect();
        try {
          await runner.query('SELECT pg_advisory_lock($1, hashtext($2))', key);
          try {
            release();
            const deadline = Date.now() + 10_000;
            const waiting = `SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
            while ((await runner.query(waiting))[0].n < 1) {
              if (Date.now() >= deadline) throw new Error('#1151: the issue step never waited on the dropped lock');
              await new Promise(resolve => setTimeout(resolve, 20));
            }
            await runner.query(`INSERT INTO "tally_register_approval"
              ("id", "channelId", "kind", "droppedKey", "droppedCommands", "takenBy", "requestedBy", "targetIdentifier",
               "approvedBy", "approvedByName", "usedAt")
              VALUES ($1, '1', 'dropped_commands', $2, $3, $4, 'r1151', 'r1151', $5, 'Rae Racer', $6)`,
            [competitorId, droppedKey, JSON.stringify(list), competitor.droppedBy, own.userId, usedAt]);
          } finally {
            await runner.query('SELECT pg_advisory_unlock($1, hashtext($2))', key);
          }
          return { ...await request, droppedKey };
        } finally {
          await runner.release();
        }
      } finally {
        clearTimeout(timer!);
        release();
        spy.mockRestore();
      }
    }

    it('D1. the same cashier gets the racing drop at REPEATABLE READ and the pending row is gone', async () => {
      const list = [dropItem(), dropItem()];
      const { status, body, droppedKey } = await raceDrop(second.url, list, { droppedBy: 'cashier-1151' });
      expect(status).toBe(200);
      expect(body).toEqual({ drop: { id: competitorId, commandIds: list.map(c => c.commandId), droppedBy: 'cashier-1151',
        approvedBy: own.userId, approvedByName: 'Rae Racer', droppedAt: usedAt } });
      expect(await approvals().countBy({ droppedKey })).toBe(1);
    });

    it('D2. another cashier gets the recorded drop at REPEATABLE READ', async () => {
      const list = [dropItem(), dropItem()];
      const { status, body, droppedKey } = await raceDrop(second.url, list, { droppedBy: 'another-cashier' });
      expect(status).toBe(200);
      expect(body.drop.droppedBy).toBe('another-cashier');
      expect(await approvals().countBy({ droppedKey })).toBe(1);
    });

    type DroppedRecorded = { droppedRecorded: RegisterApprovalService['droppedRecorded'] };
    it('D3. a missing drop on the fresh read leaves the request pending and returns 500', async () => {
      const list = [dropItem(), dropItem()];
      const service = second.app.get(RegisterApprovalService);
      const real = service['droppedRecorded'].bind(service);
      const spy = vi.spyOn<DroppedRecorded, 'droppedRecorded'>(service as never, 'droppedRecorded');
      spy.mockImplementation(async (...args) => {
        if (spy.mock.calls.length === 3) await approvals().delete(competitorId);
        return real(...args);
      });
      try {
        const { status, droppedKey } = await raceDrop(second.url, list, { droppedBy: 'cashier-1151' });
        expect(status).toBe(500);
        expect(spy).toHaveBeenCalledTimes(3);
        expect(await approvals().findOneByOrFail({ droppedKey, requestedBy: await whoAmI(auth) })).toMatchObject({ approvedBy: null });
        expect(await approvals().countBy({ droppedKey, approvedBy: Not(IsNull()) })).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });

    it('D4. READ COMMITTED sees the racing drop at issue without a fresh read', async () => {
      const list = [dropItem(), dropItem()];
      const spy = vi.spyOn<DroppedRecorded, 'droppedRecorded'>(server.app.get(RegisterApprovalService) as never, 'droppedRecorded');
      try {
        const { status, body, droppedKey } = await raceDrop(base, list, { droppedBy: 'cashier-1151' });
        expect(status).toBe(200);
        expect(body).toEqual({ drop: { id: competitorId, commandIds: list.map(c => c.commandId), droppedBy: 'cashier-1151',
          approvedBy: own.userId, approvedByName: 'Rae Racer', droppedAt: usedAt } });
        expect(await approvals().countBy({ droppedKey })).toBe(1);
        expect(spy).toHaveBeenCalledTimes(2);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('dropped till updates (#1102)', () => {
    const item = (overrides: Record<string, unknown> = {}) => ({ commandId: uuid(), registerId: 'reg-1102', type: 'register.movement.record',
      seq: 3, createdAt: AT, code: 'register_session_unknown', payload: { amountMinor: 1250, type: 'paid_out', reason: 'stamps' }, ...overrides });
    const drop = (list: unknown[], extra: Record<string, unknown> = {}) => ({ droppedCommands: list, droppedBy: 'cashier-1102',
      username: manager.email, password: 'secret-password', ...extra });
    const rows = () => connection.getRepository(TallyRegisterApproval);
    const keyOf = (list: { commandId: string }[]) => sha256(JSON.stringify(list.map(command => command.commandId).sort()));

    it('X1. a manager records both updates in sent order with their full payloads and no proof', async () => {
      const auth = await cashier();
      const list = [item(), item({ code: null, payload: { nested: [{ amountMinor: 25 }, null] } })];
      const { status, body } = await approve(drop(list), auth);
      expect(status).toBe(200);
      const row = await rows().findOneByOrFail({ droppedKey: keyOf(list) });
      expect(body).toEqual({ drop: { id: row.id, commandIds: list.map(command => command.commandId), droppedBy: 'cashier-1102',
        approvedBy: manager.userId, approvedByName: 'Mia Manager', droppedAt: row.usedAt!.toISOString() } });
      expect(body).not.toHaveProperty('approval');
      expect(row).toMatchObject({ kind: 'dropped_commands', tokenHash: null, expiresAt: null, sessionId: null, variance: null,
        takenBy: 'cashier-1102', approvedBy: manager.userId, droppedKey: keyOf(list) });
      expect(row.droppedCommands).toEqual(list);
    });

    it('X2. a wrong password leaves only the pending attempt, without its payloads', async () => {
      const own = await admin(['ApproveTallyPosVariance'], 'Mia', 'Manager');
      const list = [item()];
      expect(await approve(drop(list, { username: own.email, password: 'wrong' }), await cashier())).toMatchObject({ status: 401, body: INVALID });
      const records = await rows().findBy({ droppedKey: keyOf(list) });
      expect(records).toHaveLength(1);
      expect(records[0]).toMatchObject({ approvedBy: null, droppedCommands: null });
    });

    it('X3. an administrator without variance approval permission cannot approve a drop', async () => {
      const clerk = await admin(['ReadOrder']);
      const list = [item()];
      const { status, body } = await approve(drop(list, { username: clerk.email }), await cashier());
      expect({ status, body }).toEqual({ status: 403, body: { code: 'approval_forbidden', message: "This user can't approve dropping till updates." } });
      expect(await rows().countBy({ droppedKey: keyOf(list), approvedBy: Not(IsNull()) })).toBe(0);
    });

    it('X4. replays return the original record before credentials, regardless of order or asking cashier', async () => {
      const auth = await cashier();
      const list = [item(), item()];
      const first = await approve(drop(list), auth);
      expect(first.status).toBe(200);
      const spy = vi.spyOn(NativeAuthenticationStrategy.prototype, 'authenticate');
      try {
        for (const extra of [{ password: 'wrong' }, { droppedBy: 'another-cashier', username: 'unknown', password: 'wrong' }]) {
          const replay = await approve(drop([...list].reverse(), extra), auth);
          expect(replay.status).toBe(200);
          expect(replay.body).toEqual(first.body);
        }
        expect(spy).not.toHaveBeenCalled();
        expect(await rows().countBy({ droppedKey: keyOf(list) })).toBe(1);
      } finally { spy.mockRestore(); }
    });

    it('X5. a list extended by one id gets its own issued record', async () => {
      const auth = await cashier();
      const list = [item(), item()];
      const extended = [...list, item()];
      const first = await approve(drop(list), auth);
      const second = await approve(drop(extended), auth);
      expect([first.status, second.status]).toEqual([200, 200]);
      expect(second.body.drop.id).not.toBe(first.body.drop.id);
      expect(await rows().countBy({ droppedKey: In([keyOf(list), keyOf(extended)]), approvedBy: Not(IsNull()) })).toBe(2);
    });

    it('X6. a list of two one byte too large writes no attempt; exactly the batch cap is stored whole', async () => {
      const auth = await cashier();
      const requestedBy = await whoAmI(auth);
      const before = await rows().countBy({ requestedBy });
      const list = [{ ...item(), payload: { pad: 'é' } }, { ...item(), payload: { pad: '' } }];
      const size = () => Buffer.byteLength(JSON.stringify(list));
      list[0].payload.pad += 'x'.repeat(MAX_DROPPED_COMMANDS_BYTES + 1 - size());
      expect(size()).toBe(MAX_DROPPED_COMMANDS_BYTES + 1);
      const { status, body } = await approve(drop(list), auth);
      expect({ status, body }).toEqual({ status: 413, body: { code: 'drop_too_large', message: 'These till updates are too large to record in one approval.' } });
      expect(await rows().countBy({ droppedKey: keyOf(list) })).toBe(0);
      expect(await rows().countBy({ requestedBy })).toBe(before);
      list[0].payload.pad = list[0].payload.pad.slice(0, -1);
      expect(size()).toBe(MAX_DROPPED_COMMANDS_BYTES);
      expect((await approve(drop(list), auth)).status).toBe(200);
      expect((await rows().findOneByOrFail({ droppedKey: keyOf(list) })).droppedCommands).toEqual(list);
    });

    it('X7. malformed drops return their exact validation message without storing an attempt', async () => {
      const auth = await cashier();
      const requestedBy = await whoAmI(auth);
      const before = await rows().countBy({ requestedBy });
      const sample = item();
      const count = 'droppedCommands: expected 1 to 50 till updates';
      const shape = 'droppedCommands: expected { commandId, registerId, type, seq, createdAt, code, payload } for each till update';
      const seq = 'droppedCommands.seq: expected a non-negative safe integer';
      const cases: Array<[unknown, string]> = [
        [drop([]), count], [drop(Array.from({ length: 51 }, () => item())), count],
        [drop([item({ code: undefined })]), shape], [drop([item({ extra: 1 })]), shape],
        [drop([item({ commandId: '' })]), 'droppedCommands.commandId: expected a non-empty string of at most 64 characters'],
        [drop([item({ seq: -1 })]), seq], [drop([item({ seq: 1.5 })]), seq],
        [drop([item({ code: 7 })]), 'droppedCommands.code: expected null or a non-empty string of at most 64 characters'],
        [drop([item({ payload: [] })]), 'droppedCommands.payload: expected an object'],
        [drop([sample, sample]), 'droppedCommands: each commandId at most once'],
        [drop([sample], { droppedBy: undefined }), 'droppedBy: expected a non-empty string of at most 255 characters'],
        [drop([sample], { sessionId: uuid() }), 'droppedCommands: not allowed with sessionId, variance, closureId, counted, parkedSale or parkedDiscard'],
        [request(uuid(), { droppedBy: 'cashier-1102' }), 'droppedBy: allowed only with droppedCommands'],
      ];
      for (const [invalid, message] of cases) {
        const { status, body } = await approve(invalid, auth);
        expect({ status, body }).toEqual({ status: 400, body: { code: 'invalid_payload', message } });
      }
      expect(await rows().countBy({ requestedBy })).toBe(before);
    });

    it('p4: refundIds is allowed only with counted and malformed lists leave no attempt', async () => {
      const auth = await cashier();
      const requestedBy = await whoAmI(auth);
      const before = await rows().countBy({ requestedBy });
      const { draftId, parkedBy, parkedAt } = subject();
      const form = { sessionId: uuid(), username: manager.email, password: 'secret-password' };
      const only = 'refundIds: allowed only with counted';
      const shape = 'refundIds: expected an array of non-empty strings of at most 64 characters';
      const cases: Array<[unknown, string]> = [
        [request(form.sessionId, { refundIds: [uuid()] }), only],
        [{ ...form, closureId: uuid(), refundIds: [uuid()] }, only],
        [takeover(subject(), { refundIds: [uuid()] }), only],
        [{ ...form, parkedDiscard: { draftId, parkedBy, parkedAt }, discardedBy: stamp(), refundIds: [uuid()] }, only],
        [drop([item()], { refundIds: [uuid()] }), only],
      ];
      for (const refundIds of ['bad', [''], ['x'.repeat(65)], ['\u0000']]) {
        cases.push([{ ...form, counted: { cash: 9000 }, refundIds }, shape]);
      }
      for (const [invalid, message] of cases) {
        const { status, body } = await approve(invalid, auth);
        expect({ status, body }).toEqual({ status: 400, body: { code: 'invalid_payload', message } });
      }
      expect(await rows().countBy({ requestedBy })).toBe(before);
    });

    it('v6: heldPayments outside counted and malformed lists are refused without an approval row', async () => {
      const auth = await cashier();
      const requestedBy = await whoAmI(auth);
      const before = await rows().countBy({ requestedBy });
      const { draftId, parkedBy, parkedAt } = subject();
      const form = { sessionId: uuid(), username: manager.email, password: 'secret-password' };
      const counted = { ...form, counted: { cash: 11200 } };
      const held = { clientPaymentId: uuid(), method: 'cash', amountMinor: 600 };
      const heldPayments = [held];
      const only = 'heldPayments: allowed only with counted';
      const cases: Array<[unknown, string]> = [
        [request(form.sessionId, { heldPayments }), only],
        [{ ...form, closureId: uuid(), heldPayments }, only],
        [takeover(subject(), { heldPayments }), only],
        [{ ...form, parkedDiscard: { draftId, parkedBy, parkedAt }, discardedBy: stamp(), heldPayments }, only],
        [drop([item()], { heldPayments }), only],
        [{ ...counted, heldPayments: 'bad' }, 'heldPayments: expected an array'],
        [{ ...counted, heldPayments: [{}] }, 'heldPayments[0]: expected exactly { clientPaymentId, method, amountMinor }'],
        [{ ...counted, heldPayments: [held, held] }, 'heldPayments[1].clientPaymentId: expected a unique non-empty string of at most 64 characters'],
        [{ ...counted, heldPayments: [{ ...held, clientPaymentId: '\u0000' }] },
          'heldPayments[0].clientPaymentId: expected a unique non-empty string of at most 64 characters'],
      ];
      for (const [invalid, message] of cases) {
        const { status, body } = await approve(invalid, auth);
        expect({ status, body }).toEqual({ status: 400, body: { code: 'invalid_payload', message } });
      }
      expect(await rows().countBy({ requestedBy })).toBe(before);
    });

    it('X8. no string returned by a drop approves a closure', async () => {
      const { s, r } = await session();
      const command = closure(s, r, 10600);
      expect(await send(command)).toMatchObject({ status: 'rejected', error: { code: 'register_approval_required' } });
      const { status, body } = await approve(drop([item(), item()]), await cashier());
      expect(status).toBe(200);
      expect(body).not.toHaveProperty('approval');
      for (const value of Object.values(body.drop).flat()) {
        if (typeof value === 'string') expect(await send(resend(command, value))).toMatchObject({ status: 'rejected',
          error: { code: 'register_approval_invalid', data: { reason: 'unknown' } } });
      }
    });

    it('X9. failed drops count against the actor limit for variance proofs', async () => {
      const auth = await cashier();
      const { s } = await session();
      const own = await admin(['ApproveTallyPosVariance'], 'Mia', 'Manager');
      for (let count = 0; count < MAX_APPROVAL_FAILURES_PER_ACTOR; count++) {
        expect((await approve(drop([item()], { username: own.email, password: 'wrong' }), auth)).status).toBe(401);
      }
      expect(await approve(request(s, { username: own.email }), auth)).toMatchObject({ status: 429, body: { code: 'approval_rate_limited' } });
    });

    it('X10. GET /tally/v1/info advertises the drop limits and the per-row ceiling', async () => {
      const response = await fetch(`${base}/tally/v1/info`, { headers: { Authorization: await cashier() } });
      expect(response.status).toBe(200);
      expect((await response.json()).droppedCommands).toEqual({ v: 1, maxCommands: 50, maxBytes: 65536, maxRowBytes: 1048576 });
    });

    it('X11. two admitted drops of one set of ids return the same record and leave just one row', async () => {
      const auth = await cashier();
      const own = await admin(['ApproveTallyPosVariance'], 'Mia', 'Manager');
      const list = [item(), item()];
      let arrivals = 0;
      let release!: () => void;
      const bothAdmitted = new Promise<void>(resolve => { release = resolve; });
      const real = NativeAuthenticationStrategy.prototype.authenticate;
      const spy = vi.spyOn(NativeAuthenticationStrategy.prototype, 'authenticate').mockImplementation(async function (this: NativeAuthenticationStrategy, ...args: Parameters<typeof real>) {
        if (++arrivals === 2) release();
        let timer: ReturnType<typeof setTimeout>;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('X11 barrier: the second drop never reached the credential check')), 10_000);
        });
        await Promise.race([bothAdmitted, timeout]).finally(() => clearTimeout(timer));
        return real.apply(this, args);
      });
      try {
        const [first, second] = await Promise.all([list, [...list].reverse()].map(commands => approve(drop(commands, { username: own.email }), auth)));
        expect([first.status, second.status]).toEqual([200, 200]);
        const records = await rows().findBy({ droppedKey: keyOf(list) });
        expect(records).toHaveLength(1);
        expect([first.body.drop.id, second.body.drop.id]).toEqual([records[0].id, records[0].id]);
        expect(spy).toHaveBeenCalledTimes(2);
      } finally { spy.mockRestore(); }
    });

    it('X12. the index rejects a second issued drop only in the same channel', async () => {
      const requestedBy = await whoAmI(await cashier());
      const prefix = `x12-${uuid()}-`;
      const droppedKey = keyOf([item()]);
      const insert = (channel: string, approvedBy: string | null) => connection.rawConnection.query(`INSERT INTO "tally_register_approval"
        ("id", "channelId", "kind", "droppedKey", "requestedBy", "targetIdentifier", "approvedBy")
        VALUES ($1, $2, 'dropped_commands', $3, $4, 'x12', $5) RETURNING "id"`, [prefix + uuid(), channel, droppedKey, requestedBy, approvedBy])
        .catch(error => { throw error.driverError ?? error; });
      try {
        await expect(insert(channelId, '1')).resolves.toHaveLength(1);
        await expect(insert(channelId, '1')).rejects.toMatchObject({ code: '23505', constraint: 'IDX_tally_register_approval_dropped' });
        await expect(insert(channelId, null)).resolves.toHaveLength(1);
        await expect(insert(channelId, null)).resolves.toHaveLength(1);
        await expect(insert(`${channelId}-other`, '1')).resolves.toHaveLength(1);
      } finally {
        await connection.rawConnection.query(`DELETE FROM "tally_register_approval" WHERE "id" LIKE $1`, [`${prefix}%`]);
      }
    });

    it('X15. a closure of 2,000 ids drops alone and the store keeps its full payload', async () => {
      const closure = item({ type: 'register.closure.submit', payload: { orderIds: Array.from({ length: 2000 }, () => uuid()) } });
      expect(Buffer.byteLength(JSON.stringify([closure]))).toBeGreaterThan(MAX_DROPPED_COMMANDS_BYTES);
      expect((await approve(drop([closure]), await cashier())).status).toBe(200);
      expect((await rows().findOneByOrFail({ droppedKey: keyOf([closure]) })).droppedCommands).toEqual([closure]);
    });

    it('X16. one update exactly at the commands body limit is stored whole; one byte over writes no attempt', async () => {
      const auth = await cashier();
      const requestedBy = await whoAmI(auth);
      const before = await rows().countBy({ requestedBy });
      const list = [{ ...item(), payload: { pad: 'é' } }];
      const size = () => Buffer.byteLength(JSON.stringify(list));
      list[0].payload.pad += 'x'.repeat(COMMANDS_BODY_MAX_BYTES + 1 - size());
      expect(size()).toBe(COMMANDS_BODY_MAX_BYTES + 1);
      const { status, body } = await approve(drop(list), auth);
      expect({ status, body }).toEqual({ status: 413, body: { code: 'drop_too_large', message: 'These till updates are too large to record in one approval.' } });
      expect(await rows().countBy({ droppedKey: keyOf(list) })).toBe(0);
      expect(await rows().countBy({ requestedBy })).toBe(before);
      list[0].payload.pad = list[0].payload.pad.slice(0, -1);
      expect(size()).toBe(COMMANDS_BODY_MAX_BYTES);
      expect((await approve(drop(list), auth)).status).toBe(200);
      expect((await rows().findOneByOrFail({ droppedKey: keyOf(list) })).droppedCommands).toEqual(list);
    });

    it('X17. a body over the approvals parser limit is answered as drop_too_large before any attempt', async () => {
      const auth = await cashier();
      const requestedBy = await whoAmI(auth);
      const before = await rows().countBy({ requestedBy });
      const list = [{ ...item(), payload: { pad: 'é' } }];
      const size = () => Buffer.byteLength(JSON.stringify(list));
      list[0].payload.pad += 'x'.repeat(APPROVALS_BODY_MAX_BYTES + 1 - size());
      expect(size()).toBe(APPROVALS_BODY_MAX_BYTES + 1);
      const { status, body } = await approve(drop(list), auth);
      expect({ status, body }).toEqual({ status: 413, body: { code: 'drop_too_large', message: 'These till updates are too large to record in one approval.' } });
      expect(await rows().countBy({ requestedBy })).toBe(before);
    });

    it('X13. no Logger call carries a password or payload while approving and failing', async () => {
      const auth = await cashier();
      const own = await admin(['ApproveTallyPosVariance'], 'Mia', 'Manager');
      const marker = `marker-1102-${uuid()}`;
      const spies = (['error', 'warn', 'info', 'verbose', 'debug'] as const).map(level => vi.spyOn(Logger, level));
      try {
        expect((await approve(drop([item({ payload: { marker } })], { username: own.email }), auth)).status).toBe(200);
        expect((await approve(drop([item({ payload: { marker } })], { username: own.email, password: 'wrong-secret' }), auth)).status).toBe(401);
        const logged = JSON.stringify(spies.flatMap(spy => spy.mock.calls));
        for (const secret of ['secret-password', 'wrong-secret', marker]) expect(logged).not.toContain(secret);
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    });

    it('X14. a replay is scoped to its channel: the same ids in another channel need credentials and get their own record', async () => {
      const code = `drop-b-${uuid().slice(0, 8)}`;
      const channelB = await channel(code);
      const channelToken = `${code}-token`;
      async function cashierInB() {
        const { email } = await admin(['TallyPosSell'], 'Till', 'User', [channelB]);
        const response = await fetch(`${base}/admin-api`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'vendure-token': channelToken },
          body: JSON.stringify({ query: `mutation { login(username: "${email}", password: "secret-password") { ... on CurrentUser { id } } }` }) });
        const token = response.headers.get('vendure-auth-token');
        expect(token).toBeTruthy();
        return `Bearer ${token}`;
      }
      const auth = await cashierInB();
      const own = await admin(['ApproveTallyPosVariance'], 'Mia', 'Manager', [channelB]);
      const list = [item(), item()];
      const first = await approve(drop(list), await cashier());
      expect(first.status).toBe(200);
      expect(await approve(drop(list, { username: own.email, password: 'wrong' }), auth, channelToken)).toMatchObject({ status: 401, body: INVALID });
      const second = await approve(drop(list, { username: own.email }), auth, channelToken);
      expect(second.status).toBe(200);
      expect(second.body.drop.id).not.toBe(first.body.drop.id);
      const records = await rows().findBy({ droppedKey: keyOf(list), approvedBy: Not(IsNull()) });
      expect(records).toHaveLength(2);
      expect(records[0].channelId).not.toBe(records[1].channelId);
    });

    it("X15. after the actor's failure limit a fresh drop answers 429 and stores nothing, while a recorded set still replays", async () => {
      const auth = await cashier();
      const recorded = [item()];
      const first = await approve(drop(recorded), auth);
      expect(first.status).toBe(200);
      for (let count = 0; count < MAX_APPROVAL_FAILURES_PER_ACTOR; count++) {
        expect((await approve(drop([item()], { username: `${uuid()}@nobody.example`, password: 'wrong' }), auth)).status).toBe(401);
      }
      const list = [item()];
      expect(await approve(drop(list), auth)).toMatchObject({ status: 429, body: { code: 'approval_rate_limited' } });
      expect(await rows().countBy({ droppedKey: keyOf(list) })).toBe(0);
      const replay = await approve(drop(recorded), auth);
      expect(replay.status).toBe(200);
      expect(replay.body).toEqual(first.body);
    });

    it("X16. after the username's failure limit, a fresh drop from a new till answers 429 and stores nothing", async () => {
      const own = await admin(['ApproveTallyPosVariance'], 'Mia', 'Manager');
      for (let till = 0; till < MAX_APPROVAL_FAILURES_PER_IDENTIFIER / MAX_APPROVAL_FAILURES_PER_ACTOR; till++) {
        const auth = await cashier();
        for (let count = 0; count < MAX_APPROVAL_FAILURES_PER_ACTOR; count++) {
          expect((await approve(drop([item()], { username: own.email, password: 'wrong' }), auth)).status).toBe(401);
        }
      }
      const list = [item()];
      expect(await approve(drop(list, { username: own.email }), await cashier())).toMatchObject({ status: 429, body: { code: 'approval_rate_limited' } });
      expect(await rows().countBy({ droppedKey: keyOf(list) })).toBe(0);
    });
  });
});
