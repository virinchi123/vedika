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

it("safely normalizes existing event-booking phone fields without advancing updatedAt", async () => {
  assertConfiguredTestDatabaseTarget({
    nodeEnv: process.env.NODE_ENV,
    database: databaseConfig.database,
    schema: databaseConfig.schema,
    destructiveTarget: process.env[TEST_DATABASE_DESTRUCTIVE_TARGET_ENV],
  });

  const schema = `event_booking_phone_migration_test_${crypto.randomUUID().replaceAll("-", "")}`;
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
      CREATE TABLE "EventBooking" (
        "id" TEXT PRIMARY KEY,
        "phoneNumber1" TEXT NOT NULL,
        "phoneNumber2" TEXT,
        "phoneNumber3" TEXT,
        "updatedAt" TIMESTAMPTZ NOT NULL
      )
    `);

    const unchangedUpdatedAt = new Date("2026-04-12T10:00:00.000Z");
    await client.query(
      `
        INSERT INTO "EventBooking"
          ("id", "phoneNumber1", "phoneNumber2", "phoneNumber3", "updatedAt")
        VALUES
          ('formatted', '+91 98765-43210', '0 (91234) 56780', '0091 99887 76655', $1),
          ('canonical', '9876543210', NULL, '9123456780', $1),
          ('unrecognized', 'legacy extension 12345', '', '+1 415 555 0100', $1)
      `,
      [unchangedUpdatedAt],
    );

    const migration = await readFile(
      new URL(
        "../prisma/migrations/20260719210000_normalize_event_booking_phone_numbers/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );

    await client.query(migration);
    await client.query(migration);

    const result = await client.query<{
      id: string;
      phoneNumber1: string;
      phoneNumber2: string | null;
      phoneNumber3: string | null;
      updatedAt: Date;
    }>(`
      SELECT "id", "phoneNumber1", "phoneNumber2", "phoneNumber3", "updatedAt"
      FROM "EventBooking"
      ORDER BY "id"
    `);

    assert.deepEqual(
      result.rows.map((row) => ({
        ...row,
        updatedAt: row.updatedAt.toISOString(),
      })),
      [
        {
          id: "canonical",
          phoneNumber1: "9876543210",
          phoneNumber2: null,
          phoneNumber3: "9123456780",
          updatedAt: unchangedUpdatedAt.toISOString(),
        },
        {
          id: "formatted",
          phoneNumber1: "9876543210",
          phoneNumber2: "9123456780",
          phoneNumber3: "9988776655",
          updatedAt: unchangedUpdatedAt.toISOString(),
        },
        {
          id: "unrecognized",
          phoneNumber1: "legacy extension 12345",
          phoneNumber2: "",
          phoneNumber3: "+1 415 555 0100",
          updatedAt: unchangedUpdatedAt.toISOString(),
        },
      ],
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
