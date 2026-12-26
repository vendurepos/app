import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, PrimaryGeneratedColumn, Unique } from 'typeorm';
import type { RefundDoubt } from '../service/refund-doubt';
import type { DroppedCommand } from '../service/register-approval.service';

/**
 * The register tables (ADR 0003): write-once, every row scoped by the channel the command ran in, each id unique per
 * channel. Rows are only ever inserted; a session's status and the register's counters are derived from them.
 * The till's times are kept as the strings it sent (client time, the fiscal record).
 */

// Minor units are safe integers, so bigint columns; the pg driver reads bigint as a string.
const minor = { type: 'bigint' as const, transformer: {
  to: (value: number | null | undefined) => value,
  from: (value: string | null) => (value === null ? null : Number(value)),
} };

/** A drawer, created by the first `register.session.open` that names it (ADR-068 d8). */
@Entity()
export class TallyRegister {
  @PrimaryColumn('varchar')
  channelId: string;

  @PrimaryColumn('varchar')
  id: string;

  @CreateDateColumn()
  receivedAt: Date;
}

/** A session with the till's open fields. */
@Entity()
@Index(['channelId', 'registerId'])
// A session is taken over at most once: a database backstop for the compare-and-set (Postgres allows many NULLs).
@Unique(['channelId', 'supersedes'])
export class TallyRegisterSession {
  @PrimaryColumn('varchar')
  channelId: string;

  @PrimaryColumn('varchar')
  id: string;

  @Column('varchar')
  registerId: string;

  @Column('varchar', { nullable: true })
  storeKey: string | null;

  @Column('varchar', { nullable: true })
  businessDay: string | null;

  @Column('varchar')
  openedAt: string;

  @Column('varchar', { nullable: true })
  openedBy: string | null;

  @Column({ ...minor, nullable: true })
  expectedFloatMinor: number | null;

  @Column(minor)
  countedFloatMinor: number;

  @Column({ ...minor, nullable: true })
  openingVarianceMinor: number | null;

  /** The opening command's device id, as sent. */
  @Column('varchar', { nullable: true })
  deviceId: string | null;

  /** The till's name, trimmed (register v2). */
  @Column('varchar', { nullable: true })
  deviceName: string | null;

  /** The session this one took over, if any (register v2). */
  @Column('varchar', { nullable: true })
  supersedes: string | null;

  /** The register.session.open version that opened it; null for sessions opened before migration TallyPosRegisterOpenVersion. */
  @Column('int', { nullable: true })
  openVersion: number | null;

  @Column('varchar')
  commandId: string;

  @CreateDateColumn()
  receivedAt: Date;
}

/** One applied status change, in applied order (`seq`); the last row's status is the session's (ADR-068 d5a).
 * A `superseded` row is written by the take-over's open and is final. */
@Entity()
@Index(['channelId', 'sessionId'])
export class TallyRegisterSessionStatus {
  @PrimaryGeneratedColumn()
  seq: number;

  @Column('varchar')
  channelId: string;

  @Column('varchar')
  sessionId: string;

  @Column('varchar')
  status: 'open' | 'counting' | 'closed' | 'superseded';

  @Column('varchar')
  at: string;

  @Column('simple-json', { nullable: true })
  counted: Record<string, number> | null;

  @Column('varchar', { nullable: true })
  closedBy: string | null;

  @Column('varchar', { nullable: true })
  approvedBy: string | null;

  @Column('varchar')
  commandId: string;

  @CreateDateColumn()
  receivedAt: Date;
}

/** A session id that resumed onto another session (register v2, ADR-078 d2): a permanent alias; commands and orders naming it count on `sessionId`. */
@Entity()
@Index(['channelId', 'sessionId'])
export class TallyRegisterSessionAlias {
  @PrimaryColumn('varchar')
  channelId: string;

  @PrimaryColumn('varchar')
  id: string;

  @Column('varchar')
  sessionId: string;

  @Column('varchar')
  commandId: string;

  @CreateDateColumn()
  receivedAt: Date;
}

/** A cash movement, or a void naming its target (`voids`); a target is voided at most once. */
@Entity()
@Index(['channelId', 'sessionId'])
@Unique(['channelId', 'voids'])
export class TallyRegisterMovement {
  @PrimaryColumn('varchar')
  channelId: string;

  @PrimaryColumn('varchar')
  id: string;

  @Column('varchar')
  sessionId: string;

  @Column('varchar')
  type: 'paid_in' | 'paid_out' | 'no_sale' | 'void';

  @Column(minor)
  amountMinor: number;

  @Column('varchar', { nullable: true })
  reason: string | null;

  @Column('varchar', { nullable: true })
  voids: string | null;

  @Column('varchar')
  createdAt: string;

  @Column('varchar', { nullable: true })
  createdBy: string | null;

  @Column('varchar')
  commandId: string;

  @CreateDateColumn()
  receivedAt: Date;
}

/** A session's closure: the till's figures as the fiscal record, beside the server's `expected` and `variance`. */
@Entity()
@Unique(['channelId', 'sessionId'])
@Unique(['channelId', 'registerId', 'number'])
export class TallyRegisterClosure {
  @PrimaryColumn('varchar')
  channelId: string;

  @PrimaryColumn('varchar')
  id: string;

  @Column('varchar')
  sessionId: string;

  @Column('varchar')
  registerId: string;

  @Column('int')
  number: number;

  @Column('varchar', { nullable: true })
  businessDay: string | null;

  @Column('varchar')
  openedAt: string;

  @Column('varchar')
  closedAt: string;

  @Column('varchar', { nullable: true })
  closedBy: string | null;

  @Column('varchar', { nullable: true })
  approvedBy: string | null;

  @Column('simple-json')
  tillExpected: Record<string, number>;

  @Column('simple-json')
  counted: Record<string, number>;

  @Column(minor)
  periodSalesTotalMinor: number;

  @Column(minor)
  periodRefundsTotalMinor: number;

  @Column(minor)
  perpetualSalesTotalMinor: number;

  @Column(minor)
  perpetualRefundsTotalMinor: number;

  @Column('int')
  unsyncedCount: number;

  @Column(minor)
  unsyncedTotalMinor: number;

  @Column('varchar')
  softwareVersion: string;

  // Register v4's informational opening float, as the till froze it; null when the closure carried none.
  @Column({ ...minor, nullable: true })
  openingFloatCountedMinor: number | null;

  @Column({ ...minor, nullable: true })
  openingFloatExpectedMinor: number | null;

  @Column({ ...minor, nullable: true })
  openingFloatVarianceMinor: number | null;

  // Register v5's count note (#983), as countNoteOf cleans it; null when the closure carried none or nothing was left.
  @Column({ type: 'text', nullable: true })
  countNote: string | null;

  @Column('simple-json', { nullable: true })
  refundIds: string[] | null;

  @Column('simple-json', { nullable: true })
  heldPayments: { clientPaymentId: string; method: string; amountMinor: number }[] | null;

  // Register v8's leftOut and latePayments (#1378), as sent; null when the till did not say. Amounts are in the closure's own unit.
  @Column('simple-json', { nullable: true })
  leftOut: { orderIds: string[]; paymentIds: string[] } | null;

  @Column('simple-json', { nullable: true })
  latePayments: { clientOrderId: string; clientPaymentId: string; sessionId: string; state: 'captured' | 'failed'; amountMinor: number;
    saleCount?: 1 | -1; taxRates?: { ratePpm: number; code?: string; netMinor: number; taxMinor: number }[] }[] | null;

  @Column('simple-json')
  orderIds: string[];

  @Column('simple-json')
  movementIds: string[];

  @Column('simple-json')
  expected: Record<string, number>;

  @Column('simple-json')
  variance: Record<string, number>;

  /** The manager's approval this closure used (register v3); null for every other closure, so `approvedBy` is the till's label. */
  @Column('varchar', { nullable: true })
  approvalId: string | null;

  @Column('varchar')
  commandId: string;

  @CreateDateColumn()
  receivedAt: Date;
}

/** One `POST /tally/v1/register-approvals` request (medusapos ADR 0023): pending while `approvedBy` is null, which counts
 * as a failure towards the rate limits; issued with the proof's sha256, used once by a v3 closure of `sessionId`.
 * #970: a `parked_takeover` row records a manager's hand-over of a parked sale; it has no session, variance or proof.
 * A `parked_discard` row records a manager's approval to discard a parked sale that holds payments; `takenBy` holds the asking cashier (`discardedBy`) and `sessionId` the till's session as sent.
 * A `dropped_commands` row records a manager's approval to drop till updates that will never reach the store; `takenBy` holds the asking cashier (`droppedBy`) and `droppedCommands` the full list.
 * On a `refund_release` row, `takenBy` holds the asking cashier (`releasedBy`) and `usedByCommandId` the refund's command id.
 * Only for unread cards, `droppedKey` is the decoded order id and `droppedCommands` records the refund and unread PaymentIntents.
 * A `refund_in_doubt` approval stores the decoded order id, the two amounts and the asking cashier (`takenBy`). */
@Entity()
// #974: the rate-limit window and the prune read failures only.
@Index('IDX_tally_register_approval_actor_failures', ['requestedBy', 'createdAt'], { where: `"approvedBy" IS NULL` })
@Index('IDX_tally_register_approval_identifier_failures', ['targetIdentifier', 'createdAt'], { where: `"approvedBy" IS NULL` })
@Index('IDX_tally_register_approval_failures_created', ['createdAt'], { where: `"approvedBy" IS NULL` })
// #1098: one issued parked row per parked sale, either kind; the advisory lock in RegisterApprovalService stays the primary guard.
@Index('IDX_tally_register_approval_parked', ['channelId', 'draftId', 'parkedBy', 'parkedAt'], { unique: true, where: `"kind" IN ('parked_takeover', 'parked_discard') AND "approvedBy" IS NOT NULL` })
// #1102: one issued dropped-commands record per set of command ids; the advisory lock stays the primary guard.
@Index('IDX_tally_register_approval_dropped', ['channelId', 'droppedKey'], { unique: true, where: `"kind" = 'dropped_commands' AND "approvedBy" IS NOT NULL` })
export class TallyRegisterApproval {
  @PrimaryColumn('varchar')
  id: string;

  @Column('varchar')
  channelId: string;

  @Column('varchar', { default: 'variance' })
  kind: 'variance' | 'parked_takeover' | 'parked_discard' | 'dropped_commands' | 'refund_release' | 'refund_in_doubt';

  @Column('varchar', { nullable: true, unique: true })
  tokenHash: string | null;

  @Column('varchar', { nullable: true })
  sessionId: string | null;

  @Column('simple-json', { nullable: true })
  variance: Record<string, number> | null;

  @Column('varchar', { nullable: true })
  draftId: string | null;

  @Column('varchar', { nullable: true })
  parkedBy: string | null;

  /** The client's exact toISOString() string, kept verbatim because it is part of the key. */
  @Column({ type: 'varchar', nullable: true })
  parkedAt: string | null;

  @Column('varchar', { nullable: true })
  takenBy: string | null;

  @Column('varchar', { nullable: true })
  approvedBy: string | null;

  @Column('varchar', { nullable: true })
  approvedByName: string | null;

  @Column('varchar')
  requestedBy: string;

  @Column('varchar')
  targetIdentifier: string;

  @Column('timestamptz', { nullable: true })
  expiresAt: Date | null;

  @Column('timestamptz', { nullable: true })
  usedAt: Date | null;

  @Column('varchar', { nullable: true })
  usedByCommandId: string | null;

  @Column('varchar', { nullable: true })
  closureId: string | null;

  /** #1102: sha256 of the sorted command ids, as JSON; the replay key of a dropped-commands record. */
  @Column('varchar', { nullable: true })
  droppedKey: string | null;

  /** #1102: the dropped till updates as parsed from the till's JSON (numbers past 2^53 lose precision; duplicate keys keep the last), set when the manager's approval is recorded. */
  @Column('simple-json', { nullable: true })
  droppedCommands: DroppedCommand[] | RefundDoubt | { totalMinor: number; givenUpMinor: number } | null;

  @CreateDateColumn({ type: 'timestamp with time zone' })
  createdAt: Date;
}

@Entity()
export class TallyRegisterClosureRefund {
  @PrimaryColumn('varchar')
  channelId: string;

  @PrimaryColumn('varchar')
  clientRefundId: string;

  @Column('varchar')
  closureId: string;
}

export const REGISTER_ENTITIES = [TallyRegister, TallyRegisterSession, TallyRegisterSessionStatus, TallyRegisterMovement, TallyRegisterClosure,
  TallyRegisterSessionAlias, TallyRegisterApproval, TallyRegisterClosureRefund];
