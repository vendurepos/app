import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TallyPosTerminalLeg1792700000000 implements MigrationInterface {
  name = 'TallyPosTerminalLeg1792700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "tally_terminal_leg" ("id" character varying NOT NULL, "channelId" character varying NOT NULL, "clientPaymentId" character varying NOT NULL, "state" character varying NOT NULL, "paymentIntentId" character varying, "methodId" character varying, "readerId" character varying, "currency" character varying, "clientOrderId" character varying, "amountMinor" integer, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_367a08c5ac109fff6aa377ddb46" PRIMARY KEY ("id"))`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_tally_terminal_leg_payment" ON "tally_terminal_leg" ("channelId", "clientPaymentId")`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_tally_terminal_leg_payment"`);
    await queryRunner.query(`DROP TABLE "tally_terminal_leg"`);
  }
}
