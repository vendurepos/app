import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TallyPosContract81792900000000 implements MigrationInterface {
  name = 'TallyPosContract81792900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_closure" ADD "leftOut" text`);
    await queryRunner.query(`ALTER TABLE "tally_register_closure" ADD "latePayments" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_register_closure" DROP COLUMN "latePayments"`);
    await queryRunner.query(`ALTER TABLE "tally_register_closure" DROP COLUMN "leftOut"`);
  }
}
