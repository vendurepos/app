import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';

@Entity('tally_cashier_check')
// #974: the rate-limit window and the prune read failures only.
@Index('IDX_tally_cashier_check_actor_failures', ['requestedBy', 'createdAt'], { where: `"verifiedAt" IS NULL` })
@Index('IDX_tally_cashier_check_identifier_failures', ['targetIdentifier', 'createdAt'], { where: `"verifiedAt" IS NULL` })
@Index('IDX_tally_cashier_check_failures_created', ['createdAt'], { where: `"verifiedAt" IS NULL` })
export class TallyCashierCheck {
  @PrimaryColumn('varchar')
  id: string;

  @Column('varchar')
  channelId: string;

  @Column('varchar')
  requestedBy: string;

  @Column('varchar')
  targetIdentifier: string;

  @Column('timestamp with time zone', { nullable: true })
  verifiedAt: Date | null;

  @Column('varchar', { nullable: true })
  administratorId: string | null;

  @CreateDateColumn({ type: 'timestamp with time zone' })
  createdAt: Date;
}
