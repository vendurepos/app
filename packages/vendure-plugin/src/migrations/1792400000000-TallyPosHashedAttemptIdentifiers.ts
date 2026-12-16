import type { MigrationInterface, QueryRunner } from 'typeorm';

export class TallyPosHashedAttemptIdentifiers1792400000000 implements MigrationInterface {
  name = 'TallyPosHashedAttemptIdentifiers1792400000000';

  /** Existing names were already trimmed and lower-cased by JavaScript; hash their UTF-8 bytes.
   * Skip 64-character lower-case hex digests so rows written by the new version or migrated before `down`
   * are safe on rerun; a real username of that form stays plain, restarting its failure count for only one window.
   */
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`UPDATE "tally_cashier_check" SET "targetIdentifier" = encode(sha256(convert_to("targetIdentifier", 'UTF8')), 'hex') WHERE "targetIdentifier" !~ '^[0-9a-f]{64}$'`);
    await queryRunner.query(`UPDATE "tally_register_approval" SET "targetIdentifier" = encode(sha256(convert_to("targetIdentifier", 'UTF8')), 'hex') WHERE "targetIdentifier" !~ '^[0-9a-f]{64}$'`);
  }

  /** A digest cannot be turned back into a name. After rollback, older code counts by plain name, so identifier counters restart from zero for at most one 15-minute window. */
  public async down(_queryRunner: QueryRunner): Promise<void> {}
}
