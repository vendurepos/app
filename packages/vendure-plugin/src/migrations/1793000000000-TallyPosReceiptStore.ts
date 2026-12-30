import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TallyPosReceiptStore1793000000000 implements MigrationInterface {
  name = 'TallyPosReceiptStore1793000000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "channel" ADD "customFieldsTallyreceiptname" character varying(255)`);
    await queryRunner.query(`ALTER TABLE "channel" ADD "customFieldsTallyreceiptaddress" text`);
    await queryRunner.query(`ALTER TABLE "channel" ADD "customFieldsTallyreceiptphone" character varying(255)`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "channel" DROP COLUMN "customFieldsTallyreceiptphone"`);
    await queryRunner.query(`ALTER TABLE "channel" DROP COLUMN "customFieldsTallyreceiptaddress"`);
    await queryRunner.query(`ALTER TABLE "channel" DROP COLUMN "customFieldsTallyreceiptname"`);
  }
}
