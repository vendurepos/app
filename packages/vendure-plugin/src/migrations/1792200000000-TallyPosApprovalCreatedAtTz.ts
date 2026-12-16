import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TallyPosApprovalCreatedAtTz1792200000000 implements MigrationInterface {
  name = 'TallyPosApprovalCreatedAtTz1792200000000';

  // now() wrote existing rows in each writing session's zone; the migrating session's zone is the best evidence available (#974).
  // ALTER COLUMN ... TYPE keeps DEFAULT now() and NOT NULL.
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ALTER COLUMN "createdAt" TYPE TIMESTAMP WITH TIME ZONE USING "createdAt" AT TIME ZONE current_setting('TimeZone')`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ALTER COLUMN "createdAt" TYPE TIMESTAMP USING "createdAt" AT TIME ZONE current_setting('TimeZone')`);
  }
}
