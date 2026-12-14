import type { MigrationInterface, QueryRunner } from 'typeorm';

/** ADR 0014 Amendment 1: record the proven administrator and the cashier check behind a sale. */
export class TallyPosCashierAttribution1791900000000 implements MigrationInterface {
  name = 'TallyPosCashierAttribution1791900000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "order" ADD "customFieldsTallycashieradministratorid" character varying(64)`);
    await queryRunner.query(`ALTER TABLE "order" ADD "customFieldsTallycashiercheckid" character varying(64)`);
    await queryRunner.query(`ALTER TABLE "tally_cashier_check" ADD "administratorId" character varying`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "tally_cashier_check" DROP COLUMN "administratorId"`);
    await queryRunner.query(`ALTER TABLE "order" DROP COLUMN "customFieldsTallycashiercheckid"`);
    await queryRunner.query(`ALTER TABLE "order" DROP COLUMN "customFieldsTallycashieradministratorid"`);
  }
}
