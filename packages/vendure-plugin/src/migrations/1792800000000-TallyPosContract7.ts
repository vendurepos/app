import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TallyPosContract71792800000000 implements MigrationInterface {
  name = 'TallyPosContract71792800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_closure" ADD "refundIds" text`);
    await queryRunner.query(`ALTER TABLE "tally_register_closure" ADD "heldPayments" text`);
    await queryRunner.query(`CREATE INDEX "IDX_tally_order_payment_session" ON "order" ("customFieldsTallysessionid") WHERE "customFieldsTallypayments" LIKE '%"sessionId":%'`);
    await queryRunner.query(`CREATE TABLE "tally_register_closure_refund" ("channelId" character varying NOT NULL, "clientRefundId" character varying NOT NULL, "closureId" character varying NOT NULL, CONSTRAINT "PK_1da9daa47bc05ab0ca5dae2f072" PRIMARY KEY ("channelId", "clientRefundId"))`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "tally_register_closure_refund"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_tally_order_payment_session"`);
    await queryRunner.query(`ALTER TABLE "tally_register_closure" DROP COLUMN "heldPayments"`);
    await queryRunner.query(`ALTER TABLE "tally_register_closure" DROP COLUMN "refundIds"`);
  }
}
