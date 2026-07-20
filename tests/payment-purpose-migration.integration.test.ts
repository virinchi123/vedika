import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { it } from "node:test";

import { Client } from "pg";

import { databaseConfig } from "../src/config/database.js";
import { buildPostgresConnectionConfig } from "../src/config/postgres-connection.js";
import {
  assertActiveTestDatabaseTarget,
  assertConfiguredTestDatabaseTarget,
  TEST_DATABASE_DESTRUCTIVE_TARGET_ENV,
} from "../src/config/test-database-safety.js";
import { CLASSIFIED_PAYMENT_WRITER_VERSION } from "../src/payment/payment-writer-version.js";

const assertWriterGateError = (error: unknown): boolean => {
  assert.equal((error as { code?: unknown }).code, "55000");
  assert.match(String(error), /payment writer version 2/i);
  return true;
};

it("keeps legacy writes compatible while gating every classified payment mutation", async () => {
  assertConfiguredTestDatabaseTarget({
    nodeEnv: process.env.NODE_ENV,
    database: databaseConfig.database,
    schema: databaseConfig.schema,
    destructiveTarget: process.env[TEST_DATABASE_DESTRUCTIVE_TARGET_ENV],
  });

  const schema = `payment_migration_test_${crypto.randomUUID().replaceAll("-", "")}`;
  const client = new Client(
    buildPostgresConnectionConfig(databaseConfig.connectionUrl, databaseConfig.schema),
  );
  await client.connect();
  let createdFixtureSchema = false;

  try {
    const connected = await client.query<{
      current_database: string;
      current_schema: string | null;
    }>("SELECT current_database() AS current_database, current_schema() AS current_schema");
    assertActiveTestDatabaseTarget({
      configuredDatabase: databaseConfig.database,
      configuredSchema: databaseConfig.schema,
      activeDatabase: connected.rows[0]?.current_database,
      activeSchema: connected.rows[0]?.current_schema ?? undefined,
    });

    await client.query(`CREATE SCHEMA "${schema}"`);
    createdFixtureSchema = true;
    await client.query(`SET search_path TO "${schema}"`);
    await client.query(`CREATE TYPE "CustomerInteractionType" AS ENUM ('WALK_IN', 'PHONE_IN', 'MISSED_CALL')`);
    await client.query(`CREATE TYPE "EventBookingMode" AS ENUM ('PHONE_IN', 'WALK_IN')`);
    await client.query(`CREATE TABLE "Payment" ("id" TEXT PRIMARY KEY)`);
    await client.query(`INSERT INTO "Payment" ("id") VALUES ('legacy-before-migration')`);

    const purposeMigration = await readFile(
      new URL("../prisma/migrations/20260719000000_add_payment_purpose/migration.sql", import.meta.url),
      "utf8",
    );
    await client.query(purposeMigration);
    await client.query(`INSERT INTO "Payment" ("id") VALUES ('legacy-before-gate')`);

    const writerGateMigration = await readFile(
      new URL("../prisma/migrations/20260719170000_gate_classified_payment_writes/migration.sql", import.meta.url),
      "utf8",
    );
    await client.query(writerGateMigration);

    // An old rolling-deploy instance can still omit purpose, but cannot create
    // a classified row or classify an existing legacy row.
    await client.query(`INSERT INTO "Payment" ("id") VALUES ('legacy-after-gate')`);
    await client.query(`INSERT INTO "Payment" ("id") VALUES ('legacy-update-after-gate')`);
    await client.query(`INSERT INTO "Payment" ("id") VALUES ('legacy-delete-after-gate')`);
    await client.query(
      `UPDATE "Payment" SET "id" = 'legacy-updated-after-gate' WHERE "id" = 'legacy-update-after-gate'`,
    );
    await client.query(`DELETE FROM "Payment" WHERE "id" = 'legacy-delete-after-gate'`);
    await assert.rejects(
      client.query(
        `INSERT INTO "Payment" ("id", "purpose") VALUES ('old-classified-insert', 'CUSTOMER_RECEIPT')`,
      ),
      assertWriterGateError,
    );
    await assert.rejects(
      client.query(
        `UPDATE "Payment" SET "purpose" = 'CUSTOMER_RECEIPT' WHERE "id" = 'legacy-after-gate'`,
      ),
      assertWriterGateError,
    );

    await client.query("BEGIN");
    try {
      await client.query(
        "SELECT set_config('vedika.payment_writer_version', $1, true)",
        [CLASSIFIED_PAYMENT_WRITER_VERSION],
      );
      await client.query(
        `INSERT INTO "Payment" ("id", "purpose") VALUES ('current-classified', 'CUSTOMER_RECEIPT')`,
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }

    // The transaction-local version must not leak back into the pooled session.
    await assert.rejects(
      client.query(`UPDATE "Payment" SET "id" = "id" WHERE "id" = 'current-classified'`),
      assertWriterGateError,
    );
    await assert.rejects(
      client.query(`DELETE FROM "Payment" WHERE "id" = 'current-classified'`),
      assertWriterGateError,
    );

    await client.query("BEGIN");
    try {
      await client.query(
        "SELECT set_config('vedika.payment_writer_version', $1, true)",
        [CLASSIFIED_PAYMENT_WRITER_VERSION],
      );
      await client.query(
        `UPDATE "Payment" SET "purpose" = 'COMMISSION_PAYOUT' WHERE "id" = 'current-classified'`,
      );
      await client.query(`DELETE FROM "Payment" WHERE "id" = 'current-classified'`);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }

    const result = await client.query<{ id: string; purpose: string }>(
      `SELECT "id", "purpose"::text AS "purpose" FROM "Payment" ORDER BY "id"`,
    );
    assert.deepEqual(result.rows, [
      { id: "legacy-after-gate", purpose: "LEGACY_UNCLASSIFIED" },
      { id: "legacy-before-gate", purpose: "LEGACY_UNCLASSIFIED" },
      { id: "legacy-before-migration", purpose: "LEGACY_UNCLASSIFIED" },
      { id: "legacy-updated-after-gate", purpose: "LEGACY_UNCLASSIFIED" },
    ]);
  } finally {
    if (createdFixtureSchema) {
      await client.query(
        "SELECT set_config('search_path', quote_ident($1), false)",
        [databaseConfig.schema],
      );
      await client.query(`DROP SCHEMA "${schema}" CASCADE`);
    }
    await client.end();
  }
});
