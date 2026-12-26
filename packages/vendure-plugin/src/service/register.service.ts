import { createHash } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService, Order, RequestContext, TransactionalConnection } from '@vendure/core';
import { In, IsNull, Not, Raw } from 'typeorm';
import type { FindOptionsWhere, ObjectType } from 'typeorm';
import type { TallyClosureRead, TallyRegisterListItem, TallyRegisterRead } from '../api/registers.controller';
import {
  TallyRegister, TallyRegisterApproval, TallyRegisterClosure, TallyRegisterClosureRefund, TallyRegisterMovement, TallyRegisterSession, TallyRegisterSessionAlias, TallyRegisterSessionStatus,
} from '../entities/register.entities';
import { TallyCommand } from '../entities/tally-command.entity';
import type {
  CommandResult, OrderRefundEnvelope, RegisterClosureSubmitPayload, RegisterCommandEnvelope, RegisterCommandResult, RegisterCommandType,
  RegisterMovementRecordPayload, RegisterMovementVoidPayload, RegisterSessionOpenPayload, RegisterSessionSupersededData, RegisterSessionTransitionPayload,
} from '../vendored/commands';
import { countNoteOf } from '../vendored/count-note';
import { deriveSessionFigures, deriveVariance } from '../vendored/register-figures';
import type { RegisterConflictCode } from '../vendored/register-outcome';
import { registerPayloadErrors } from '../vendored/register-payload-shape';
import { isoResolutionFactor, isoRoundMinor } from './bridge-bound';
import { channelFailedCorrections, channelRefunds } from './channel-refunds';
import {
  CREATED_AT_SKEW_MS, Unstored, clientTimeRefusal, ledgerTablePath, nulRefusal, refuse, transientAfterClaim, versionRefusal,
} from './command-ledger';
// A namespace import: RegisterService has its own claim and replayAnswer methods.
import * as ledger from './command-ledger';
import { REGISTER_LOCK_NAMESPACE, REGISTER_VERSIONS } from './constants';
import { TransientCommandError } from './errors';
import { MoneyUnitsService, moneyUnitsExponentGap } from './money-units.service';
import { OrderCreateService, TEST_HOOKS_ENV } from './order-create.service';
import { jsonbOf } from './sql-json';
import { isTallyStripePayment } from './stripe-marker';
import { registerStrictErrors } from './strict-shape';

// Each type's client-time payload fields, in the order of its table in TallyUI's field-kinds.md.
const CLIENT_TIMES: Record<RegisterCommandType, string[]> = {
  'register.session.open': ['openedAt'],
  'register.session.transition': ['at'],
  'register.movement.record': ['createdAt'],
  'register.movement.void': ['createdAt'],
  'register.closure.submit': ['openedAt', 'closedAt'],
};
export const REGISTER_TYPES = Object.keys(CLIENT_TIMES) as RegisterCommandType[];

// The cash paid in and out that a closure counted: deriveSessionFigures' rule on the session's movements in movementIds.
const countedMovements = (movementIds: string[], sessionMovements: TallyRegisterMovement[]) => {
  const movements = sessionMovements.filter(row => movementIds.includes(row.id));
  const voided = new Set(movements.filter(row => row.type === 'void').map(row => row.voids));
  const sum = (type: 'paid_in' | 'paid_out') => movements
    .filter(row => row.type === type && !voided.has(row.id)).reduce((total, row) => total + row.amountMinor, 0);
  return { paidInMinor: sum('paid_in'), paidOutMinor: sum('paid_out') };
};

/** #332: the variance a closure's approval is bound to; deriveVariance maps only counted's keys, so cash is always set. */
export const closeApprovalVariance = (counted: Record<string, number>, expected: Record<string, number>) =>
  ({ ...deriveVariance(counted, expected), cash: (counted.cash ?? 0) - (expected.cash ?? 0) });

/** The plugin's `init` options, read at each command so a test may toggle them. */
export const TALLY_PLUGIN_OPTIONS = Symbol('TALLY_PLUGIN_OPTIONS');
export type RegisterApprovalOptions = { registerApproval?: { thresholdMinor: number } };
// Register v3 (ADR-082): the closure's opaque proof and the two refusals, which the vendored copies predate.
type ClosureSubmitPayload = RegisterClosureSubmitPayload & {
  approval?: string; openingFloat?: { countedMinor: number; expectedMinor?: number; varianceMinor?: number };
  countNote?: string;
  refundIds?: string[];
  heldPayments?: NonNullable<TallyRegisterClosure['heldPayments']>;
  leftOut?: NonNullable<TallyRegisterClosure['leftOut']>;
  latePayments?: NonNullable<TallyRegisterClosure['latePayments']>;
};
type ConflictCode = RegisterConflictCode | 'register_approval_required' | 'register_approval_invalid';
const sameFigures = (a: Record<string, number>, b: Record<string, number>) =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([key, value]) => b[key] === value);

// Every field named, never the entity spread: channelId and commandId stay unexposed.
const closureRead = (row: TallyRegisterClosure, session: TallyRegisterSession, movements: TallyRegisterMovement[]): TallyClosureRead => ({
  closureId: row.id, sessionId: row.sessionId, registerId: row.registerId, number: row.number, businessDay: row.businessDay,
  openedAt: row.openedAt, closedAt: row.closedAt, closedBy: row.closedBy, approvedBy: row.approvedBy,
  tillExpected: row.tillExpected, counted: row.counted, expected: row.expected, variance: row.variance,
  countNote: row.countNote, leftOut: row.leftOut, latePayments: row.latePayments,
  periodSalesTotalMinor: row.periodSalesTotalMinor, periodRefundsTotalMinor: row.periodRefundsTotalMinor,
  perpetualSalesTotalMinor: row.perpetualSalesTotalMinor, perpetualRefundsTotalMinor: row.perpetualRefundsTotalMinor,
  unsyncedCount: row.unsyncedCount, unsyncedTotalMinor: row.unsyncedTotalMinor, softwareVersion: row.softwareVersion,
  orderIds: row.orderIds, movementIds: row.movementIds, countedFloatMinor: session.countedFloatMinor,
  ...countedMovements(row.movementIds, movements),
  receivedAt: row.receivedAt.toISOString(), approvalVerified: row.approvalId !== null,
});

export type RegisterResult = CommandResult;
export type RegisterEnvelope = RegisterCommandEnvelope<Record<string, unknown>>;
type Status = 'open' | 'counting' | 'closed' | 'superseded';

/**
 * TallyUI's five register commands at contract versions 1 to 8 (ADR-078 adds the open's resume and take-over, ADR-082 the closure's
 * manager approval, ADR 0011 its opening float, #983 its count note and ADR-107 its refund ids and held payments), each in its own transaction, in
 * order.create's step order: shape, replay read, strict fields and client time, claim, the register's lock, the
 * state checks, the writes and the stored result. ADR-107 counts a payment in the session that took it.
 */
@Injectable()
export class RegisterService {
  /** Test seam: runs after a command's writes, before its commit, only while VENDUREPOS_PLUGIN_TEST_HOOKS is '1'. */
  testHooks: { afterWrites?: (commandId: string) => Promise<void> } = {};

  constructor(private connection: TransactionalConnection,
    private orders: OrderCreateService,
    private config: ConfigService,
    private moneyUnits: MoneyUnitsService,
    @Optional() @Inject(TALLY_PLUGIN_OPTIONS) private readonly options: RegisterApprovalOptions = {}) {}

  async apply(ctx: RequestContext, command: RegisterEnvelope, options: { requestTimeMs?: number } = {}): Promise<RegisterResult> {
    // 1. Shape and version, before any database access.
    const invalid = this.shapeRefusal(command);
    if (invalid) return invalid;
    const { id, type } = command;
    const payload = command.payload as { sessionId: string; registerId?: string } & Record<string, unknown>;
    let claimed = false;
    try {
      // 2. The replay read: a committed id answers as recorded.
      const replay = await ledger.replayRead(this.connection, ctx, command);
      if (replay) return replay;
      let openVersion = command.version;
      if (moneyUnitsExponentGap(this.config.entityOptions.moneyStrategy.precision ?? 2, ctx.channel.defaultCurrencyCode) !== 0) {
        const advertises = await this.moneyUnits.advertises(ctx);
        if (advertises && command.version < 6) return refuse(id, 'unsupported_version',
          `register version ${command.version} is not supported on this channel: it carries money in the store's units (moneyUnits 'store'); update the till to TallyUI 6.33.0 or later`, { register: 6 });
        if (!advertises && command.version === 6) return refuse(id, 'unsupported_version',
          "register version 6 is not supported on this channel: it does not carry money in the store's units; this server supports 1, 2, 3, 4, 5, 7, 8", { register: 8 });
        // MoneyUnitsService needs openVersion < 6 to see ISO minor units. A stored 7 or 8 could turn store units on over ISO data.
        if (!advertises && command.version >= 7) openVersion = 5;
      }
      // 3. A lone surrogate (#515), unknown fields and map keys (ADR-070 d1), then the client-time stage (field-kinds.md): unstored.
      const lone = ledger.loneSurrogateRefusal(id, command);
      if (lone) return lone;
      const strict = registerStrictErrors(command as unknown as Record<string, unknown>, type, command.version);
      if (strict.length) return refuse(id, 'invalid_payload', strict.join('; '));
      const timeRefusal = clientTimeRefusal(id, [['createdAt', command.createdAt], ...CLIENT_TIMES[type].map(
        (field): [string, unknown] => [`payload.${field}`, payload[field]])], (options.requestTimeMs ?? Date.now()) + CREATED_AT_SKEW_MS);
      if (timeRefusal) return timeRefusal;
      // 4. The resolved session. Sessions and aliases are write-once, so an unknown one, or a closure naming another register, is refused
      // here, unstored and without a lock (ADR-068 d5), and a known one's register never changes.
      // An alias names its session (ADR-078 d2).
      const session = type === 'register.session.open' ? undefined
        : await this.resolveSession(ctx, payload.sessionId);
      if (type !== 'register.session.open' && !session) return refuse(id, 'invalid_payload', `sessionId: unknown session ${payload.sessionId}`);
      if (type === 'register.closure.submit' && session!.registerId !== payload.registerId) {
        return refuse(id, 'invalid_payload', `registerId: expected the session's register ${session!.registerId}`);
      }
      return await this.connection.withTransaction(ctx, async tx => {
        // 5. The claim, 6. the register's lock, taken before any state read that decides the command.
        const concurrent = await ledger.claim(this.connection, tx, command);
        if (concurrent) return concurrent;
        claimed = true;
        await this.lockRegister(tx, (session?.registerId ?? payload.registerId)!);
        // 7. The state checks, the writes and the stored result; a register_* conflict is stored (ADR-068 d5).
        const result = await this.handle(tx, command, openVersion, session);
        if (process.env[TEST_HOOKS_ENV] === '1') await this.testHooks.afterWrites?.(id);
        await this.connection.getRepository(tx, TallyCommand).update(id, { status: result.status, result: { ...result } });
        return result;
      });
    } catch (error) {
      if (error instanceof Unstored) return error.result;
      if (error instanceof TransientCommandError) throw error;
      // As order.create: a wait on another request's claim is 409, every later wait a 503.
      throw transientAfterClaim(id, error, claimed);
    }
  }

  private shapeRefusal(command: RegisterEnvelope): RegisterResult | undefined {
    const refusal = nulRefusal(command) ?? versionRefusal(command.id, command.version, 'register', 'register', REGISTER_VERSIONS);
    if (refusal) return refusal;
    const errors = registerPayloadErrors(command.type, command.payload);
    return errors.length ? refuse(command.id, 'invalid_payload', errors.join('; ')) : undefined;
  }

  // Public on the exported RegisterService; the protocol is command-ledger's (tidy B1).
  replayAnswer(ctx: RequestContext, command: RegisterEnvelope | OrderRefundEnvelope<Record<string, unknown>>, existing: TallyCommand): RegisterResult {
    return ledger.replayAnswer(ctx, command, existing);
  }

  // Public on the exported RegisterService; the protocol is command-ledger's (tidy B1).
  async claim(tx: RequestContext, command: RegisterEnvelope | OrderRefundEnvelope<Record<string, unknown>>): Promise<RegisterResult | undefined> {
    return ledger.claim(this.connection, tx, command);
  }

  /** ADR 0007 d3: the register's advisory lock (ADR 0003), for a command that is not a register command. */
  async lockRegister(tx: RequestContext, registerId: string): Promise<void> {
    await this.connection.getRepository(tx, TallyCommand).query('SELECT pg_advisory_xact_lock($1, hashtext($2))',
      [REGISTER_LOCK_NAMESPACE, JSON.stringify([String(tx.channelId), registerId])]);
    const registers = this.connection.getRepository(tx, TallyRegister);
    // ADR-068 d8: an unknown register id creates the register. Write an existing row unchanged
    // so a waiting command above READ COMMITTED fails with 40001 and is resent instead of acting on its old snapshot.
    // Write at every level because the waiter may be on another server at a different isolation level.
    // Disable listeners because the write leaves existing register data unchanged.
    await registers.createQueryBuilder().insert().values({ channelId: String(tx.channelId), id: registerId })
      .orUpdate(['channelId'], ['channelId', 'id']).updateEntity(false).callListeners(false).execute();
  }

  /** ADR 0007 d4.2: the session (or the session an alias names) when it is a session of registerId that is neither closed,
   * superseded nor closed by a closure; undefined otherwise. Call under lockRegister. */
  async openSessionFor(tx: RequestContext, sessionId: string, registerId: string): Promise<TallyRegisterSession | undefined> {
    const session = await this.resolveSession(tx, sessionId);
    if (!session || session.registerId !== registerId) return undefined;
    const { status, closed } = await this.sessionState(tx, session);
    return status === 'closed' || status === 'superseded' || closed ? undefined : session;
  }

  /** #1328: the session (or the session an alias names) when it is a session of registerId that has ended (closed, superseded
   * or closed by a closure), with the register's open session if any; undefined otherwise. Call under lockRegister. */
  async endedSessionFor(tx: RequestContext, sessionId: string, registerId: string): Promise<{ session: TallyRegisterSession; open?: TallyRegisterSession } | undefined> {
    const session = await this.resolveSession(tx, sessionId);
    if (!session || session.registerId !== registerId) return undefined;
    const { status, closed } = await this.sessionState(tx, session);
    return status === 'closed' || status === 'superseded' || closed ? { session, open: await this.openSessionOf(tx, registerId) } : undefined;
  }

  /** #332 step 1: the session (or the session an alias names) of this channel; 'closed' once superseded or closed by a closure.
   * A `closed` status alone is admitted: the till transitions to closed before it submits the closure that needs the approval. */
  async approvalSession(tx: RequestContext, sessionId: string): Promise<TallyRegisterSession | 'unknown' | 'closed'> {
    const session = await this.resolveSession(tx, sessionId);
    if (!session) return 'unknown';
    const { status } = await this.sessionState(tx, session);
    const closure = await this.connection.getRepository(tx, TallyRegisterClosure).existsBy({ channelId: session.channelId, sessionId: session.id });
    return closure || status === 'superseded' ? 'closed' : session;
  }

  /** #1012: the close's approval variance for `counted` against the session's live expected, for the counted approval form. */
  async countedApprovalVariance(tx: RequestContext, session: TallyRegisterSession, counted: Record<string, number>, refundIds?: string[],
    heldPayments?: ClosureSubmitPayload['heldPayments']) {
    const { refunds } = await this.closureRefunds(tx, session.id, refundIds);
    return closeApprovalVariance(counted, (await this.liveSession(tx, session, 'open', undefined, refunds, heldPayments)).expected);
  }

  /** `GET /tally/v1/registers/:id`: the register's counters, live session and a page of its closures, newest first; undefined
   * for a register this channel does not hold. One transaction and no register lock: a concurrent close is an accepted race. */
  async read(ctx: RequestContext, registerId: string, page: { skip: number; take: number }): Promise<Omit<TallyRegisterRead, 'version'> | undefined> {
    return this.connection.withTransaction(ctx, async tx => {
      const channelId = String(tx.channelId);
      const register = await this.connection.getRepository(tx, TallyRegister).findOneBy({ channelId, id: registerId });
      if (!register) return undefined;
      const live = await this.openSessionOf(tx, registerId);
      const state = live ? await this.sessionState(tx, live) : undefined;
      let session: TallyRegisterRead['session'] = null;
      if (live && state && !state.closed) {
        // openSessionOf excludes closed and superseded sessions, so the status is open or counting.
        // Every movement of the live session counts, oldest first; every field named, so channelId, commandId and receivedAt stay unexposed.
        const moves = (await this.connection.getRepository(tx, TallyRegisterMovement).findBy({ channelId, sessionId: live.id }))
          .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        // expected and the cash paid in and out come from this one read of the movements, so they cannot disagree.
        const { id, status, expected, salesCount } = await this.liveSession(tx, live, state.status, moves);
        session = { id, status: status as 'open' | 'counting', openedAt: live.openedAt, openedBy: live.openedBy, deviceId: live.deviceId,
          deviceName: live.deviceName, openVersion: live.openVersion, countedFloatMinor: live.countedFloatMinor, expected, salesCount,
          ...countedMovements(moves.map(row => row.id), moves),
          movements: moves.map(row => ({ id: row.id, type: row.type, amountMinor: row.amountMinor, reason: row.reason, voids: row.voids,
            createdAt: row.createdAt, createdBy: row.createdBy })),
          failedRefunds: await this.failedRefunds(tx, live.id) };
      }
      const [rows, totalItems] = await this.connection.getRepository(tx, TallyRegisterClosure).findAndCount({
        where: { channelId, registerId }, order: { number: 'DESC' }, skip: page.skip, take: page.take,
      });
      // One query each for the page's sessions and their movements, for the float and the cash paid in and out.
      const sessionIds = In(rows.map(row => row.sessionId));
      const sessions = await this.connection.getRepository(tx, TallyRegisterSession).findBy({ channelId, id: sessionIds });
      const movements = await this.connection.getRepository(tx, TallyRegisterMovement).findBy({ channelId, sessionId: sessionIds });
      const items = rows.map(row => {
        // Sessions are write-once and a submit needs one, so a missing session is a broken store, never a 0 float.
        const closed = sessions.find(s => s.id === row.sessionId);
        if (!closed) throw new Error(`Closure ${row.id}: no session ${row.sessionId}`);
        return closureRead(row, closed, movements.filter(movement => movement.sessionId === row.sessionId));
      });
      return {
        register: { id: register.id, receivedAt: register.receivedAt.toISOString() },
        counters: await this.counters(tx, registerId),
        session,
        closures: { items, totalItems, skip: page.skip, take: page.take },
      };
    });
  }

  /** `GET /tally/v1/registers`: the channel's registers, newest session first (a register with no session by its own
   * receivedAt), at most 100, each with its last device's name and its live session. One transaction, no register lock. */
  async list(ctx: RequestContext): Promise<TallyRegisterListItem[]> {
    return this.connection.withTransaction(ctx, async tx => {
      const channelId = String(tx.channelId);
      const registers = await this.connection.getRepository(tx, TallyRegister).findBy({ channelId });
      const rows: { register: TallyRegister; newest: TallyRegisterSession | null }[] = [];
      for (const register of registers) {
        const newest = await this.connection.getRepository(tx, TallyRegisterSession).findOne({
          where: { channelId, registerId: register.id }, order: { receivedAt: 'DESC' },
        });
        rows.push({ register, newest });
      }
      rows.sort((a, b) => (b.newest?.receivedAt ?? b.register.receivedAt).getTime()
        - (a.newest?.receivedAt ?? a.register.receivedAt).getTime());
      const items: TallyRegisterListItem[] = [];
      for (const { register, newest } of rows.slice(0, 100)) {
        const live = await this.openSessionOf(tx, register.id);
        const state = live ? await this.sessionState(tx, live) : undefined;
        items.push({ id: register.id, receivedAt: register.receivedAt.toISOString(), lastDeviceName: newest?.deviceName ?? null,
          session: live && state && !state.closed ? { status: state.status as 'open' | 'counting', openedAt: live.openedAt,
            openedBy: live.openedBy, deviceName: live.deviceName, openVersion: live.openVersion } : null });
      }
      return items;
    });
  }

  private async handle(tx: RequestContext, command: RegisterEnvelope, openVersion: number, session?: TallyRegisterSession): Promise<RegisterResult> {
    const channelId = String(tx.channelId);
    const repo = <T extends object>(entity: ObjectType<T>) => this.connection.getRepository(tx, entity);
    const applied = (register: RegisterCommandResult): RegisterResult => ({ id: command.id, status: 'applied', register });
    const conflict = (code: ConflictCode, message: string, data?: Record<string, unknown>) => refuse(command.id, code, message, data);
    const unstored = (message: string) => new Unstored(refuse(command.id, 'invalid_payload', message));
    const commandId = command.id;

    if (command.type === 'register.session.open') {
      const p = command.payload as unknown as RegisterSessionOpenPayload;
      const live = await this.openSessionOf(tx, p.registerId);
      if (command.version >= 2) {
        const recorded = await this.resolveSession(tx, p.sessionId);
        if (recorded && (await this.sessionState(tx, recorded)).status === 'superseded') {
          // The lock created the register; a refused open must not leave one with no session.
          if (await repo(TallyRegisterSession).countBy({ channelId, registerId: p.registerId }) === 0) {
            await repo(TallyRegister).delete({ channelId, id: p.registerId });
          }
          return this.supersededRefusal(tx, commandId, recorded);
        }
      }
      if (command.version === 1 && live && p.sessionId === live.id && live.deviceId === command.deviceId) {
        const { status } = await this.sessionState(tx, live);
        return applied({ session: await this.liveSession(tx, live, status) });
      }
      if (command.version >= 2 && live && live.deviceId === command.deviceId) {
        const recorded = await this.resolveSession(tx, p.sessionId);
        if (recorded && recorded.id !== live.id) throw unstored(`sessionId: session ${p.sessionId} is already recorded`);
        if (!recorded) await repo(TallyRegisterSessionAlias).insert({ channelId, id: p.sessionId, sessionId: live.id, commandId });
        const { status } = await this.sessionState(tx, live);
        return applied({ session: { ...await this.liveSession(tx, live, status), openedAt: live.openedAt, openingFloatMinor: live.countedFloatMinor },
          ...(p.sessionId === live.id ? {} : { resumed: { fromSessionId: p.sessionId } }) });
      }
      const takeover = command.version >= 2 && live && p.supersedes !== undefined && (await this.resolveSession(tx, p.supersedes))?.id === live.id;
      if (live && !takeover) {
        const data = command.version === 1 ? { sessionId: live.id } : {
          sessionId: live.id, registerId: live.registerId, openedAt: live.openedAt, status: (await this.sessionState(tx, live)).status,
          ...(live.openedBy === null ? {} : { openedBy: live.openedBy }),
          ...(live.deviceId === null ? {} : { deviceId: live.deviceId }), ...(live.deviceName === null ? {} : { deviceName: live.deviceName }),
        };
        return conflict('register_session_already_open', `Register ${p.registerId} already has session ${live.id} open`, data);
      }
      if (await this.resolveSession(tx, p.sessionId)) throw unstored(`sessionId: session ${p.sessionId} is already recorded`);
      // #334: while approval is required, a fresh session (a take-over included) opens only at v3; resumes above still apply.
      if (this.options.registerApproval && command.version < 3) {
        throw new Unstored(refuse(commandId, 'unsupported_version',
          `register version ${command.version} cannot open a new session while manager approval is required; this server needs 3`, { register: 3 }));
      }
      if (takeover) await repo(TallyRegisterSessionStatus).insert({ channelId, sessionId: live.id, status: 'superseded', at: p.openedAt,
        counted: null, closedBy: null, approvedBy: null, commandId });
      const opened = repo(TallyRegisterSession).create({
        channelId, id: p.sessionId, registerId: p.registerId, storeKey: p.storeKey ?? null, businessDay: p.businessDay ?? null,
        openedAt: p.openedAt, openedBy: p.openedBy ?? null, expectedFloatMinor: p.expectedFloatMinor ?? null,
        countedFloatMinor: p.countedFloatMinor, openingVarianceMinor: p.openingVarianceMinor ?? null, commandId,
        deviceId: command.deviceId, deviceName: p.deviceName?.trim() ?? null, supersedes: takeover ? live.id : null,
        openVersion,
      });
      await repo(TallyRegisterSession).insert(opened);
      return applied({ session: await this.liveSession(tx, opened, 'open'), ...(takeover ? { superseded: {
        sessionId: live.id, openedAt: live.openedAt,
        ...(live.deviceId === null ? {} : { deviceId: live.deviceId }), ...(live.deviceName === null ? {} : { deviceName: live.deviceName }),
      } } : {}) });
    }

    const { status, closed } = await this.sessionState(tx, session!);
    // ADR-078 d4: every command naming a superseded session is refused with this code, whatever its version (TallyUI#515).
    if (status === 'superseded') return this.supersededRefusal(tx, commandId, session!);
    if (command.type === 'register.session.transition') {
      const p = command.payload as unknown as RegisterSessionTransitionPayload;
      // ADR-068 d5a: a snapshot; the same status is an applied no-op, and nothing leaves closed.
      if (closed && p.status !== 'closed') return conflict('register_session_closed', `Session ${session!.id} is closed`);
      if (p.status !== status) {
        await repo(TallyRegisterSessionStatus).insert({ channelId, sessionId: session!.id, status: p.status, at: p.at,
          counted: p.counted ?? null, closedBy: p.closedBy ?? null, approvedBy: p.approvedBy ?? null, commandId });
      }
      return applied({ session: await this.liveSession(tx, session!, p.status) });
    }

    if (command.type === 'register.closure.submit') {
      const p = command.payload as unknown as ClosureSubmitPayload;
      const existing = await repo(TallyRegisterClosure).findOne({ where: [{ channelId, sessionId: session!.id }, { channelId, id: p.closureId }] });
      if (existing) return conflict('register_closure_exists', `Session ${existing.sessionId} has closure ${existing.id}`, { closureId: existing.id });
      const counters = await this.counters(tx, session!.registerId);
      if (p.number !== counters.lastClosureNumber + 1) {
        return conflict('register_closure_number_invalid', `Closure number ${p.number} is not ${counters.lastClosureNumber + 1}`, { counters });
      }
      // ADR-068 d13.2: the float, the received orders in orderIds and the movements in movementIds; a void excludes its
      // target only if the void is in movementIds, as on the till's Z (TallyUI session-store.ts writeClosure).
      // ADR-107: count payments of orderIds taken here or without a session, plus heldPayments, which win by id.
      const { orders } = await this.sessionOrders(tx, session!, p.orderIds, p.heldPayments);
      const movements = (await repo(TallyRegisterMovement).findBy({ channelId, sessionId: session!.id }))
        .filter(row => p.movementIds.includes(row.id));
      const { refunds, named } = await this.closureRefunds(tx, session!.id, p.refundIds);
      const { expected } = deriveSessionFigures({ countedFloatMinor: session!.countedFloatMinor, orders, movements, refunds });
      const variance = deriveVariance(p.counted, expected);
      // #332: the server's variance decides, never counted − tillExpected. A session opened at v3 needs approval at every
      // version (a v1 or v2 closure cannot carry a proof); sessions opened before v3 close as they always did. deriveVariance
      // maps only counted's keys, so the approval's cash is set from the server's expected even when counted has no cash.
      const approvalVariance = closeApprovalVariance(p.counted, expected);
      const threshold = this.options.registerApproval?.thresholdMinor;
      let approval: TallyRegisterApproval | null = null;
      if (p.approval !== undefined) {
        approval = await repo(TallyRegisterApproval).findOne({ where: { channelId, kind: 'variance', tokenHash: createHash('sha256').update(p.approval).digest('hex') },
          lock: { mode: 'pessimistic_write' } });
        const reason = !approval ? 'unknown' : approval.usedAt ? 'used' : approval.expiresAt! <= new Date() ? 'expired'
          : approval.sessionId !== session!.id ? 'session_mismatch' : approval.variance === null || !sameFigures(approval.variance, approvalVariance) ? 'variance_mismatch' : undefined;
        if (reason) return conflict('register_approval_invalid', `The approval is not valid for this closure: ${reason}`,
          { reason, sessionId: p.sessionId, closureId: p.closureId, variance: approvalVariance });
      } else if (threshold !== undefined && (command.version >= 3 || (session!.openVersion ?? 1) >= 3)
        // #911 cutover P1: refund shares can sit off the till's grid; round variance to whole currency minor units against the raw threshold. Stored figures stay exact.
        && isoRoundMinor(Math.abs(approvalVariance.cash), isoResolutionFactor(this.config.entityOptions.moneyStrategy.precision ?? 2, tx.channel.defaultCurrencyCode)) > threshold) {
        return conflict('register_approval_required', `Session ${p.sessionId} needs a manager's approval: its cash variance is over ${threshold}`,
          { sessionId: p.sessionId, closureId: p.closureId, thresholdMinor: threshold, variance: approvalVariance });
      }
      await repo(TallyRegisterClosure).insert({
        channelId, id: p.closureId, sessionId: session!.id, registerId: p.registerId, number: p.number, businessDay: p.businessDay ?? null,
        openedAt: p.openedAt, closedAt: p.closedAt, closedBy: p.closedBy ?? null, approvalId: approval?.id ?? null,
        // A v3 closure stores only a verified approver; the till's label is kept below v3 alone.
        approvedBy: command.version >= 3 ? approval?.approvedBy ?? null : p.approvedBy ?? null,
        tillExpected: p.tillExpected, counted: p.counted, periodSalesTotalMinor: p.periodSalesTotalMinor,
        periodRefundsTotalMinor: p.periodRefundsTotalMinor, perpetualSalesTotalMinor: p.perpetualSalesTotalMinor,
        perpetualRefundsTotalMinor: p.perpetualRefundsTotalMinor, unsyncedCount: p.unsyncedCount, unsyncedTotalMinor: p.unsyncedTotalMinor,
        openingFloatCountedMinor: p.openingFloat?.countedMinor ?? null,
        openingFloatExpectedMinor: p.openingFloat?.expectedMinor ?? null,
        openingFloatVarianceMinor: p.openingFloat?.varianceMinor ?? null,
        countNote: countNoteOf(p.countNote) ?? null,
        refundIds: p.refundIds ?? null,
        heldPayments: p.heldPayments ?? null,
        leftOut: p.leftOut ?? null,
        latePayments: p.latePayments ?? null,
        softwareVersion: p.softwareVersion, orderIds: p.orderIds, movementIds: p.movementIds, expected, variance, commandId,
      });
      if (named.length) {
        const claims = repo(TallyRegisterClosureRefund);
        const inserted = await claims.query(`INSERT INTO ${ledgerTablePath(claims)} ("channelId", "clientRefundId", "closureId")
          SELECT $1, id, $3 FROM unnest($2::text[]) AS id ON CONFLICT DO NOTHING RETURNING "clientRefundId"`,
        [channelId, named.sort(), p.closureId]);
        if (inserted.length < named.length) throw new TransientCommandError(command.id, 'lock', new Error('Another closure claimed a refund'));
      }
      if (approval) await repo(TallyRegisterApproval).update(approval.id, { usedAt: new Date(), usedByCommandId: commandId, closureId: p.closureId });
      return applied({
        closure: { serverClosureId: p.closureId, number: p.number, expected, variance,
          ...(command.version >= 3 ? { approvalVerified: approval !== null } : {}) },
        counters: await this.counters(tx, session!.registerId),
      });
    }

    // A movement or a void (ADR-068 d4): on a session neither closed nor with its closure submitted.
    const p = command.payload as unknown as RegisterMovementRecordPayload & RegisterMovementVoidPayload;
    if (closed) return conflict('register_session_closed', `Session ${session!.id} is closed`);
    if (await repo(TallyRegisterMovement).existsBy({ channelId, id: p.movementId })) throw unstored(`movementId: movement ${p.movementId} is already recorded`);
    if (command.type === 'register.movement.void') {
      // A void names a movement of its own session, once; a missing target is unstored (d5), as is a second void.
      const target = await repo(TallyRegisterMovement).findOneBy({ channelId, sessionId: session!.id, id: p.voids });
      if (!target || target.type === 'void') throw unstored(`voids: no movement ${p.voids} in session ${session!.id}`);
      if (await repo(TallyRegisterMovement).existsBy({ channelId, voids: p.voids })) throw unstored(`voids: movement ${p.voids} is already voided`);
    }
    const isVoid = command.type === 'register.movement.void';
    await repo(TallyRegisterMovement).insert({
      channelId, id: p.movementId, sessionId: session!.id, type: isVoid ? 'void' : p.type, amountMinor: isVoid ? 0 : p.amountMinor,
      reason: isVoid ? null : p.reason, voids: isVoid ? p.voids : null, createdAt: p.createdAt, createdBy: p.createdBy ?? null, commandId,
    });
    return applied({ session: await this.liveSession(tx, session!, status) });
  }

  private async supersededRefusal(tx: RequestContext, commandId: string, session: TallyRegisterSession): Promise<RegisterResult> {
    const channelId = String(tx.channelId);
    const repo = <T extends object>(entity: ObjectType<T>) => this.connection.getRepository(tx, entity);
    const conflict = (code: RegisterConflictCode, message: string, data?: Record<string, unknown>) => refuse(commandId, code, message, data);
    const superseded = await repo(TallyRegisterSessionStatus).findOneByOrFail({ channelId, sessionId: session.id, status: 'superseded' });
    const successor = await repo(TallyRegisterSession).findOneByOrFail({ channelId, supersedes: session.id });
    const data = {
      sessionId: session.id, supersededAt: superseded.at, newSessionId: successor.id,
      ...(successor.openedBy === null ? {} : { supersededBy: successor.openedBy }),
      ...(successor.deviceId === null ? {} : { deviceId: successor.deviceId }),
      ...(successor.deviceName === null ? {} : { deviceName: successor.deviceName }),
    } satisfies RegisterSessionSupersededData;
    return conflict('register_session_superseded', `Session ${session.id} was taken over by session ${successor.id}`, data);
  }

  /** The register's live session, if any: no closed or superseded status and no closure. At most one, under the lock. */
  private async openSessionOf(tx: RequestContext, registerId: string): Promise<TallyRegisterSession | undefined> {
    const repository = this.connection.getRepository(tx, TallyRegisterSession);
    const table = (entity: ObjectType<object>) => ledgerTablePath(this.connection.getRepository(tx, entity));
    return await repository.createQueryBuilder('s').where(`s."channelId" = :channelId AND s."registerId" = :registerId
      AND NOT EXISTS (SELECT 1 FROM ${table(TallyRegisterSessionStatus)} t
        WHERE t."channelId" = s."channelId" AND t."sessionId" = s.id AND t.status IN ('closed', 'superseded'))
      AND NOT EXISTS (SELECT 1 FROM ${table(TallyRegisterClosure)} c WHERE c."channelId" = s."channelId" AND c."sessionId" = s.id)
      `, { channelId: String(tx.channelId), registerId }).orderBy('s.receivedAt').limit(1).getOne() ?? undefined;
  }

  private async resolveSession(tx: RequestContext, id: string): Promise<TallyRegisterSession | undefined> {
    const channelId = String(tx.channelId);
    const sessions = this.connection.getRepository(tx, TallyRegisterSession);
    const session = await sessions.findOneBy({ channelId, id });
    if (session) return session;
    const alias = await this.connection.getRepository(tx, TallyRegisterSessionAlias).findOneBy({ channelId, id });
    return alias ? await sessions.findOneBy({ channelId, id: alias.sessionId }) ?? undefined : undefined;
  }

  /** The last applied status, `open` before any; `closed` also once the session's closure is submitted. */
  private async sessionState(tx: RequestContext, session: TallyRegisterSession): Promise<{ status: Status; closed: boolean }> {
    const where = { channelId: session.channelId, sessionId: session.id };
    const last = await this.connection.getRepository(tx, TallyRegisterSessionStatus).findOne({ where, order: { seq: 'DESC' } });
    const status = last?.status ?? 'open';
    return { status, closed: status === 'closed' || await this.connection.getRepository(tx, TallyRegisterClosure).existsBy(where) };
  }

  /** Derived from the register's closures under its lock, never stored (ADR 0003); refunds come from the last closure (ADR 0007 d9). */
  private async counters(tx: RequestContext, registerId: string) {
    const last = await this.connection.getRepository(tx, TallyRegisterClosure).findOne({
      where: { channelId: String(tx.channelId), registerId }, order: { number: 'DESC' },
    });
    return { lastClosureNumber: last?.number ?? 0, perpetualSalesTotalMinor: last?.perpetualSalesTotalMinor ?? 0,
      perpetualRefundsTotalMinor: last?.perpetualRefundsTotalMinor ?? 0 };
  }

  /** ADR-068 d13.1: the live figure counts every received order in the channel carrying the session's id.
   * ADR-078 d2: orders carrying any of the session's aliases count too.
   * ADR-107: expected includes payments taken here on any order. Only this session's orders count toward salesCount. */
  private async liveSession(tx: RequestContext, session: TallyRegisterSession, status: Status, movements?: TallyRegisterMovement[],
    refunds?: { byMethod: Record<string, number> }[], heldPayments?: ClosureSubmitPayload['heldPayments']) {
    const { orders, salesCount } = await this.sessionOrders(tx, session, undefined, heldPayments);
    movements ??= await this.connection.getRepository(tx, TallyRegisterMovement).findBy({ channelId: session.channelId, sessionId: session.id });
    const { expected } = deriveSessionFigures({ countedFloatMinor: session.countedFloatMinor, orders, movements,
      refunds: refunds ?? await this.sessionRefunds(tx, session.id) });
    return { id: session.id, status, expected, salesCount };
  }

  private async failedRefunds(tx: RequestContext, sessionId: string) {
    const refunds = await channelFailedCorrections(this.connection, tx)
      .addSelect(['payment.id', 'sale.id', 'sale.code'])
      .andWhere(`${jsonbOf('refund.metadata')} ->> 'tallySessionId' = :sessionId`, { sessionId }).getMany();
    return refunds.filter(refund => typeof refund.metadata.tallyMethod === 'string' && refund.metadata.tallyMethod.length)
      .sort((left, right) => Date.parse(left.metadata.tallyFailedObservedAt) - Date.parse(right.metadata.tallyFailedObservedAt)
        || String(left.id).localeCompare(String(right.id), 'en', { numeric: true }))
      .map(refund => ({ refundId: this.orders.encodeId(refund.id), method: refund.metadata.tallyMethod,
        amountMinor: refund.total, observedAt: String(refund.metadata.tallyFailedObservedAt), orderCode: refund.payment.order.code }));
  }

  private async sessionRefunds(tx: RequestContext, sessionId: string): Promise<{ byMethod: Record<string, number> }[]> {
    return (await this.registerRefunds(tx, sessionId)).refunds;
  }

  private async closureRefunds(tx: RequestContext, sessionId: string, refundIds: string[] | undefined):
    Promise<{ refunds: { byMethod: Record<string, number> }[]; named: string[] }> {
    if (refundIds?.length === 0) return { refunds: [], named: [] };
    return this.registerRefunds(tx, sessionId, { refundIds });
  }

  private async registerRefunds(tx: RequestContext, sessionId: string, closure?: { refundIds: string[] | undefined }) {
    const clientId = `${jsonbOf('refund.metadata')} ->> 'tallyClientRefundId'`;
    const query = channelRefunds(this.connection, tx).andWhere('sale.customFields.tallyRejected IS NOT TRUE');
    if (closure?.refundIds) query.andWhere(`${clientId} = ANY(:refundIds)`, { refundIds: closure.refundIds });
    else query.andWhere(`${jsonbOf('refund.metadata')} ->> 'tallySessionId' = :sessionId`, { sessionId });
    if (closure) {
      const table = ledgerTablePath(this.connection.getRepository(tx, TallyRegisterClosureRefund));
      query.andWhere(`NOT EXISTS (SELECT 1 FROM ${table} c WHERE c."channelId" = :claimChannel AND c."clientRefundId" = ${clientId})`,
        { claimChannel: String(tx.channelId) });
    }
    const named = new Set<string>();
    const refunds = (await query.orderBy('refund.id', 'ASC').getMany()).flatMap(refund => {
      const method = refund.metadata.tallyMethod;
      if (typeof method !== 'string' || !method.length) return [];
      if (closure?.refundIds) named.add(refund.metadata.tallyClientRefundId);
      return [{ byMethod: { [method]: refund.total } }];
    });
    return { refunds, named: [...named] };
  }

  private async sessionOrders(tx: RequestContext, session: TallyRegisterSession, orderIds?: string[],
    heldPayments: ClosureSubmitPayload['heldPayments'] = []) {
    const aliases = await this.connection.getRepository(tx, TallyRegisterSessionAlias).findBy({ channelId: session.channelId, sessionId: session.id });
    const ids = [session.id, ...aliases.map(alias => alias.id)];
    const sales = orderIds?.length === 0 ? [] : await this.receivedOrders(tx, orderIds
      ? { tallyClientOrderId: In(orderIds) } : { tallySessionId: In(ids) });
    const named = orderIds ? [] : await this.receivedOrders(tx, {
      tallyPayments: Raw(field => `${field} LIKE '%"sessionId":%' AND
        EXISTS (SELECT 1 FROM unnest(CAST(:names AS text[])) AS name WHERE strpos(${field}, name) > 0)`,
      { names: ids.map(id => `"sessionId":${JSON.stringify(id)}`) }),
    });
    const unique = new Map([...named, ...sales].map(order => [order.id, order]));
    const seen = new Set(heldPayments.map(payment => payment.clientPaymentId));
    const orders = [...unique.values()].sort((a, b) => String(a.id).localeCompare(String(b.id), 'en', { numeric: true }))
      .map(order => ({ payments: Array.isArray(order.payments) ? order.payments.filter(payment => {
        const owner = typeof payment?.sessionId === 'string' ? payment.sessionId : order.sessionId;
        if (owner == null ? !orderIds : !ids.includes(owner)) return false;
        if (typeof payment?.clientPaymentId !== 'string') return true;
        if (seen.has(payment.clientPaymentId)) return false;
        seen.add(payment.clientPaymentId);
        return true;
      }) : [] }));
    if (heldPayments.length) orders.push({ payments: heldPayments });
    return { orders, salesCount: sales.length };
  }

  /**
   * Orders order.create recorded in full in this channel (tallyPayments is written at the recipe's end), with the POS
   * payments it recorded. A tallyRejected order counts as never placed (ADR-068 d13.6 amendment).
   * After order-create's cap (ADR-039), leave out unsettled Stripe legs: those funds aren't confirmed received.
   */
  private async receivedOrders(tx: RequestContext, customFields: FindOptionsWhere<Order['customFields']>) {
    const orders = await this.connection.getRepository(tx, Order).find({
      select: { id: true, customFields: { tallySessionId: true, tallyPayments: true, tallyRejected: true, tallySnapshot: true },
        payments: { id: true, state: true, transactionId: true, metadata: true } },
      relations: { payments: true },
      where: { channels: { id: tx.channelId }, customFields: { tallyPayments: Not(IsNull()), ...customFields } },
    });
    return orders.filter(order => !order.customFields.tallyRejected).map(order => {
      const { id, customFields: { tallySessionId: sessionId } } = order;
      try {
        const payments = JSON.parse(order.customFields.tallyPayments!);
        let totalMinor: number | undefined;
        try {
          const snapshot = JSON.parse(order.customFields.tallySnapshot!);
          if (snapshot && typeof snapshot === 'object' && Number.isSafeInteger(snapshot.totalMinor) && snapshot.totalMinor >= 0) totalMinor = snapshot.totalMinor;
        } catch { /* An unreadable snapshot keeps the stored payments. */ }
        let remaining = totalMinor ?? 0;
        const capped = totalMinor === undefined || !Array.isArray(payments) ? payments : payments.map(entry => {
          if (!entry || typeof entry !== 'object' || !Number.isSafeInteger(entry.amountMinor) || entry.amountMinor < 0) return entry;
          const amountMinor = Math.min(entry.amountMinor, remaining);
          remaining -= amountMinor;
          return { ...entry, amountMinor };
        });
        const unsettled = order.payments.filter(payment => payment.state !== 'Settled' && isTallyStripePayment(payment));
        return { id, sessionId, payments: Array.isArray(capped) ? capped.filter(entry => entry?.clientPaymentId == null || entry.reference == null ||
          !unsettled.some(payment => payment.metadata.tender.clientPaymentId === entry.clientPaymentId && payment.transactionId === entry.reference)) : capped };
      } catch {
        return { id, sessionId, payments: [] }; // deriveSessionFigures skips a malformed record too
      }
    });
  }
}
