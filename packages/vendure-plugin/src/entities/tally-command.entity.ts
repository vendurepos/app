import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';

/**
 * The idempotency ledger (ADR 0002 §2): one row per command id, claimed inside the command's
 * transaction, holding the fingerprint and the stored result that replays return.
 * #1262: up to 256 more rows, ids `customer-lock:<0-255>`, are not commands: order.create writes one before it creates a customer.
 */
@Entity()
export class TallyCommand {
  @PrimaryColumn('varchar')
  id: string;

  /** The channel the command was claimed in (N6), as a string of the channel's id. */
  @Column('varchar')
  channelId: string;

  /** The sale's clientOrderId; null for a register command (migration TallyPosRegister). */
  @Index()
  @Column('varchar', { nullable: true })
  clientOrderId: string | null;

  @Column('varchar')
  fingerprint: string;

  /** 'pending' while claimed, then 'applied' or 'rejected', or 'needs_admin' until an admin resolves a sale (VP2).
   * A 'rejected' refund with result.retry may be tried again by a request that saw that mark at the start (#1366).
   * 'needs_admin' also holds a refund at Stripe (no clientOrderId), which the till's next send tries again (tallyui#3250).
   * 'lock' on the rows that are not commands (#1262). */
  @Column('varchar')
  status: string;

  @Column('simple-json', { nullable: true })
  result: Record<string, unknown> | null;

  /** The sale's stock top-ups and their exact locations, for an admin's take-back (migration TallyPosVp2a). */
  @Column('simple-json', { nullable: true })
  topUps: Array<{ variantId: string; stockLocationId: string; quantity: number }> | null;

  @CreateDateColumn()
  createdAt: Date;
}
