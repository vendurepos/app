import type { MigrationInterface, QueryRunner } from 'typeorm';

/** #970: a manager's take-over of a parked sale is a `parked_takeover` approval row, with no session, variance or proof. */
export class TallyPosParkedTakeover1792100000000 implements MigrationInterface {
  name = 'TallyPosParkedTakeover1792100000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ADD "kind" character varying NOT NULL DEFAULT 'variance'`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ALTER COLUMN "sessionId" DROP NOT NULL`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ALTER COLUMN "variance" DROP NOT NULL`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ADD "draftId" character varying`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ADD "parkedBy" character varying`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ADD "parkedAt" character varying`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ADD "takenBy" character varying`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_tally_register_approval_takeover" ON "tally_register_approval" ("channelId", "draftId", "parkedBy", "parkedAt") WHERE "kind" = 'parked_takeover' AND "approvedBy" IS NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_tally_register_approval_takeover"`);
    await queryRunner.query(`DELETE FROM "tally_register_approval" WHERE "kind" IN ('parked_takeover', 'parked_discard')`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" DROP COLUMN "takenBy"`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" DROP COLUMN "parkedAt"`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" DROP COLUMN "parkedBy"`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" DROP COLUMN "draftId"`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ALTER COLUMN "variance" SET NOT NULL`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ALTER COLUMN "sessionId" SET NOT NULL`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" DROP COLUMN "kind"`);
  }
}
