import { Column, CreateDateColumn, Entity, Index, PrimaryColumn, UpdateDateColumn } from 'typeorm';

@Entity('tally_terminal_leg')
@Index('IDX_tally_terminal_leg_payment', ['channelId', 'clientPaymentId'], { unique: true })
export class TallyTerminalLeg {
  @PrimaryColumn('varchar') id: string;
  @Column('varchar') channelId: string;
  @Column('varchar') clientPaymentId: string;
  @Column('varchar') state: 'creating' | 'refused' | 'created' | 'closed';
  @Column('varchar', { nullable: true }) paymentIntentId: string | null;
  @Column('varchar', { nullable: true }) methodId: string | null;
  @Column('varchar', { nullable: true }) readerId: string | null;
  @Column('varchar', { nullable: true }) currency: string | null;
  @Column('varchar', { nullable: true }) clientOrderId: string | null;
  @Column('integer', { nullable: true }) amountMinor: number | null;
  @CreateDateColumn({ type: 'timestamp with time zone' }) createdAt: Date;
  @UpdateDateColumn({ type: 'timestamp with time zone' }) updatedAt: Date;
}
