import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import pg from "pg";

import { databaseConfig } from "../src/config/database.js";

const migrationUrl = new URL(
  "../prisma/migrations/20261230090000_add_event_base_types/migration.sql",
  import.meta.url,
);
const scratchSchema = "event_type_migration_test";
const client = new pg.Client({ connectionString: databaseConfig.connectionUrl });

const baseTypeNames = [
  "Marriage",
  "Reception",
  "Teenage Functions",
  "Wedding festivities",
  "Corporate Event",
  "Other Functions",
  "Birthday",
];

const runMigration = async () => {
  // Without parameters, all the statements go as one query and one transaction, as Prisma sends them.
  await client.query(await readFile(migrationUrl, "utf8"));
};

type EventTypeInput = { name: string; startTime?: string; duration?: number };

// Each event type gets the id "type-<name>", one event and, given a start time, a default booking
// configuration. The first is the oldest; they are inserted newest first, so that insertion order can't pass for age.
const insertEventTypes = async (...eventTypes: EventTypeInput[]) => {
  for (const [index, { name, startTime, duration }] of [...eventTypes.entries()].reverse()) {
    const id = `type-${name}`;
    await client.query(
      `INSERT INTO "EventType" ("id", "name", "createdAt", "updatedAt")
       VALUES ($1, $2, TIMESTAMP '2026-04-12 10:00' + $3 * INTERVAL '1 day', '2026-06-01T10:00:00')`,
      [id, name, index],
    );
    await client.query(`INSERT INTO "EventBooking" ("id", "eventTypeId") VALUES ($1, $2)`, [`event-${name}`, id]);

    if (startTime !== undefined) {
      await client.query(
        `INSERT INTO "DefaultBookingConfiguration" ("id", "updatedAt", "eventTypeId", "defaultStartTime", "defaultDurationInMinutes")
         VALUES ($1, now(), $2, $3, $4)`,
        [`configuration-${name}`, id, startTime, duration],
      );
    }
  }
};

const readTable = async (table: string) =>
  (await client.query(`SELECT * FROM "${table}" ORDER BY "id" COLLATE "C"`)).rows;

const readTables = async () => ({
  eventTypes: await readTable("EventType"),
  events: await readTable("EventBooking"),
  configurations: await readTable("DefaultBookingConfiguration"),
});

// From event type name to base type name.
const readLinks = async () => {
  const { rows } = await client.query<{ name: string; baseType: string }>(`
    SELECT "EventType"."name", "EventBaseType"."name" AS "baseType"
    FROM "EventType" JOIN "EventBaseType" ON "EventBaseType"."id" = "EventType"."eventBaseTypeId"
  `);

  return Object.fromEntries(rows.map(({ name, baseType }) => [name, baseType]));
};

const readStartAndDuration = async (baseType: string) => {
  const { rows } = await client.query(
    `SELECT "defaultStartTime"::text AS "startTime", "defaultDurationInMinutes" AS "duration"
     FROM "EventBaseType" WHERE "name" = $1`,
    [baseType],
  );

  return rows[0];
};

describe("the event base types migration", () => {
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
      CREATE TABLE "EventType" (
        "id" TEXT NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "name" TEXT NOT NULL,
        "updatedAt" TIMESTAMP(3) NOT NULL,
        CONSTRAINT "EventType_pkey" PRIMARY KEY ("id")
      );
      CREATE UNIQUE INDEX "EventType_name_key" ON "EventType"("name");
      CREATE TABLE "DefaultBookingConfiguration" (
        "id" TEXT NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL,
        "eventTypeId" TEXT NOT NULL,
        "defaultStartTime" TIME NOT NULL DEFAULT TIME '08:00:00',
        "defaultDurationInMinutes" INTEGER NOT NULL DEFAULT 240,
        CONSTRAINT "DefaultBookingConfiguration_pkey" PRIMARY KEY ("id"),
        CONSTRAINT "DefaultBookingConfiguration_eventTypeId_fkey" FOREIGN KEY ("eventTypeId")
          REFERENCES "EventType"("id") ON DELETE CASCADE ON UPDATE CASCADE
      );
      CREATE UNIQUE INDEX "DefaultBookingConfiguration_eventTypeId_key" ON "DefaultBookingConfiguration"("eventTypeId");
      CREATE TABLE "EventBooking" (
        "id" TEXT NOT NULL,
        "eventTypeId" TEXT NOT NULL,
        CONSTRAINT "EventBooking_pkey" PRIMARY KEY ("id"),
        CONSTRAINT "EventBooking_eventTypeId_fkey" FOREIGN KEY ("eventTypeId")
          REFERENCES "EventType"("id") ON DELETE RESTRICT ON UPDATE CASCADE
      );
    `);
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${scratchSchema} CASCADE`);
  });

  after(async () => {
    await client.end();
  });

  it("links existing event types by name, orders them by age and changes nothing else", async () => {
    const links = {
      "Hindu Marriage": "Marriage",
      "Wedding Reception": "Reception",
      "Birthday - Evening": "Birthday",
      "Half Saree Function": "Teenage Functions",
      "Corporate Annual Meet": "Corporate Event",
      Haldi: "Wedding festivities",
      Puja: "Other Functions",
    };
    const names = Object.keys(links);
    await insertEventTypes(...names.map((name) => ({ name, startTime: "09:00", duration: 60 })));
    const tablesBefore = await readTables();

    await runMigration();

    assert.deepEqual(await readLinks(), links);
    const { eventTypes, ...others } = await readTables();
    const { eventTypes: eventTypesBefore, ...othersBefore } = tablesBefore;
    assert.deepEqual(others, othersBefore);
    assert.deepEqual(
      eventTypes.map(({ eventBaseTypeId, ...eventType }) => eventType),
      eventTypesBefore.map((eventType) => ({
        ...eventType,
        enabled: true,
        position: names.indexOf(eventType.name) + 1,
      })),
    );
  });

  it("knows every word, ignoring capitals, and takes the first match", async () => {
    const namesByBaseType = {
      Reception: ["RECEPTION", "Birthday Reception"],
      Birthday: ["1st birthday", "Corporate Birthday"],
      "Corporate Event": ["corporate", "Conference", "ANNUAL MEET", "Conference and Saree expo"],
      "Teenage Functions": ["saree", "Upanayanam", "DHOTI", "Dhoti and Haldi"],
      "Wedding festivities": [
        "Mehendi",
        "mehndi",
        "SANGEET",
        "haldi",
        "Engagement",
        "Festivity",
        "Wedding festivities",
      ],
      Marriage: ["marriage", "WEDDING"],
      "Other Functions": ["Annual day", "Meeting"],
    };
    await insertEventTypes(...Object.values(namesByBaseType).flat().map((name) => ({ name })));

    await runMigration();

    assert.deepEqual(
      await readLinks(),
      Object.fromEntries(
        Object.entries(namesByBaseType).flatMap(([baseType, names]) => names.map((name) => [name, baseType])),
      ),
    );
  });

  it("gives a base type the most common start time and length of its event types", async () => {
    await insertEventTypes(
      { name: "Christian Marriage", startTime: "08:00", duration: 240 },
      { name: "Hindu Marriage", startTime: "06:00", duration: 1440 },
      { name: "Telugu Marriage", startTime: "06:00", duration: 1440 },
      // The most common overall, but under another base type.
      { name: "Haldi", startTime: "10:30", duration: 90 },
      { name: "Mehendi", startTime: "10:30", duration: 90 },
      { name: "Sangeet", startTime: "10:30", duration: 90 },
    );

    await runMigration();

    assert.deepEqual(await readStartAndDuration("Marriage"), { startTime: "06:00:00", duration: 1440 });
    assert.deepEqual(await readStartAndDuration("Wedding festivities"), { startTime: "10:30:00", duration: 90 });
    assert.deepEqual(await readStartAndDuration("Birthday"), { startTime: "08:00:00", duration: 240 });
  });

  it("lets the oldest event type decide between equally common start times and lengths", async () => {
    await insertEventTypes(
      { name: "Hindu Marriage", startTime: "18:00", duration: 300 },
      { name: "Telugu Marriage", startTime: "06:00", duration: 1440 },
    );

    await runMigration();

    assert.deepEqual(await readStartAndDuration("Marriage"), { startTime: "18:00:00", duration: 300 });
  });

  it("gives an empty table the seven base types, in order, enabled and with UTC times", async () => {
    await runMigration();

    const { rows } = await client.query(`
      SELECT "name", "enabled", "defaultStartTime"::text AS "startTime", "defaultDurationInMinutes" AS "duration",
        round(extract(epoch FROM "createdAt" - min("createdAt") OVER ()) * 1000)::int AS "millisecondsAfterFirst",
        abs(extract(epoch FROM "createdAt" - (now() AT TIME ZONE 'UTC'))) < 60 AS "createdNow",
        "updatedAt" = "createdAt" AS "sameTimes"
      FROM "EventBaseType" ORDER BY "createdAt"
    `);
    assert.deepEqual(
      rows,
      baseTypeNames.map((name, index) => ({
        name,
        enabled: true,
        startTime: "08:00:00",
        duration: 240,
        millisecondsAfterFirst: index,
        createdNow: true,
        sameTimes: true,
      })),
    );
    assert.deepEqual(await readTable("EventType"), []);
  });

  it("trims outer spaces from names", async () => {
    await insertEventTypes({ name: "  Half Saree " }, { name: "Puja" });

    await runMigration();

    assert.deepEqual(await readLinks(), { "Half Saree": "Teenage Functions", Puja: "Other Functions" });
  });

  it("stops at names that differ only in capitals or outer spaces, lists them and changes nothing", async () => {
    await insertEventTypes({ name: "Wedding" }, { name: "Haldi" }, { name: " wedding" });
    const tablesBefore = await readTables();

    await assert.rejects(runMigration(), ({ message }: Error) => {
      assert.ok(message.includes(`"Wedding"`), message);
      assert.ok(message.includes(`" wedding"`), message);
      assert.ok(!message.includes("Haldi"), message);
      return true;
    });

    // The rows come from SELECT *, so this also covers the columns.
    assert.deepEqual(await readTables(), tablesBefore);
    const { rows } = await client.query(
      "SELECT tablename, indexname FROM pg_indexes WHERE schemaname = $1 ORDER BY indexname",
      [scratchSchema],
    );
    assert.deepEqual(
      rows.map(({ indexname }) => indexname),
      [
        "DefaultBookingConfiguration_eventTypeId_key",
        "DefaultBookingConfiguration_pkey",
        "EventBooking_pkey",
        "EventType_name_key",
        "EventType_pkey",
      ],
    );
  });

  it("makes event type and base type names unique, ignoring capitals", async () => {
    await insertEventTypes({ name: "Puja" });
    await runMigration();

    await assert.rejects(
      client.query(`INSERT INTO "EventType" ("id", "name", "updatedAt") VALUES ('second', 'PUJA', now())`),
      { code: "23505", constraint: "EventType_name_lower_key" },
    );
    await assert.rejects(
      client.query(`
        INSERT INTO "EventBaseType" ("id", "name", "defaultStartTime", "defaultDurationInMinutes", "updatedAt")
        VALUES ('second', 'marriage', '08:00', 240, now())
      `),
      { code: "23505", constraint: "EventBaseType_name_lower_key" },
    );
  });

  it("refuses to delete a base type that has event types", async () => {
    await insertEventTypes({ name: "Haldi" });
    await runMigration();

    await assert.rejects(client.query(`DELETE FROM "EventBaseType" WHERE "name" = 'Wedding festivities'`), {
      constraint: "EventType_eventBaseTypeId_fkey",
    });
  });

  it("accepts inserts from the previous backend, as enabled Other Functions without a position", async () => {
    await runMigration();

    await client.query(
      `INSERT INTO "EventType" ("id", "name", "createdAt", "updatedAt") VALUES ('old', 'Site visit', now(), now())`,
    );

    assert.deepEqual(await readLinks(), { "Site visit": "Other Functions" });
    const { rows } = await client.query(`SELECT "enabled", "position" FROM "EventType" WHERE "id" = 'old'`);
    assert.deepEqual(rows, [{ enabled: true, position: null }]);
  });
});
