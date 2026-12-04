import type { MigrationInterface, QueryRunner } from 'typeorm';

/** The register v4 closure's opening float. test/migration.e2e.ts checks the Postgres schema diff. */
export class TallyPosClosureOpeningFloat1791700000000 implements MigrationInterface {
  name = 'TallyPosClosureOpeningFloat1791700000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_closure" ADD "openingFloatCountedMinor" bigint`);
    await queryRunner.query(`ALTER TABLE "tally_register_closure" ADD "openingFloatExpectedMinor" bigint`);
    await queryRunner.query(`ALTER TABLE "tally_register_closure" ADD "openingFloatVarianceMinor" bigint`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_closure" DROP COLUMN "openingFloatVarianceMinor"`);
    await queryRunner.query(`ALTER TABLE "tally_register_closure" DROP COLUMN "openingFloatExpectedMinor"`);
    await queryRunner.query(`ALTER TABLE "tally_register_closure" DROP COLUMN "openingFloatCountedMinor"`);
  }
}
