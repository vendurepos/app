import type { MigrationInterface, QueryRunner } from 'typeorm';

/** #1098: one issued parked approval row per parked sale, take-over or discard. */
export class TallyPosParkedIndexBothKinds1792500000000 implements MigrationInterface {
  name = 'TallyPosParkedIndexBothKinds1792500000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_tally_register_approval_takeover"`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_tally_register_approval_parked" ON "tally_register_approval" ("channelId", "draftId", "parkedBy", "parkedAt") WHERE "kind" IN ('parked_takeover', 'parked_discard') AND "approvedBy" IS NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_tally_register_approval_parked"`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_tally_register_approval_takeover" ON "tally_register_approval" ("channelId", "draftId", "parkedBy", "parkedAt") WHERE "kind" = 'parked_takeover' AND "approvedBy" IS NOT NULL`);
  }
}
