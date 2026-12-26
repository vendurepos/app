import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { Administrator, ConfigService, Injector, NativeAuthenticationStrategy, OrderService, Permission, RequestContext, RequestContextService, TransactionalConnection } from '@vendure/core';
import { In, IsNull, Not, type Repository } from 'typeorm';
import { tallyPosApproveVariance } from '../config/permissions';
import { TallyRegisterApproval, type TallyRegisterClosure } from '../entities/register.entities';
import { TallyCommand } from '../entities/tally-command.entity';
import type { OrderRefundEnvelope } from '../vendored/commands';
import { attemptIdentifier } from './attempt-identifier';
import { channelPermissions } from './channel-permissions';
import { APPROVAL_FAILURE_WINDOW_MS, APPROVAL_TTL_MS, COMMANDS_BODY_MAX_BYTES, CUSTOMER_LOCK_ROW_PREFIX, MAX_APPROVAL_FAILURES_PER_ACTOR, MAX_APPROVAL_FAILURES_PER_IDENTIFIER, MAX_DROPPED_COMMANDS, MAX_DROPPED_COMMANDS_BYTES, ORDER_REFUND_VERSIONS, REGISTER_LOCK_NAMESPACE } from './constants';
import { transientKind } from './errors';
import { OrderCreateService } from './order-create.service';
import { refundDoubts } from './refund-doubt';
import { RefundRefusals } from './refund-refusals';
import { RegisterService } from './register.service';
import { jsonbOf } from './sql-json';
import { heldPaymentsError, refundIdsError } from './strict-shape';

export const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export type DroppedCommand = { commandId: string; registerId: string; type: string; seq: number; createdAt: string; code: string | null; payload: Record<string, unknown> };

/** 4.3d: a variance the till computed, or the closure the store refused, whose stored variance a blind till never sees. */
/** #1012: or the till's counted figures, from which the store computes the variance against its own expected. */
/** #970: a parked sale handed from `parkedBy` to `takenBy`; no session and no proof. */
export type ApprovalBody = ({ sessionId: string; username: string; password: string; parkedSale?: never; takenBy?: never; parkedDiscard?: never; discardedBy?: never; droppedCommands?: never; droppedBy?: never; refundRelease?: never; releasedBy?: never }
  & ({ variance: Record<string, number>; closureId?: never; counted?: never; refundIds?: never; heldPayments?: never } | { closureId: string; variance?: never; counted?: never; refundIds?: never; heldPayments?: never }
    | { counted: Record<string, number>; refundIds?: string[]; heldPayments?: NonNullable<TallyRegisterClosure['heldPayments']>; variance?: never; closureId?: never }))
  | { parkedSale: { draftId: string; parkedBy: string; parkedAt: string }; takenBy: string; username: string; password: string; sessionId?: never; variance?: never; closureId?: never; counted?: never; refundIds?: never; heldPayments?: never; parkedDiscard?: never; discardedBy?: never; droppedCommands?: never; droppedBy?: never; refundRelease?: never; releasedBy?: never }
  | { parkedDiscard: { draftId: string; parkedBy: string; parkedAt: string }; sessionId: string; discardedBy: string; username: string; password: string; parkedSale?: never; takenBy?: never; variance?: never; closureId?: never; counted?: never; refundIds?: never; heldPayments?: never; droppedCommands?: never; droppedBy?: never; refundRelease?: never; releasedBy?: never }
  | { droppedCommands: DroppedCommand[]; droppedBy: string; username: string; password: string; sessionId?: never; variance?: never; closureId?: never; counted?: never; refundIds?: never; heldPayments?: never; parkedSale?: never; takenBy?: never; parkedDiscard?: never; discardedBy?: never; refundRelease?: never; releasedBy?: never }
  | { refundInDoubt: { orderId: string; totalMinor: number; givenUpMinor: number }; refundedBy: string; username: string; password: string; sessionId?: never; variance?: never; closureId?: never; counted?: never; refundIds?: never; heldPayments?: never; parkedSale?: never; takenBy?: never; parkedDiscard?: never; discardedBy?: never; droppedCommands?: never; droppedBy?: never; refundRelease?: never; releasedBy?: never }
  | { refundRelease: OrderRefundEnvelope<Record<string, unknown>>; releasedBy: string; unreadConfirmed?: true; username: string; password: string; sessionId?: never; variance?: never; closureId?: never; counted?: never; refundIds?: never; heldPayments?: never; parkedSale?: never; takenBy?: never; parkedDiscard?: never; discardedBy?: never; droppedCommands?: never; droppedBy?: never };
export type ApprovalAnswer = { status: number; body: Record<string, unknown> };

// Unique partial index from migration 1792500000000.
const PARKED_INDEX = 'IDX_tally_register_approval_parked';
// Unique partial index from migration 1792600000000.
const DROPPED_INDEX = 'IDX_tally_register_approval_dropped';
const TENDERS = ['cash', 'external'];
const FIELDS = ['sessionId', 'variance', 'closureId', 'counted', 'refundIds', 'heldPayments', 'parkedSale', 'takenBy', 'parkedDiscard', 'discardedBy', 'droppedCommands', 'droppedBy', 'refundRelease', 'releasedBy', 'unreadConfirmed', 'username', 'password'];
const ONE_OF = 'Expected exactly one of variance, closureId, counted, parkedSale or parkedDiscard';
const text = (value: unknown, max: number) => typeof value === 'string' && value.length > 0 && value.length <= max && !value.includes('\u0000');
const object = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function parkedTriple(sale: unknown, field: 'parkedSale' | 'parkedDiscard') {
  if (!object(sale) || Object.keys(sale).length !== 3 || !('draftId' in sale) || !('parkedBy' in sale) || !('parkedAt' in sale)) return `${field}: expected { draftId, parkedBy, parkedAt }`;
  if (!text(sale.draftId, 64)) return `${field}.draftId: expected a non-empty string of at most 64 characters`;
  if (!text(sale.parkedBy, 255)) return `${field}.parkedBy: expected a non-empty string of at most 255 characters`;
  if (typeof sale.parkedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(sale.parkedAt)
    || Number.isNaN(Date.parse(sale.parkedAt)) || new Date(sale.parkedAt).toISOString() !== sale.parkedAt) return `${field}.parkedAt: expected an ISO 8601 UTC timestamp`;
  return sale;
}

/** The route's body, or the 400 message; the message never quotes a value, so the password is never echoed. */
export function approvalBody(body: unknown): ApprovalBody | string {
  if (!object(body)) return 'Expected a body of { sessionId, variance, username, password }';
  const fields = 'refundInDoubt' in body ? ['refundInDoubt', 'refundedBy', 'username', 'password'] : FIELDS;
  const unknown = Object.keys(body).find(key => !fields.includes(key));
  if (unknown !== undefined) return 'unknown field in the body';
  if (body.refundIds !== undefined) {
    if (body.counted === undefined) return 'refundIds: allowed only with counted';
    const error = refundIdsError(body.refundIds);
    if (error) return error;
  }
  if (body.heldPayments !== undefined) {
    if (body.counted === undefined) return 'heldPayments: allowed only with counted';
    const error = heldPaymentsError(body.heldPayments);
    if (error) return error;
  }
  if (body.releasedBy !== undefined && body.refundRelease === undefined) return 'releasedBy: allowed only with refundRelease';
  if ('unreadConfirmed' in body && (body.unreadConfirmed !== true || body.refundRelease === undefined)) return 'unreadConfirmed: expected true with refundRelease';
  if ('refundInDoubt' in body) {
    const refund = body.refundInDoubt;
    if (!object(refund) || Object.keys(refund).length !== 3 || !text(refund.orderId, 64)
      || [refund.totalMinor, refund.givenUpMinor].some(value => !Number.isSafeInteger(value) || (value as number) <= 0)) {
      return 'refundInDoubt: expected orderId and positive safe integers totalMinor and givenUpMinor';
    }
    if (!text(body.refundedBy, 255)) return 'refundedBy: expected a non-empty string of at most 255 characters';
  } else if (body.refundRelease !== undefined) {
    if (['sessionId', 'variance', 'closureId', 'counted', 'parkedSale', 'takenBy', 'parkedDiscard', 'discardedBy', 'droppedCommands', 'droppedBy'].some(key => body[key] !== undefined)) return 'refundRelease: not allowed with the fields of another approval';
    const command = body.refundRelease;
    if (!object(command) || command.type !== 'order.refund' || !ORDER_REFUND_VERSIONS.includes(command.version as number)
      || !text(command.id, 64) || (command.id as string).startsWith(CUSTOMER_LOCK_ROW_PREFIX) || !object(command.payload)
      || (body.unreadConfirmed && (!Number.isSafeInteger(command.payload.totalMinor) || (command.payload.totalMinor as number) <= 0))
      || !text(command.payload.orderId, 64) || !text(command.payload.clientRefundId, 64) || !text(command.payload.destination, 64)) {
      return "refundRelease: expected the refund's command as it was sent";
    }
    if (!text(body.releasedBy, 255)) return 'releasedBy: expected a non-empty string of at most 255 characters';
  } else if (body.droppedBy !== undefined && body.droppedCommands === undefined) return 'droppedBy: allowed only with droppedCommands';
  else if (body.discardedBy !== undefined && body.parkedDiscard === undefined && body.droppedCommands === undefined) return 'discardedBy: allowed only with parkedDiscard';
  else if (body.droppedCommands !== undefined) {
    if (['sessionId', 'variance', 'closureId', 'counted', 'parkedSale', 'takenBy', 'parkedDiscard', 'discardedBy'].some(key => body[key] !== undefined)) return 'droppedCommands: not allowed with sessionId, variance, closureId, counted, parkedSale or parkedDiscard';
    if (!Array.isArray(body.droppedCommands) || !body.droppedCommands.length || body.droppedCommands.length > MAX_DROPPED_COMMANDS) return `droppedCommands: expected 1 to ${MAX_DROPPED_COMMANDS} till updates`;
    const ids = new Set<string>();
    for (const item of body.droppedCommands) {
      if (!object(item) || Object.keys(item).length !== 7 || !['commandId', 'registerId', 'type', 'seq', 'createdAt', 'code', 'payload'].every(key => Object.hasOwn(item, key))) return 'droppedCommands: expected { commandId, registerId, type, seq, createdAt, code, payload } for each till update';
      for (const key of ['commandId', 'registerId', 'type', 'createdAt']) {
        if (!text(item[key], 64)) return `droppedCommands.${key}: expected a non-empty string of at most 64 characters`;
      }
      if (!Number.isSafeInteger(item.seq) || (item.seq as number) < 0) return 'droppedCommands.seq: expected a non-negative safe integer';
      if (item.code !== null && !text(item.code, 64)) return 'droppedCommands.code: expected null or a non-empty string of at most 64 characters';
      if (!object(item.payload)) return 'droppedCommands.payload: expected an object';
      ids.add(item.commandId as string);
    }
    if (ids.size !== body.droppedCommands.length) return 'droppedCommands: each commandId at most once';
    if (!text(body.droppedBy, 255)) return 'droppedBy: expected a non-empty string of at most 255 characters';
  } else if (body.parkedSale !== undefined) {
    if (body.variance !== undefined || body.closureId !== undefined || body.counted !== undefined || body.parkedDiscard !== undefined) return ONE_OF;
    if (body.sessionId !== undefined) return 'sessionId: not allowed with parkedSale';
    const sale = parkedTriple(body.parkedSale, 'parkedSale');
    if (typeof sale === 'string') return sale;
    if (!text(body.takenBy, 255)) return 'takenBy: expected a non-empty string of at most 255 characters';
    if (body.takenBy === sale.parkedBy) return 'takenBy: expected a cashier other than parkedBy';
  } else if (body.parkedDiscard !== undefined) {
    if (body.variance !== undefined || body.closureId !== undefined || body.counted !== undefined) return ONE_OF;
    if (body.takenBy !== undefined) return 'takenBy: allowed only with parkedSale';
    if (!text(body.sessionId, 64)) return 'sessionId: expected a non-empty string of at most 64 characters';
    const sale = parkedTriple(body.parkedDiscard, 'parkedDiscard');
    if (typeof sale === 'string') return sale;
    if (!text(body.discardedBy, 255)) return 'discardedBy: expected a non-empty string of at most 255 characters';
  } else {
    if (body.takenBy !== undefined) return 'takenBy: allowed only with parkedSale';
    if (!text(body.sessionId, 64)) return 'sessionId: expected a non-empty string of at most 64 characters';
    if ([body.variance, body.closureId, body.counted].filter(value => value !== undefined).length !== 1) return ONE_OF;
    if (body.closureId !== undefined) {
      if (!text(body.closureId, 64)) return 'closureId: expected a non-empty string of at most 64 characters';
    } else if (body.counted !== undefined) {
      if (!object(body.counted) || Object.entries(body.counted).some(([key, value]) => !TENDERS.includes(key) || !Number.isSafeInteger(value) || (value as number) < 0)) {
        return 'counted: expected tender keys (cash, external) with non-negative safe integer values';
      }
    } else if (!object(body.variance) || Object.entries(body.variance).some(([key, value]) => !TENDERS.includes(key) || !Number.isSafeInteger(value))) {
      return 'variance: expected tender keys (cash, external) with safe integer values';
    }
  }
  if (!text(body.username, 255)) return 'username: expected a non-empty string';
  if (!text(body.password, 1024)) return 'password: expected a non-empty string';
  return body as ApprovalBody;
}

const answer = (status: number, code: string, message: string): ApprovalAnswer => ({ status, body: { code, message } });
const droppedAnswer = (row: TallyRegisterApproval): ApprovalAnswer => ({ status: 200, body: { drop: { id: row.id,
  commandIds: (row.droppedCommands as DroppedCommand[]).map(command => command.commandId), droppedBy: row.takenBy, approvedBy: row.approvedBy,
  approvedByName: row.approvedByName, droppedAt: row.usedAt!.toISOString() } } });
const takeoverAnswer = ({ draftId, parkedBy, parkedAt, takenBy, approvedBy, approvedByName, usedAt }:
  Pick<TallyRegisterApproval, 'draftId' | 'parkedBy' | 'parkedAt' | 'takenBy' | 'approvedBy' | 'approvedByName' | 'usedAt'>): ApprovalAnswer =>
  ({ status: 200, body: { takeover: { draftId, parkedBy, parkedAt, takenBy, approvedBy, approvedByName, takenAt: usedAt!.toISOString() } } });
const discardAnswer = ({ draftId, parkedBy, parkedAt, sessionId, takenBy, approvedBy, approvedByName, usedAt }: TallyRegisterApproval): ApprovalAnswer =>
  ({ status: 200, body: { discard: { draftId, parkedBy, parkedAt, sessionId, discardedBy: takenBy, approvedBy, approvedByName, discardedAt: usedAt!.toISOString() } } });

/**
 * `POST /tally/v1/register-approvals` (#332, medusapos ADR 0023): a manager's username and password, checked without a
 * login, buy a single-use proof bound to one session and its variance. Nothing here logs the body, the proof or its hash.
 */
@Injectable()
export class RegisterApprovalService {
  private strategy?: Promise<NativeAuthenticationStrategy>;

  constructor(
    private connection: TransactionalConnection, private registers: RegisterService, private contexts: RequestContextService,
    private config: ConfigService, private moduleRef: ModuleRef, private refusals: RefundRefusals,
    private orderService: OrderService, private orders: OrderCreateService,
  ) {}

  async approve(ctx: RequestContext, body: ApprovalBody): Promise<ApprovalAnswer> {
    const channelId = String(ctx.channelId);
    const requestedBy = String(ctx.activeUserId);
    const targetIdentifier = attemptIdentifier(body.username);
    const limits = [`approval-actor:${requestedBy}`, `approval-identifier:${targetIdentifier}`];
    // #1174: one till update is dropped alone up to the commands body limit; a list keeps the batch limit (desk 2026-12-18).
    const maxDropBytes = Array.isArray(body.droppedCommands) && body.droppedCommands.length === 1 ? COMMANDS_BODY_MAX_BYTES : MAX_DROPPED_COMMANDS_BYTES;
    if (body.droppedCommands !== undefined && Buffer.byteLength(JSON.stringify(body.droppedCommands), 'utf8') > maxDropBytes) {
      return answer(413, 'drop_too_large', 'These till updates are too large to record in one approval.');
    }
    const droppedKey = body.droppedCommands && sha256(JSON.stringify(body.droppedCommands.map(command => command.commandId).sort()));
    const droppedLock = `approval-dropped:${channelId}:${droppedKey}`;
    const sale = body.parkedSale ?? body.parkedDiscard;
    const parkedLock = sale && `approval-takeover:${channelId}:${sale.draftId}:${sale.parkedBy}:${sale.parkedAt}`;
    // 1. Admit and 2. rate-limit, in one transaction: the pending row counts as a failure until it is issued.
    const admitted = await this.connection.withTransaction(ctx, async tx => {
      const repo = this.connection.getRepository(tx, TallyRegisterApproval);
      // #1155: READ COMMITTED lets the count see failures committed while waiting for the lock, whatever the database default.
      await repo.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      if ('refundInDoubt' in body) {
        const orderId = this.orders.decodeId(body.refundInDoubt.orderId);
        if (orderId === undefined || !await this.orderService.findOne(tx, orderId)) return answer(404, 'approval_order_unknown', 'This order is not known to the store.');
        if (!(await refundDoubts(repo, [orderId])).size) return answer(409, 'refund_approval_not_needed', 'This refund needs no approval. Send it again.');
        await this.lock(repo, limits);
        return this.admit(repo, { channelId, kind: 'refund_in_doubt', sessionId: null, variance: null, droppedKey: String(orderId), takenBy: body.refundedBy, requestedBy, targetIdentifier });
      }
      if (body.refundRelease !== undefined) {
        await this.lock(repo, limits);
        return this.admit(repo, { channelId, kind: 'refund_release', sessionId: null, variance: null, takenBy: body.releasedBy, requestedBy, targetIdentifier });
      }
      if (body.droppedCommands !== undefined) {
        await this.lock(repo, [...limits, droppedLock]);
        const recorded = await this.droppedRecorded(repo, channelId, droppedKey!);
        if (recorded) return recorded;
        return this.admit(repo, { channelId, kind: 'dropped_commands', sessionId: null, variance: null, droppedKey, takenBy: body.droppedBy, requestedBy, targetIdentifier });
      }
      if (sale) {
        await this.lock(repo, [...limits, parkedLock!]);
        const recorded = await this.recorded(repo, channelId, sale, body.takenBy);
        if (recorded) return recorded;
      }
      if (body.parkedSale !== undefined) {
        return this.admit(repo, { channelId, kind: 'parked_takeover', sessionId: null,
          variance: null, ...body.parkedSale, takenBy: body.takenBy, requestedBy, targetIdentifier });
      }
      const session = await this.registers.approvalSession(tx, body.sessionId);
      if (session === 'unknown') return answer(404, 'approval_session_unknown', 'This register session is not known to the store.');
      if (session === 'closed') return answer(409, 'approval_session_closed', 'This register session is already closed.');
      if (body.parkedDiscard !== undefined) return this.admit(repo, { channelId, kind: 'parked_discard', sessionId: body.sessionId,
        variance: null, ...body.parkedDiscard, takenBy: body.discardedBy, requestedBy, targetIdentifier });
      // #1338: approve the store's variance from the newest refusal of this closure, whether the proof was missing or invalid.
      let variance = body.variance;
      if (body.closureId !== undefined) {
        const refusal = await this.connection.getRepository(tx, TallyCommand).createQueryBuilder('c')
          .where(`c."channelId" = :channelId AND c."status" = 'rejected'
            AND ${jsonbOf('c."result"')} -> 'error' ->> 'code' IN ('register_approval_required', 'register_approval_invalid')
            AND ${jsonbOf('c."result"')} -> 'error' -> 'data' ->> 'sessionId' = :sessionId
            AND ${jsonbOf('c."result"')} -> 'error' -> 'data' ->> 'closureId' = :closureId`,
          { channelId, sessionId: body.sessionId, closureId: body.closureId })
          .orderBy('c.createdAt', 'DESC').getOne();
        const data = (refusal?.result?.error as { data?: { variance?: Record<string, number> } } | undefined)?.data;
        if (!data?.variance) return answer(404, 'approval_request_unknown', 'The store has no refused closure to approve for this session.');
        variance = data.variance;
      }
      // #1012: the counted form's variance is the store's, from its live expected by the close's own formula.
      if (body.counted !== undefined) variance = await this.registers.countedApprovalVariance(tx, session, body.counted, body.refundIds, body.heldPayments);
      await this.lock(repo, limits);
      return this.admit(repo, { channelId, kind: 'variance', sessionId: session.id, variance, requestedBy, targetIdentifier });
    });
    if (typeof admitted !== 'string') return admitted;
    // 3. The manager, through an admin context: the route's custom one would look only at customers. No session is created.
    const adminCtx = await this.contexts.create({ apiType: 'admin', channelOrToken: ctx.channel });
    const user = await (await this.native()).authenticate(adminCtx, { username: body.username, password: body.password });
    // One answer for an unknown username, a customer and a wrong password: the same status, body and headers.
    if (!user) return answer(401, 'approval_invalid_credentials', 'The username or password is wrong.');
    const permissions = channelPermissions(user, ctx.channelId);
    if (!permissions.includes(Permission.SuperAdmin) && !permissions.includes(tallyPosApproveVariance.Permission as Permission)) {
      return answer(403, 'approval_forbidden', body.refundRelease ? "This user can't approve releasing a refund."
        : 'refundInDoubt' in body ? "This user can't approve this refund."
        : body.droppedCommands ? "This user can't approve dropping till updates."
        : body.parkedDiscard ? "This user can't approve discarding a parked sale."
        : body.parkedSale ? "This user can't approve taking over a parked sale." : "This user can't approve register variances.");
    }
    const admin = await this.connection.getRepository(ctx, Administrator).findOneBy({ user: { id: user.id } });
    const approvedBy = String(user.id);
    const name = `${admin?.firstName ?? ''} ${admin?.lastName ?? ''}`.trim();
    const approvedByName = name || user.identifier;
    if ('refundInDoubt' in body) {
      const { orderId, totalMinor, givenUpMinor } = body.refundInDoubt;
      const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS);
      await this.transaction(ctx, tx => this.connection.getRepository(tx, TallyRegisterApproval)
        .update(admitted, { approvedBy, approvedByName: name, expiresAt, droppedCommands: { totalMinor, givenUpMinor } }));
      return { status: 200, body: { refundApproval: { orderId, totalMinor, givenUpMinor, approvedBy, approvedByName: name, expiresAt: expiresAt.toISOString() } } };
    }
    if (body.refundRelease !== undefined) {
      const command = body.refundRelease;
      try { return await this.transaction(ctx, async tx => {
        const repo = this.connection.getRepository(tx, TallyRegisterApproval);
        const result = await this.refusals.release(tx, command, body.unreadConfirmed);
        if (result.kind === 'released') {
          const { doubt } = result;
          await repo.update(admitted, { approvedBy, approvedByName: doubt ? name : approvedByName, usedAt: new Date(), usedByCommandId: command.id,
            ...(doubt && { droppedKey: String(doubt.orderId), droppedCommands: doubt.droppedCommands }) });
          if (doubt) await this.orderService.addNoteToOrder(tx, { id: doubt.orderId, isPublic: false,
            note: `Refund ${command.payload.clientRefundId} of ${doubt.amount} was released while the card payment could not be checked in Stripe. The customer may already have part or all of it by card: look in the Stripe account that took the payment. Cashier: ${body.releasedBy}. Approved by: ${name}.` });
        } else {
          await repo.delete(admitted);
          if (result.kind === 'refused') return answer(409, result.code, result.message);
        }
        const row = await repo.findOneByOrFail(result.kind === 'released' ? { id: admitted }
          : { channelId, kind: 'refund_release', usedByCommandId: command.id, approvedBy: Not(IsNull()) });
        return { status: 200, body: { release: { commandId: command.id, clientRefundId: command.payload.clientRefundId,
          stripe: row.droppedCommands ? 'not_readable' : result.stripe,
          releasedBy: row.takenBy, approvedBy: row.approvedBy, approvedByName: row.approvedByName, releasedAt: row.usedAt!.toISOString() } } };
      }); } catch (error) {
        // A release may have committed even if its answer was lost. Keep its approved row.
        await this.transaction(ctx, tx => this.connection.getRepository(tx, TallyRegisterApproval)
          .delete({ id: admitted, approvedBy: IsNull() })).catch(() => undefined);
        if (transientKind(error) !== 'lock') throw error;
        return answer(503, 'refund_busy', 'The store is working on this refund. Try again in a minute.');
      }
    }
    if (body.droppedCommands !== undefined) {
      try { return await this.transaction(ctx, async tx => {
        const repo = this.connection.getRepository(tx, TallyRegisterApproval);
        await this.lock(repo, [droppedLock]);
        const recorded = await this.droppedRecorded(repo, channelId, droppedKey!);
        if (recorded) return repo.delete(admitted).then(() => recorded);
        await repo.update(admitted, { approvedBy, approvedByName, usedAt: new Date(),
          droppedCommands: body.droppedCommands as Parameters<typeof repo.update>[1]['droppedCommands'] });
        return droppedAnswer(await repo.findOneByOrFail({ id: admitted }));
      }); } catch (error) {
        const driverError = (error as { driverError?: { code?: unknown; constraint?: unknown } })?.driverError;
        if (driverError?.code !== '23505' || driverError.constraint !== DROPPED_INDEX) throw error;
        // At REPEATABLE READ the issue step's snapshot predates its lock, so the index
        // catches a racing drop that droppedRecorded() cannot see until a fresh transaction (#1151).
        const recorded = await this.transaction(ctx, async tx => {
          const repo = this.connection.getRepository(tx, TallyRegisterApproval);
          const answer = await this.droppedRecorded(repo, channelId, droppedKey!);
          if (answer) await repo.delete(admitted);
          return answer;
        });
        if (!recorded) throw error;
        return recorded;
      }
    }
    if (sale) {
      try { return await this.transaction(ctx, async tx => {
        const repo = this.connection.getRepository(tx, TallyRegisterApproval);
        await this.lock(repo, [parkedLock!]);
        const recorded = await this.recorded(repo, channelId, sale, body.takenBy);
        if (recorded) return repo.delete(admitted).then(() => recorded); // a late duplicate: nothing stays stored
        const usedAt = new Date();
        await repo.update(admitted, { approvedBy, approvedByName, usedAt });
        if (body.parkedDiscard) return discardAnswer(await repo.findOneByOrFail({ id: admitted }));
        return takeoverAnswer({ ...sale, takenBy: body.takenBy!, approvedBy, approvedByName, usedAt });
      }); } catch (error) {
        const driverError = (error as { driverError?: { code?: unknown; constraint?: unknown } })?.driverError;
        if (driverError?.code !== '23505' || driverError.constraint !== PARKED_INDEX) throw error;
        // At REPEATABLE READ the issue step's snapshot predates its lock, so the index
        // catches a racing record that recorded() cannot see until a fresh transaction (#1123).
        const recorded = await this.transaction(ctx, async tx => {
          const repo = this.connection.getRepository(tx, TallyRegisterApproval);
          const answer = await this.recorded(repo, channelId, sale, body.takenBy);
          if (answer) await repo.delete(admitted);
          return answer;
        });
        if (!recorded) throw error;
        return recorded;
      }
    }
    // 4. Issue: only the proof's hash is stored.
    const proof = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + APPROVAL_TTL_MS);
    await this.transaction(ctx, tx => this.connection.getRepository(tx, TallyRegisterApproval)
      .update(admitted, { tokenHash: sha256(proof), approvedBy, approvedByName, expiresAt }));
    return { status: 200, body: { approval: proof, approvedBy, approvedByName, expiresAt: expiresAt.toISOString() } };
  }

  /** #1155: a serialization failure (40001) reruns the whole transaction, at most 3 more times, then throws as before. Nothing outside the transaction is repeated. */
  private async transaction<T>(ctx: RequestContext, work: (tx: RequestContext) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.connection.withTransaction(ctx, work);
      } catch (error) {
        const driverError = (error as { driverError?: { code?: unknown } })?.driverError;
        if (driverError?.code !== '40001' || attempt === 4) throw error;
      }
    }
  }

  /** 2. The rate limits, then the pending row. A row never issued is a failure: issuing sets approvedBy on every form. */
  private async admit(repo: Repository<TallyRegisterApproval>, row: Partial<Omit<TallyRegisterApproval, 'droppedCommands'>> & { requestedBy: string; targetIdentifier: string }) {
    const failures = (column: string, value: string) => repo.createQueryBuilder('a').where(`a."approvedBy" IS NULL AND a."${column}" = :value
      AND a."createdAt" > now() - (:ms * interval '1 millisecond')`, { value, ms: APPROVAL_FAILURE_WINDOW_MS }).getCount();
    if (await failures('requestedBy', row.requestedBy) >= MAX_APPROVAL_FAILURES_PER_ACTOR
      || await failures('targetIdentifier', row.targetIdentifier) >= MAX_APPROVAL_FAILURES_PER_IDENTIFIER) {
      return answer(429, 'approval_rate_limited', 'Too many failed approvals. Try again in a few minutes.');
    }
    const id = randomUUID();
    await repo.insert({ ...row, id });
    return id;
  }

  private async lock(repo: Repository<TallyRegisterApproval>, keys: string[]) {
    for (const key of keys) await repo.query('SELECT pg_advisory_xact_lock($1, hashtext($2))', [REGISTER_LOCK_NAMESPACE, key]);
  }

  private async droppedRecorded(repo: Repository<TallyRegisterApproval>, channelId: string, droppedKey: string) {
    const row = await repo.findOneBy({ channelId, kind: 'dropped_commands', droppedKey, approvedBy: Not(IsNull()) });
    return row ? droppedAnswer(row) : undefined;
  }

  private async recorded(repo: Repository<TallyRegisterApproval>, channelId: string, sale: NonNullable<ApprovalBody['parkedSale']>, takenBy?: string) {
    const row = await repo.findOneBy({ channelId, kind: In(['parked_takeover', 'parked_discard']), ...sale, approvedBy: Not(IsNull()) });
    if (!row) return undefined;
    if (row.kind === 'parked_discard') {
      if (takenBy === undefined) return discardAnswer(row);
      return { status: 409, body: { code: 'discard_recorded', message: 'This parked sale was already discarded.',
        data: { discardedBy: row.takenBy, approvedByName: row.approvedByName, discardedAt: row.usedAt!.toISOString() } } };
    }
    if (row.takenBy === takenBy) return takeoverAnswer(row);
    return { status: 409, body: { code: 'takeover_recorded', message: 'This parked sale was already taken over.',
      data: { takenBy: row.takenBy, approvedByName: row.approvedByName, takenAt: row.usedAt?.toISOString() } } };
  }

  // Vendure's own initialised strategy when the store keeps it, else one of our own: authenticate never logs the user in.
  private native(): Promise<NativeAuthenticationStrategy> {
    const configured = this.config.authOptions.adminAuthenticationStrategy.find(s => s instanceof NativeAuthenticationStrategy);
    const own = new NativeAuthenticationStrategy();
    return this.strategy ??= configured ? Promise.resolve(configured as NativeAuthenticationStrategy)
      : Promise.resolve(own.init(new Injector(this.moduleRef))).then(() => own);
  }
}
