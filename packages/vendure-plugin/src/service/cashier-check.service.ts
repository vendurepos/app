import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { Administrator, API_KEY_AUTH_STRATEGY_NAME, type AuthenticationStrategy, ConfigService, NativeAuthenticationStrategy, Permission,
  RequestContext, RequestContextService, TransactionalConnection } from '@vendure/core';
import { tallyPosSell } from '../config/permissions';
import { TallyCashierCheck } from '../entities/cashier-check.entity';
import { attemptIdentifier } from './attempt-identifier';
import { channelPermissions } from './channel-permissions';
import { CASHIER_CHECK_FAILURE_WINDOW_MS, MAX_CASHIER_CHECK_FAILURES_PER_ACTOR, MAX_CASHIER_CHECK_FAILURES_PER_IDENTIFIER, REGISTER_LOCK_NAMESPACE } from './constants';

export type CashierCheckBody = { username: string; password: string };

export function cashierCheckBody(body: unknown): CashierCheckBody | string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'Expected a body of { username, password }';
  if (Object.keys(body).some(key => key !== 'username' && key !== 'password')) return 'unknown field in the body';
  const text = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\u0000');
  if (!('username' in body) || !text(body.username, 255)) return 'username: expected a non-empty string';
  if (!('password' in body) || !text(body.password, 1024)) return 'password: expected a non-empty string';
  return { username: body.username, password: body.password };
}

export function configuredNativeStrategy(strategies: readonly AuthenticationStrategy[]): NativeAuthenticationStrategy | undefined {
  return strategies.find((strategy): strategy is NativeAuthenticationStrategy => strategy instanceof NativeAuthenticationStrategy);
}

const REFUSED = { status: 401, body: { code: 'cashier_check_refused', message: "The username or password is wrong, or this account can't use this till." } };

@Injectable()
export class CashierCheckService {
  constructor(private connection: TransactionalConnection, private contexts: RequestContextService, private config: ConfigService) {}

  async check(ctx: RequestContext, body: CashierCheckBody) {
    const strategy = configuredNativeStrategy(this.config.authOptions.adminAuthenticationStrategy);
    if (!strategy) return { status: 404, body: { code: 'cashier_check_unavailable', message: 'This store does not check cashier passwords.' } };
    if (ctx.session?.authenticationStrategy !== API_KEY_AUTH_STRATEGY_NAME) {
      return { status: 403, body: { code: 'cashier_check_device_only', message: 'Only a device-key till checks a cashier here.' } };
    }

    const requestedBy = String(ctx.activeUserId);
    const targetIdentifier = attemptIdentifier(body.username);
    const admitted = await this.connection.withTransaction(ctx, async tx => {
      const repo = this.connection.getRepository(tx, TallyCashierCheck);
      // #1155: READ COMMITTED lets the count see failures committed while waiting for the lock, whatever the database default.
      await repo.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      for (const key of [`cashier-actor:${requestedBy}`, `cashier-identifier:${targetIdentifier}`]) {
        await repo.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [REGISTER_LOCK_NAMESPACE, key]);
      }
      const failures = (column: string, value: string) => repo.createQueryBuilder('c').where(`c."verifiedAt" IS NULL AND c."${column}" = :value
        AND c."createdAt" > now() - (:ms * interval '1 millisecond')`, { value, ms: CASHIER_CHECK_FAILURE_WINDOW_MS }).getCount();
      if (await failures('requestedBy', requestedBy) >= MAX_CASHIER_CHECK_FAILURES_PER_ACTOR
        || await failures('targetIdentifier', targetIdentifier) >= MAX_CASHIER_CHECK_FAILURES_PER_IDENTIFIER) return;
      const id = randomUUID();
      await repo.insert({ id, channelId: String(ctx.channelId), requestedBy, targetIdentifier });
      return id;
    });
    if (!admitted) return { status: 429, body: { code: 'cashier_check_rate_limited', message: 'Too many failed sign-ins. Try again in a few minutes.' } };

    const adminCtx = await this.contexts.create({ apiType: 'admin', channelOrToken: ctx.channel });
    const user = await strategy.authenticate(adminCtx, { username: body.username, password: body.password });
    if (!user || user.verified === false) return REFUSED;
    const permissions = channelPermissions(user, ctx.channelId);
    if (!permissions?.some(permission => permission === Permission.SuperAdmin || permission === tallyPosSell.Permission || permission === Permission.CreateOrder)) return REFUSED;
    const admin = await this.connection.getRepository(ctx, Administrator).findOneBy({ user: { id: user.id } });
    if (!admin || admin.deletedAt) return REFUSED;
    const name = `${admin.firstName} ${admin.lastName}`.trim() || user.identifier;
    await this.connection.withTransaction(ctx, tx => this.connection.getRepository(tx, TallyCashierCheck).update(admitted, { verifiedAt: new Date(), administratorId: String(admin.id) }));
    return { status: 200, body: { checkId: admitted, id: String(user.id), identifier: user.identifier, name, permissions } };
  }
}
