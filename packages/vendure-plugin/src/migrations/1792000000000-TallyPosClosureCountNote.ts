import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TallyPosClosureCountNote1792000000000 implements MigrationInterface {
  name = 'TallyPosClosureCountNote1792000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_closure" ADD "countNote" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_closure" DROP COLUMN "countNote"`);
  }
}
