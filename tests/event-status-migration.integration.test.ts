import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import pg from "pg";

import { databaseConfig } from "../src/config/database.js";

const migrationUrl = new URL(
  "../prisma/migrations/20261229090000_add_event_status_types/migration.sql",
  import.meta.url,
);
const scratchSchema = "event_status_migration_test";
const client = new pg.Client({ connectionString: databaseConfig.connectionUrl });

type StatusRow = { id: string; name: string; type?: string; enabled?: boolean };

const runMigration = async () => {
  // Without parameters, all the statements go as one query and one transaction, as Prisma sends them.
  await client.query(await readFile(migrationUrl, "utf8"));
};

// Gives each status the id "status-<name>" and one event.
const insertStatuses = async (...names: string[]) => {
  for (const name of names) {
    await client.query(
      `INSERT INTO "EventStatus" ("id", "name", "updatedAt") VALUES ($1, $2, '2026-04-12T10:00:00')`,
      [`status-${name}`, name],
    );
    await client.query(`INSERT INTO "EventBooking" ("id", "eventStatusId") VALUES ($1, $2)`, [
      `event-${name}`,
      `status-${name}`,
    ]);
  }
};

const insertTypedStatus = (id: string, name: string, type: string) =>
  client.query(`INSERT INTO "EventStatus" ("id", "name", "type", "updatedAt") VALUES ($1, $2, $3, now())`, [
    id,
    name,
    type,
  ]);

const readStatuses = async (): Promise<StatusRow[]> =>
  (await client.query<StatusRow>(`SELECT * FROM "EventStatus" ORDER BY "name" COLLATE "C"`)).rows;

const readEvents = async () => (await client.query(`SELECT * FROM "EventBooking" ORDER BY "id" COLLATE "C"`)).rows;

const readNamesAndTypes = async () => (await readStatuses()).map(({ name, type }) => [name, type]);

const defaultStatuses = [
  ["Booked", "CONFIRMED"],
  ["Cancelled", "CANCELLED"],
  ["Closed-Lost", "CLOSED_LOST"],
  ["Completed", "CLOSED"],
  ["Enquiry", "PURSUIT"],
];

describe("the event status types migration", () => {
  before(async () => {
    assert.equal(process.env.NODE_ENV, "test", "Refusing to create a scratch schema outside NODE_ENV=test.");
    await client.connect();
    // Times that are written in the session's zone instead of UTC show up as 5.5 hours off.
    await client.query("SET TIME ZONE 'Asia/Kolkata'");
  });

  beforeEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${scratchSchema} CASCADE`);
    await client.query(`CREATE SCHEMA ${scratchSchema}`);
    await client.query(`SET search_path TO ${scratchSchema}`);
    await client.query(`
      CREATE TABLE "EventStatus" (
        "id" TEXT NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "name" TEXT NOT NULL,
        "updatedAt" TIMESTAMP(3) NOT NULL,
        CONSTRAINT "EventStatus_pkey" PRIMARY KEY ("id")
      );
      CREATE UNIQUE INDEX "EventStatus_name_key" ON "EventStatus"("name");
      CREATE TABLE "EventBooking" (
        "id" TEXT NOT NULL,
        "eventStatusId" TEXT NOT NULL,
        CONSTRAINT "EventBooking_pkey" PRIMARY KEY ("id"),
        CONSTRAINT "EventBooking_eventStatusId_fkey" FOREIGN KEY ("eventStatusId")
          REFERENCES "EventStatus"("id") ON DELETE RESTRICT ON UPDATE CASCADE
      );
    `);
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${scratchSchema} CASCADE`);
  });

  after(async () => {
    await client.end();
  });

  it("types existing statuses by name and changes nothing else about them", async () => {
    await insertStatuses("ENQUIRY", "In Progress", "completed", "Canceled", "closed_lost");
    const statusesBefore = await readStatuses();
    const eventsBefore = await readEvents();

    await runMigration();

    const types: Record<string, string> = {
      ENQUIRY: "PURSUIT",
      "In Progress": "CONFIRMED",
      completed: "CLOSED",
      Canceled: "CANCELLED",
      closed_lost: "CLOSED_LOST",
    };
    const statuses = await readStatuses();
    assert.deepEqual(
      statuses.filter(({ id }) => id.startsWith("status-")),
      statusesBefore.map((status) => ({ ...status, type: types[status.name], enabled: true })),
    );
    assert.deepEqual(await readEvents(), eventsBefore);
    // "Completed" and "Closed-Lost" are there under another spelling, so they aren't missing.
    assert.deepEqual(
      statuses.filter(({ id }) => !id.startsWith("status-")).map(({ name, type }) => [name, type]),
      [
        ["Booked", "CONFIRMED"],
        ["Cancelled", "CANCELLED"],
      ],
    );
  });

  it("knows every name in the specification", async () => {
    const namesByType = {
      PURSUIT: ["enquiry", "inquiry", "pursuit", "pending", "planned", "planning", "tentative", "draft"],
      CONFIRMED: ["booked", "confirmed", "in-progress"],
      CLOSED: ["completed", "complete", "closed"],
      CANCELLED: ["cancelled", "canceled"],
      CLOSED_LOST: ["Closed Lost", "lost"],
    };
    await insertStatuses(...Object.values(namesByType).flat());

    await runMigration();

    const statuses = await readStatuses();
    for (const [type, names] of Object.entries(namesByType)) {
      assert.deepEqual(
        statuses.filter((status) => status.type === type).map(({ name }) => name),
        [...names].sort(),
      );
    }
  });

  it("adds all five defaults when only Confirmed is present", async () => {
    await insertStatuses("Confirmed");

    await runMigration();

    assert.deepEqual(
      await readNamesAndTypes(),
      [...defaultStatuses, ["Confirmed", "CONFIRMED"]].sort(([a], [b]) => (a! < b! ? -1 : 1)),
    );
  });

  it("gives an empty table the five defaults, enabled and with UTC times", async () => {
    await runMigration();

    assert.deepEqual(await readNamesAndTypes(), defaultStatuses);
    const { rows } = await client.query(`
      SELECT count(DISTINCT "id")::int AS "ids", bool_and("enabled") AS "enabled",
        bool_and(abs(extract(epoch FROM "createdAt" - (now() AT TIME ZONE 'UTC'))) < 60) AS "createdNow",
        bool_and("updatedAt" = "createdAt") AS "sameTimes"
      FROM "EventStatus"
    `);
    assert.deepEqual(rows, [{ ids: 5, enabled: true, createdNow: true, sameTimes: true }]);
  });

  it("creates the types in display order", async () => {
    await runMigration();

    const { rows } = await client.query(`SELECT enum_range(NULL::"EventStatusType")::text AS "types"`);
    assert.deepEqual(rows, [{ types: "{PURSUIT,CONFIRMED,CLOSED,CANCELLED,CLOSED_LOST}" }]);
  });

  for (const [problem, names, listed] of [
    ["names without a type", ["Enquiry", "VIP", "Site visit"], ["Site visit", "VIP"]],
    ["names that differ only in capitals", ["Enquiry", "booked", "Booked"], ["Booked", "booked"]],
  ] as const) {
    it(`stops at ${problem}, lists them and changes nothing`, async () => {
      await insertStatuses(...names);
      const statusesBefore = await readStatuses();
      const eventsBefore = await readEvents();

      await assert.rejects(runMigration(), ({ message }: Error) => {
        for (const name of listed) {
          assert.ok(message.includes(`"${name}"`), message);
        }
        assert.ok(!message.includes("Enquiry"), message);
        return true;
      });

      // The rows come from SELECT *, so this also covers the columns.
      assert.deepEqual(await readStatuses(), statusesBefore);
      assert.deepEqual(await readEvents(), eventsBefore);
      const { rows } = await client.query(
        "SELECT indexname FROM pg_indexes WHERE schemaname = $1 AND tablename = 'EventStatus' ORDER BY indexname",
        [scratchSchema],
      );
      assert.deepEqual(
        rows.map(({ indexname }) => indexname),
        ["EventStatus_name_key", "EventStatus_pkey"],
      );
    });
  }

  it("makes names unique within a type, ignoring capitals", async () => {
    await runMigration();

    await insertTypedStatus("closed-booked", "booked", "CLOSED");
    await assert.rejects(insertTypedStatus("confirmed-booked", "booked", "CONFIRMED"), {
      code: "23505",
      constraint: "EventStatus_type_name_lower_key",
    });
  });

  it("accepts inserts from the previous backend, as enabled Pursuit statuses", async () => {
    await runMigration();

    await client.query(
      `INSERT INTO "EventStatus" ("id", "name", "createdAt", "updatedAt") VALUES ('old', 'Site visit', now(), now())`,
    );

    const { rows } = await client.query(`SELECT "type", "enabled" FROM "EventStatus" WHERE "id" = 'old'`);
    assert.deepEqual(rows, [{ type: "PURSUIT", enabled: true }]);
  });
});
