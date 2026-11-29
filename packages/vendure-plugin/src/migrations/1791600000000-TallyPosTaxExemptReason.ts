import type { MigrationInterface, QueryRunner } from 'typeorm';

/** The staff-only order.create 13 exemption fields (#542). test/migration.e2e.ts checks the Postgres schema diff. */
export class TallyPosTaxExemptReason1791600000000 implements MigrationInterface {
  name = 'TallyPosTaxExemptReason1791600000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "order" ADD "customFieldsTallytaxexemptreason" character varying(200)`);
    await queryRunner.query(`ALTER TABLE "order" ADD "customFieldsTallytaxexemptcertificateid" character varying(64)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "order" DROP COLUMN "customFieldsTallytaxexemptcertificateid"`);
    await queryRunner.query(`ALTER TABLE "order" DROP COLUMN "customFieldsTallytaxexemptreason"`);
  }
}
