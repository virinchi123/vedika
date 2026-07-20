import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { Prisma } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import { authorizeClassifiedPaymentWrite } from "../src/payment/payment-writer-version.js";
import {
  api,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedByBackendPid,
} from "./integration-test-utils.js";

const paymentTableExists = await (async () => {
  const result = await prisma.$queryRaw<Array<{ exists: boolean }>>`
    SELECT EXISTS (
      SELECT 1
      FROM information_schema.tables
      WHERE table_schema = current_schema()
        AND table_name = 'Payment'
    ) AS "exists"
  `;

  return result[0]?.exists ?? false;
})();

const createFileRecord = async (eventBookingId: string) => {
  return prisma.file.create({
    data: {
      gcsPath: `payments/${crypto.randomUUID()}.png`,
      extension: "png",
      originalName: "payment-proof.png",
      eventBookingId,
    },
  });
};

const createServiceRecord = async () => {
  const eventStatus = await prisma.eventStatus.create({
    data: {
      name: `Event Status ${crypto.randomUUID()}`,
    },
  });
  const eventType = await prisma.eventType.create({
    data: {
      name: `Event Type ${crypto.randomUUID()}`,
    },
  });
  const serviceProvider = await prisma.serviceProvider.create({
    data: {
      name: `Service Provider ${crypto.randomUUID()}`,
      email: `${crypto.randomUUID()}@example.com`,
      commissionRate: 10,
    },
  });
  const eventBooking = await prisma.eventBooking.create({
    data: {
      mode: "PHONE_IN",
      eventStatusId: eventStatus.id,
      eventTypeId: eventType.id,
      bookingStart: new Date("2026-04-20T10:00:00.000Z"),
      bookingEnd: new Date("2026-04-20T12:00:00.000Z"),
      customerName: "Priya Sharma",
      phoneNumber1: "9876543210",
    },
  });

  const service = await prisma.service.create({
    data: {
      serviceProviderId: serviceProvider.id,
      eventBookingId: eventBooking.id,
    },
  });

  return {
    service,
    eventBooking,
  };
};

const createPaymentRecord = async ({
  serviceId,
  paymentProofFileId = null,
  createdAt = "2026-04-12T10:00:00.000Z",
  mode = "UPI",
  purpose = "LEGACY_UNCLASSIFIED",
  amount = new Prisma.Decimal("1200.00"),
  date = new Date("2026-04-12T00:00:00.000Z"),
}: {
  serviceId: string;
  paymentProofFileId?: string | null;
  createdAt?: string;
  mode?: "CASH" | "BANK_TRANSFER" | "UPI";
  purpose?: "CUSTOMER_RECEIPT" | "COMMISSION_PAYOUT" | "LEGACY_UNCLASSIFIED";
  amount?: Prisma.Decimal;
  date?: Date;
}) => {
  const data = {
    serviceId,
    paymentProofFileId,
    mode,
    purpose,
    amount,
    date,
    createdAt: new Date(createdAt),
    updatedAt: new Date(createdAt),
  };

  if (purpose === "LEGACY_UNCLASSIFIED") {
    return prisma.payment.create({ data });
  }

  return prisma.$transaction(async (tx) => {
    await authorizeClassifiedPaymentWrite(tx);
    return tx.payment.create({ data });
  });
};

const assertClassifiedWriterGateError = (error: unknown): boolean => {
  assert.match(String(error), /payment writer version 2/i);
  return true;
};

setupIntegrationTestLifecycle();

describe("payment routes", { skip: !paymentTableExists }, () => {
  it("rejects unauthenticated list requests", async () => {
    const response = await api.get("/payments");

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("rejects unauthenticated get-by-id requests", async () => {
    const { service } = await createServiceRecord();
    const payment = await createPaymentRecord({
      serviceId: service.id,
    });

    const response = await api.get(`/payments/${payment.id}`);

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("rejects unauthenticated create requests", async () => {
    const { service } = await createServiceRecord();

    const response = await api.post("/payments").send({
      mode: "UPI",
      amount: "1200.00",
      date: "2026-04-12",
      serviceId: service.id,
    });

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("creates a payment with an optional proof file", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, eventBooking } = await createServiceRecord();
    const file = await createFileRecord(eventBooking.id);

    const response = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "BANK_TRANSFER",
        purpose: "CUSTOMER_RECEIPT",
        amount: "1200.50",
        date: "2026-04-12",
        serviceId: service.id,
        paymentProofFileId: file.id,
      });

    assert.equal(response.status, 201);
    assert.equal(response.body.payment.mode, "BANK_TRANSFER");
    assert.equal(response.body.payment.amount, "1200.50");
    assert.equal(response.body.payment.date, "2026-04-12");
    assert.equal(response.body.payment.serviceId, service.id);
    assert.equal(response.body.payment.paymentProofFileId, file.id);
    assert.deepEqual(response.body.payment.paymentProofFile, {
      id: file.id,
      gcsPath: file.gcsPath,
      extension: file.extension,
      originalName: file.originalName,
    });
  });

  it("creates a payment when paymentProofFileId is omitted", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "800.00",
        date: "2026-04-12",
        serviceId: service.id,
      });

    assert.equal(response.status, 201);
    assert.equal(response.body.payment.paymentProofFileId, null);
    assert.equal(response.body.payment.paymentProofFile, null);
  });

  it("accepts the NUMERIC(10,2) payment maximum and rejects larger amounts", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const accepted = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "99999999.99",
        date: "2026-04-12",
        serviceId: service.id,
      });
    assert.equal(accepted.status, 201);
    assert.equal(accepted.body.payment.amount, "99999999.99");

    const aggregateOverflow = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "CASH",
        purpose: "CUSTOMER_RECEIPT",
        amount: "0.01",
        date: "2026-04-12",
        serviceId: service.id,
      });
    assert.equal(aggregateOverflow.status, 400);
    assert.equal(
      aggregateOverflow.body.error,
      "customerPaidAmount cannot exceed 99999999.99.",
    );

    const rejected = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "100000000.00",
        date: "2026-04-12",
        serviceId: service.id,
      });
    assert.equal(rejected.status, 400);
    assert.equal(rejected.body.error, "amount must be at most 99999999.99.");
    assert.equal(await prisma.payment.count({ where: { serviceId: service.id } }), 1);
  });

  it("blocks old writers from inserting, updating, or deleting classified payments", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const date = new Date("2026-04-12T00:00:00.000Z");

    await assert.rejects(
      prisma.payment.create({
        data: {
          mode: "CASH",
          purpose: "CUSTOMER_RECEIPT",
          amount: new Prisma.Decimal("100.00"),
          date,
          serviceId: service.id,
        },
      }),
      assertClassifiedWriterGateError,
    );

    const created = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "CASH",
        purpose: "CUSTOMER_RECEIPT",
        amount: "125.00",
        date: "2026-04-12",
        serviceId: service.id,
      });
    assert.equal(created.status, 201);
    const paymentId = created.body.payment.id as string;

    await assert.rejects(
      prisma.payment.update({
        where: { id: paymentId },
        data: { amount: new Prisma.Decimal("999.00") },
      }),
      assertClassifiedWriterGateError,
    );

    const updated = await api
      .put(`/payments/${paymentId}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "150.00",
        date: "2026-04-12",
        serviceId: service.id,
        expectedUpdatedAt: created.body.payment.updatedAt,
      });
    assert.equal(updated.status, 200);
    assert.equal(updated.body.payment.amount, "150.00");

    await assert.rejects(
      prisma.payment.delete({ where: { id: paymentId } }),
      assertClassifiedWriterGateError,
    );

    const deleted = await api
      .delete(`/payments/${paymentId}`)
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(deleted.status, 204);
    assert.equal(await prisma.payment.findUnique({ where: { id: paymentId } }), null);
    const storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "0.00");
  });

  it("locks the booking before creating a payment while booking deletion wins", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, eventBooking } = await createServiceRecord();
    const responses: Array<Promise<{ status: number; body: { error?: string } }>> = [];

    await prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid()::int AS "pid"
      `;
      assert.notEqual(pid, undefined);
      await tx.$queryRaw`
        SELECT "id" FROM "EventBooking" WHERE "id" = ${eventBooking.id} FOR UPDATE
      `;
      await tx.$queryRaw`
        SELECT "id" FROM "Service" WHERE "id" = ${service.id} FOR UPDATE
      `;

      responses.push(
        api.post("/payments")
          .set("Authorization", `Bearer ${accessToken}`)
          .send({
            mode: "UPI",
            purpose: "CUSTOMER_RECEIPT",
            amount: "100.00",
            date: "2026-04-12",
            serviceId: service.id,
          })
          .then((response) => response),
      );
      await waitForBlockedByBackendPid(pid!);
      await tx.eventBooking.delete({ where: { id: eventBooking.id } });
    });

    const response = await responses[0];
    assert.notEqual(response, undefined);
    assert.equal(response!.status, 404);
    assert.equal(response!.body.error, "Service not found.");
    assert.equal(await prisma.payment.count(), 0);
  });

  it("rejects payment creation when purpose is omitted", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        amount: "800.00",
        date: "2026-04-12",
        serviceId: service.id,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "purpose is required.");
    assert.equal(await prisma.payment.count(), 0);
  });

  it("creates one payment and adjusts the ledger once for six concurrent idempotent retries", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const idempotencyKey = crypto.randomUUID();
    const body = {
      mode: "UPI",
      purpose: "CUSTOMER_RECEIPT",
      amount: "175.25",
      date: "2026-04-12",
      serviceId: service.id,
    };

    const responses = await Promise.all(
      Array.from({ length: 6 }, () =>
        api
          .post("/payments")
          .set("Authorization", `Bearer ${accessToken}`)
          .set("Idempotency-Key", idempotencyKey)
          .send(body),
      ),
    );

    assert.ok(responses.every((response) => response.status === 201));
    assert.equal(new Set(responses.map((response) => response.body.payment.id)).size, 1);
    assert.equal(
      responses.filter((response) => response.body.idempotencyReplay === false).length,
      1,
    );
    assert.equal(
      responses.filter((response) => response.body.idempotencyReplay === true).length,
      5,
    );
    assert.equal(
      responses.filter((response) => response.headers["idempotency-replayed"] === "false").length,
      1,
    );
    assert.equal(await prisma.payment.count({ where: { serviceId: service.id } }), 1);
    assert.equal(await prisma.paymentCreationRequest.count(), 1);
    const storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "175.25");
  });

  it("advances the service version after a payment transaction waits on an older snapshot", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, eventBooking } = await createServiceRecord();
    let responsePromise!: Promise<{ status: number }>;
    let blockingVersion!: Date;

    await prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid()::int AS "pid"
      `;
      assert.notEqual(pid, undefined);
      await tx.$queryRaw`
        SELECT "id" FROM "EventBooking"
        WHERE "id" = ${eventBooking.id}
        FOR UPDATE
      `;
      await tx.$queryRaw`
        SELECT "id" FROM "Service"
        WHERE "id" = ${service.id}
        FOR UPDATE
      `;

      responsePromise = api
        .post("/payments")
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          mode: "UPI",
          purpose: "CUSTOMER_RECEIPT",
          amount: "75.00",
          date: "2026-04-12",
          serviceId: service.id,
        })
        .then((response) => response);
      await waitForBlockedByBackendPid(pid!);

      const updated = await tx.$queryRaw<Array<{ updatedAt: Date }>>`
        UPDATE "Service"
        SET "updatedAt" = clock_timestamp() AT TIME ZONE 'UTC'
        WHERE "id" = ${service.id}
        RETURNING "updatedAt"
      `;
      blockingVersion = updated[0]!.updatedAt;
    });

    const response = await responsePromise;
    assert.equal(response.status, 201);
    const storedService = await prisma.service.findUniqueOrThrow({
      where: { id: service.id },
    });
    assert.ok(
      storedService.updatedAt.getTime() > blockingVersion.getTime(),
      "the ledger write must produce a version newer than the row it acquired after waiting",
    );
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "75.00");
  });

  it("rejects a different payment payload for an existing idempotency key", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const idempotencyKey = crypto.randomUUID();
    const base = {
      mode: "CASH",
      purpose: "CUSTOMER_RECEIPT",
      amount: "100.00",
      date: "2026-04-12",
      serviceId: service.id,
    };
    const first = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(base);
    const conflict = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send({ ...base, amount: "101.00" });

    assert.equal(first.status, 201);
    assert.equal(conflict.status, 409);
    assert.equal(
      conflict.body.error,
      "Idempotency-Key has already been used with a different payment payload.",
    );
    const storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "100.00");
  });

  it("replays the immutable original response after payment update and deletion without recreating it", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const idempotencyKey = crypto.randomUUID();
    const originalBody = {
      mode: "CASH",
      purpose: "CUSTOMER_RECEIPT",
      amount: "100.00",
      date: "2026-04-12",
      serviceId: service.id,
    };
    const created = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(originalBody);
    const paymentId = created.body.payment.id as string;

    const updated = await api.put(`/payments/${paymentId}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        ...originalBody,
        amount: "150.00",
        expectedUpdatedAt: created.body.payment.updatedAt,
      });
    const replayAfterUpdate = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(originalBody);
    assert.equal(updated.status, 200);
    assert.equal(replayAfterUpdate.status, 201);
    assert.equal(replayAfterUpdate.body.idempotencyReplay, true);
    assert.equal(replayAfterUpdate.body.payment.id, paymentId);
    assert.equal(replayAfterUpdate.body.payment.amount, "100.00");

    const deleted = await api.delete(`/payments/${paymentId}`)
      .set("Authorization", `Bearer ${accessToken}`);
    const replayAfterDelete = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", idempotencyKey)
      .send(originalBody);
    assert.equal(deleted.status, 204);
    assert.equal(replayAfterDelete.status, 201);
    assert.equal(replayAfterDelete.body.idempotencyReplay, true);
    assert.equal(replayAfterDelete.body.payment.id, paymentId);
    assert.equal(await prisma.payment.count({ where: { id: paymentId } }), 0);
    const request = await prisma.paymentCreationRequest.findUniqueOrThrow({
      where: { idempotencyKey },
    });
    assert.equal(request.paymentId, null);
    const storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "0.00");
  });

  it("validates payment idempotency keys", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const body = {
      mode: "CASH",
      purpose: "CUSTOMER_RECEIPT",
      amount: "100.00",
      date: "2026-04-12",
      serviceId: service.id,
    };
    const invalid = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", "not/valid")
      .send(body);
    const tooLong = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .set("Idempotency-Key", "a".repeat(256))
      .send(body);

    assert.equal(invalid.status, 400);
    assert.equal(tooLong.status, 400);
  });

  it("maintains purpose-specific service totals without erasing legacy balances", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    await prisma.$transaction(async (tx) => {
      await authorizeClassifiedPaymentWrite(tx);
      await tx.service.update({
        where: { id: service.id },
        data: { customerPaidAmount: new Prisma.Decimal("100.00") },
      });
    });

    const receipt = await api.post("/payments").set("Authorization", `Bearer ${accessToken}`).send({
      mode: "UPI", purpose: "CUSTOMER_RECEIPT", amount: "25.00", date: "2026-04-12", serviceId: service.id,
    });
    const payout = await api.post("/payments").set("Authorization", `Bearer ${accessToken}`).send({
      mode: "BANK_TRANSFER", purpose: "COMMISSION_PAYOUT", amount: "10.00",
      date: "2026-04-12", serviceId: service.id,
    });
    assert.equal(receipt.status, 201);
    assert.equal(receipt.body.payment.purpose, "CUSTOMER_RECEIPT");
    assert.equal(payout.body.payment.purpose, "COMMISSION_PAYOUT");

    let storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "125.00");
    assert.equal(storedService.commissionPaidAmount?.toFixed(2), "10.00");

    const moved = await api.put(`/payments/${receipt.body.payment.id}`)
      .set("Authorization", `Bearer ${accessToken}`).send({
        mode: "UPI", purpose: "COMMISSION_PAYOUT", amount: "20.00",
        date: "2026-04-12", serviceId: service.id,
        expectedUpdatedAt: receipt.body.payment.updatedAt,
      });
    assert.equal(moved.status, 200);
    storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "100.00");
    assert.equal(storedService.commissionPaidAmount?.toFixed(2), "30.00");

    const deleted = await api.delete(`/payments/${payout.body.payment.id}`)
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(deleted.status, 204);
    storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    assert.equal(storedService.commissionPaidAmount?.toFixed(2), "20.00");
  });

  it("exposes migrated unclassified payments and classifies them without changing legacy totals", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, eventBooking } = await createServiceRecord();
    await prisma.$transaction(async (tx) => {
      await authorizeClassifiedPaymentWrite(tx);
      await tx.service.update({
        where: { id: service.id },
        data: {
          customerPaidAmount: new Prisma.Decimal("1200.00"),
          commissionPaidAmount: new Prisma.Decimal("300.00"),
        },
      });
    });
    const legacyProof = await prisma.file.create({
      data: {
        gcsPath: `legacy-payment-proofs/${crypto.randomUUID()}.png`,
        extension: "png",
        originalName: "legacy-payment-proof.png",
        // Proof files created before the booking-link migration have no owner.
        eventBookingId: null,
      },
    });
    const legacy = await prisma.payment.create({
      data: {
        serviceId: service.id,
        paymentProofFileId: legacyProof.id,
        mode: "CASH",
        purpose: "LEGACY_UNCLASSIFIED",
        amount: new Prisma.Decimal("300.00"),
        date: new Date("2026-04-12T00:00:00.000Z"),
      },
    });

    const visible = await api.get("/payments")
      .query({ serviceId: service.id, purpose: "LEGACY_UNCLASSIFIED" })
      .set("Authorization", `Bearer ${accessToken}`);
    assert.equal(visible.status, 200);
    assert.deepEqual(visible.body.payments.map((payment: { id: string }) => payment.id), [legacy.id]);

    const classified = await api.put(`/payments/${legacy.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "CASH",
        purpose: "COMMISSION_PAYOUT",
        amount: "300.00",
        date: "2026-04-12",
        serviceId: service.id,
        expectedUpdatedAt: legacy.updatedAt.toISOString(),
        paymentProofFileId: legacyProof.id,
      });
    assert.equal(classified.status, 200);
    assert.equal(classified.body.payment.purpose, "COMMISSION_PAYOUT");

    const storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    const storedProof = await prisma.file.findUniqueOrThrow({ where: { id: legacyProof.id } });
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "1200.00");
    assert.equal(storedService.commissionPaidAmount?.toFixed(2), "300.00");
    assert.equal(storedProof.eventBookingId, eventBooking.id);
  });

  it("requires legacy payments to be classified before amount changes or deletion", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const legacy = await prisma.payment.create({
      data: {
        serviceId: service.id,
        mode: "UPI",
        purpose: "LEGACY_UNCLASSIFIED",
        amount: new Prisma.Decimal("50.00"),
        date: new Date("2026-04-12T00:00:00.000Z"),
      },
    });

    const changed = await api.put(`/payments/${legacy.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "51.00",
        date: "2026-04-12",
        serviceId: service.id,
        expectedUpdatedAt: legacy.updatedAt.toISOString(),
      });
    const deleted = await api.delete(`/payments/${legacy.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(changed.status, 409);
    assert.equal(deleted.status, 409);
    const stored = await prisma.payment.findUniqueOrThrow({ where: { id: legacy.id } });
    assert.equal(stored.purpose, "LEGACY_UNCLASSIFIED");
    assert.equal(stored.amount.toFixed(2), "50.00");
  });

  it("does not allow clients to create new LEGACY_UNCLASSIFIED payments", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const response = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "CASH",
        purpose: "LEGACY_UNCLASSIFIED",
        amount: "100.00",
        date: "2026-04-12",
        serviceId: service.id,
      });
    assert.equal(response.status, 400);
  });

  it("returns 404 when creating a payment with a missing service", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "CASH",
        purpose: "CUSTOMER_RECEIPT",
        amount: "500.00",
        date: "2026-04-12",
        serviceId: crypto.randomUUID(),
      });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Service not found.");
  });

  it("returns 404 when creating a payment with a missing proof file", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "500.00",
        date: "2026-04-12",
        serviceId: service.id,
        paymentProofFileId: crypto.randomUUID(),
      });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "File not found.");
  });

  it("rejects a payment proof belonging to a different event booking", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const { eventBooking: otherBooking } = await createServiceRecord();
    const otherFile = await createFileRecord(otherBooking.id);

    const response = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "500.00",
        date: "2026-04-12",
        serviceId: service.id,
        paymentProofFileId: otherFile.id,
      });

    assert.equal(response.status, 409);
    assert.equal(
      response.body.error,
      "Payment proof file must belong to the same event booking as the service.",
    );
  });

  it("rejects an unlinked file as payment proof", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const file = await prisma.file.create({
      data: {
        gcsPath: `payments/${crypto.randomUUID()}.pdf`,
        extension: "pdf",
        originalName: "unlinked.pdf",
      },
    });
    const response = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "500.00",
        date: "2026-04-12",
        serviceId: service.id,
        paymentProofFileId: file.id,
      });
    assert.equal(response.status, 409);
  });

  it("gets a payment by id", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const payment = await createPaymentRecord({
      serviceId: service.id,
    });

    const response = await api
      .get(`/payments/${payment.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.equal(response.body.payment.id, payment.id);
    assert.equal(response.body.payment.amount, "1200.00");
    assert.equal(response.body.payment.date, "2026-04-12");
    assert.equal(response.body.payment.serviceId, service.id);
  });

  it("returns 404 when a payment does not exist", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .get(`/payments/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Payment not found.");
  });

  it("lists payments with cursor pagination", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, eventBooking } = await createServiceRecord();
    const proof = await createFileRecord(eventBooking.id);
    await createPaymentRecord({
      serviceId: service.id,
      createdAt: "2026-04-10T10:00:00.000Z",
    });
    const middlePayment = await createPaymentRecord({
      serviceId: service.id,
      createdAt: "2026-04-11T10:00:00.000Z",
    });
    const newestPayment = await createPaymentRecord({
      serviceId: service.id,
      paymentProofFileId: proof.id,
      createdAt: "2026-04-12T10:00:00.000Z",
    });

    const response = await api
      .get("/payments")
      .query({
        limit: "2",
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.payments.map((payment: { id: string }) => payment.id),
      [newestPayment.id, middlePayment.id],
    );
    assert.deepEqual(response.body.payments[0].paymentProofFile, {
      id: proof.id,
      gcsPath: proof.gcsPath,
      extension: proof.extension,
      originalName: proof.originalName,
    });
    assert.equal(response.body.pageInfo.limit, 2);
    assert.equal(response.body.pageInfo.hasNextPage, true);
    assert.ok(typeof response.body.pageInfo.nextCursor === "string");
  });

  it("filters payments by serviceId", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service: firstService } = await createServiceRecord();
    const { service: secondService } = await createServiceRecord();
    const matchingPayment = await createPaymentRecord({
      serviceId: firstService.id,
    });
    await createPaymentRecord({
      serviceId: secondService.id,
    });

    const response = await api
      .get("/payments")
      .query({
        serviceId: firstService.id,
      })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.body.payments.map((payment: { id: string }) => payment.id),
      [matchingPayment.id],
    );
  });

  it("updates a payment including service and proof file changes", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service: originalService, eventBooking: originalBooking } = await createServiceRecord();
    const { service: replacementService, eventBooking: replacementBooking } = await createServiceRecord();
    const originalFile = await createFileRecord(originalBooking.id);
    const replacementFile = await createFileRecord(replacementBooking.id);
    const payment = await createPaymentRecord({
      serviceId: originalService.id,
      paymentProofFileId: originalFile.id,
      purpose: "CUSTOMER_RECEIPT",
    });

    const response = await api
      .put(`/payments/${payment.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "CASH",
        purpose: "CUSTOMER_RECEIPT",
        amount: "950.25",
        date: "2026-04-15",
        serviceId: replacementService.id,
        paymentProofFileId: replacementFile.id,
        expectedUpdatedAt: payment.updatedAt.toISOString(),
      });

    assert.equal(response.status, 200);
    assert.equal(response.body.payment.mode, "CASH");
    assert.equal(response.body.payment.amount, "950.25");
    assert.equal(response.body.payment.date, "2026-04-15");
    assert.equal(response.body.payment.serviceId, replacementService.id);
    assert.equal(response.body.payment.paymentProofFileId, replacementFile.id);
  });

  it("requires the observed payment version on update", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .put(`/payments/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "100.00",
        date: "2026-04-12",
        serviceId: service.id,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "expectedUpdatedAt must be a string.");
  });

  it("rejects a stale payment update without corrupting the service ledger", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const created = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "100.00",
        date: "2026-04-12",
        serviceId: service.id,
      });
    assert.equal(created.status, 201);
    const base = {
      mode: "UPI",
      purpose: "CUSTOMER_RECEIPT",
      date: "2026-04-12",
      serviceId: service.id,
      expectedUpdatedAt: created.body.payment.updatedAt,
    };

    const firstUpdate = await api
      .put(`/payments/${created.body.payment.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ ...base, amount: "110.00" });
    const staleUpdate = await api
      .put(`/payments/${created.body.payment.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ ...base, amount: "999.00" });

    assert.equal(firstUpdate.status, 200);
    assert.equal(staleUpdate.status, 409);
    assert.equal(staleUpdate.body.error, "Payment changed. Reload and retry.");
    const storedPayment = await prisma.payment.findUniqueOrThrow({
      where: { id: created.body.payment.id },
    });
    const storedService = await prisma.service.findUniqueOrThrow({
      where: { id: service.id },
    });
    assert.equal(storedPayment.amount.toFixed(2), "110.00");
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "110.00");
  });

  it("serializes concurrent updates and deletion so the service aggregate matches the ledger", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const base = {
      mode: "UPI",
      purpose: "CUSTOMER_RECEIPT",
      date: "2026-04-12",
      serviceId: service.id,
    };
    const created = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({ ...base, amount: "100.00" });
    const paymentId = created.body.payment.id as string;

    const updates = await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        api.put(`/payments/${paymentId}`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send({
            ...base,
            amount: `${200 + index}.00`,
            expectedUpdatedAt: created.body.payment.updatedAt,
          }),
      ),
    );
    assert.equal(updates.filter((response) => response.status === 200).length, 1);
    assert.equal(updates.filter((response) => response.status === 409).length, 7);
    assert.ok(
      updates
        .filter((response) => response.status === 409)
        .every((response) => response.body.error === "Payment changed. Reload and retry."),
    );
    const storedPayment = await prisma.payment.findUniqueOrThrow({ where: { id: paymentId } });
    let storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    assert.equal(
      storedService.customerPaidAmount?.toFixed(2),
      storedPayment.amount.toFixed(2),
    );

    const [deleteResponse, updateResponse] = await Promise.all([
      api.delete(`/payments/${paymentId}`).set("Authorization", `Bearer ${accessToken}`),
      api.put(`/payments/${paymentId}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          ...base,
          amount: "999.00",
          expectedUpdatedAt: storedPayment.updatedAt.toISOString(),
        }),
    ]);
    assert.ok(
      (deleteResponse.status === 204 && [200, 404].includes(updateResponse.status)) ||
      (deleteResponse.status === 404 && updateResponse.status === 200),
    );
    const finalPayment = await prisma.payment.findUnique({ where: { id: paymentId } });
    storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    assert.equal(
      storedService.customerPaidAmount?.toFixed(2),
      finalPayment?.amount.toFixed(2) ?? "0.00",
    );
  });

  it("moves two payments between services concurrently without deadlocking or corrupting ledgers", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service: firstService } = await createServiceRecord();
    const { service: secondService } = await createServiceRecord();
    const firstBody = {
      mode: "UPI",
      purpose: "CUSTOMER_RECEIPT",
      amount: "100.00",
      date: "2026-04-12",
      serviceId: firstService.id,
    };
    const secondBody = {
      ...firstBody,
      amount: "200.00",
      serviceId: secondService.id,
    };
    const firstPayment = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(firstBody);
    const secondPayment = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send(secondBody);

    const [firstMove, secondMove] = await Promise.all([
      api.put(`/payments/${firstPayment.body.payment.id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          ...firstBody,
          serviceId: secondService.id,
          expectedUpdatedAt: firstPayment.body.payment.updatedAt,
        }),
      api.put(`/payments/${secondPayment.body.payment.id}`)
        .set("Authorization", `Bearer ${accessToken}`)
        .send({
          ...secondBody,
          serviceId: firstService.id,
          expectedUpdatedAt: secondPayment.body.payment.updatedAt,
        }),
    ]);

    assert.equal(firstMove.status, 200);
    assert.equal(secondMove.status, 200);
    const storedFirstService = await prisma.service.findUniqueOrThrow({
      where: { id: firstService.id },
    });
    const storedSecondService = await prisma.service.findUniqueOrThrow({
      where: { id: secondService.id },
    });
    assert.equal(storedFirstService.customerPaidAmount?.toFixed(2), "200.00");
    assert.equal(storedSecondService.customerPaidAmount?.toFixed(2), "100.00");
  });

  it("locks booking and service before a payment update that races booking deletion", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, eventBooking } = await createServiceRecord();
    const created = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "100.00",
        date: "2026-04-12",
        serviceId: service.id,
      });
    assert.equal(created.status, 201);

    const responses: Array<Promise<{ status: number }>> = [];
    const bookingDeletion = prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid()::int AS "pid"
      `;
      assert.notEqual(pid, undefined);
      await tx.$queryRaw`
        SELECT "id" FROM "EventBooking" WHERE "id" = ${eventBooking.id} FOR UPDATE
      `;
      await tx.$queryRaw`
        SELECT "id" FROM "Service" WHERE "id" = ${service.id} FOR UPDATE
      `;

      responses.push(
        api.put(`/payments/${created.body.payment.id}`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send({
            mode: "UPI",
            purpose: "CUSTOMER_RECEIPT",
            amount: "150.00",
            date: "2026-04-12",
            serviceId: service.id,
            expectedUpdatedAt: created.body.payment.updatedAt,
          })
          .then((response) => response),
      );
      await waitForBlockedByBackendPid(pid!);
      await tx.eventBooking.delete({ where: { id: eventBooking.id } });
    });

    await assert.rejects(bookingDeletion, (error: unknown) => {
      assert.ok(error instanceof Prisma.PrismaClientKnownRequestError);
      assert.equal(error.code, "P2003");
      return true;
    });
    const response = await responses[0];
    assert.notEqual(response, undefined);
    assert.equal(response!.status, 200);
    const storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "150.00");
  });

  it("locks booking and service before a payment deletion that races booking deletion", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, eventBooking } = await createServiceRecord();
    const created = await api.post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "CASH",
        purpose: "CUSTOMER_RECEIPT",
        amount: "75.00",
        date: "2026-04-12",
        serviceId: service.id,
      });
    assert.equal(created.status, 201);

    const responses: Array<Promise<{ status: number }>> = [];
    const bookingDeletion = prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid()::int AS "pid"
      `;
      assert.notEqual(pid, undefined);
      await tx.$queryRaw`
        SELECT "id" FROM "EventBooking" WHERE "id" = ${eventBooking.id} FOR UPDATE
      `;
      await tx.$queryRaw`
        SELECT "id" FROM "Service" WHERE "id" = ${service.id} FOR UPDATE
      `;

      responses.push(
        api.delete(`/payments/${created.body.payment.id}`)
          .set("Authorization", `Bearer ${accessToken}`)
          .then((response) => response),
      );
      await waitForBlockedByBackendPid(pid!);
      await tx.eventBooking.delete({ where: { id: eventBooking.id } });
    });

    await assert.rejects(bookingDeletion, (error: unknown) => {
      assert.ok(error instanceof Prisma.PrismaClientKnownRequestError);
      assert.equal(error.code, "P2003");
      return true;
    });
    const response = await responses[0];
    assert.notEqual(response, undefined);
    assert.equal(response!.status, 204);
    assert.equal(
      await prisma.payment.findUnique({ where: { id: created.body.payment.id } }),
      null,
    );
    const storedService = await prisma.service.findUniqueOrThrow({ where: { id: service.id } });
    assert.equal(storedService.customerPaidAmount?.toFixed(2), "0.00");
  });

  it("locks an unowned legacy proof file before its payment during classification", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, eventBooking } = await createServiceRecord();
    const proof = await prisma.file.create({
      data: {
        gcsPath: `legacy-payment-proofs/${crypto.randomUUID()}.png`,
        extension: "png",
        eventBookingId: null,
      },
    });
    const payment = await prisma.payment.create({
      data: {
        mode: "CASH",
        purpose: "LEGACY_UNCLASSIFIED",
        amount: new Prisma.Decimal("300.00"),
        date: new Date("2026-04-12T00:00:00.000Z"),
        serviceId: service.id,
        paymentProofFileId: proof.id,
      },
    });

    const responses: Array<Promise<{ status: number }>> = [];
    const proofDeletion = prisma.$transaction(async (tx) => {
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`
        SELECT pg_backend_pid()::int AS "pid"
      `;
      assert.notEqual(pid, undefined);
      await tx.$queryRaw`
        SELECT "id" FROM "File" WHERE "id" = ${proof.id} FOR UPDATE
      `;

      responses.push(
        api.put(`/payments/${payment.id}`)
          .set("Authorization", `Bearer ${accessToken}`)
          .send({
            mode: "CASH",
            purpose: "COMMISSION_PAYOUT",
            amount: "300.00",
            date: "2026-04-12",
            serviceId: service.id,
            paymentProofFileId: proof.id,
            expectedUpdatedAt: payment.updatedAt.toISOString(),
          })
          .then((response) => response),
      );
      await waitForBlockedByBackendPid(pid!);
      await tx.file.delete({ where: { id: proof.id } });
    });

    await assert.rejects(proofDeletion, (error: unknown) => {
      assert.ok(error instanceof Prisma.PrismaClientKnownRequestError);
      assert.equal(error.code, "P2003");
      return true;
    });
    const response = await responses[0];
    assert.notEqual(response, undefined);
    assert.equal(response!.status, 200);
    const storedProof = await prisma.file.findUniqueOrThrow({ where: { id: proof.id } });
    assert.equal(storedProof.eventBookingId, eventBooking.id);
  });

  it("reports a missing proof file accurately when updating a payment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const payment = await createPaymentRecord({ serviceId: service.id });

    const response = await api
      .put(`/payments/${payment.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "1200.00",
        date: "2026-04-12",
        serviceId: service.id,
        paymentProofFileId: crypto.randomUUID(),
        expectedUpdatedAt: payment.updatedAt.toISOString(),
      });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "File not found.");
  });

  it("clears paymentProofFileId on update when null is sent", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, eventBooking } = await createServiceRecord();
    const file = await createFileRecord(eventBooking.id);
    const payment = await createPaymentRecord({
      serviceId: service.id,
      paymentProofFileId: file.id,
    });

    const response = await api
      .put(`/payments/${payment.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "1200.00",
        date: "2026-04-12",
        serviceId: service.id,
        paymentProofFileId: null,
        expectedUpdatedAt: payment.updatedAt.toISOString(),
      });

    assert.equal(response.status, 200);
    assert.equal(response.body.payment.paymentProofFileId, null);
  });

  it("rejects invalid mode values", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "CARD",
        purpose: "CUSTOMER_RECEIPT",
        amount: "1200.00",
        date: "2026-04-12",
        serviceId: service.id,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "mode must be one of CASH, BANK_TRANSFER, UPI.");
  });

  it("rejects malformed amounts", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "12.345",
        date: "2026-04-12",
        serviceId: service.id,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "amount must be a decimal string with up to 2 decimal places.");
  });

  it("rejects non-positive amounts", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "0.00",
        date: "2026-04-12",
        serviceId: service.id,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "amount must be greater than 0.");
  });

  it("rejects invalid dates", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "100.00",
        date: "2026-02-30",
        serviceId: service.id,
      });

    assert.equal(response.status, 400);
    assert.equal(response.body.error, "date must be a valid date in YYYY-MM-DD format.");
  });

  it("returns 404 when updating an unknown payment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const response = await api
      .put(`/payments/${crypto.randomUUID()}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        purpose: "CUSTOMER_RECEIPT",
        amount: "100.00",
        date: "2026-04-12",
        serviceId: service.id,
        expectedUpdatedAt: "2026-04-12T10:00:00.000Z",
      });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "Payment not found.");
  });

  it("rejects unauthenticated update requests", async () => {
    const { service } = await createServiceRecord();
    const payment = await createPaymentRecord({
      serviceId: service.id,
    });

    const response = await api
      .put(`/payments/${payment.id}`)
      .send({
        mode: "UPI",
        amount: "100.00",
        date: "2026-04-12",
        serviceId: service.id,
      });

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("blocks deleting an event booking while its payment ledger exists", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, eventBooking } = await createServiceRecord();
    const payment = await createPaymentRecord({
      serviceId: service.id,
    });

    const response = await api
      .delete(`/event-bookings/${eventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 409);

    const storedPayment = await prisma.payment.findUnique({
      where: {
        id: payment.id,
      },
    });

    assert.equal(storedPayment?.id, payment.id);
  });
});
