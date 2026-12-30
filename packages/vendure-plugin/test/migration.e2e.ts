import { RequestContextService, TransactionalConnection, runMigrations } from '@vendure/core';
import { TestServer } from '@vendure/testing';
import { TallyPosCashierAttribution1791900000000, TallyPosCashierCheck1791800000000, TallyPosClosureCountNote1792000000000, TallyPosParkedTakeover1792100000000, TallyPosApprovalCreatedAtTz1792200000000, TallyPosAttemptIndexes1792300000000, TallyPosHashedAttemptIdentifiers1792400000000, TallyPosParkedIndexBothKinds1792500000000, TallyPosDroppedCommands1792600000000, TallyPosTerminalLeg1792700000000, TallyPosContract71792800000000, TallyPosContract81792900000000, TallyPosReceiptStore1793000000000 } from '../src';
import { describe, expect, it, vi } from 'vitest';
import { OrderCreateService, RegisterService, TallyPos1790648006022, TallyPosRegister1790800000000, TallyPosRegisterV21791000000000, TallyPosRegisterOpenVersion1791100000000, TallyPosDisplay1791200000000, TallyPosRegisterApproval1791300000000, TallyPosReceiptEmail1791400000000, TallyPosDisplayDevice1791500000000, TallyPosTaxExemptReason1791600000000, TallyPosClosureOpeningFloat1791700000000, TallyPosV51790900000000, TallyPosVp2a1790720000000 } from '../src';
import { markTallyRoute } from '../src/config/strategies';
import { attemptIdentifier } from '../src/service/attempt-identifier';
import { createPluginTestEnvironment, dbConnectionOptions, pluginTestConfig } from './env';
import { orderCommand } from './payloads';

type Query = (sql: string) => Promise<Array<Record<string, string>>>;
const tallyColumns = async (query: Query) => (await query(
  `SELECT column_name FROM information_schema.columns WHERE table_name IN ('channel', 'order', 'order_line')
   AND column_name LIKE 'customFieldsTally%' ORDER BY column_name`)).map(row => row.column_name);
const tallyIndexes = async (query: Query) => (await query(
  `SELECT indexdef FROM pg_indexes WHERE (tablename = 'order' AND indexdef LIKE '%Tally%')
   OR tablename LIKE 'tally_%' ORDER BY indexname`)).map(row => row.indexdef);

describe('the TallyPos migration', () => {
  it('runs with synchronize: false on a Vendure database without the plugin\'s schema; the server then starts and sells', async () => {
    // Vendure's AppModule fixes the plugin set once per process, so the plugin-free schema is made by
    // synchronizing with the plugin (and seeding the catalogue), then removing every plugin artefact.
    const seeded = createPluginTestEnvironment();
    await seeded.init();
    const raw = seeded.server.app.get(TransactionalConnection).rawConnection;
    const runner = raw.createQueryRunner();
    try {
      const orderAttributionColumns = [
        'ALTER TABLE "order" ADD "customFieldsTallycashieradministratorid" character varying(64)',
        'ALTER TABLE "order" ADD "customFieldsTallycashiercheckid" character varying(64)',
      ];
      const droppedColumns = [
        'ALTER TABLE "tally_register_approval" ADD "droppedCommands" text',
        'ALTER TABLE "tally_register_approval" ADD "droppedKey" character varying',
      ];
      const droppedIndex = 'CREATE UNIQUE INDEX "IDX_tally_register_approval_dropped" ON "tally_register_approval" ("channelId", "droppedKey") WHERE "kind" = \'dropped_commands\' AND "approvedBy" IS NOT NULL';
      const approvalIndexes = [
        'CREATE INDEX "IDX_tally_register_approval_failures_created" ON "tally_register_approval" ("createdAt") WHERE "approvedBy" IS NULL',
        'CREATE INDEX "IDX_tally_register_approval_identifier_failures" ON "tally_register_approval" ("targetIdentifier", "createdAt") WHERE "approvedBy" IS NULL',
        'CREATE INDEX "IDX_tally_register_approval_actor_failures" ON "tally_register_approval" ("requestedBy", "createdAt") WHERE "approvedBy" IS NULL',
      ];
      const attemptIndexes = [
        'CREATE INDEX "IDX_tally_cashier_check_actor_failures" ON "tally_cashier_check" ("requestedBy", "createdAt") WHERE "verifiedAt" IS NULL',
        'CREATE INDEX "IDX_tally_cashier_check_identifier_failures" ON "tally_cashier_check" ("targetIdentifier", "createdAt") WHERE "verifiedAt" IS NULL',
        'CREATE INDEX "IDX_tally_cashier_check_failures_created" ON "tally_cashier_check" ("createdAt") WHERE "verifiedAt" IS NULL',
        ...approvalIndexes,
      ].sort();
      const annDigest = attemptIdentifier('ann@x.example');
      await runner.query(`INSERT INTO tally_cashier_check (id, "channelId", "requestedBy", "targetIdentifier") VALUES
        ('hash-974-check', '1', 'actor', 'josé@example.com'), ('hash-974-check-done', '1', 'actor', $1)`, [annDigest]);
      await runner.query(`INSERT INTO tally_register_approval (id, "channelId", "requestedBy", "targetIdentifier") VALUES
        ('hash-974-approval', '1', 'actor', 'josé@example.com'), ('hash-974-approval-done', '1', 'actor', $1)`, [annDigest]);
      const identifiers = `SELECT "targetIdentifier" FROM (
        SELECT id, "targetIdentifier" FROM tally_cashier_check WHERE id IN ('hash-974-check', 'hash-974-check-done')
        UNION ALL SELECT id, "targetIdentifier" FROM tally_register_approval WHERE id IN ('hash-974-approval', 'hash-974-approval-done')
      ) AS attempts ORDER BY id`;
      const hashed = { targetIdentifier: attemptIdentifier('josé@example.com') };
      const alreadyHashed = { targetIdentifier: annDigest };
      const expected = [hashed, alreadyHashed, hashed, alreadyHashed];
      await new TallyPosHashedAttemptIdentifiers1792400000000().up(runner);
      expect(await runner.query(identifiers)).toEqual(expected);
      await new TallyPosHashedAttemptIdentifiers1792400000000().up(runner);
      expect(await runner.query(identifiers)).toEqual(expected);
      await new TallyPosHashedAttemptIdentifiers1792400000000().down(runner);
      expect(await runner.query(identifiers)).toEqual(expected);
      await runner.query(`DELETE FROM tally_cashier_check WHERE id IN ('hash-974-check', 'hash-974-check-done')`);
      await runner.query(`DELETE FROM tally_register_approval WHERE id IN ('hash-974-approval', 'hash-974-approval-done')`);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
      await runner.query(`INSERT INTO "tally_register_approval" ("id", "channelId", "kind", "droppedKey", "droppedCommands", "requestedBy", "targetIdentifier", "approvedBy")
        VALUES ('down-1102-dropped', '1', 'dropped_commands', 'key-1102', '[]', 'down-1102', 'down-1102', '1')`);
      await new TallyPosDroppedCommands1792600000000().down(runner);
      expect(await runner.query(`SELECT count(*)::int AS n FROM "tally_register_approval" WHERE "id" = 'down-1102-dropped'`)).toEqual([{ n: 0 }]);
      expect(await runner.query(`SELECT indexdef FROM pg_indexes WHERE indexname = 'IDX_tally_register_approval_dropped'`)).toEqual([]);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query).sort()).toEqual([...droppedColumns, droppedIndex]);
      await new TallyPosDroppedCommands1792600000000().up(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
      await new TallyPosReceiptStore1793000000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query).sort()).toEqual([
        'ALTER TABLE "channel" ADD "customFieldsTallyreceiptaddress" text',
        'ALTER TABLE "channel" ADD "customFieldsTallyreceiptname" character varying(255)',
        'ALTER TABLE "channel" ADD "customFieldsTallyreceiptphone" character varying(255)',
      ]);
      await new TallyPosReceiptStore1793000000000().up(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
      await new TallyPosContract81792900000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query)).toEqual([
        'ALTER TABLE "tally_register_closure" ADD "leftOut" text',
        'ALTER TABLE "tally_register_closure" ADD "latePayments" text',
      ]);
      await new TallyPosContract81792900000000().up(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
      await new TallyPosContract71792800000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query)).toEqual([
        'CREATE TABLE "tally_register_closure_refund" ("channelId" character varying NOT NULL, "clientRefundId" character varying NOT NULL, "closureId" character varying NOT NULL, CONSTRAINT "PK_1da9daa47bc05ab0ca5dae2f072" PRIMARY KEY ("channelId", "clientRefundId"))',
        'ALTER TABLE "tally_register_closure" ADD "refundIds" text',
        'ALTER TABLE "tally_register_closure" ADD "heldPayments" text',
        `CREATE INDEX "IDX_tally_order_payment_session" ON "order" ("customFieldsTallysessionid") WHERE "customFieldsTallypayments" LIKE '%"sessionId":%'`,
      ]);
      await new TallyPosContract71792800000000().up(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
      await new TallyPosTerminalLeg1792700000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query)).toEqual([
        'CREATE TABLE "tally_terminal_leg" ("id" character varying NOT NULL, "channelId" character varying NOT NULL, "clientPaymentId" character varying NOT NULL, "state" character varying NOT NULL, "paymentIntentId" character varying, "methodId" character varying, "readerId" character varying, "currency" character varying, "clientOrderId" character varying, "amountMinor" integer, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), "updatedAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_367a08c5ac109fff6aa377ddb46" PRIMARY KEY ("id"))',
        'CREATE UNIQUE INDEX "IDX_tally_terminal_leg_payment" ON "tally_terminal_leg" ("channelId", "clientPaymentId") ',
      ]);
      await new TallyPosTerminalLeg1792700000000().up(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
      await new TallyPosDroppedCommands1792600000000().down(runner);
      await new TallyPosParkedIndexBothKinds1792500000000().down(runner);
      expect(await runner.query(`SELECT indexdef FROM pg_indexes WHERE indexname = 'IDX_tally_register_approval_takeover'`)).toEqual([
        { indexdef: 'CREATE UNIQUE INDEX "IDX_tally_register_approval_takeover" ON public.tally_register_approval USING btree ("channelId", "draftId", "parkedBy", "parkedAt") WHERE (((kind)::text = \'parked_takeover\'::text) AND ("approvedBy" IS NOT NULL))' },
      ]);
      expect(await runner.query(`SELECT indexdef FROM pg_indexes WHERE indexname = 'IDX_tally_register_approval_parked'`)).toEqual([]);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query).sort()).toEqual([
        ...droppedColumns, droppedIndex,
        'DROP INDEX "public"."IDX_tally_register_approval_takeover"',
        'CREATE UNIQUE INDEX "IDX_tally_register_approval_parked" ON "tally_register_approval" ("channelId", "draftId", "parkedBy", "parkedAt") WHERE "kind" IN (\'parked_takeover\', \'parked_discard\') AND "approvedBy" IS NOT NULL',
      ].sort());
      await new TallyPosParkedIndexBothKinds1792500000000().up(runner);
      await new TallyPosDroppedCommands1792600000000().up(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
      await new TallyPosAttemptIndexes1792300000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query).sort()).toEqual(attemptIndexes);
      await new TallyPosAttemptIndexes1792300000000().up(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries).toEqual([]);
      await new TallyPosAttemptIndexes1792300000000().down(runner);
      await new TallyPosApprovalCreatedAtTz1792200000000().down(runner);
      await runner.query(`SET TIME ZONE 'Etc/GMT-14'`);
      try {
        await runner.query(`INSERT INTO "tally_register_approval" ("id", "channelId", "requestedBy", "targetIdentifier", "createdAt")
          VALUES ('tz-974-row', '1', 'tz-974', 'tz-974', '2026-01-01 12:00:00')`);
        await new TallyPosApprovalCreatedAtTz1792200000000().up(runner);
        const converted = await runner.query(`SELECT to_char("createdAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS utc
          FROM "tally_register_approval" WHERE "id" = 'tz-974-row'`);
        expect(converted[0].utc).toBe('2025-12-31 22:00:00');
        await new TallyPosApprovalCreatedAtTz1792200000000().down(runner);
        const restored = await runner.query(`SELECT to_char("createdAt", 'YYYY-MM-DD HH24:MI:SS') AS wall
          FROM "tally_register_approval" WHERE "id" = 'tz-974-row'`);
        expect(restored[0].wall).toBe('2026-01-01 12:00:00');
        await runner.query(`DELETE FROM "tally_register_approval" WHERE "id" = 'tz-974-row'`);
      } finally {
        await runner.query('RESET TIME ZONE');
      }
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query).sort()).toEqual([
        'ALTER TABLE "tally_register_approval" ADD "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now()',
        'ALTER TABLE "tally_register_approval" DROP COLUMN "createdAt"',
        ...attemptIndexes,
      ]);
      await new TallyPosApprovalCreatedAtTz1792200000000().up(runner);
      await new TallyPosCashierAttribution1791900000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query).sort()).toEqual([
        ...orderAttributionColumns, 'ALTER TABLE "tally_cashier_check" ADD "administratorId" character varying',
        ...attemptIndexes,
      ]);
      await new TallyPosCashierCheck1791800000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query).sort()).toEqual([
        ...orderAttributionColumns,
        'CREATE TABLE "tally_cashier_check" ("id" character varying NOT NULL, "channelId" character varying NOT NULL, "requestedBy" character varying NOT NULL, "targetIdentifier" character varying NOT NULL, "verifiedAt" TIMESTAMP WITH TIME ZONE, "administratorId" character varying, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "PK_111e3d817dfccf5aef7998e28a5" PRIMARY KEY ("id"))',
        ...attemptIndexes,
      ].sort());
      await new TallyPosCashierCheck1791800000000().up(runner);
      await new TallyPosCashierAttribution1791900000000().up(runner);
      await new TallyPosAttemptIndexes1792300000000().up(runner);
      await new TallyPosDroppedCommands1792600000000().down(runner);
      await new TallyPosParkedIndexBothKinds1792500000000().down(runner);
      await runner.query(`INSERT INTO "tally_register_approval" ("id", "channelId", "kind", "sessionId", "draftId", "parkedBy", "parkedAt", "requestedBy", "targetIdentifier", "variance", "approvedBy")
        VALUES ('down-1098-discard', '1', 'parked_discard', 's-1098', 'draft-1098', 'cashier-1098', 'at-1098', 'down-1098', 'down-1098', NULL, '1'),
               ('down-1098-takeover', '1', 'parked_takeover', 's-1098', 'draft-1098', 'cashier-1098', 'at-1098-takeover', 'down-1098', 'down-1098', NULL, '1')`);
      await new TallyPosParkedTakeover1792100000000().down(runner);
      expect(await runner.query(`SELECT count(*)::int AS n FROM "tally_register_approval" WHERE "id" IN ('down-1098-discard', 'down-1098-takeover')`)).toEqual([{ n: 0 }]);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query).sort()).toEqual([
        ...droppedColumns, droppedIndex,
        'ALTER TABLE "tally_register_approval" ADD "draftId" character varying',
        'ALTER TABLE "tally_register_approval" ADD "kind" character varying NOT NULL DEFAULT \'variance\'',
        'ALTER TABLE "tally_register_approval" ADD "parkedAt" character varying',
        'ALTER TABLE "tally_register_approval" ADD "parkedBy" character varying',
        'ALTER TABLE "tally_register_approval" ADD "takenBy" character varying',
        'ALTER TABLE "tally_register_approval" ALTER COLUMN "sessionId" DROP NOT NULL',
        'ALTER TABLE "tally_register_approval" ALTER COLUMN "variance" DROP NOT NULL',
        'CREATE UNIQUE INDEX "IDX_tally_register_approval_parked" ON "tally_register_approval" ("channelId", "draftId", "parkedBy", "parkedAt") WHERE "kind" IN (\'parked_takeover\', \'parked_discard\') AND "approvedBy" IS NOT NULL',
      ].sort());
      await new TallyPosParkedTakeover1792100000000().up(runner);
      await new TallyPosParkedIndexBothKinds1792500000000().up(runner);
      await new TallyPosDroppedCommands1792600000000().up(runner);
      await new TallyPosClosureCountNote1792000000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query)).toEqual([
        'ALTER TABLE "tally_register_closure" ADD "countNote" text',
      ]);
      await new TallyPosClosureCountNote1792000000000().up(runner);
      await new TallyPosClosureOpeningFloat1791700000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query).sort()).toEqual([
        'ALTER TABLE "tally_register_closure" ADD "openingFloatCountedMinor" bigint',
        'ALTER TABLE "tally_register_closure" ADD "openingFloatExpectedMinor" bigint',
        'ALTER TABLE "tally_register_closure" ADD "openingFloatVarianceMinor" bigint',
      ]);
      await new TallyPosClosureOpeningFloat1791700000000().up(runner);
      await new TallyPosTaxExemptReason1791600000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query).sort()).toEqual([
        'ALTER TABLE "order" ADD "customFieldsTallytaxexemptcertificateid" character varying(64)',
        'ALTER TABLE "order" ADD "customFieldsTallytaxexemptreason" character varying(200)',
      ]);
      await new TallyPosTaxExemptReason1791600000000().up(runner);
      await new TallyPosDisplayDevice1791500000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query)).toEqual([
        'CREATE TABLE "tally_display_device" ("channelId" character varying NOT NULL, "deviceId" character varying NOT NULL, "keyHash" character varying, "adoptedBy" character varying, "adoptedAt" TIMESTAMP WITH TIME ZONE, "lastCallAt" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_ecad5a1633b10c85d5d3c5f7450" PRIMARY KEY ("channelId", "deviceId"))',
        'CREATE INDEX "IDX_1cfc018cafb2a3033d784b3ac5" ON "tally_display_device" ("lastCallAt") ',
      ]);
      await new TallyPosDisplayDevice1791500000000().up(runner);
      await new TallyPosReceiptEmail1791400000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query)).toEqual([
        'CREATE TABLE "tally_receipt_email_window" ("key" character varying NOT NULL, "sends" integer NOT NULL, "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_5c42b39a51e6e6588e0906511f3" PRIMARY KEY ("key"))',
        'CREATE INDEX "IDX_fe22f74cac6e8b89d66ac363a3" ON "tally_receipt_email_window" ("expiresAt") ',
      ]);
      await new TallyPosReceiptEmail1791400000000().up(runner);
      await new TallyPosRegisterApproval1791300000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query)).toEqual([
        'CREATE TABLE "tally_register_approval" ("id" character varying NOT NULL, "channelId" character varying NOT NULL, "kind" character varying NOT NULL DEFAULT \'variance\', "tokenHash" character varying, "sessionId" character varying, "variance" text, "draftId" character varying, "parkedBy" character varying, "parkedAt" character varying, "takenBy" character varying, "approvedBy" character varying, "approvedByName" character varying, "requestedBy" character varying NOT NULL, "targetIdentifier" character varying NOT NULL, "expiresAt" TIMESTAMP WITH TIME ZONE, "usedAt" TIMESTAMP WITH TIME ZONE, "usedByCommandId" character varying, "closureId" character varying, "droppedKey" character varying, "droppedCommands" text, "createdAt" TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT now(), CONSTRAINT "UQ_11d965948dc768c2038aadd10c0" UNIQUE ("tokenHash"), CONSTRAINT "PK_b86921a4047f233675e72bb1067" PRIMARY KEY ("id"))',
        droppedIndex,
        'CREATE UNIQUE INDEX "IDX_tally_register_approval_parked" ON "tally_register_approval" ("channelId", "draftId", "parkedBy", "parkedAt") WHERE "kind" IN (\'parked_takeover\', \'parked_discard\') AND "approvedBy" IS NOT NULL',
        ...approvalIndexes,
        'ALTER TABLE "tally_register_closure" ADD "approvalId" character varying',
      ]);
      await new TallyPosRegisterApproval1791300000000().up(runner);
      await new TallyPosParkedTakeover1792100000000().up(runner);
      await new TallyPosApprovalCreatedAtTz1792200000000().up(runner);
      for (const sql of approvalIndexes) await runner.query(sql);
      await new TallyPosParkedIndexBothKinds1792500000000().up(runner);
      await new TallyPosDroppedCommands1792600000000().up(runner);
      await new TallyPosDisplay1791200000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query)).toEqual([
        'CREATE TABLE "tally_display_code" ("code" character varying NOT NULL, "channelId" character varying NOT NULL, "deviceId" character varying NOT NULL, "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL, "spent" boolean NOT NULL DEFAULT false, CONSTRAINT "PK_54ea19feab97dc0c5371030ff54" PRIMARY KEY ("code"))',
        'CREATE INDEX "IDX_6c9e63c7fa60b2fdcbca62b67c" ON "tally_display_code" ("expiresAt") ',
        'CREATE TABLE "tally_display_pending" ("id" character varying NOT NULL, "channelId" character varying NOT NULL, "deviceId" character varying NOT NULL, "secretHash" character varying NOT NULL, "displayName" character varying NOT NULL, "checkCode" character varying NOT NULL, "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL, "movingDisplayId" character varying, CONSTRAINT "UQ_26c513189244bf279fbc6bc260c" UNIQUE ("secretHash"), CONSTRAINT "PK_ee2a57ca0c7852c927c5542f8c8" PRIMARY KEY ("id"))',
        'CREATE INDEX "IDX_49e13b724f5c31337623d0daf0" ON "tally_display_pending" ("expiresAt") ',
        'CREATE UNIQUE INDEX "IDX_41736c40bde0381e21d971d69c" ON "tally_display_pending" ("channelId", "deviceId", "checkCode") ',
        'CREATE TABLE "tally_display" ("id" character varying NOT NULL, "channelId" character varying NOT NULL, "deviceId" character varying NOT NULL, "name" character varying NOT NULL, "cashierId" character varying NOT NULL, "confirmedAt" TIMESTAMP WITH TIME ZONE NOT NULL, "lastSeenAt" TIMESTAMP WITH TIME ZONE, "tokenHash" character varying, "secretHash" character varying, CONSTRAINT "UQ_719ab85b069eb4be7ad6a3fecb3" UNIQUE ("tokenHash"), CONSTRAINT "UQ_a5152d99e13153f09332bef2777" UNIQUE ("secretHash"), CONSTRAINT "PK_1d7f964f3713e76074220a57b4c" PRIMARY KEY ("id"))',
        'CREATE INDEX "IDX_fa5749e35833e429ac93118d8d" ON "tally_display" ("confirmedAt") ',
        'CREATE INDEX "IDX_f23906e1b402e119772b2fdfe2" ON "tally_display" ("lastSeenAt") ',
        'CREATE TABLE "tally_display_snapshot" ("displayId" character varying NOT NULL, "body" text NOT NULL, "postedAt" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_615afaa6c2c4ffadfcf3722c7ca" PRIMARY KEY ("displayId"))',
        'CREATE TABLE "tally_display_signal" ("seq" SERIAL NOT NULL, "displayId" character varying NOT NULL, "toTill" boolean NOT NULL, "type" character varying NOT NULL, "payload" text NOT NULL, CONSTRAINT "PK_a6576bb5b7b6ff896e8d63c951f" PRIMARY KEY ("seq"))',
        'CREATE INDEX "IDX_8bf211bd9f82df1e6aba881196" ON "tally_display_signal" ("displayId", "toTill") ',
        'CREATE TABLE "tally_display_claim_window" ("key" character varying NOT NULL, "failures" integer NOT NULL, "expiresAt" TIMESTAMP WITH TIME ZONE NOT NULL, CONSTRAINT "PK_4217b7c3c4d4aba5158e3f838de" PRIMARY KEY ("key"))',
        'CREATE INDEX "IDX_d10bc12c2489126ad6ae90247f" ON "tally_display_claim_window" ("expiresAt") ',
        'ALTER TABLE "tally_display_snapshot" ADD CONSTRAINT "FK_615afaa6c2c4ffadfcf3722c7ca" FOREIGN KEY ("displayId") REFERENCES "tally_display"("id") ON DELETE CASCADE ON UPDATE NO ACTION',
        'ALTER TABLE "tally_display_signal" ADD CONSTRAINT "FK_58cfdc64c76ec3ac275a10b0189" FOREIGN KEY ("displayId") REFERENCES "tally_display"("id") ON DELETE CASCADE ON UPDATE NO ACTION',
      ]);
      await new TallyPosDisplay1791200000000().up(runner);
      await new TallyPosRegisterOpenVersion1791100000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query)).toEqual([
        'ALTER TABLE "tally_register_session" ADD "openVersion" integer',
      ]);
      await new TallyPosRegisterOpenVersion1791100000000().up(runner);
      await new TallyPosRegisterV21791000000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query)).toEqual([
        'CREATE TABLE "tally_register_session_alias" ("channelId" character varying NOT NULL, "id" character varying NOT NULL, "sessionId" character varying NOT NULL, "commandId" character varying NOT NULL, "receivedAt" TIMESTAMP NOT NULL DEFAULT now(), CONSTRAINT "PK_b759fdc911b503ab399194b2cde" PRIMARY KEY ("channelId", "id"))',
        'CREATE INDEX "IDX_bd172624d55396a2353622b924" ON "tally_register_session_alias" ("channelId", "sessionId") ',
        'ALTER TABLE "tally_register_session" ADD "deviceId" character varying',
        'ALTER TABLE "tally_register_session" ADD "deviceName" character varying',
        'ALTER TABLE "tally_register_session" ADD "supersedes" character varying',
        'ALTER TABLE "tally_register_session" ADD CONSTRAINT "UQ_d767ba1e95deebc176f4a7b9b4c" UNIQUE ("channelId", "supersedes")',
      ]);
      await new TallyPosRegisterV21791000000000().up(runner);
      await new TallyPosV51790900000000().down(runner);
      expect((await raw.driver.createSchemaBuilder().log()).upQueries.map(item => item.query).sort()).toEqual([
        'ALTER TABLE "order" ADD "customFieldsTallyshipping" text',
        'ALTER TABLE "order_line" ADD "customFieldsTallycustomname" character varying(255)',
        'ALTER TABLE "order_line" ADD "customFieldsTallycustomsku" character varying(64)',
      ]);
      await new TallyPosV51790900000000().up(runner);
    } finally { await runner.release(); }
    const [{ database }] = await raw.query('SELECT current_database() AS database');
    for (const table of ['tally_register_closure_refund', 'tally_terminal_leg', 'tally_cashier_check', 'tally_display_device', 'tally_receipt_email_window', 'tally_register_approval', 'tally_display_signal', 'tally_display_snapshot', 'tally_display', 'tally_display_pending', 'tally_display_code',
      'tally_display_claim_window', 'tally_register_session_alias', 'tally_command', 'tally_register_closure', 'tally_register_movement', 'tally_register_session_status',
      'tally_register_session', 'tally_register']) await raw.query(`DROP TABLE "${table}"`);
    for (const [table, columns] of [
      ['channel', ['Tallyreceiptname', 'Tallyreceiptaddress', 'Tallyreceiptphone']],
      ['order', ['Tallyclientorderid', 'Tallysaleat', 'Tallyregisterid', 'Tallysessionid', 'Tallycashierref', 'Tallycashieradministratorid', 'Tallycashiercheckid', 'Tallypayments', 'Tallysnapshot',
        'Tallyrejectedclientorderid', 'Tallyrejected', 'Tallyshipping', 'Tallytaxexemptreason', 'Tallytaxexemptcertificateid']],
      ['order_line', ['Tallyunitprice', 'Tallyclientlineid', 'Tallypriceincludestax', 'Tallycustomname', 'Tallycustomsku']],
    ] as const) {
      for (const column of columns) await raw.query(`ALTER TABLE "${table}" DROP COLUMN "customFields${column}"`);
    }
    const query: Query = sql => raw.query(sql);
    expect(await tallyColumns(query)).toEqual([]);
    expect(await tallyIndexes(query)).toEqual([]);
    expect(await raw.query("SELECT to_regclass('tally_command') AS ledger")).toEqual([{ ledger: null }]);
    await seeded.server.destroy();

    const config = pluginTestConfig({ dbConnectionOptions: {
      ...dbConnectionOptions, database, synchronize: false,
      migrations: [TallyPos1790648006022, TallyPosVp2a1790720000000, TallyPosRegister1790800000000, TallyPosV51790900000000, TallyPosRegisterV21791000000000, TallyPosRegisterOpenVersion1791100000000,
        TallyPosDisplay1791200000000, TallyPosRegisterApproval1791300000000, TallyPosReceiptEmail1791400000000, TallyPosDisplayDevice1791500000000, TallyPosTaxExemptReason1791600000000, TallyPosClosureOpeningFloat1791700000000, TallyPosCashierCheck1791800000000, TallyPosCashierAttribution1791900000000, TallyPosClosureCountNote1792000000000, TallyPosParkedTakeover1792100000000, TallyPosApprovalCreatedAtTz1792200000000, TallyPosAttemptIndexes1792300000000, TallyPosHashedAttemptIdentifiers1792400000000, TallyPosParkedIndexBothKinds1792500000000, TallyPosDroppedCommands1792600000000, TallyPosTerminalLeg1792700000000, TallyPosContract71792800000000, TallyPosContract81792900000000, TallyPosReceiptStore1793000000000],
    } });
    // runMigrations prints "Your database schema does not match…" when the schema diff is not empty.
    const printed = vi.spyOn(console, 'log');
    try {
      expect(await runMigrations(config)).toEqual(['TallyPos1790648006022', 'TallyPosVp2a1790720000000', 'TallyPosRegister1790800000000', 'TallyPosV51790900000000', 'TallyPosRegisterV21791000000000', 'TallyPosRegisterOpenVersion1791100000000',
        'TallyPosDisplay1791200000000', 'TallyPosRegisterApproval1791300000000', 'TallyPosReceiptEmail1791400000000', 'TallyPosDisplayDevice1791500000000', 'TallyPosTaxExemptReason1791600000000', 'TallyPosClosureOpeningFloat1791700000000', 'TallyPosCashierCheck1791800000000', 'TallyPosCashierAttribution1791900000000', 'TallyPosClosureCountNote1792000000000', 'TallyPosParkedTakeover1792100000000', 'TallyPosApprovalCreatedAtTz1792200000000', 'TallyPosAttemptIndexes1792300000000', 'TallyPosHashedAttemptIdentifiers1792400000000', 'TallyPosParkedIndexBothKinds1792500000000', 'TallyPosDroppedCommands1792600000000', 'TallyPosTerminalLeg1792700000000', 'TallyPosContract71792800000000', 'TallyPosContract81792900000000', 'TallyPosReceiptStore1793000000000']);
      const output = printed.mock.calls.flat().join('\n');
      expect(output).toMatch(/Successfully ran migration: TallyPos1790648006022[\s\S]*Successfully ran migration: TallyPosVp2a1790720000000[\s\S]*Successfully ran migration: TallyPosRegister1790800000000[\s\S]*Successfully ran migration: TallyPosV51790900000000[\s\S]*Successfully ran migration: TallyPosRegisterV21791000000000[\s\S]*Successfully ran migration: TallyPosRegisterOpenVersion1791100000000[\s\S]*Successfully ran migration: TallyPosDisplay1791200000000[\s\S]*Successfully ran migration: TallyPosRegisterApproval1791300000000[\s\S]*Successfully ran migration: TallyPosReceiptEmail1791400000000[\s\S]*Successfully ran migration: TallyPosDisplayDevice1791500000000[\s\S]*Successfully ran migration: TallyPosTaxExemptReason1791600000000[\s\S]*Successfully ran migration: TallyPosClosureOpeningFloat1791700000000[\s\S]*Successfully ran migration: TallyPosCashierCheck1791800000000[\s\S]*Successfully ran migration: TallyPosCashierAttribution1791900000000[\s\S]*Successfully ran migration: TallyPosClosureCountNote1792000000000[\s\S]*Successfully ran migration: TallyPosParkedTakeover1792100000000[\s\S]*Successfully ran migration: TallyPosApprovalCreatedAtTz1792200000000[\s\S]*Successfully ran migration: TallyPosAttemptIndexes1792300000000[\s\S]*Successfully ran migration: TallyPosHashedAttemptIdentifiers1792400000000[\s\S]*Successfully ran migration: TallyPosParkedIndexBothKinds1792500000000[\s\S]*Successfully ran migration: TallyPosDroppedCommands1792600000000[\s\S]*Successfully ran migration: TallyPosTerminalLeg1792700000000[\s\S]*Successfully ran migration: TallyPosContract71792800000000[\s\S]*Successfully ran migration: TallyPosContract81792900000000[\s\S]*Successfully ran migration: TallyPosReceiptStore1793000000000/);
      expect(output).not.toMatch(/does not match/);
    } finally {
      printed.mockRestore();
    }

    const server = new TestServer(config);
    await server.bootstrap();
    try {
      const migrated = server.app.get(TransactionalConnection).rawConnection;
      expect(migrated.options.synchronize).toBe(false);
      const migratedQuery: Query = sql => migrated.query(sql);
      expect(await tallyColumns(migratedQuery)).toEqual([
        'customFieldsTallycashieradministratorid', 'customFieldsTallycashiercheckid',
        'customFieldsTallycashierref', 'customFieldsTallyclientlineid', 'customFieldsTallyclientorderid',
        'customFieldsTallycustomname', 'customFieldsTallycustomsku', 'customFieldsTallypayments',
        'customFieldsTallypriceincludestax', 'customFieldsTallyreceiptaddress', 'customFieldsTallyreceiptname', 'customFieldsTallyreceiptphone', 'customFieldsTallyregisterid', 'customFieldsTallyrejected', 'customFieldsTallyrejectedclientorderid',
        'customFieldsTallysaleat', 'customFieldsTallysessionid', 'customFieldsTallyshipping', 'customFieldsTallysnapshot',
        'customFieldsTallytaxexemptcertificateid', 'customFieldsTallytaxexemptreason', 'customFieldsTallyunitprice',
      ]);
      expect(await tallyIndexes(migratedQuery)).toEqual([
        'CREATE INDEX "IDX_1cfc018cafb2a3033d784b3ac5" ON public.tally_display_device USING btree ("lastCallAt")',
        'CREATE UNIQUE INDEX "IDX_41736c40bde0381e21d971d69c" ON public.tally_display_pending USING btree ("channelId", "deviceId", "checkCode")',
        'CREATE INDEX "IDX_49e13b724f5c31337623d0daf0" ON public.tally_display_pending USING btree ("expiresAt")',
        'CREATE INDEX "IDX_57884f6d20b5ab78302240976b" ON public.tally_register_session USING btree ("channelId", "registerId")',
        'CREATE INDEX "IDX_6c9e63c7fa60b2fdcbca62b67c" ON public.tally_display_code USING btree ("expiresAt")',
        'CREATE INDEX "IDX_78583fdb4ec084e117c6cf9575" ON public.tally_command USING btree ("clientOrderId")',
        'CREATE INDEX "IDX_8bf211bd9f82df1e6aba881196" ON public.tally_display_signal USING btree ("displayId", "toTill")',
        'CREATE INDEX "IDX_b67faa4ff7b28e4af0694dd306" ON public.tally_register_movement USING btree ("channelId", "sessionId")',
        'CREATE INDEX "IDX_bd172624d55396a2353622b924" ON public.tally_register_session_alias USING btree ("channelId", "sessionId")',
        'CREATE INDEX "IDX_d10bc12c2489126ad6ae90247f" ON public.tally_display_claim_window USING btree ("expiresAt")',
        'CREATE INDEX "IDX_e1da3bd8299c5d80a4313dc675" ON public.tally_register_session_status USING btree ("channelId", "sessionId")',
        'CREATE INDEX "IDX_f23906e1b402e119772b2fdfe2" ON public.tally_display USING btree ("lastSeenAt")',
        'CREATE INDEX "IDX_fa5749e35833e429ac93118d8d" ON public.tally_display USING btree ("confirmedAt")',
        'CREATE INDEX "IDX_fe22f74cac6e8b89d66ac363a3" ON public.tally_receipt_email_window USING btree ("expiresAt")',
        'CREATE INDEX "IDX_tally_cashier_check_actor_failures" ON public.tally_cashier_check USING btree ("requestedBy", "createdAt") WHERE ("verifiedAt" IS NULL)',
        'CREATE INDEX "IDX_tally_cashier_check_failures_created" ON public.tally_cashier_check USING btree ("createdAt") WHERE ("verifiedAt" IS NULL)',
        'CREATE INDEX "IDX_tally_cashier_check_identifier_failures" ON public.tally_cashier_check USING btree ("targetIdentifier", "createdAt") WHERE ("verifiedAt" IS NULL)',
        `CREATE INDEX "IDX_tally_order_payment_session" ON public."order" USING btree ("customFieldsTallysessionid") WHERE ("customFieldsTallypayments" ~~ '%"sessionId":%'::text)`,
        'CREATE INDEX "IDX_tally_order_register_id" ON public."order" USING btree ("customFieldsTallyregisterid")',
        'CREATE INDEX "IDX_tally_order_session_id" ON public."order" USING btree ("customFieldsTallysessionid")',
        'CREATE INDEX "IDX_tally_register_approval_actor_failures" ON public.tally_register_approval USING btree ("requestedBy", "createdAt") WHERE ("approvedBy" IS NULL)',
        'CREATE UNIQUE INDEX "IDX_tally_register_approval_dropped" ON public.tally_register_approval USING btree ("channelId", "droppedKey") WHERE (((kind)::text = \'dropped_commands\'::text) AND ("approvedBy" IS NOT NULL))',
        'CREATE INDEX "IDX_tally_register_approval_failures_created" ON public.tally_register_approval USING btree ("createdAt") WHERE ("approvedBy" IS NULL)',
        'CREATE INDEX "IDX_tally_register_approval_identifier_failures" ON public.tally_register_approval USING btree ("targetIdentifier", "createdAt") WHERE ("approvedBy" IS NULL)',
        'CREATE UNIQUE INDEX "IDX_tally_register_approval_parked" ON public.tally_register_approval USING btree ("channelId", "draftId", "parkedBy", "parkedAt") WHERE (((kind)::text = ANY ((ARRAY[\'parked_takeover\'::character varying, \'parked_discard\'::character varying])::text[])) AND ("approvedBy" IS NOT NULL))',
        'CREATE UNIQUE INDEX "IDX_tally_terminal_leg_payment" ON public.tally_terminal_leg USING btree ("channelId", "clientPaymentId")',
        'CREATE UNIQUE INDEX "PK_111e3d817dfccf5aef7998e28a5" ON public.tally_cashier_check USING btree (id)',
        'CREATE UNIQUE INDEX "PK_1d7f964f3713e76074220a57b4c" ON public.tally_display USING btree (id)',
        'CREATE UNIQUE INDEX "PK_1da9daa47bc05ab0ca5dae2f072" ON public.tally_register_closure_refund USING btree ("channelId", "clientRefundId")',
        'CREATE UNIQUE INDEX "PK_330cffe5f4469e0c7f55994b786" ON public.tally_register USING btree ("channelId", id)',
        'CREATE UNIQUE INDEX "PK_367a08c5ac109fff6aa377ddb46" ON public.tally_terminal_leg USING btree (id)',
        'CREATE UNIQUE INDEX "PK_4217b7c3c4d4aba5158e3f838de" ON public.tally_display_claim_window USING btree (key)',
        'CREATE UNIQUE INDEX "PK_441df0923693354d46e6dc30d5e" ON public.tally_register_movement USING btree ("channelId", id)',
        'CREATE UNIQUE INDEX "PK_54ea19feab97dc0c5371030ff54" ON public.tally_display_code USING btree (code)',
        'CREATE UNIQUE INDEX "PK_5c42b39a51e6e6588e0906511f3" ON public.tally_receipt_email_window USING btree (key)',
        'CREATE UNIQUE INDEX "PK_615afaa6c2c4ffadfcf3722c7ca" ON public.tally_display_snapshot USING btree ("displayId")',
        'CREATE UNIQUE INDEX "PK_694799ddf1a169afc649e41ec4b" ON public.tally_register_session USING btree ("channelId", id)',
        'CREATE UNIQUE INDEX "PK_8d97c69187624fabbee2bff5955" ON public.tally_register_closure USING btree ("channelId", id)',
        'CREATE UNIQUE INDEX "PK_a6576bb5b7b6ff896e8d63c951f" ON public.tally_display_signal USING btree (seq)',
        'CREATE UNIQUE INDEX "PK_b759fdc911b503ab399194b2cde" ON public.tally_register_session_alias USING btree ("channelId", id)',
        'CREATE UNIQUE INDEX "PK_b86921a4047f233675e72bb1067" ON public.tally_register_approval USING btree (id)',
        'CREATE UNIQUE INDEX "PK_cb557f149dd2aba503ab051d4fa" ON public.tally_command USING btree (id)',
        'CREATE UNIQUE INDEX "PK_e3bf54fd35c91c8b9813c6ba23f" ON public.tally_register_session_status USING btree (seq)',
        'CREATE UNIQUE INDEX "PK_ecad5a1633b10c85d5d3c5f7450" ON public.tally_display_device USING btree ("channelId", "deviceId")',
        'CREATE UNIQUE INDEX "PK_ee2a57ca0c7852c927c5542f8c8" ON public.tally_display_pending USING btree (id)',
        'CREATE UNIQUE INDEX "UQ_11d965948dc768c2038aadd10c0" ON public.tally_register_approval USING btree ("tokenHash")',
        'CREATE UNIQUE INDEX "UQ_26c513189244bf279fbc6bc260c" ON public.tally_display_pending USING btree ("secretHash")',
        'CREATE UNIQUE INDEX "UQ_50e2490a4c8604fe712a3934543" ON public.tally_register_movement USING btree ("channelId", voids)',
        'CREATE UNIQUE INDEX "UQ_719ab85b069eb4be7ad6a3fecb3" ON public.tally_display USING btree ("tokenHash")',
        'CREATE UNIQUE INDEX "UQ_82e1f0bdede8def7051d66f0740" ON public.tally_register_closure USING btree ("channelId", "sessionId")',
        'CREATE UNIQUE INDEX "UQ_a5152d99e13153f09332bef2777" ON public.tally_display USING btree ("secretHash")',
        'CREATE UNIQUE INDEX "UQ_d767ba1e95deebc176f4a7b9b4c" ON public.tally_register_session USING btree ("channelId", supersedes)',
        'CREATE UNIQUE INDEX "UQ_fdc8938aa0359ee820b04de0376" ON public.tally_register_closure USING btree ("channelId", "registerId", number)',
        'CREATE UNIQUE INDEX "UQ_ff88d64a4e987b9203e7d767f46" ON public."order" USING btree ("customFieldsTallyclientorderid")',
      ]);
      // Ruling 2: the register and session indexes are TypeORM metadata on CustomOrderFields, so the
      // migrated schema matches the entities exactly and generateMigration would propose nothing.
      const pending = (await migrated.driver.createSchemaBuilder().log()).upQueries.map(item => item.query);
      expect(pending).toEqual([]);

      const ctx = markTallyRoute(await server.app.get(RequestContextService).create({ apiType: 'custom' }));
      const result = await server.app.get(OrderCreateService).create(ctx, orderCommand([
        { variantId: seeded.variantIds.mug[0], quantity: 1, unitPriceMinor: 800 },
      ]));
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'applied', serverRefs: { totalMinor: 1000 } });
      // ADR 0003: a register command's ledger row, without a clientOrderId, and its tables.
      const opened = await server.app.get(RegisterService).apply(ctx, { id: 'migration-open', type: 'register.session.open', version: 1,
        createdAt: '2026-09-28T10:00:00Z', deviceId: 'd', attempt: 1,
        payload: { sessionId: 's-1', registerId: 'r-1', openedAt: '2026-09-28T10:00:00Z', countedFloatMinor: 0 } });
      expect(opened).toMatchObject({ status: 'applied', register: { session: { id: 's-1', status: 'open' } } });
    } finally {
      await server.destroy();
    }
  });
});
