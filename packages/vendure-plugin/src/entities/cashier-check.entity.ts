import { Column, CreateDateColumn, Entity, PrimaryColumn } from 'typeorm';

@Entity('tally_cashier_check')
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
