import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";

import pg from "pg";

import { databaseConfig } from "../src/config/database.js";

const migrationUrl = new URL(
  "../prisma/migrations/20261231090000_add_payment_kinds/migration.sql",
  import.meta.url,
);
const scratchSchema = "payment_migration_test";
const client = new pg.Client({ connectionString: databaseConfig.connectionUrl });

const runMigration = async () => {
  // Without parameters, all the statements go as one query and one transaction, as Prisma sends them.
  await client.query(await readFile(migrationUrl, "utf8"));
};

type ServiceInput = { id: string; customerPaid?: string; commissionPaid?: string; payments?: string[] };

// The payments get the ids "<service>-1", "<service>-2" and so on.
const insertService = async ({ id, customerPaid, commissionPaid, payments = [] }: ServiceInput) => {
  await client.query(
    `INSERT INTO "Service" ("id", "updatedAt", "customerPaidAmount", "commissionPaidAmount")
     VALUES ($1, '2026-06-01T10:00:00', $2, $3)`,
    [id, customerPaid, commissionPaid],
  );

  for (const [index, amount] of payments.entries()) {
    await insertPayment(`${id}-${index + 1}`, id, amount);
  }
};

// The columns that the previous server version fills in.
const insertPayment = async (id: string, serviceId: string, amount: string) => {
  await client.query(
    `INSERT INTO "Payment" ("id", "updatedAt", "mode", "amount", "date", "serviceId", "paymentProofFileId")
     VALUES ($1, '2026-06-01T10:00:00', 'CASH', $2, '2026-06-01', $3, NULL)`,
    [id, amount, serviceId],
  );
};

const readTable = async (table: string) =>
  (await client.query(`SELECT * FROM "${table}" ORDER BY "id" COLLATE "C"`)).rows;

// From payment id to kind.
const readKinds = async () =>
  Object.fromEntries((await readTable("Payment")).map(({ id, kind }) => [id, kind]));

describe("the payment kinds migration", () => {
  before(async () => {
    assert.equal(process.env.NODE_ENV, "test", "Refusing to create a scratch schema outside NODE_ENV=test.");
    await client.connect();
  });

  beforeEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${scratchSchema} CASCADE`);
    await client.query(`CREATE SCHEMA ${scratchSchema}`);
    await client.query(`SET search_path TO ${scratchSchema}`);
    await client.query(`
      CREATE TYPE "PaymentMode" AS ENUM ('CASH', 'BANK_TRANSFER', 'UPI');
      CREATE TABLE "Service" (
        "id" TEXT NOT NULL,
        "updatedAt" TIMESTAMP(3) NOT NULL,
        "customerPaidAmount" DECIMAL(10,2),
        "commissionPaidAmount" DECIMAL(10,2),
        CONSTRAINT "Service_pkey" PRIMARY KEY ("id")
      );
      CREATE TABLE "Payment" (
        "id" TEXT NOT NULL,
        "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
        "updatedAt" TIMESTAMP(3) NOT NULL,
        "mode" "PaymentMode" NOT NULL,
        "amount" DECIMAL(10,2) NOT NULL,
        "date" DATE NOT NULL,
        "serviceId" TEXT NOT NULL,
        "paymentProofFileId" TEXT,
        CONSTRAINT "Payment_pkey" PRIMARY KEY ("id"),
        CONSTRAINT "Payment_serviceId_fkey" FOREIGN KEY ("serviceId")
          REFERENCES "Service"("id") ON DELETE CASCADE ON UPDATE CASCADE
      );
    `);
  });

  afterEach(async () => {
    await client.query(`DROP SCHEMA IF EXISTS ${scratchSchema} CASCADE`);
  });

  after(async () => {
    await client.end();
  });

  it("marks payments as customer payments where no commission was paid", async () => {
    await insertService({ id: "service", customerPaid: "300", payments: ["100", "200"] });
    const paymentsBefore = await readTable("Payment");

    await runMigration();

    assert.deepEqual(
      await readTable("Payment"),
      paymentsBefore.map((payment) => ({ ...payment, kind: "CUSTOMER", requestId: null })),
    );
  });

  it("leaves payments unsorted where commission was paid", async () => {
    await insertService({ id: "paid", commissionPaid: "200", payments: ["100", "200"] });
    await insertService({ id: "zero", commissionPaid: "0", payments: ["100", "200"] });

    await runMigration();

    assert.deepEqual(await readKinds(), {
      "paid-1": "UNSORTED",
      "paid-2": "UNSORTED",
      "zero-1": "UNSORTED",
      "zero-2": "UNSORTED",
    });
  });

  it("changes no total", async () => {
    await insertService({ id: "no-totals", payments: ["100"] });
    await insertService({ id: "typed-total", customerPaid: "50", payments: ["100"] });
    await insertService({ id: "commission", customerPaid: "300", commissionPaid: "200", payments: ["100", "200"] });
    await insertService({ id: "zero-commission", customerPaid: "0", commissionPaid: "0", payments: ["100"] });
    await insertService({ id: "no-payments", customerPaid: "100", commissionPaid: "50" });
    const servicesBefore = await readTable("Service");

    await runMigration();

    assert.deepEqual(await readTable("Service"), servicesBefore);
  });

  it("accepts a payment from the previous server version", async () => {
    await insertService({ id: "service" });
    await runMigration();

    await insertPayment("first", "service", "100");
    await insertPayment("second", "service", "100");

    assert.deepEqual(await readKinds(), { first: "UNSORTED", second: "UNSORTED" });
  });

  it("refuses a second payment with the same request id", async () => {
    await insertService({ id: "service", payments: ["100", "100"] });
    await runMigration();
    await client.query(`UPDATE "Payment" SET "requestId" = 'request' WHERE "id" = 'service-1'`);

    await assert.rejects(client.query(`UPDATE "Payment" SET "requestId" = 'request' WHERE "id" = 'service-2'`), {
      code: "23505",
      constraint: "Payment_requestId_key",
    });
  });
});
