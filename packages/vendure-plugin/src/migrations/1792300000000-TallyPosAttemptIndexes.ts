import type { MigrationInterface, QueryRunner } from 'typeorm';

/** #974: index only failed attempts for the actor and identifier rate limits and the store-wide prune. */
export class TallyPosAttemptIndexes1792300000000 implements MigrationInterface {
  name = 'TallyPosAttemptIndexes1792300000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX "IDX_tally_cashier_check_actor_failures" ON "tally_cashier_check" ("requestedBy", "createdAt") WHERE "verifiedAt" IS NULL`);
    await queryRunner.query(`CREATE INDEX "IDX_tally_cashier_check_identifier_failures" ON "tally_cashier_check" ("targetIdentifier", "createdAt") WHERE "verifiedAt" IS NULL`);
    await queryRunner.query(`CREATE INDEX "IDX_tally_cashier_check_failures_created" ON "tally_cashier_check" ("createdAt") WHERE "verifiedAt" IS NULL`);
    await queryRunner.query(`CREATE INDEX "IDX_tally_register_approval_actor_failures" ON "tally_register_approval" ("requestedBy", "createdAt") WHERE "approvedBy" IS NULL`);
    await queryRunner.query(`CREATE INDEX "IDX_tally_register_approval_identifier_failures" ON "tally_register_approval" ("targetIdentifier", "createdAt") WHERE "approvedBy" IS NULL`);
    await queryRunner.query(`CREATE INDEX "IDX_tally_register_approval_failures_created" ON "tally_register_approval" ("createdAt") WHERE "approvedBy" IS NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_tally_register_approval_failures_created"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_tally_register_approval_identifier_failures"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_tally_register_approval_actor_failures"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_tally_cashier_check_failures_created"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_tally_cashier_check_identifier_failures"`);
    await queryRunner.query(`DROP INDEX "public"."IDX_tally_cashier_check_actor_failures"`);
  }
}
