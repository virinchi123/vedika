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

const assertDatabaseError = (code: string, pattern: RegExp) => (error: unknown): boolean => {
  assert.equal((error as { code?: unknown }).code, code);
  assert.match(String(error), pattern);
  return true;
};

it("audits legacy user emails before enforcing canonical normalized uniqueness", async () => {
  assertConfiguredTestDatabaseTarget({
    nodeEnv: process.env.NODE_ENV,
    database: databaseConfig.database,
    schema: databaseConfig.schema,
    destructiveTarget: process.env[TEST_DATABASE_DESTRUCTIVE_TARGET_ENV],
  });

  const schema = `user_email_migration_test_${crypto.randomUUID().replaceAll("-", "")}`;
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
    await client.query(`
      CREATE TABLE "User" (
        "id" TEXT PRIMARY KEY,
        "emailAddress" TEXT NOT NULL
      )
    `);
    await client.query(`CREATE UNIQUE INDEX "User_emailAddress_key" ON "User"("emailAddress")`);
    await client.query(`
      INSERT INTO "User" ("id", "emailAddress") VALUES
        ('canonical', 'admin@example.com'),
        ('case-variant', 'Admin@example.com')
    `);

    const migration = await readFile(
      new URL(
        "../prisma/migrations/20260719230000_enforce_normalized_user_emails/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );

    await assert.rejects(
      client.query(migration),
      assertDatabaseError("23505", /duplicate normalized email addresses/i),
    );

    await client.query(`DELETE FROM "User" WHERE "id" = 'canonical'`);
    await assert.rejects(
      client.query(migration),
      assertDatabaseError("23514", /noncanonical email addresses/i),
    );

    await client.query(`
      UPDATE "User"
      SET "emailAddress" = lower(btrim("emailAddress"))
      WHERE "id" = 'case-variant'
    `);
    await client.query(migration);

    const normalizedIndex = await client.query<{ indexdef: string }>(`
      SELECT indexdef
      FROM pg_indexes
      WHERE schemaname = current_schema()
        AND indexname = 'User_emailAddress_normalized_key'
    `);
    assert.equal(normalizedIndex.rows.length, 1);
    assert.match(
      normalizedIndex.rows[0]!.indexdef,
      /CREATE UNIQUE INDEX .*lower\(btrim\("emailAddress"\)\)/,
    );

    await assert.rejects(
      client.query(`
        INSERT INTO "User" ("id", "emailAddress")
        VALUES ('noncanonical-write', ' Manager@example.com ')
      `),
      assertDatabaseError("23514", /User_emailAddress_canonical_check/),
    );
    await client.query(`
      INSERT INTO "User" ("id", "emailAddress")
      VALUES ('manager', 'manager@example.com')
    `);
    const stored = await client.query<{ emailAddress: string }>(`
      SELECT "emailAddress" FROM "User" ORDER BY "emailAddress"
    `);
    assert.deepEqual(
      stored.rows.map((row) => row.emailAddress),
      ["admin@example.com", "manager@example.com"],
    );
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
