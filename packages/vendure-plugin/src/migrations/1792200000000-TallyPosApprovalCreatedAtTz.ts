import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TallyPosApprovalCreatedAtTz1792200000000 implements MigrationInterface {
  name = 'TallyPosApprovalCreatedAtTz1792200000000';

  // Each existing row is read as now() wrote it in the migrating session's zone: the same instant admit() compared before (#974).
  // ALTER COLUMN ... TYPE keeps DEFAULT now() and NOT NULL.
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ALTER COLUMN "createdAt" TYPE TIMESTAMP WITH TIME ZONE USING "createdAt" AT TIME ZONE current_setting('TimeZone')`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_approval" ALTER COLUMN "createdAt" TYPE TIMESTAMP USING "createdAt" AT TIME ZONE current_setting('TimeZone')`);
  }
}
