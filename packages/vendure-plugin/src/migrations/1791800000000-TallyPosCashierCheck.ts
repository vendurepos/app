import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TallyPosCashierCheck1791800000000 implements MigrationInterface {
  name = 'TallyPosCashierCheck1791800000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE TABLE "tally_cashier_check" ("id" character varying NOT NULL, "channelId" character varying NOT NULL, "requestedBy" character varying NOT NULL, "targetIdentifier" character varying NOT NULL, "verifiedAt" TIMESTAMP WITH TIME ZONE, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_111e3d817dfccf5aef7998e28a5" PRIMARY KEY ("id"))`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE "tally_cashier_check"`);
  }
}
