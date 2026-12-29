import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import pg from "pg";

import { databaseConfig } from "../src/config/database.js";
import { prisma } from "../src/lib/prisma.js";
import { setupIntegrationTestLifecycle } from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

describe("the service packages migration", () => {
  const scratchSchema = "service_package_migration_test";
  const client = new pg.Client({ connectionString: databaseConfig.connectionUrl });

  const runMigration = async (name: string) => {
    // Without parameters, all the statements go as one query and one transaction, as Prisma sends them.
    await client.query(
      await readFile(new URL(`../prisma/migrations/${name}/migration.sql`, import.meta.url), "utf8"),
    );
  };

  const addPackages = () => runMigration("20270102090000_add_service_packages");

  // The columns that the previous server version fills in.
  const insertFile = async (id: string, eventBookingId: string | null) => {
    await client.query(
      `INSERT INTO "File" ("id", "gcsPath", "extension", "originalName", "eventBookingId", "createdAt", "updatedAt")
       VALUES ($1, $2, 'pdf', 'notes.pdf', $3, '2026-06-01T10:00:00', '2026-06-01T10:00:00')`,
      [id, `files/${id}.pdf`, eventBookingId],
    );
  };

  const readFiles = async () => (await client.query(`SELECT * FROM "File" ORDER BY "id" COLLATE "C"`)).rows;

  const validPackage = {
    id: "gold",
    name: "Gold",
    serviceCategoryId: "lighting",
    serviceGradeId: "a",
    vendorPrice: "100.00",
    customerPrice: "150.50",
  };

  const insertPackage = async (changes: Partial<typeof validPackage> = {}) => {
    const { id, name, serviceCategoryId, serviceGradeId, vendorPrice, customerPrice } = { ...validPackage, ...changes };

    await client.query(
      `INSERT INTO "ServicePackage"
         ("id", "name", "serviceCategoryId", "serviceGradeId", "vendorPrice", "customerPrice", "updatedAt")
       VALUES ($1, $2, $3, $4, $5, $6, '2026-06-01T10:00:00')`,
      [id, name, serviceCategoryId, serviceGradeId, vendorPrice, customerPrice],
    );
  };

  const readPackages = async () =>
    (await client.query(`SELECT * FROM "ServicePackage" ORDER BY "id" COLLATE "C"`)).rows;

  before(async () => {
    assert.equal(process.env.NODE_ENV, "test", "Refusing to create a scratch schema outside NODE_ENV=test.");
    await client.connect();
  });

  // Lighting has the grades A and B, and Sound has only A.
  beforeEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${scratchSchema} CASCADE`);
    await client.query(`CREATE SCHEMA ${scratchSchema}`);
    await client.query(`SET search_path TO ${scratchSchema}`);
    await client.query(`
      CREATE TABLE "EventBooking" (
        "id" TEXT NOT NULL,
        CONSTRAINT "EventBooking_pkey" PRIMARY KEY ("id")
      );
      CREATE TABLE "File" (
        "id" TEXT NOT NULL,
        "gcsPath" TEXT NOT NULL,
        "extension" TEXT NOT NULL,
        "originalName" TEXT,
        "eventBookingId" TEXT,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL,
        CONSTRAINT "File_pkey" PRIMARY KEY ("id"),
        CONSTRAINT "File_eventBookingId_fkey" FOREIGN KEY ("eventBookingId")
          REFERENCES "EventBooking"("id") ON DELETE SET NULL ON UPDATE CASCADE
      );
      CREATE UNIQUE INDEX "File_gcsPath_key" ON "File"("gcsPath");
      CREATE TABLE "ServiceCategory" (
        "id" TEXT NOT NULL,
        CONSTRAINT "ServiceCategory_pkey" PRIMARY KEY ("id")
      );
      INSERT INTO "EventBooking" ("id") VALUES ('event');
      INSERT INTO "ServiceCategory" ("id") VALUES ('lighting'), ('sound');
    `);
    await runMigration("20270101090000_add_service_grades");
    await client.query(`
      INSERT INTO "ServiceGrade" ("id", "name", "updatedAt") VALUES ('a', 'A', now()), ('b', 'B', now());
      INSERT INTO "ServiceCategoryGrade" ("id", "serviceCategoryId", "serviceGradeId", "updatedAt")
      VALUES
        ('lighting-a', 'lighting', 'a', now()),
        ('lighting-b', 'lighting', 'b', now()),
        ('sound-a', 'sound', 'a', now());
    `);
    await insertFile("event-file", "event");
    await insertFile("loose-file", null);
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${scratchSchema} CASCADE`);
  });

  after(async () => {
    await client.end();
  });

  it("keeps the event and every other value of existing files, and adds no packages", async () => {
    const filesBefore = await readFiles();

    await addPackages();

    assert.deepEqual(
      await readFiles(),
      filesBefore.map((file) => ({ ...file, servicePackageId: null, sizeInBytes: null })),
    );
    assert.deepEqual(await readPackages(), []);
  });

  it("accepts a file as the previous server version inserts it", async () => {
    await addPackages();
    await insertFile("new-file", "event");

    const added = (await readFiles()).find(({ id }) => id === "new-file");

    assert.deepEqual(
      [added.eventBookingId, added.servicePackageId, added.sizeInBytes],
      ["event", null, null],
    );
  });

  it("refuses a package that breaks a rule", async () => {
    await addPackages();
    await insertPackage();
    const packagesBefore = await readPackages();
    const other = { id: "other", name: "Silver", serviceGradeId: "b" };

    for (const [title, changes, constraint] of [
      [
        "a grade that the category doesn't have",
        { ...other, serviceCategoryId: "sound" },
        "ServicePackage_serviceCategoryId_serviceGradeId_fkey",
      ],
      [
        "a second package for a category and grade",
        { ...other, serviceGradeId: "a" },
        "ServicePackage_serviceCategoryId_serviceGradeId_key",
      ],
      [
        "a name that differs only in capitals",
        { ...other, name: "gOLD" },
        "ServicePackage_serviceCategoryId_name_lower_key",
      ],
      ["a negative vendor price", { ...other, vendorPrice: "-0.01" }, "ServicePackage_vendorPrice_check"],
      ["a negative customer price", { ...other, customerPrice: "-0.01" }, "ServicePackage_customerPrice_check"],
    ] as const) {
      await assert.rejects(insertPackage(changes), { constraint }, title);
      assert.deepEqual(await readPackages(), packagesBefore, title);
    }
  });

  it("accepts the same name in another category, and prices from 0 to 99999999.99", async () => {
    await addPackages();
    await insertPackage({ vendorPrice: "0", customerPrice: "99999999.99" });
    await insertPackage({ id: "sound-gold", serviceCategoryId: "sound" });

    assert.deepEqual(
      (await readPackages()).map(({ id, name, vendorPrice, customerPrice }) => [id, name, vendorPrice, customerPrice]),
      [
        ["gold", "Gold", "0.00", "99999999.99"],
        ["sound-gold", "Gold", "100.00", "150.50"],
      ],
    );
  });

  it("keeps a category's grade while a package uses it, and a package while it has files", async () => {
    await addPackages();
    await insertPackage();
    await client.query(`UPDATE "File" SET "servicePackageId" = 'gold' WHERE "id" = 'loose-file'`);

    for (const [statement, constraint] of [
      [
        `DELETE FROM "ServiceCategoryGrade" WHERE "id" = 'lighting-a'`,
        "ServicePackage_serviceCategoryId_serviceGradeId_fkey",
      ],
      [
        `UPDATE "ServiceCategoryGrade" SET "serviceCategoryId" = 'sound', "serviceGradeId" = 'b'
         WHERE "id" = 'lighting-a'`,
        "ServicePackage_serviceCategoryId_serviceGradeId_fkey",
      ],
      [`DELETE FROM "ServicePackage"`, "File_servicePackageId_fkey"],
    ] as const) {
      await assert.rejects(client.query(statement), { constraint }, statement);
    }
  });
});

describe("a service package", () => {
  it("is enabled and has no comments unless they are given, and keeps its files", async () => {
    await prisma.serviceCategory.create({
      data: {
        id: "lighting",
        name: "Lighting",
        grades: { create: { serviceGrade: { create: { id: "a", name: "A" } } } },
      },
    });

    const { id } = await prisma.servicePackage.create({
      data: {
        name: "Gold",
        serviceCategoryId: "lighting",
        serviceGradeId: "a",
        vendorPrice: "100000.5",
        customerPrice: "120000",
        files: { create: { gcsPath: "packages/gold.pdf", extension: "pdf", sizeInBytes: 10 * 1024 * 1024 } },
      },
    });
    const stored = await prisma.servicePackage.findUniqueOrThrow({ where: { id }, include: { files: true } });

    assert.deepEqual(
      [stored.enabled, stored.comments, stored.vendorPrice.toFixed(2), stored.customerPrice.toFixed(2)],
      [true, null, "100000.50", "120000.00"],
    );
    assert.deepEqual(
      stored.files.map(({ gcsPath, sizeInBytes }) => [gcsPath, sizeInBytes]),
      [["packages/gold.pdf", 10_485_760]],
    );
  });
});
