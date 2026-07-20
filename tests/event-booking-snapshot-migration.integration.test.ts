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

it("repairs durable event-booking snapshots under a non-UTC database timezone", async () => {
  assertConfiguredTestDatabaseTarget({
    nodeEnv: process.env.NODE_ENV,
    database: databaseConfig.database,
    schema: databaseConfig.schema,
    destructiveTarget: process.env[TEST_DATABASE_DESTRUCTIVE_TARGET_ENV],
  });

  const schema = `event_snapshot_migration_test_${crypto.randomUUID().replaceAll("-", "")}`;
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
    await client.query(`SET TIME ZONE 'America/New_York'`);
    await client.query(`CREATE TYPE "EventBookingMode" AS ENUM ('PHONE_IN', 'PHONE_OUT', 'WALK_IN')`);
    await client.query(`
      CREATE TABLE "EventBooking" (
        "id" TEXT PRIMARY KEY,
        "createdAt" TIMESTAMP(3) NOT NULL,
        "updatedAt" TIMESTAMP(3) NOT NULL,
        "mode" "EventBookingMode" NOT NULL,
        "eventStatusId" TEXT NOT NULL,
        "eventTypeId" TEXT NOT NULL,
        "bookingStart" TIMESTAMP(3) NOT NULL,
        "bookingEnd" TIMESTAMP(3) NOT NULL,
        "muhurat" TIMESTAMP(3),
        "customerName" TEXT NOT NULL,
        "phoneNumber1" TEXT NOT NULL,
        "phoneNumber2" TEXT,
        "phoneNumber3" TEXT,
        "referredBy" TEXT
      )
    `);
    await client.query(`
      CREATE TABLE "EventBookingCreationRequest" (
        "idempotencyKey" TEXT PRIMARY KEY,
        "requestHash" TEXT NOT NULL,
        "eventBookingId" TEXT NOT NULL UNIQUE,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "EventBookingCreationRequest_eventBookingId_fkey"
          FOREIGN KEY ("eventBookingId") REFERENCES "EventBooking"("id")
          ON DELETE CASCADE ON UPDATE CASCADE
      )
    `);
    await client.query(`
      INSERT INTO "EventBooking" (
        "id", "createdAt", "updatedAt", "mode", "eventStatusId", "eventTypeId",
        "bookingStart", "bookingEnd", "muhurat", "customerName", "phoneNumber1",
        "phoneNumber2", "phoneNumber3", "referredBy"
      ) VALUES (
        'booking-1',
        TIMESTAMP '2026-01-15 12:34:56.789',
        TIMESTAMP '2026-07-15 13:35:57.123',
        'PHONE_IN',
        'status-1',
        'type-1',
        TIMESTAMP '2026-03-01 14:00:00.000',
        TIMESTAMP '2026-08-01 18:30:00.456',
        TIMESTAMP '2026-11-10 09:15:30.250',
        'Priya Sharma',
        '9876543210',
        NULL,
        '9988776655',
        'Referral'
      )
    `);
    await client.query(`
      INSERT INTO "EventBookingCreationRequest"
        ("idempotencyKey", "requestHash", "eventBookingId", "createdAt")
      VALUES (
        'request-1',
        'hash-1',
        'booking-1',
        TIMESTAMP '2026-01-15 12:34:56.789'
      )
    `);

    const originalMigration = await readFile(
      new URL(
        "../prisma/migrations/20260719150000_make_event_booking_idempotency_durable/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );
    const repairMigration = await readFile(
      new URL(
        "../prisma/migrations/20260719231000_repair_event_booking_snapshot_timezones/migration.sql",
        import.meta.url,
      ),
      "utf8",
    );

    await client.query(originalMigration);
    const corrupted = await client.query<{ responseSnapshot: Record<string, unknown> }>(`
      SELECT "responseSnapshot"
      FROM "EventBookingCreationRequest"
      WHERE "idempotencyKey" = 'request-1'
    `);
    assert.equal(corrupted.rows[0]!.responseSnapshot.createdAt, "2026-01-15T07:34:56.789Z");
    assert.equal(corrupted.rows[0]!.responseSnapshot.updatedAt, "2026-07-15T09:35:57.123Z");

    const canonicalSnapshot = {
      id: "booking-created-after-first-migration",
      mode: "WALK_IN",
      muhurat: null,
      createdAt: "2026-09-20T16:00:00.000Z",
      updatedAt: "2026-09-20T16:00:00.000Z",
      referredBy: null,
      bookingEnd: "2026-09-20T18:00:00.000Z",
      eventTypeId: "type-2",
      customerName: "Already Canonical",
      phoneNumber1: "9000000000",
      phoneNumber2: null,
      phoneNumber3: null,
      bookingStart: "2026-09-20T16:00:00.000Z",
      eventStatusId: "status-2",
    };
    await client.query(
      `
        INSERT INTO "EventBookingCreationRequest" (
          "idempotencyKey", "requestHash", "eventBookingId", "createdAt", "responseSnapshot"
        ) VALUES ('request-2', 'hash-2', NULL, TIMESTAMP '2026-09-20 16:00:00.002', $1::jsonb)
      `,
      [JSON.stringify(canonicalSnapshot)],
    );
    // The durable request timestamp must remain sufficient after the source
    // booking has been deleted and its foreign key is cleared.
    await client.query(`DELETE FROM "EventBooking" WHERE "id" = 'booking-1'`);

    // Refuse to guess if deploy-time session settings changed between the two
    // migrations and the durable request timestamp disproves the assumption.
    await client.query(`SET TIME ZONE 'UTC'`);
    await assert.rejects(
      client.query(repairMigration),
      (error: unknown) => {
        assert.equal((error as { code?: unknown }).code, "22007");
        assert.match(String(error), /TimeZone differs from the original migration session/);
        return true;
      },
    );

    await client.query(`SET TIME ZONE 'America/New_York'`);
    await client.query(repairMigration);
    const repaired = await client.query<{ responseSnapshot: Record<string, unknown> }>(`
      SELECT "responseSnapshot"
      FROM "EventBookingCreationRequest"
      WHERE "idempotencyKey" = 'request-1'
    `);
    assert.deepEqual(repaired.rows[0]!.responseSnapshot, {
      id: "booking-1",
      mode: "PHONE_IN",
      muhurat: "2026-11-10T09:15:30.250Z",
      createdAt: "2026-01-15T12:34:56.789Z",
      updatedAt: "2026-07-15T13:35:57.123Z",
      referredBy: "Referral",
      bookingEnd: "2026-08-01T18:30:00.456Z",
      eventTypeId: "type-1",
      customerName: "Priya Sharma",
      phoneNumber1: "9876543210",
      phoneNumber2: null,
      phoneNumber3: "9988776655",
      bookingStart: "2026-03-01T14:00:00.000Z",
      eventStatusId: "status-1",
    });
    const untouchedCanonical = await client.query<{
      responseSnapshot: Record<string, unknown>;
    }>(`
      SELECT "responseSnapshot"
      FROM "EventBookingCreationRequest"
      WHERE "idempotencyKey" = 'request-2'
    `);
    assert.deepEqual(untouchedCanonical.rows[0]!.responseSnapshot, canonicalSnapshot);
  } finally {
    if (createdFixtureSchema) {
      await client.query(`SET TIME ZONE 'UTC'`);
      await client.query(
        "SELECT set_config('search_path', quote_ident($1), false)",
        [databaseConfig.schema],
      );
      await client.query(`DROP SCHEMA "${schema}" CASCADE`);
    }
    await client.end();
  }
});
