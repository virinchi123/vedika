import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, type TestContext } from "node:test";

import { HttpError } from "../src/auth/http-error.js";
import { databaseConfig } from "../src/config/database.js";
import type { PaymentKind, PaymentMode } from "../src/generated/prisma/enums.js";
import { prisma } from "../src/lib/prisma.js";
import {
  applyPaymentDecisions,
  buildPaymentReview,
  type PaymentDecisions,
} from "../src/payment/payment-review.js";
import { setupIntegrationTestLifecycle, waitForBlockedStatement } from "./integration-test-utils.js";

setupIntegrationTestLifecycle();

type TestPayment = {
  amount: string;
  kind?: PaymentKind;
  date?: string;
  mode?: PaymentMode;
  removed?: boolean;
};

const createService = async ({
  id,
  customerName = "Test Customer",
  bookingStart = "2026-04-20T10:00:00.000Z",
  customerPaid = null,
  commissionPaid = null,
  payments = [],
}: {
  id?: string;
  customerName?: string;
  bookingStart?: string;
  customerPaid?: string | null;
  commissionPaid?: string | null;
  payments?: TestPayment[];
} = {}) => {
  const start = new Date(bookingStart);
  const service = await prisma.service.create({
    data: {
      id,
      customerPaidAmount: customerPaid,
      commissionPaidAmount: commissionPaid,
      serviceProvider: { create: { name: `Vendor ${crypto.randomUUID()}`, commissionRate: 10 } },
      eventBooking: {
        create: {
          mode: "PHONE_IN",
          eventStatus: { create: { name: `Status ${crypto.randomUUID()}` } },
          eventType: { create: { name: `Type ${crypto.randomUUID()}` } },
          bookingStart: start,
          bookingEnd: new Date(start.getTime() + 2 * 60 * 60 * 1_000),
          customerName,
          phoneNumber1: "9876543210",
        },
      },
    },
    include: { serviceProvider: true },
  });
  const paymentIds: string[] = [];

  for (const [index, payment] of payments.entries()) {
    const { amount, kind = "CUSTOMER", date = "2026-04-12", mode = "UPI", removed = false } = payment;
    const { id: paymentId } = await prisma.payment.create({
      data: {
        serviceId: service.id,
        amount,
        kind,
        date: new Date(date),
        mode,
        removedAt: removed ? new Date() : null,
        // The report sorts by this. Two payments saved in the same millisecond would come in any order.
        createdAt: new Date(Date.UTC(2026, 3, 12, 0, 0, index)),
      },
    });
    paymentIds.push(paymentId);
  }

  return { serviceId: service.id, vendorName: service.serviceProvider.name, paymentIds };
};

const readRecords = async () => ({
  payments: await prisma.payment.findMany({ orderBy: { id: "asc" } }),
  services: await prisma.service.findMany({ orderBy: { id: "asc" } }),
});

const readTotals = async (id: string) => {
  const service = await prisma.service.findUniqueOrThrow({ where: { id } });

  return [service.customerPaidAmount?.toFixed(2) ?? null, service.commissionPaidAmount?.toFixed(2) ?? null];
};

const decide = (decisions: Partial<PaymentDecisions>): PaymentDecisions => ({
  customer: [],
  commission: [],
  remove: [],
  totals: [],
  ...decisions,
});

const assertRefused = async (decisions: PaymentDecisions, message: string): Promise<void> => {
  const before = await readRecords();

  for (const dryRun of [true, false]) {
    await assert.rejects(applyPaymentDecisions(decisions, { dryRun }), (error: unknown) => {
      assert.ok(error instanceof HttpError, String(error));
      assert.equal(error.message, message);
      return true;
    });
  }

  assert.deepEqual(await readRecords(), before);
};

describe("buildPaymentReview", () => {
  it("reports what needs a look and leaves out the rest", async () => {
    const unsorted = await createService({
      customerPaid: "100.00",
      commissionPaid: "0.00",
      payments: [{ amount: "100.00", kind: "UNSORTED" }],
    });
    const wrongTotal = await createService({
      // In India this is already the 22nd.
      bookingStart: "2026-04-21T20:00:00.000Z",
      customerPaid: "150.00",
      commissionPaid: "20.00",
      payments: [
        { amount: "100.10", date: "2026-04-12" },
        { amount: "0.20", date: "2026-04-13", mode: "CASH" },
        { amount: "20.00", date: "2026-04-14", kind: "COMMISSION" },
      ],
    });
    const twice = await createService({
      bookingStart: "2026-04-23T10:00:00.000Z",
      customerPaid: "1800.00",
      payments: [{ amount: "900.00" }, { amount: "900.00" }],
    });
    // In order: totals that match, similar payments, and nothing paid at all.
    await createService({
      customerPaid: "300.30",
      commissionPaid: "100.10",
      payments: [
        { amount: "100.10", date: "2026-04-12" },
        { amount: "100.10", date: "2026-04-13" },
        { amount: "100.10", date: "2026-04-13", mode: "CASH" },
        { amount: "100.10", date: "2026-04-14", kind: "COMMISSION" },
      ],
    });
    await createService();
    await createService({ customerPaid: "0.00", commissionPaid: "0.00" });

    const review = await buildPaymentReview();

    assert.deepEqual(
      review.map(({ serviceId }) => serviceId),
      [unsorted.serviceId, wrongTotal.serviceId, twice.serviceId],
    );
    assert.deepEqual(review[1], {
      serviceId: wrongTotal.serviceId,
      customerName: "Test Customer",
      eventDate: "2026-04-22",
      vendorName: wrongTotal.vendorName,
      customerPaid: "150.00",
      commissionPaid: "20.00",
      paymentSums: { CUSTOMER: "100.30", COMMISSION: "20.00", UNSORTED: "0.00" },
      payments: [
        { id: wrongTotal.paymentIds[0], date: "2026-04-12", mode: "UPI", amount: "100.10", kind: "CUSTOMER" },
        { id: wrongTotal.paymentIds[1], date: "2026-04-13", mode: "CASH", amount: "0.20", kind: "CUSTOMER" },
        { id: wrongTotal.paymentIds[2], date: "2026-04-14", mode: "UPI", amount: "20.00", kind: "COMMISSION" },
      ],
    });
  });

  it("reports a total without payments, a payment without a total, and a wrong commission total", async () => {
    const services = [
      await createService({ bookingStart: "2026-04-20T10:00:00.000Z", customerPaid: "100.00" }),
      await createService({ bookingStart: "2026-04-21T10:00:00.000Z", payments: [{ amount: "100.00" }] }),
      await createService({
        bookingStart: "2026-04-22T10:00:00.000Z",
        commissionPaid: "0.00",
        payments: [{ amount: "100.00", kind: "COMMISSION" }],
      }),
    ];

    assert.deepEqual(
      (await buildPaymentReview()).map(({ serviceId }) => serviceId),
      services.map(({ serviceId }) => serviceId),
    );
  });

  it("leaves out removed payments", async () => {
    await createService({
      customerPaid: "900.00",
      payments: [{ amount: "900.00" }, { amount: "900.00", removed: true }],
    });

    assert.deepEqual(await buildPaymentReview(), []);
  });

  it("reads totals and payments from the same moment", async () => {
    const { serviceId } = await createService({ customerPaid: "100.00" });
    let review: ReturnType<typeof buildPaymentReview> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$executeRaw`LOCK TABLE "Payment" IN ACCESS EXCLUSIVE MODE`;
      review = buildPaymentReview();
      // Its totals may be read already. Its payments can't be.
      await waitForBlockedStatement("SELECT");
      await transactionClient.payment.create({
        data: { serviceId, amount: "50.00", kind: "CUSTOMER", date: new Date("2026-04-12"), mode: "UPI" },
      });
      await transactionClient.service.update({ where: { id: serviceId }, data: { customerPaidAmount: "150.00" } });
    });

    const [service] = await review!;

    assert.equal(service?.customerPaid, "100.00");
    assert.deepEqual(service?.payments, []);
  });
});

describe("applyPaymentDecisions", () => {
  it("sorts payments without changing a total", async () => {
    const { serviceId, paymentIds } = await createService({
      customerPaid: "1200.00",
      commissionPaid: "200.00",
      payments: [
        { amount: "1000.00", kind: "UNSORTED" },
        { amount: "200.00", kind: "UNSORTED" },
        { amount: "300.00", kind: "UNSORTED" },
      ],
    });
    const [customerId, commissionId, undecidedId] = paymentIds as [string, string, string];

    const changes = await applyPaymentDecisions(decide({ customer: [customerId], commission: [commissionId] }), {
      dryRun: false,
    });

    assert.deepEqual(changes, [
      `Payment ${customerId} of service ${serviceId}, 1000.00: sorted as CUSTOMER`,
      `Payment ${commissionId} of service ${serviceId}, 200.00: sorted as COMMISSION`,
    ]);
    const payments = await prisma.payment.findMany();
    assert.deepEqual(
      new Map(payments.map(({ id, kind }) => [id, kind])),
      new Map([
        [customerId, "CUSTOMER"],
        [commissionId, "COMMISSION"],
        [undecidedId, "UNSORTED"],
      ]),
    );
    assert.ok(payments.every(({ removedAt }) => removedAt === null));
    assert.deepEqual(await readTotals(serviceId), ["1200.00", "200.00"]);
  });

  it("corrects a total only while it still has the value in the report", async () => {
    const first = await createService({ customerPaid: "1200.00", commissionPaid: "200.00" });
    const second = await createService({ payments: [{ amount: "50.00", kind: "UNSORTED" }] });
    const secondDecision = { serviceId: second.serviceId, commissionPaid: { was: null, correct: "50" } };
    const firstDecision = { serviceId: first.serviceId, customerPaid: { was: "1200", correct: "1000.5" } };

    for (const [was, shown] of [["1200.01", "1200.01"], [null, "empty"]] as const) {
      await assertRefused(
        decide({
          commission: second.paymentIds,
          totals: [secondDecision, { serviceId: first.serviceId, customerPaid: { was, correct: "1000.00" } }],
        }),
        `Service ${first.serviceId}: customerPaid is 1200.00 now, not ${shown}. Run the report again.`,
      );
    }
    await assertRefused(
      decide({ totals: [{ serviceId: second.serviceId, customerPaid: { was: "0", correct: "1.00" } }] }),
      `Service ${second.serviceId}: customerPaid is empty now, not 0.00. Run the report again.`,
    );

    const changes = await applyPaymentDecisions(
      decide({ commission: second.paymentIds, totals: [secondDecision, firstDecision] }),
      { dryRun: false },
    );

    assert.deepEqual(changes, [
      `Payment ${second.paymentIds[0]} of service ${second.serviceId}, 50.00: sorted as COMMISSION`,
      `Service ${second.serviceId}: commissionPaid from empty to 50.00`,
      `Service ${first.serviceId}: customerPaid from 1200.00 to 1000.50`,
    ]);
    assert.deepEqual(await readTotals(first.serviceId), ["1000.50", "200.00"]);
    assert.deepEqual(await readTotals(second.serviceId), [null, "50.00"]);
  });

  it("corrects both totals of one service", async () => {
    const { serviceId } = await createService({ customerPaid: "1200.00", commissionPaid: "0.00" });

    await applyPaymentDecisions(
      decide({
        totals: [
          {
            serviceId,
            customerPaid: { was: "1200.00", correct: "0.00" },
            commissionPaid: { was: "0.00", correct: "200.00" },
          },
        ],
      }),
      { dryRun: false },
    );

    assert.deepEqual(await readTotals(serviceId), ["0.00", "200.00"]);
  });

  it("refuses to sort a payment that is sorted already", async () => {
    const { paymentIds } = await createService({
      payments: [
        { amount: "100.00", kind: "UNSORTED" },
        { amount: "200.00", kind: "CUSTOMER" },
        { amount: "300.00", kind: "UNSORTED", removed: true },
      ],
    });
    const [unsortedId, sortedId, removedId] = paymentIds as [string, string, string];
    const unknownId = crypto.randomUUID();

    for (const list of ["customer", "commission"] as const) {
      await assertRefused(decide({ [list]: [unsortedId, sortedId] }), `Payment ${sortedId} is sorted already.`);
    }
    for (const list of ["customer", "commission", "remove"] as const) {
      await assertRefused(decide({ customer: [unsortedId], [list]: [unknownId] }), `Payment ${unknownId} doesn't exist.`);
      await assertRefused(decide({ [list]: [removedId] }), `Payment ${removedId} is removed already.`);
    }
    await assertRefused(
      decide({ customer: [unsortedId], totals: [{ serviceId: unknownId, customerPaid: { was: null, correct: "1" } }] }),
      `Service ${unknownId} doesn't exist.`,
    );
  });

  it("takes a payment out without changing a total", async () => {
    const { serviceId, paymentIds } = await createService({
      customerPaid: "1800.00",
      commissionPaid: "100.00",
      payments: [
        { amount: "900.00", kind: "CUSTOMER" },
        { amount: "100.00", kind: "COMMISSION" },
        { amount: "50.00", kind: "UNSORTED" },
        { amount: "900.00", kind: "CUSTOMER" },
      ],
    });
    const removedIds = paymentIds.slice(0, 3);
    const totals = [
      {
        serviceId,
        customerPaid: { was: "1800.00", correct: "1800.00" },
        commissionPaid: { was: "100.00", correct: "100.00" },
      },
    ];

    const changes = await applyPaymentDecisions(decide({ remove: removedIds, totals }), { dryRun: false });

    assert.deepEqual(changes, [
      `Payment ${paymentIds[0]} of service ${serviceId}, 900.00: removed`,
      `Payment ${paymentIds[1]} of service ${serviceId}, 100.00: removed`,
      `Payment ${paymentIds[2]} of service ${serviceId}, 50.00: removed`,
      `Service ${serviceId}: customerPaid from 1800.00 to 1800.00`,
      `Service ${serviceId}: commissionPaid from 100.00 to 100.00`,
    ]);
    const payments = await prisma.payment.findMany();
    assert.deepEqual(
      new Set(payments.filter(({ removedAt }) => removedAt !== null).map(({ id }) => id)),
      new Set(removedIds),
    );
    assert.equal(payments.find(({ id }) => id === paymentIds[2])?.kind, "UNSORTED");
    assert.deepEqual(await readTotals(serviceId), ["1800.00", "100.00"]);
  });

  for (const [kind, total, otherTotal] of [
    ["CUSTOMER", "customerPaid", "commissionPaid"],
    ["COMMISSION", "commissionPaid", "customerPaid"],
  ] as const) {
    it(`takes a ${kind} payment out only together with a decision about its total`, async () => {
      const paid = { customerPaid: "900.00", commissionPaid: "900.00" };
      const { serviceId, paymentIds } = await createService({ ...paid, payments: [{ amount: "900.00", kind }] });
      const other = await createService({ ...paid, bookingStart: "2026-04-21T10:00:00.000Z" });
      const correction = { was: "900.00", correct: "0.00" };
      const message = `Payment ${paymentIds[0]} is in remove, so totals must have ${total} for its service.`;

      await assertRefused(decide({ remove: paymentIds }), message);
      await assertRefused(
        decide({ remove: paymentIds, totals: [{ serviceId, [otherTotal]: correction }] }),
        message,
      );
      await assertRefused(
        decide({ remove: paymentIds, totals: [{ serviceId: other.serviceId, [total]: correction }] }),
        message,
      );

      const totals = [{ serviceId, [total]: correction }];
      assert.equal((await applyPaymentDecisions(decide({ remove: paymentIds, totals }), { dryRun: false })).length, 2);
    });
  }

  it("takes an UNSORTED payment out only together with a decision about a total of its service", async () => {
    for (const total of ["customerPaid", "commissionPaid"]) {
      const { serviceId, paymentIds } = await createService({ payments: [{ amount: "50.00", kind: "UNSORTED" }] });
      const totals = [{ serviceId, [total]: { was: null, correct: "0.00" } }];

      await assertRefused(
        decide({ remove: paymentIds }),
        `Payment ${paymentIds[0]} is in remove, so totals must have customerPaid or commissionPaid for its service.`,
      );
      assert.equal((await applyPaymentDecisions(decide({ remove: paymentIds, totals }), { dryRun: false })).length, 2);
    }
  });

  it("refuses decisions that contradict each other or aren't filled in properly", async () => {
    const { serviceId, paymentIds } = await createService({ payments: [{ amount: "100.00", kind: "UNSORTED" }] });
    const paymentId = paymentIds[0]!;
    const total = { was: null, correct: "100.00" };
    const refuse = (decisions: unknown, message: string) => assertRefused(decisions as PaymentDecisions, message);

    for (const list of ["customer", "commission", "remove"]) {
      await refuse({ ...decide({ remove: [paymentId] }), [list]: [paymentId, paymentId] },
        `Payment ${paymentId} is listed more than once.`);
    }
    await refuse(decide({ customer: [paymentId], remove: [paymentId] }), `Payment ${paymentId} is listed more than once.`);
    await refuse(
      decide({ totals: [{ serviceId, customerPaid: total }, { serviceId, commissionPaid: total }] }),
      `Service ${serviceId} is listed more than once.`,
    );

    const keys = "The decisions must be an object with exactly customer, commission, remove and totals.";
    const { totals: _totals, ...withoutTotals } = decide({});
    for (const value of [null, [], "text", withoutTotals, { ...decide({}), Remove: [paymentId] }]) {
      await refuse(value, keys);
    }

    // A name pasted into the wrong place isn't repeated.
    await refuse({ ...decide({}), customer: [paymentId, "Test Customer"] }, "customer[1] isn't an id from the report.");
    await refuse({ ...decide({}), remove: paymentId }, "remove must be a list.");
    await refuse({ ...decide({}), totals: [{ serviceId: "Test Customer", customerPaid: total }] },
      "totals[0].serviceId isn't an id from the report.");
    for (const entry of [{ serviceId }, { serviceId, customerpaid: total }, { serviceId, customerPaid: total, extra: 1 }, null]) {
      await refuse({ ...decide({}), totals: [entry] },
        "totals[0] must have a serviceId, customerPaid or commissionPaid or both, and nothing else.");
    }
    for (const value of [null, { correct: "1.00" }, { was: null }, { ...total, extra: 1 }]) {
      await refuse({ ...decide({}), totals: [{ serviceId, customerPaid: value }] },
        "totals[0].customerPaid must have was and correct, and nothing else.");
    }
    for (const value of ["-1.00", "1.001", "1,000", "", 100, null, "100000000.00"]) {
      await refuse({ ...decide({}), totals: [{ serviceId, commissionPaid: { was: null, correct: value } }] },
        "totals[0].commissionPaid.correct must be an amount in quotes, such as \"1200.00\", of at most 99999999.99.");
    }
    await refuse({ ...decide({}), totals: [{ serviceId, customerPaid: { was: 0, correct: "1.00" } }] },
      "totals[0].customerPaid.was must be null or an amount in quotes, such as \"1200.00\", of at most 99999999.99.");
  });

  it("checks a total again after waiting for a payment that is being saved", async () => {
    const { serviceId } = await createService({ customerPaid: "100.00" });
    let result: Promise<unknown> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.service.update({ where: { id: serviceId }, data: { customerPaidAmount: "150.00" } });
      result = applyPaymentDecisions(
        decide({ totals: [{ serviceId, customerPaid: { was: "100.00", correct: "90.00" } }] }),
        { dryRun: false },
      ).catch((error: unknown) => error);
      await waitForBlockedStatement('SELECT "id", "customerPaidAmount"');
    });

    assert.match(String(await result), /customerPaid is 150\.00 now, not 100\.00\./);
    assert.deepEqual(await readTotals(serviceId), ["150.00", null]);
  });

  it("checks a payment again after waiting for someone who is removing it", async () => {
    const { serviceId, paymentIds } = await createService({
      customerPaid: "100.00",
      payments: [{ amount: "100.00", kind: "CUSTOMER" }],
    });
    let result: Promise<unknown> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.service.update({ where: { id: serviceId }, data: { customerPaidAmount: "0.00" } });
      await transactionClient.payment.updateMany({ data: { removedAt: new Date() } });
      result = applyPaymentDecisions(decide({ remove: paymentIds }), { dryRun: false }).catch(
        (error: unknown) => error,
      );
      await waitForBlockedStatement('SELECT "id", "customerPaidAmount"');
    });

    assert.match(String(await result), /is removed already\./);
  });

  it("locks services in the order of their ids", async () => {
    const [firstId, secondId] = ["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002"];
    // Stored and listed in the opposite order.
    await createService({ id: secondId });
    await createService({ id: firstId });
    let result: Promise<string[]> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$queryRaw`SELECT "id" FROM "Service" WHERE "id" = ${firstId} FOR UPDATE`;
      result = applyPaymentDecisions(
        decide({
          totals: [secondId, firstId].map((serviceId) => ({
            serviceId,
            customerPaid: { was: null, correct: "1.00" },
          })),
        }),
        { dryRun: false },
      );
      await waitForBlockedStatement('SELECT "id", "customerPaidAmount"');
      // Fails if the second service is locked already.
      await transactionClient.$queryRaw`SELECT "id" FROM "Service" WHERE "id" = ${secondId} FOR UPDATE NOWAIT`;
    });

    assert.equal((await result!).length, 2);
  });
});

describe("the review-payments command", () => {
  // Runs as in production, against this test's own database. Without --no-deprecation, stderr would also have a warning
  // about how Prisma's adapter reads relations in a transaction.
  const runCommand = (args: string[], environment: Record<string, string | undefined> = {}) =>
    spawnSync(process.execPath, ["--no-deprecation", "--import", "tsx", "src/commands/review-payments.ts", ...args], {
      cwd: new URL("..", import.meta.url),
      encoding: "utf8",
      timeout: 20_000,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        DATABASE_URL: databaseConfig.connectionUrl,
        JWT_SECRET: "unused-jwt-secret",
        ...environment,
      },
    });

  const createFolder = async (context: TestContext): Promise<string> => {
    const folder = await mkdtemp(join(tmpdir(), "payment-review-"));
    context.after(() => rm(folder, { recursive: true }));

    return folder;
  };

  const assertFails = (args: string[], message: RegExp, environment?: Record<string, string | undefined>) => {
    const { status, stdout, stderr } = runCommand(args, environment);

    assert.equal(status, 1);
    assert.equal(stdout, "");
    assert.match(stderr, message);
    assert.equal(stderr.trim().split("\n").length, 1, stderr);
  };

  it("writes the report and an empty decisions file, and prints no names", async (context) => {
    const folder = await createFolder(context);
    const { serviceId, vendorName, paymentIds } = await createService({
      customerName: 'Test "Quoted", Customer',
      commissionPaid: "0.00",
      payments: [{ amount: "100.00", kind: "UNSORTED" }, { amount: "250.50" }],
    });
    const typed = await createService({ bookingStart: "2026-04-21T10:00:00.000Z", customerPaid: "70.00" });

    const { status, stdout, stderr } = runCommand(["report", folder]);

    assert.equal(stderr, "");
    assert.equal(stdout, "Services that need a look: 2. Wrote payments.csv and decisions.json.\n");
    assert.equal(status, 0);
    assert.deepEqual((await readdir(folder)).sort(), ["decisions.json", "payments.csv"]);
    assert.deepEqual(JSON.parse(await readFile(join(folder, "decisions.json"), "utf8")), decide({}));

    const serviceCells = `"${serviceId}","Test ""Quoted"", Customer","2026-04-20","${vendorName}","","0.00","250.50","0.00","100.00"`;

    assert.deepEqual((await readFile(join(folder, "payments.csv"), "utf8")).split("\r\n"), [
      '\uFEFF"Service id","Customer","Event date","Vendor","Customer paid total","Commission paid total","Sum of customer payments","Sum of commission payments","Sum of unsorted payments","Payment id","Payment date","Mode","Amount","Kind"',
      `${serviceCells},"${paymentIds[0]}","2026-04-12","UPI","100.00","UNSORTED"`,
      `${serviceCells},"${paymentIds[1]}","2026-04-12","UPI","250.50","CUSTOMER"`,
      `"${typed.serviceId}","Test Customer","2026-04-21","${typed.vendorName}","70.00","","0.00","0.00","0.00","","","","",""`,
      "",
    ]);
  });

  it("keeps a name from becoming a formula", async (context) => {
    const folder = await createFolder(context);
    const names = ["=1+1", "+1", "-1", "@SUM(1)", "\t=1+1", " =1+1"];
    for (const customerName of names) {
      await createService({ customerName, customerPaid: "1.00" });
    }

    assert.equal(runCommand(["report", folder]).status, 0);

    const csv = await readFile(join(folder, "payments.csv"), "utf8");
    for (const name of names) {
      assert.ok(csv.includes(`,"'${name}",`), name);
    }
  });

  it("keeps decisions that are filled in already when it reports again", async (context) => {
    const folder = await createFolder(context);
    await writeFile(join(folder, "decisions.json"), "filled in");
    await writeFile(join(folder, "payments.csv"), "old");

    const { status, stdout } = runCommand(["report", folder]);

    assert.equal(status, 0);
    assert.equal(stdout, "Services that need a look: 0. Wrote payments.csv. Kept the decisions.json that was there.\n");
    assert.equal(await readFile(join(folder, "decisions.json"), "utf8"), "filled in");
    assert.match(await readFile(join(folder, "payments.csv"), "utf8"), /Service id/);
  });

  it("changes nothing without --confirm", async (context) => {
    const file = join(await createFolder(context), "decisions.json");
    const { serviceId, paymentIds } = await createService({
      customerPaid: "300.00",
      commissionPaid: "0.00",
      payments: [
        { amount: "100.00", kind: "UNSORTED" },
        { amount: "200.00", kind: "CUSTOMER" },
      ],
    });
    const decisions = decide({
      commission: [paymentIds[0]!],
      remove: [paymentIds[1]!],
      totals: [{ serviceId, customerPaid: { was: "300.00", correct: "0.00" } }],
    });
    await writeFile(file, JSON.stringify(decisions));
    const before = await readRecords();
    const changes = [
      `Payment ${paymentIds[0]} of service ${serviceId}, 100.00: sorted as COMMISSION`,
      `Payment ${paymentIds[1]} of service ${serviceId}, 200.00: removed`,
      `Service ${serviceId}: customerPaid from 300.00 to 0.00`,
    ];

    const shown = runCommand(["apply", file]);

    assert.equal(shown.stderr, "");
    assert.deepEqual(shown.stdout.split("\n"), [
      ...changes,
      "Changes: 3. Nothing is changed yet. Run it again with --confirm to make them.",
      "",
    ]);
    assert.equal(shown.status, 0);
    assert.deepEqual(await readRecords(), before);

    const confirmed = runCommand(["apply", file, "--confirm"]);

    assert.equal(confirmed.stderr, "");
    assert.deepEqual(confirmed.stdout.split("\n"), [...changes, "Changes made: 3.", ""]);
    assert.equal(confirmed.status, 0);
    assert.deepEqual(await readTotals(serviceId), ["0.00", "0.00"]);
    assert.equal(await prisma.payment.count({ where: { removedAt: null, kind: "COMMISSION" } }), 1);

    // Running it again by mistake is harmless.
    const after = await readRecords();
    assertFails(["apply", file, "--confirm"], /is sorted already\.$/m);
    assert.deepEqual(await readRecords(), after);
  });

  it("exits 1 and explains arguments and files it can't use", async (context) => {
    const folder = await createFolder(context);
    const file = join(folder, "decisions.json");
    await writeFile(file, '{ "customer": ["Test Customer" }');

    for (const args of [
      [],
      ["report"],
      ["apply"],
      ["apply", "--confirm"],
      ["other", folder],
      ["report", folder, "--confirm"],
      ["apply", file, "--confrim"],
      ["apply", file, "--confirm", "more"],
    ]) {
      assertFails(args, /^Use: report <folder>, or apply <decisions\.json> \[--confirm\]\.$/m);
    }

    // A missing folder means that the bucket isn't mounted, so it isn't created.
    assertFails(["report", join(folder, "missing")], /^Can't write to that folder \(ENOENT\)\.$/m);
    assertFails(["apply", join(folder, "missing.json")], /^Can't read the decisions file \(ENOENT\)\.$/m);
    assertFails(["apply", file], /^The decisions file isn't valid JSON\.$/m);
    assert.deepEqual(await readdir(folder), ["decisions.json"]);
  });

  it("exits 1 without printing a database error's own text", async (context) => {
    const folder = await createFolder(context);

    assertFails(["report", folder], /DATABASE_URL must be set/, { DATABASE_URL: undefined });
    assertFails(["report", folder], /^The command stopped with an unexpected error \([^)]*\)\. Check that DATABASE_URL/, {
      DATABASE_URL: "postgresql://db-user:db-secret@127.0.0.1:1/vedika_test",
    });
    assert.deepEqual(await readdir(folder), []);
  });
});
