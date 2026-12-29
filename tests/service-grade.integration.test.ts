import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import pg from "pg";

import { databaseConfig } from "../src/config/database.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  authenticateAs,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
} from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

const send = (
  method: "get" | "head" | "post" | "put" | "patch" | "delete",
  url: string,
  accessToken: string,
  body?: object,
) => api[method](url).set("Authorization", `Bearer ${accessToken}`).send(body);

const readGrades = () => prisma.serviceGrade.findMany({ orderBy: { id: "asc" } });

const conflictBody = { error: "A service grade with this name already exists." };

describe("the service grades migration", () => {
  const migrationUrl = new URL(
    "../prisma/migrations/20270101090000_add_service_grades/migration.sql",
    import.meta.url,
  );
  const scratchSchema = "service_grade_migration_test";
  const client = new pg.Client({ connectionString: databaseConfig.connectionUrl });

  const runMigration = async () => {
    // Without parameters, all the statements go as one query and one transaction, as Prisma sends them.
    await client.query(await readFile(migrationUrl, "utf8"));
  };

  const readTable = async (table: string) =>
    (await client.query(`SELECT * FROM "${table}" ORDER BY "id" COLLATE "C"`)).rows;

  // The columns that the previous server version fills in.
  const insertCategory = async (id: string, name: string, enabled = true) => {
    await client.query(
      `INSERT INTO "ServiceCategory" ("id", "name", "enabled", "createdAt", "updatedAt")
       VALUES ($1, $2, $3, '2026-06-01T10:00:00', '2026-06-01T10:00:00')`,
      [id, name, enabled],
    );
  };

  const insertVendorAssignment = async (id: string, serviceCategoryId: string) => {
    await client.query(
      `INSERT INTO "VendorAssignment" ("id", "userId", "serviceCategoryId", "createdAt")
       VALUES ($1, 'vendor', $2, '2026-06-01T10:00:00')`,
      [id, serviceCategoryId],
    );
  };

  before(async () => {
    assert.equal(process.env.NODE_ENV, "test", "Refusing to create a scratch schema outside NODE_ENV=test.");
    await client.connect();
  });

  beforeEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${scratchSchema} CASCADE`);
    await client.query(`CREATE SCHEMA ${scratchSchema}`);
    await client.query(`SET search_path TO ${scratchSchema}`);
    await client.query(`
      CREATE TABLE "User" (
        "id" TEXT NOT NULL,
        CONSTRAINT "User_pkey" PRIMARY KEY ("id")
      );
      CREATE TABLE "ServiceCategory" (
        "id" TEXT NOT NULL,
        "name" TEXT NOT NULL,
        "enabled" BOOLEAN NOT NULL DEFAULT true,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL,
        CONSTRAINT "ServiceCategory_pkey" PRIMARY KEY ("id")
      );
      CREATE UNIQUE INDEX "ServiceCategory_name_lower_key" ON "ServiceCategory"(lower("name"));
      CREATE TABLE "VendorAssignment" (
        "id" TEXT NOT NULL,
        "userId" TEXT NOT NULL,
        "serviceCategoryId" TEXT NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        CONSTRAINT "VendorAssignment_pkey" PRIMARY KEY ("id"),
        CONSTRAINT "VendorAssignment_userId_fkey" FOREIGN KEY ("userId")
          REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE,
        CONSTRAINT "VendorAssignment_serviceCategoryId_fkey" FOREIGN KEY ("serviceCategoryId")
          REFERENCES "ServiceCategory"("id") ON DELETE RESTRICT ON UPDATE CASCADE
      );
      INSERT INTO "User" ("id") VALUES ('vendor');
    `);
    await insertCategory("lighting", "Lighting");
    await insertCategory("sound", "Sound", false);
    await insertVendorAssignment("lighting-vendor", "lighting");
    await insertVendorAssignment("sound-vendor", "sound");
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${scratchSchema} CASCADE`);
  });

  after(async () => {
    await client.end();
  });

  it("leaves categories and vendor assignments as they are, and adds no grades", async () => {
    const readBoth = async () => [await readTable("ServiceCategory"), await readTable("VendorAssignment")];
    const rowsBefore = await readBoth();

    await runMigration();

    assert.deepEqual(await readBoth(), rowsBefore);
    assert.deepEqual(await readTable("ServiceGrade"), []);
    assert.deepEqual(await readTable("ServiceCategoryGrade"), []);
  });

  it("accepts a category and a vendor assignment from the previous server version", async () => {
    await runMigration();

    await insertCategory("flowers", "Flowers");
    await insertVendorAssignment("flowers-vendor", "flowers");

    assert.equal((await readTable("ServiceCategory")).length, 3);
    assert.equal((await readTable("VendorAssignment")).length, 3);
  });
});

describe("access to the service grades API", () => {
  const deniedBody = { error: "You are not authorized to perform this action." };

  it("needs a token", async () => {
    assert.equal((await api.get("/service-grades")).status, 401);
    assert.equal((await api.post("/service-grades").send({ name: "A" })).status, 401);
    assert.equal(await prisma.serviceGrade.count(), 0);
  });

  for (const role of ["ADMIN", "MANAGER", "VIEWER"] as const) {
    it(`lets the role ${role} read${role === "ADMIN" ? " and add grades" : ", but not add grades"}`, async () => {
      const accessToken = await authenticateAs(role);

      assert.equal((await send("get", "/service-grades", accessToken)).status, 200);
      assert.equal((await send("head", "/service-grades", accessToken)).status, 200);

      const response = await send("post", "/service-grades", accessToken, { name: "A" });

      if (role === "ADMIN") {
        assert.equal(response.status, 201, response.text);
      } else {
        assert.equal(response.status, 403);
        assert.deepEqual(response.body, deniedBody);
      }

      assert.equal(await prisma.serviceGrade.count(), role === "ADMIN" ? 1 : 0);
    });
  }

  it("is denied to a Vendor and to a user without a role", async () => {
    const vendorToken = await authenticateAs();
    const { user } = (await send("get", "/auth/me", vendorToken)).body;
    await prisma.vendorAssignment.create({
      data: { user: { connect: { id: user.id } }, serviceCategory: { create: { name: "Lighting" } } },
    });

    for (const accessToken of [vendorToken, await authenticateAs()]) {
      for (const [method, body] of [["get"], ["post", { name: "A" }], ["post", {}]] as const) {
        const response = await send(method, "/service-grades", accessToken, body);

        assert.equal(response.status, 403, method);
        assert.deepEqual(response.body, deniedBody);
      }
    }

    assert.equal(await prisma.serviceGrade.count(), 0);
  });

  it("has no way to change or delete a grade", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const { id } = await prisma.serviceGrade.create({ data: { name: "A" } });
    const before = await readGrades();

    for (const [method, url] of [
      ["delete", `/service-grades/${id}`],
      ["put", `/service-grades/${id}`],
      ["patch", `/service-grades/${id}`],
      ["patch", "/service-grades"],
    ] as const) {
      assert.equal((await send(method, url, accessToken, { name: "B" })).status, 404, `${method} ${url}`);
    }

    assert.deepEqual(await readGrades(), before);
  });
});

describe("GET /service-grades", () => {
  it("lists every grade by name, ignoring capitals and without pages", async () => {
    const accessToken = await authenticateAs("ADMIN");

    assert.deepEqual((await send("get", "/service-grades", accessToken)).body, { serviceGrades: [] });

    const others = Array.from({ length: 120 }, (_, index) => `Z ${String(index).padStart(3, "0")}`);
    await prisma.serviceGrade.createMany({ data: ["b", "C", "A", ...others].map((name) => ({ name })) });

    const response = await send("get", "/service-grades", accessToken);

    assert.equal(response.status, 200);
    assert.deepEqual(Object.keys(response.body), ["serviceGrades"]);
    assert.deepEqual(
      response.body.serviceGrades.map(({ name }: { name: string }) => name),
      ["A", "b", "C", ...others],
    );
    assert.deepEqual(Object.keys(response.body.serviceGrades[0]).sort(), ["createdAt", "id", "name", "updatedAt"]);
  });
});

describe("POST /service-grades", () => {
  it("creates a grade with a trimmed name", async () => {
    const accessToken = await authenticateAs("ADMIN");
    const response = await send("post", "/service-grades", accessToken, { name: "  A  " });

    assert.equal(response.status, 201);
    assert.deepEqual(Object.keys(response.body), ["serviceGrade"]);

    const { id, createdAt, updatedAt, ...rest } = response.body.serviceGrade;

    assert.deepEqual(rest, { name: "A" });
    assert.deepEqual(await readGrades(), [
      { id, name: "A", createdAt: new Date(createdAt), updatedAt: new Date(updatedAt) },
    ]);
  });

  it("rejects an invalid name", async () => {
    const accessToken = await authenticateAs("ADMIN");

    for (const [name, error] of [
      [undefined, "Service grade name must be a string."],
      [7, "Service grade name must be a string."],
      [" \u200b ", "Service grade name is required."],
      ["x".repeat(81), "Service grade name must be 80 characters or fewer."],
      ["A\0", "Service grade name must not contain control characters."],
    ] as const) {
      const response = await send("post", "/service-grades", accessToken, { name });

      assert.equal(response.status, 400, error);
      assert.deepEqual(response.body, { error });
    }

    assert.equal(await prisma.serviceGrade.count(), 0);
  });

  it("refuses a name that is already used, in any case", async () => {
    const accessToken = await authenticateAs("ADMIN");

    assert.equal((await send("post", "/service-grades", accessToken, { name: "A" })).status, 201);

    for (const name of ["A", "a", " a "]) {
      const response = await send("post", "/service-grades", accessToken, { name });

      assert.equal(response.status, 409, name);
      assert.deepEqual(response.body, conflictBody);
    }

    assert.equal(await prisma.serviceGrade.count(), 1);
  });

  it("creates one grade when two requests add the same name at once", async () => {
    const accessToken = await authenticateAs("ADMIN");
    let pendingResponses: Promise<Array<Awaited<ReturnType<typeof send>>>> | undefined;

    // Holds the table until both requests are waiting, so that neither finishes before the other starts.
    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$executeRaw`LOCK TABLE "ServiceGrade" IN SHARE MODE`;
      pendingResponses = Promise.all(["A", "a"].map((name) => send("post", "/service-grades", accessToken, { name })));
      await waitForBlockedStatement('INSERT INTO "public"."ServiceGrade"', 2);
    });

    const [created, refused] = (await pendingResponses!).sort((first, second) => first.status - second.status);

    assert.equal(created!.status, 201, created!.text);
    assert.equal(refused!.status, 409, refused!.text);
    assert.deepEqual(refused!.body, conflictBody);
    assert.equal(await prisma.serviceGrade.count(), 1);
  });
});
