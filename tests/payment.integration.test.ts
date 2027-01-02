import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type { Response } from "supertest";

import { Prisma, type PaymentKind } from "../src/generated/prisma/client.js";
import { prisma } from "../src/lib/prisma.js";
import {
  api,
  authenticateAs,
  registerAndAuthenticate,
  setupIntegrationTestLifecycle,
  waitForBlockedStatement,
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

const createFileRecord = async (originalName: string | null = "payment-proof.png") => {
  return prisma.file.create({
    data: {
      gcsPath: `payments/${crypto.randomUUID()}.png`,
      extension: "png",
      originalName,
    },
  });
};

const createServiceRecord = async (
  totals: { customerPaidAmount?: string | null; commissionPaidAmount?: string | null } = {},
) => {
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
      ...totals,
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
  amount = new Prisma.Decimal("1200.00"),
  date = new Date("2026-04-12T00:00:00.000Z"),
  kind,
}: {
  serviceId: string;
  paymentProofFileId?: string | null;
  createdAt?: string;
  mode?: "CASH" | "BANK_TRANSFER" | "UPI";
  amount?: Prisma.Decimal;
  date?: Date;
  kind?: PaymentKind;
}) => {
  return prisma.payment.create({
    data: {
      serviceId,
      paymentProofFileId,
      mode,
      amount,
      date,
      kind,
      createdAt: new Date(createdAt),
    },
  });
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
      kind: "CUSTOMER",
      requestId: crypto.randomUUID(),
    });

    assert.equal(response.status, 401);
    assert.equal(response.body.error, "Invalid or missing access token.");
  });

  it("creates a payment with an optional proof file", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const file = await createFileRecord();

    const response = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "BANK_TRANSFER",
        amount: "1200.50",
        date: "2026-04-12",
        serviceId: service.id,
        kind: "CUSTOMER",
        requestId: crypto.randomUUID(),
        paymentProofFileId: file.id,
      });

    assert.equal(response.status, 201);
    assert.equal(response.body.payment.mode, "BANK_TRANSFER");
    assert.equal(response.body.payment.amount, "1200.50");
    assert.equal(response.body.payment.date, "2026-04-12");
    assert.equal(response.body.payment.serviceId, service.id);
    assert.equal(response.body.payment.paymentProofFileId, file.id);
  });

  it("creates a payment when paymentProofFileId is omitted", async () => {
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
        kind: "CUSTOMER",
        requestId: crypto.randomUUID(),
      });

    assert.equal(response.status, 201);
    assert.equal(response.body.payment.paymentProofFileId, null);
  });

  it("returns 404 when creating a payment with a missing service", async () => {
    const accessToken = await registerAndAuthenticate();

    const response = await api
      .post("/payments")
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "CASH",
        amount: "500.00",
        date: "2026-04-12",
        serviceId: crypto.randomUUID(),
        kind: "CUSTOMER",
        requestId: crypto.randomUUID(),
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
        amount: "500.00",
        date: "2026-04-12",
        serviceId: service.id,
        kind: "CUSTOMER",
        requestId: crypto.randomUUID(),
        paymentProofFileId: crypto.randomUUID(),
      });

    assert.equal(response.status, 404);
    assert.equal(response.body.error, "File not found.");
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
    const { service } = await createServiceRecord();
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

  it("filters payments by eventBookingId, over more than one page", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service: firstService, eventBooking } = await createServiceRecord();
    const { service: otherService, eventBooking: otherEvent } = await createServiceRecord();
    const secondService = await prisma.service.create({
      data: { serviceProviderId: otherService.serviceProviderId, eventBookingId: eventBooking.id },
    });
    const createOn = (serviceId: string, day: string) =>
      createPaymentRecord({ serviceId, createdAt: `2026-04-${day}T10:00:00.000Z` });
    const oldest = await createOn(firstService.id, "10");
    const middle = await createOn(secondService.id, "11");
    const other = await createOn(otherService.id, "12");
    const newest = await createOn(firstService.id, "13");
    const list = async (query: object) => {
      const response = await api.get("/payments").query(query).set("Authorization", `Bearer ${accessToken}`);
      assert.equal(response.status, 200, response.text);

      return {
        ids: response.body.payments.map(({ id }: { id: string }) => id),
        nextCursor: response.body.pageInfo.nextCursor,
      };
    };
    const eventBookingId = eventBooking.id;

    const firstPage = await list({ eventBookingId, limit: 2 });
    assert.deepEqual(firstPage.ids, [newest.id, middle.id]);
    assert.deepEqual(await list({ eventBookingId, limit: 2, cursor: firstPage.nextCursor }), {
      ids: [oldest.id],
      nextCursor: null,
    });

    for (const [query, expected] of [
      [{ eventBookingId: otherEvent.id }, [other]],
      [{ eventBookingId, serviceId: secondService.id }, [middle]],
      [{ eventBookingId, serviceId: otherService.id }, []],
      [{ eventBookingId: crypto.randomUUID() }, []],
    ] as const) {
      assert.deepEqual((await list(query)).ids, expected.map(({ id }) => id), JSON.stringify(query));
    }
  });

  it("refuses more than one id in a filter", async () => {
    const accessToken = await registerAndAuthenticate();

    for (const fieldName of ["serviceId", "eventBookingId"]) {
      const response = await api
        .get(`/payments?${fieldName}=one&${fieldName}=two`)
        .set("Authorization", `Bearer ${accessToken}`);

      assert.equal(response.status, 400, response.text);
      assert.deepEqual(response.body, { error: `${fieldName} must be a string.` });
    }
  });

  it("updates a payment including its proof file", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "1200.00" });
    const originalFile = await createFileRecord();
    const replacementFile = await createFileRecord();
    const payment = await createPaymentRecord({
      serviceId: service.id,
      paymentProofFileId: originalFile.id,
      kind: "CUSTOMER",
    });

    const response = await api
      .put(`/payments/${payment.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "CASH",
        amount: "950.25",
        date: "2026-04-15",
        serviceId: service.id,
        paymentProofFileId: replacementFile.id,
      });

    assert.equal(response.status, 200);
    assert.equal(response.body.payment.mode, "CASH");
    assert.equal(response.body.payment.amount, "950.25");
    assert.equal(response.body.payment.date, "2026-04-15");
    assert.equal(response.body.payment.serviceId, service.id);
    assert.equal(response.body.payment.paymentProofFileId, replacementFile.id);
  });

  it("clears paymentProofFileId on update when null is sent", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const file = await createFileRecord();
    const payment = await createPaymentRecord({
      serviceId: service.id,
      paymentProofFileId: file.id,
    });

    const response = await api
      .put(`/payments/${payment.id}`)
      .set("Authorization", `Bearer ${accessToken}`)
      .send({
        mode: "UPI",
        amount: "1200.00",
        date: "2026-04-12",
        serviceId: service.id,
        paymentProofFileId: null,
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
        amount: "1200.00",
        date: "2026-04-12",
        serviceId: service.id,
        kind: "CUSTOMER",
        requestId: crypto.randomUUID(),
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
        amount: "12.345",
        date: "2026-04-12",
        serviceId: service.id,
        kind: "CUSTOMER",
        requestId: crypto.randomUUID(),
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
        amount: "0.00",
        date: "2026-04-12",
        serviceId: service.id,
        kind: "CUSTOMER",
        requestId: crypto.randomUUID(),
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
        amount: "100.00",
        date: "2026-02-30",
        serviceId: service.id,
        kind: "CUSTOMER",
        requestId: crypto.randomUUID(),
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
        amount: "100.00",
        date: "2026-04-12",
        serviceId: service.id,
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

  it("keeps an event booking that has payments", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, eventBooking } = await createServiceRecord();
    await createPaymentRecord({ serviceId: service.id });
    const before = await readRecords();

    const response = await api
      .delete(`/event-bookings/${eventBooking.id}`)
      .set("Authorization", `Bearer ${accessToken}`);

    assertRefused(response, 409, "An event with payments can't be deleted.");
    assert.deepEqual(await readRecords(), before);
    assert.equal(await prisma.eventBooking.count(), 1);
  });
});

type PaymentChange = {
  mode?: string;
  amount?: string;
  date?: string;
  serviceId?: string;
  paymentProofFileId?: string | null;
  kind?: unknown;
  requestId?: unknown;
  baseUpdatedAt?: unknown;
};

const recordPayment = (accessToken: string, body: PaymentChange) =>
  api
    .post("/payments")
    .set("Authorization", `Bearer ${accessToken}`)
    .send({ mode: "UPI", date: "2026-04-12", kind: "CUSTOMER", requestId: crypto.randomUUID(), ...body });

const changePayment = (accessToken: string, id: string, body: PaymentChange) =>
  api
    .put(`/payments/${id}`)
    .set("Authorization", `Bearer ${accessToken}`)
    .send({ mode: "UPI", date: "2026-04-12", ...body });

const readTotals = async (id: string) => {
  const { customerPaidAmount, commissionPaidAmount } = await prisma.service.findUniqueOrThrow({ where: { id } });

  return {
    customer: customerPaidAmount?.toFixed(2) ?? null,
    commission: commissionPaidAmount?.toFixed(2) ?? null,
  };
};

const readRecords = async () => ({
  payments: await prisma.payment.findMany({ orderBy: { id: "asc" } }),
  services: await prisma.service.findMany({ orderBy: { id: "asc" } }),
});

const assertRefused = (response: Response, status: number, error: string) => {
  assert.equal(response.status, status, response.text);
  assert.deepEqual(response.body, { error });
};

const largestAmount = "99999999.99";
const tooLarge = "The amount is too large.";
const updateTheApp = "Update the app to record payments.";
const invalidKind = "kind must be one of CUSTOMER, COMMISSION.";
const invalidRequestId = "requestId must be 8 to 100 letters, digits or hyphens.";

describe("recording a payment", { skip: !paymentTableExists }, () => {
  it("adds a customer payment to the customer total only", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "100.00", commissionPaidAmount: "200.00" });

    const response = await recordPayment(accessToken, { serviceId: service.id, amount: "900.00", kind: "CUSTOMER" });

    assert.equal(response.status, 201, response.text);
    assert.equal(response.body.payment.kind, "CUSTOMER");
    assert.deepEqual(await readTotals(service.id), { customer: "1000.00", commission: "200.00" });
  });

  it("adds a commission to the commission total only", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "100.00", commissionPaidAmount: null });

    const response = await recordPayment(accessToken, { serviceId: service.id, amount: "200.00", kind: "COMMISSION" });

    assert.equal(response.status, 201, response.text);
    assert.equal(response.body.payment.kind, "COMMISSION");
    assert.deepEqual(await readTotals(service.id), { customer: "100.00", commission: "200.00" });
  });

  it("keeps a total that was typed by hand", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "100.00" });

    assert.equal((await recordPayment(accessToken, { serviceId: service.id, amount: "50.00" })).status, 201);
    assert.deepEqual(await readTotals(service.id), { customer: "150.00", commission: null });
  });

  it("adds paise exactly", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    for (const amount of ["0.1", "0.2", "33333333.33"]) {
      assert.equal((await recordPayment(accessToken, { serviceId: service.id, amount })).status, 201);
    }

    assert.deepEqual(await readTotals(service.id), { customer: "33333333.63", commission: null });
  });

  it("saves a repeated request once", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "100.00" });
    const body = { serviceId: service.id, amount: "900.00", requestId: "request-1" };

    const first = await recordPayment(accessToken, body);
    const second = await recordPayment(accessToken, body);

    assert.equal(first.status, 201, first.text);
    assert.equal(second.status, 201, second.text);
    assert.deepEqual(second.body, first.body);
    assert.equal(await prisma.payment.count(), 1);
    assert.deepEqual(await readTotals(service.id), { customer: "1000.00", commission: null });
  });

  it("answers a used requestId with the stored payment, whatever else is sent", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const { service: otherService } = await createServiceRecord({ commissionPaidAmount: "5.00" });
    const requestId = crypto.randomUUID();
    const first = await recordPayment(accessToken, { serviceId: service.id, amount: "900.00", requestId });
    const before = await readRecords();

    const second = await recordPayment(accessToken, {
      serviceId: otherService.id,
      amount: "10.00",
      kind: "COMMISSION",
      paymentProofFileId: crypto.randomUUID(),
      requestId,
    });

    assert.equal(second.status, 201, second.text);
    assert.deepEqual(second.body, first.body);
    assert.deepEqual(await readRecords(), before);
  });

  it("saves two equal requests at the same moment once", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "100.00" });
    const body = { serviceId: service.id, amount: "900.00", requestId: crypto.randomUUID() };

    const [first, second] = await Promise.all([recordPayment(accessToken, body), recordPayment(accessToken, body)]);

    assert.deepEqual([first.status, second.status], [201, 201], `${first.text} ${second.text}`);
    assert.deepEqual(second.body, first.body);
    assert.equal(await prisma.payment.count(), 1);
    assert.deepEqual(await readTotals(service.id), { customer: "1000.00", commission: null });
  });

  // The service's lock can't help here, so the second insert waits for the first and then finds the id taken.
  it("answers with the stored payment when another service takes the requestId at the same moment", async (context) => {
    const logError = context.mock.method(console, "error", () => undefined);
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "100.00" });
    const { service: otherService } = await createServiceRecord();
    const requestId = crypto.randomUUID();
    let pendingPayment: Promise<Response> | undefined;

    const stored = await prisma.$transaction(async (transactionClient) => {
      const payment = await transactionClient.payment.create({
        data: {
          mode: "CASH",
          amount: "10.00",
          date: new Date("2026-04-12"),
          serviceId: otherService.id,
          kind: "CUSTOMER",
          requestId,
        },
      });
      // Supertest sends a request only once something waits for it.
      pendingPayment = recordPayment(accessToken, { serviceId: service.id, amount: "900.00", requestId }).then(
        (response) => response,
      );
      await waitForBlockedStatement('INSERT INTO "public"."Payment"');

      return payment;
    });
    const response = await pendingPayment!;

    assert.equal(response.status, 201, response.text);
    assert.equal(response.body.payment.id, stored.id);
    assert.equal(response.body.payment.serviceId, otherService.id);
    assert.equal(await prisma.payment.count(), 1);
    assert.deepEqual(await readTotals(service.id), { customer: "100.00", commission: null });
    assert.equal(logError.mock.callCount(), 0);
  });

  it("counts payments that arrive together", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => recordPayment(accessToken, { serviceId: service.id, amount: "10.00" })),
    );

    assert.deepEqual(responses.map(({ status }) => status), Array(10).fill(201));
    assert.equal(await prisma.payment.count(), 10);
    assert.deepEqual(await readTotals(service.id), { customer: "100.00", commission: null });
  });

  it("refuses a body without a kind or a requestId", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const before = await readRecords();

    for (const missing of [{ kind: undefined }, { kind: null }, { requestId: undefined }, { requestId: null }]) {
      assertRefused(
        await recordPayment(accessToken, { serviceId: service.id, amount: "10.00", ...missing }),
        400,
        updateTheApp,
      );
    }

    assert.deepEqual(await readRecords(), before);
  });

  it("refuses an unsorted or unknown kind", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const before = await readRecords();

    for (const kind of ["UNSORTED", "REFUND", "customer", "", 1]) {
      assertRefused(await recordPayment(accessToken, { serviceId: service.id, amount: "10.00", kind }), 400, invalidKind);
    }

    assert.deepEqual(await readRecords(), before);
  });

  it("takes a requestId of 8 to 100 letters, digits or hyphens", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();

    for (const requestId of ["", "a".repeat(7), "a".repeat(101), "with space", "under_score", "12345678\n", 12345678]) {
      assertRefused(
        await recordPayment(accessToken, { serviceId: service.id, amount: "10.00", requestId }),
        400,
        invalidRequestId,
      );
    }

    assert.equal(await prisma.payment.count(), 0);

    for (const requestId of ["Abc-1234", "a".repeat(100)]) {
      const response = await recordPayment(accessToken, { serviceId: service.id, amount: "10.00", requestId });
      assert.equal(response.status, 201, response.text);
    }

    assert.deepEqual(await readTotals(service.id), { customer: "20.00", commission: null });
  });

  it("refuses an amount or a total over the largest that can be stored", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ commissionPaidAmount: "0.01" });

    assertRefused(await recordPayment(accessToken, { serviceId: service.id, amount: "100000000" }), 400, tooLarge);
    assertRefused(
      await recordPayment(accessToken, { serviceId: service.id, amount: largestAmount, kind: "COMMISSION" }),
      400,
      tooLarge,
    );
    assert.equal(await prisma.payment.count(), 0);
    assert.deepEqual(await readTotals(service.id), { customer: null, commission: "0.01" });

    const largest = await recordPayment(accessToken, { serviceId: service.id, amount: largestAmount });
    assert.equal(largest.status, 201, largest.text);
    assert.deepEqual(await readTotals(service.id), { customer: largestAmount, commission: "0.01" });
  });
});

// Whole objects are compared, so any other field of the file fails.
describe("the proof file sent with a payment", { skip: !paymentTableExists }, () => {
  it("comes with a new payment, also when the request is repeated", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const file = await createFileRecord();
    const body = {
      serviceId: service.id,
      amount: "900.00",
      paymentProofFileId: file.id,
      requestId: crypto.randomUUID(),
    };

    for (const response of [await recordPayment(accessToken, body), await recordPayment(accessToken, body)]) {
      assert.equal(response.status, 201, response.text);
      assert.deepEqual(response.body.payment.paymentProofFile, {
        gcsPath: file.gcsPath,
        originalName: "payment-proof.png",
      });
    }
  });

  it("is the new file after a change, and null once it is taken off", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const oldFile = await createFileRecord("old.png");
    const newFile = await createFileRecord("new.png");
    const payment = await createPaymentRecord({ serviceId: service.id, paymentProofFileId: oldFile.id });

    const changed = await changePayment(accessToken, payment.id, {
      serviceId: service.id,
      paymentProofFileId: newFile.id,
    });
    const cleared = await changePayment(accessToken, payment.id, {
      serviceId: service.id,
      paymentProofFileId: null,
    });

    assert.equal(changed.status, 200, changed.text);
    assert.deepEqual(changed.body.payment.paymentProofFile, { gcsPath: newFile.gcsPath, originalName: "new.png" });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(cleared.body.payment.paymentProofFile, null);
  });

  it("can't be a document that was removed, also at the same moment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const file = await createFileRecord();
    const payment = await createPaymentRecord({ serviceId: service.id });
    const change = { serviceId: service.id, paymentProofFileId: file.id };
    let pending: Promise<Response> | undefined;

    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "File" WHERE "id" = ${file.id} FOR UPDATE`;
      await tx.file.update({ where: { id: file.id }, data: { removedAt: new Date() } });
      // Supertest sends a request only once something waits for it.
      pending = recordPayment(accessToken, { ...change, amount: "900.00" }).then((response) => response);
      await waitForBlockedStatement('SELECT "servicePackageId"');
    });

    assertRefused(await pending!, 404, "File not found.");
    assertRefused(await changePayment(accessToken, payment.id, change), 404, "File not found.");
    assert.equal(await prisma.payment.count(), 1);
  });

  it("comes with one payment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const file = await createFileRecord();
    const payment = await createPaymentRecord({ serviceId: service.id, paymentProofFileId: file.id });

    const response = await api.get(`/payments/${payment.id}`).set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200, response.text);
    assert.deepEqual(response.body.payment.paymentProofFile, {
      gcsPath: file.gcsPath,
      originalName: "payment-proof.png",
    });
  });

  it("comes with each payment in a Viewer's list, and is null without a proof", async () => {
    const accessToken = await authenticateAs("VIEWER");
    const { service } = await createServiceRecord();
    const namedFile = await createFileRecord();
    const unnamedFile = await createFileRecord(null);

    for (const [createdAt, paymentProofFileId] of [
      ["2026-04-12T10:00:00.000Z", namedFile.id],
      ["2026-04-11T10:00:00.000Z", unnamedFile.id],
      ["2026-04-10T10:00:00.000Z", null],
    ] as const) {
      await createPaymentRecord({ serviceId: service.id, createdAt, paymentProofFileId });
    }

    const response = await api
      .get("/payments")
      .query({ serviceId: service.id })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(response.status, 200, response.text);
    assert.deepEqual(
      response.body.payments.map((payment: { paymentProofFile: unknown }) => payment.paymentProofFile),
      [
        { gcsPath: namedFile.gcsPath, originalName: "payment-proof.png" },
        { gcsPath: unnamedFile.gcsPath, originalName: null },
        null,
      ],
    );
  });
});

describe("changing a payment", { skip: !paymentTableExists }, () => {
  for (const [kind, before, after] of [
    ["CUSTOMER", ["1000.00", "2000.00"], ["500.00", "2000.00"]],
    ["COMMISSION", ["1000.00", "2000.00"], ["1000.00", "1500.00"]],
  ] as const) {
    it(`changes the ${kind.toLowerCase()} total by the difference when the amount changes`, async () => {
      const accessToken = await registerAndAuthenticate();
      const { service } = await createServiceRecord({ customerPaidAmount: before[0], commissionPaidAmount: before[1] });
      const { id } = await createPaymentRecord({ serviceId: service.id, amount: new Prisma.Decimal("900.00"), kind });

      const lowered = await changePayment(accessToken, id, { serviceId: service.id, amount: "400.00" });

      assert.equal(lowered.status, 200, lowered.text);
      assert.equal(lowered.body.payment.amount, "400.00");
      assert.equal(lowered.body.payment.kind, kind);
      assert.deepEqual(await readTotals(service.id), { customer: after[0], commission: after[1] });

      const raised = await changePayment(accessToken, id, { serviceId: service.id, amount: "900.00" });

      assert.equal(raised.status, 200, raised.text);
      assert.deepEqual(await readTotals(service.id), { customer: before[0], commission: before[1] });
    });
  }

  it("counts two changes of one payment at the same moment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "900.00" });
    const { id } = await createPaymentRecord({
      serviceId: service.id,
      amount: new Prisma.Decimal("900.00"),
      kind: "CUSTOMER",
    });

    const responses = await Promise.all(
      ["400.00", "500.00"].map((amount) => changePayment(accessToken, id, { serviceId: service.id, amount })),
    );

    assert.deepEqual(responses.map(({ status }) => status), [200, 200]);
    const { amount } = await prisma.payment.findUniqueOrThrow({ where: { id } });
    assert.ok(["400.00", "500.00"].includes(amount.toFixed(2)), amount.toFixed(2));
    assert.deepEqual(await readTotals(service.id), { customer: amount.toFixed(2), commission: null });
  });

  it("works out the difference from the amount that an earlier change stores", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "900.00" });
    const { id } = await createPaymentRecord({
      serviceId: service.id,
      amount: new Prisma.Decimal("900.00"),
      kind: "CUSTOMER",
    });
    let pendingChange: Promise<Response> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.service.update({ where: { id: service.id }, data: { customerPaidAmount: "400.00" } });
      await transactionClient.payment.update({ where: { id }, data: { amount: "400.00" } });
      pendingChange = changePayment(accessToken, id, { serviceId: service.id, amount: "500.00" }).then(
        (response) => response,
      );
      await waitForBlockedStatement('SELECT "customerPaidAmount"');
    });
    const response = await pendingChange!;

    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.payment.amount, "500.00");
    assert.deepEqual(await readTotals(service.id), { customer: "500.00", commission: null });
  });

  it("keeps an amount that isn't sent", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "900.00" });
    const { id } = await createPaymentRecord({
      serviceId: service.id,
      amount: new Prisma.Decimal("900.00"),
      kind: "CUSTOMER",
    });
    assert.equal((await changePayment(accessToken, id, { serviceId: service.id, amount: "400.00" })).status, 200);

    const response = await changePayment(accessToken, id, { serviceId: service.id, mode: "CASH" });

    assert.equal(response.status, 200, response.text);
    assert.equal(response.body.payment.mode, "CASH");
    assert.equal(response.body.payment.amount, "400.00");
    assert.deepEqual(await readTotals(service.id), { customer: "400.00", commission: null });
  });

  it("leaves an empty total empty when the amount stays the same", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord();
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "CUSTOMER" });

    const response = await changePayment(accessToken, id, { serviceId: service.id, amount: "1200", mode: "CASH" });

    assert.equal(response.status, 200, response.text);
    assert.deepEqual(await readTotals(service.id), { customer: null, commission: null });
  });

  it("changes the date and mode of an unsorted payment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "1200.00", commissionPaidAmount: "0.00" });
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "UNSORTED" });

    for (const [mode, amount] of [["CASH", undefined], ["BANK_TRANSFER", "1200.00"]] as const) {
      const response = await changePayment(accessToken, id, { serviceId: service.id, mode, amount, date: "2026-04-15" });

      assert.equal(response.status, 200, response.text);
      assert.equal(response.body.payment.mode, mode);
      assert.equal(response.body.payment.date, "2026-04-15");
      assert.equal(response.body.payment.amount, "1200.00");
      assert.equal(response.body.payment.kind, "UNSORTED");
    }

    assert.deepEqual(await readTotals(service.id), { customer: "1200.00", commission: "0.00" });
  });

  it("refuses a new amount for an unsorted payment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "1200.00", commissionPaidAmount: "0.00" });
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "UNSORTED" });
    const before = await readRecords();

    assertRefused(
      await changePayment(accessToken, id, { serviceId: service.id, mode: "CASH", amount: "1000.00" }),
      409,
      "This older payment isn't marked as customer or commission yet, so its amount can't change.",
    );
    assert.deepEqual(await readRecords(), before);
  });

  it("ignores a kind and a requestId", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "1200.00" });
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "CUSTOMER" });

    const response = await changePayment(accessToken, id, {
      serviceId: service.id,
      amount: "1000.00",
      kind: "COMMISSION",
      requestId: "?",
    });

    assert.equal(response.status, 200, response.text);
    const stored = await prisma.payment.findUniqueOrThrow({ where: { id } });
    assert.deepEqual([stored.kind, stored.requestId], ["CUSTOMER", null]);
    assert.deepEqual(await readTotals(service.id), { customer: "1000.00", commission: null });
  });

  it("refuses to move a payment to another service", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "1200.00" });
    const { service: otherService } = await createServiceRecord();
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "CUSTOMER" });
    const before = await readRecords();

    assertRefused(
      await changePayment(accessToken, id, { serviceId: otherService.id, amount: "1000.00" }),
      400,
      "A payment can't move to another service.",
    );
    assert.deepEqual(await readRecords(), before);
  });

  it("saves nothing when the total can't change", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "50.00" });
    const { id } = await createPaymentRecord({
      serviceId: service.id,
      amount: new Prisma.Decimal("100.00"),
      kind: "CUSTOMER",
    });
    const before = await readRecords();

    assertRefused(
      await changePayment(accessToken, id, { serviceId: service.id, mode: "CASH", amount: "20.00" }),
      409,
      "This change would make the paid total less than 0. The total has to be corrected by whoever maintains the server.",
    );
    assert.deepEqual(await readRecords(), before);

    const response = await changePayment(accessToken, id, { serviceId: service.id, amount: "50.00" });
    assert.equal(response.status, 200, response.text);
    assert.deepEqual(await readTotals(service.id), { customer: "0.00", commission: null });
  });

  it("refuses an amount or a total over the largest that can be stored", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: largestAmount });
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "CUSTOMER" });
    const before = await readRecords();

    for (const amount of ["100000000.00", "1200.01"]) {
      assertRefused(await changePayment(accessToken, id, { serviceId: service.id, amount }), 400, tooLarge);
    }

    assert.deepEqual(await readRecords(), before);
  });

  it("returns 404 when the proof file is missing", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "1200.00" });
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "CUSTOMER" });
    const before = await readRecords();

    assertRefused(
      await changePayment(accessToken, id, {
        serviceId: service.id,
        amount: "1000.00",
        paymentProofFileId: crypto.randomUUID(),
      }),
      404,
      "File not found.",
    );
    assert.deepEqual(await readRecords(), before);
  });
});

const readPayment = async (accessToken: string, id: string) => {
  const response = await api.get(`/payments/${id}`).set("Authorization", `Bearer ${accessToken}`);
  assert.equal(response.status, 200, response.text);

  return response.body.payment;
};

const assertPaymentChanged = (response: Response) => {
  assert.equal(response.status, 409, response.text);
  assert.deepEqual(response.body, {
    error: "Someone else has changed this payment. Check it and save again.",
    code: "PAYMENT_CHANGED",
  });
};

describe("changing a payment that was read before", { skip: !paymentTableExists }, () => {
  const createReadPayment = async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "1200.00" });
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "CUSTOMER" });

    return { accessToken, serviceId: service.id, id, payment: await readPayment(accessToken, id) };
  };

  it("saves while the payment is unchanged, and again with the updatedAt of the answer", async () => {
    const { accessToken, serviceId, id, payment } = await createReadPayment();

    const first = await changePayment(accessToken, id, {
      serviceId,
      amount: "1000.00",
      baseUpdatedAt: payment.updatedAt,
    });
    assert.equal(first.status, 200, first.text);

    const second = await changePayment(accessToken, id, {
      serviceId,
      amount: "1100.00",
      baseUpdatedAt: first.body.payment.updatedAt,
    });
    assert.equal(second.status, 200, second.text);
    assert.equal(second.body.payment.amount, "1100.00");
    assert.deepEqual(await readTotals(serviceId), { customer: "1100.00", commission: null });
  });

  it("answers with an updatedAt that tells two milliseconds apart", async () => {
    const { accessToken, serviceId, id } = await createReadPayment();
    const updatedAt = "2026-04-12T10:00:00.123Z";
    await prisma.payment.update({ where: { id }, data: { updatedAt } });

    const list = await api
      .get("/payments")
      .query({ serviceId })
      .set("Authorization", `Bearer ${accessToken}`);

    assert.equal(list.body.payments[0].updatedAt, updatedAt);
    assert.equal((await readPayment(accessToken, id)).updatedAt, updatedAt);
    assertPaymentChanged(
      await changePayment(accessToken, id, {
        serviceId,
        amount: "1000.00",
        baseUpdatedAt: "2026-04-12T10:00:00.122Z",
      }),
    );
    assert.equal(
      (await changePayment(accessToken, id, { serviceId, amount: "1000.00", baseUpdatedAt: updatedAt })).status,
      200,
    );
  });

  it("saves nothing when the payment has changed since", async () => {
    const { accessToken, serviceId, id, payment } = await createReadPayment();
    assert.equal((await changePayment(accessToken, id, { serviceId, amount: "1500.00" })).status, 200);
    const before = await readRecords();

    for (const change of [{ amount: "1100.00" }, { mode: "CASH", date: "2026-04-15" }]) {
      assertPaymentChanged(
        await changePayment(accessToken, id, { serviceId, baseUpdatedAt: payment.updatedAt, ...change }),
      );
    }

    assert.deepEqual(await readRecords(), before);
    assert.deepEqual(await readTotals(serviceId), { customer: "1500.00", commission: null });
  });

  it("saves one of two changes that arrive together", async () => {
    const { accessToken, serviceId, id, payment } = await createReadPayment();

    const responses = await Promise.all(
      ["1000.00", "1100.00"].map((amount) =>
        changePayment(accessToken, id, { serviceId, amount, baseUpdatedAt: payment.updatedAt }),
      ),
    );

    const saved = responses.find(({ status }) => status === 200);
    const refused = responses.find(({ status }) => status !== 200);
    assert.ok(saved !== undefined && refused !== undefined, responses.map(({ text }) => text).join("\n"));
    assertPaymentChanged(refused);
    const { amount } = saved.body.payment;
    assert.equal((await readPayment(accessToken, id)).amount, amount);
    assert.deepEqual(await readTotals(serviceId), { customer: amount, commission: null });
  });

  it("refuses a baseUpdatedAt that isn't a datetime", async () => {
    const { accessToken, serviceId, id } = await createReadPayment();
    const before = await readRecords();

    for (const [baseUpdatedAt, error] of [
      ["yesterday", "baseUpdatedAt must be a valid ISO-8601 datetime string."],
      [null, "baseUpdatedAt must be a string."],
    ] as const) {
      assertRefused(await changePayment(accessToken, id, { serviceId, amount: "1000.00", baseUpdatedAt }), 400, error);
    }

    assert.deepEqual(await readRecords(), before);
  });
});

const removePayment = (accessToken: string, id: string) =>
  api.delete(`/payments/${id}`).set("Authorization", `Bearer ${accessToken}`);

const paymentNotFound = "Payment not found.";

describe("removing a payment", { skip: !paymentTableExists }, () => {
  for (const [kind, before, after] of [
    ["CUSTOMER", ["1000.00", "2000.00"], ["100.00", "2000.00"]],
    ["COMMISSION", ["1000.00", "2000.00"], ["1000.00", "1100.00"]],
  ] as const) {
    it(`removes a payment and takes it off its total: ${kind.toLowerCase()}`, async () => {
      const accessToken = await registerAndAuthenticate();
      const { service } = await createServiceRecord({ customerPaidAmount: before[0], commissionPaidAmount: before[1] });
      const file = await createFileRecord();
      const payment = await createPaymentRecord({
        serviceId: service.id,
        amount: new Prisma.Decimal("900.00"),
        paymentProofFileId: file.id,
        kind,
      });

      const response = await removePayment(accessToken, payment.id);

      assert.equal(response.status, 204, response.text);
      assert.equal(response.text, "");
      assert.deepEqual(await readTotals(service.id), { customer: after[0], commission: after[1] });

      const stored = await prisma.payment.findUniqueOrThrow({ where: { id: payment.id } });
      assert.ok(stored.removedAt instanceof Date);
      assert.deepEqual({ ...stored, removedAt: null, updatedAt: payment.updatedAt }, payment);
      assert.deepEqual(await prisma.file.findMany(), [file]);
    });
  }

  it("hides a removed payment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service, eventBooking } = await createServiceRecord({ customerPaidAmount: "2400.00" });
    const kept = await createPaymentRecord({ serviceId: service.id, kind: "CUSTOMER" });
    const { id } = await createPaymentRecord({
      serviceId: service.id,
      kind: "CUSTOMER",
      createdAt: "2026-04-13T10:00:00.000Z",
    });
    assert.equal((await removePayment(accessToken, id)).status, 204);
    const before = await readRecords();

    for (const query of [{}, { serviceId: service.id }, { eventBookingId: eventBooking.id }]) {
      const list = await api
        .get("/payments")
        .query({ limit: "1", ...query })
        .set("Authorization", `Bearer ${accessToken}`);

      assert.equal(list.status, 200, list.text);
      assert.deepEqual(list.body.payments.map((payment: { id: string }) => payment.id), [kept.id]);
      assert.equal(list.body.pageInfo.hasNextPage, false);
    }

    assertRefused(
      await api.get(`/payments/${id}`).set("Authorization", `Bearer ${accessToken}`),
      404,
      paymentNotFound,
    );
    assertRefused(
      await changePayment(accessToken, id, { serviceId: service.id, amount: "1000.00" }),
      404,
      paymentNotFound,
    );
    assert.deepEqual(await readRecords(), before);
  });

  it("removes a payment once", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "3000.00" });
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "CUSTOMER" });
    assert.equal((await removePayment(accessToken, id)).status, 204);
    const before = await readRecords();

    assertRefused(await removePayment(accessToken, id), 404, paymentNotFound);

    assert.deepEqual(await readRecords(), before);
    assert.deepEqual(await readTotals(service.id), { customer: "1800.00", commission: null });
  });

  it("lowers the total once when a payment is removed twice at the same moment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "3000.00" });
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "CUSTOMER" });
    let pendingRemovals: Promise<Response[]> | undefined;

    // Holds both requests at the service's lock, so that they are certain to overlap.
    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.$queryRaw`SELECT 1 FROM "Service" WHERE "id" = ${service.id} FOR UPDATE`;
      pendingRemovals = Promise.all([removePayment(accessToken, id), removePayment(accessToken, id)]);
      await waitForBlockedStatement('SELECT "customerPaidAmount"', 2);
    });
    const responses = await pendingRemovals!;

    assert.deepEqual(responses.map(({ status }) => status).sort(), [204, 404]);
    assert.deepEqual(await readTotals(service.id), { customer: "1800.00", commission: null });
  });

  it("takes off the amount that an earlier change stores", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "1300.00" });
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "CUSTOMER" });
    let pendingRemoval: Promise<Response> | undefined;

    await prisma.$transaction(async (transactionClient) => {
      await transactionClient.service.update({ where: { id: service.id }, data: { customerPaidAmount: "500.00" } });
      await transactionClient.payment.update({ where: { id }, data: { amount: "400.00" } });
      pendingRemoval = removePayment(accessToken, id).then((response) => response);
      await waitForBlockedStatement('SELECT "customerPaidAmount"');
    });
    const response = await pendingRemoval!;

    assert.equal(response.status, 204, response.text);
    assert.deepEqual(await readTotals(service.id), { customer: "100.00", commission: null });
  });

  it("doesn't bring back a removed payment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "100.00" });
    const { service: otherService } = await createServiceRecord();
    const body = { serviceId: service.id, amount: "900.00", requestId: crypto.randomUUID() };
    const recorded = await recordPayment(accessToken, body);
    assert.equal(recorded.status, 201, recorded.text);
    assert.equal((await removePayment(accessToken, recorded.body.payment.id)).status, 204);
    const before = await readRecords();

    for (const serviceId of [service.id, otherService.id]) {
      assertRefused(await recordPayment(accessToken, { ...body, serviceId }), 409, "This payment was removed.");
    }

    assert.deepEqual(await readRecords(), before);
    assert.deepEqual(await readTotals(service.id), { customer: "100.00", commission: null });
  });

  it("keeps an unsorted payment", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "1200.00", commissionPaidAmount: "0.00" });
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "UNSORTED" });
    const before = await readRecords();

    assertRefused(
      await removePayment(accessToken, id),
      409,
      "This older payment isn't marked as customer or commission yet, so it can't be removed.",
    );
    assert.deepEqual(await readRecords(), before);
  });

  it("keeps a payment that is larger than its total", async () => {
    const accessToken = await registerAndAuthenticate();
    const { service } = await createServiceRecord({ customerPaidAmount: "1000.00" });
    const { id } = await createPaymentRecord({ serviceId: service.id, kind: "CUSTOMER" });
    const before = await readRecords();

    assertRefused(
      await removePayment(accessToken, id),
      409,
      "This change would make the paid total less than 0. The total has to be corrected by whoever maintains the server.",
    );
    assert.deepEqual(await readRecords(), before);
  });

  it("returns 404 when the payment doesn't exist", async () => {
    const accessToken = await registerAndAuthenticate();

    assertRefused(await removePayment(accessToken, crypto.randomUUID()), 404, paymentNotFound);
  });
});
