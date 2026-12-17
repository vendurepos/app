import type { MigrationInterface, QueryRunner } from 'typeorm';

/** #1102: a manager's record of till updates dropped from a till, with their full payloads. */
export class TallyPosDroppedCommands1792600000000 implements MigrationInterface {
  name = 'TallyPosDroppedCommands1792600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ADD "droppedKey" character varying`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ADD "droppedCommands" text`);
    await queryRunner.query(`CREATE UNIQUE INDEX "IDX_tally_register_approval_dropped" ON "tally_register_approval" ("channelId", "droppedKey") WHERE "kind" = 'dropped_commands' AND "approvedBy" IS NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX "public"."IDX_tally_register_approval_dropped"`);
    await queryRunner.query(`DELETE FROM "tally_register_approval" WHERE "kind" = 'dropped_commands'`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" DROP COLUMN "droppedCommands"`);
    await queryRunner.query(`ALTER TABLE "tally_register_approval" DROP COLUMN "droppedKey"`);
  }
}
